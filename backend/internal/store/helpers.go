package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"crypto/sha1"
	"encoding/hex"
	"fmt"
	"path"
	"path/filepath"
	"strings"

	"media-library/backend/internal/domain"
)

// temporaryPassword returns a random one-time password for imported users
// without an importable password. It must be unpredictable: it is a real
// credential until the user changes it.
func temporaryPassword() (string, error) {
	raw := make([]byte, 12)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	return "emby-" + hex.EncodeToString(raw), nil
}

func verifyEmbySHA1(storedHash string, password string) bool {
	const prefix = "emby-sha1:"
	if !strings.HasPrefix(storedHash, prefix) {
		return false
	}
	sum := sha1.Sum([]byte(password))
	return strings.EqualFold(strings.TrimPrefix(storedHash, prefix), fmt.Sprintf("%x", sum))
}

func pathLabel(value string) string {
	value = filepath.Clean(value)
	if value == "." || value == string(filepath.Separator) {
		return "root"
	}
	return filepath.Base(value)
}

func folderLabel(folder domain.MediaFolder) string {
	if strings.TrimSpace(folder.Path) != "" {
		return pathLabel(folder.Path)
	}
	return pathLabel(folder.RelativePath)
}

// dedupeInts returns the input in input order with duplicates removed.
func dedupeInts(ids []int) []int {
	out := make([]int, 0, len(ids))
	seen := make(map[int]bool, len(ids))
	for _, id := range ids {
		if seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, id)
	}
	return out
}

// libraryRootPaths is the set of library root folder paths. There are few of
// them, so listings load them once and resolve each row's root in memory.
type libraryRootPaths map[string]bool

func loadLibraryRootPaths(ctx context.Context, db *sql.DB) (libraryRootPaths, error) {
	rows, err := db.QueryContext(ctx, `SELECT DISTINCT f.path FROM library_roots lr JOIN media_folders f ON f.id = lr.folder_id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	roots := libraryRootPaths{}
	for rows.Next() {
		var rootPath string
		if err := rows.Scan(&rootPath); err != nil {
			return nil, err
		}
		roots[rootPath] = true
	}
	return roots, rows.Err()
}

// relative returns target below the library root nearest to folderPath (the
// folder itself or its closest ancestor that is a root), or "" without one.
func (roots libraryRootPaths) relative(folderPath, target string) string {
	for dir := folderPath; ; dir = path.Dir(dir) {
		if roots[dir] {
			return pathBelowRoot(dir, target)
		}
		if dir == path.Dir(dir) {
			return ""
		}
	}
}

// attachRelativePaths fills in the relative path of each media item.
func attachRelativePaths(ctx context.Context, db *sql.DB, items []domain.Media) {
	if len(items) == 0 {
		return
	}
	roots, err := loadLibraryRootPaths(ctx, db)
	if err != nil {
		return
	}
	for index := range items {
		items[index].RelativePath = roots.relative(path.Dir(items[index].Path), items[index].Path)
	}
}

// attachTrajectoryFlags applies trajectory start/end flags and names. A marker
// is keyed by the (folder_id, media_id) pair the user set it in: that folder is
// the trajectory's owning context and need not be the media's own folder. When
// scopeFolderID is > 0, only markers bound to exactly that folder are flagged
// (so a marker set while viewing a child folder is not surfaced in a parent);
// otherwise the flag follows the media's own folder. Markers are set by hand
// and few, so they are read once instead of being looked up by media ids.
func attachTrajectoryFlags(ctx context.Context, db *sql.DB, items []domain.Media, scopeFolderID int) error {
	if len(items) == 0 {
		return nil
	}
	rows, err := db.QueryContext(ctx, `SELECT 'start', folder_id, media_id, name FROM trajectory_starts
		UNION ALL SELECT 'end', folder_id, media_id, '' FROM trajectory_ends`)
	if err != nil {
		return err
	}
	defer rows.Close()
	type marker struct{ folderID, mediaID int }
	starts, ends := map[marker]string{}, map[marker]bool{}
	for rows.Next() {
		var kind, name string
		var key marker
		if err := rows.Scan(&kind, &key.folderID, &key.mediaID, &name); err != nil {
			return err
		}
		if kind == "start" {
			starts[key] = name
		} else {
			ends[key] = true
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for index := range items {
		key := marker{folderID: items[index].FolderID, mediaID: items[index].ID}
		if scopeFolderID > 0 {
			key.folderID = scopeFolderID
		}
		if name, ok := starts[key]; ok {
			items[index].TrajectoryStart = true
			items[index].TrajectoryName = name
		}
		if ends[key] {
			items[index].TrajectoryEnd = true
		}
	}
	return nil
}

// storedThumbnails lists every media thumbnail and folder cover row.
func storedThumbnails(ctx context.Context, db *sql.DB) (domain.ThumbnailRefs, error) {
	none, refs := domain.ThumbnailRefs{}, domain.ThumbnailRefs{}
	rows, err := db.QueryContext(ctx, `SELECT media_id, thumbnail_index FROM thumbnails`)
	if err != nil {
		return none, err
	}
	defer rows.Close()
	for rows.Next() {
		var ref domain.ThumbnailRef
		if err := rows.Scan(&ref.MediaID, &ref.Index); err != nil {
			return none, err
		}
		refs.Media = append(refs.Media, ref)
	}
	if err := rows.Err(); err != nil {
		return none, err
	}
	// Released first: SQLite has a single connection.
	rows.Close()
	covers, err := db.QueryContext(ctx, `SELECT folder_id FROM folder_thumbnail_files`)
	if err != nil {
		return none, err
	}
	defer covers.Close()
	for covers.Next() {
		var id int
		if err := covers.Scan(&id); err != nil {
			return none, err
		}
		refs.Folders = append(refs.Folders, id)
	}
	return refs, covers.Err()
}

// deleteThumbnailRows runs a DELETE FROM thumbnails ... RETURNING media_id,
// thumbnail_index and returns the removed rows. Thumbnails are deleted ahead of
// their media instead of by its cascade, which could not report them.
func deleteThumbnailRows(ctx context.Context, tx *sql.Tx, query string, args ...any) ([]domain.ThumbnailRef, error) {
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var refs []domain.ThumbnailRef
	for rows.Next() {
		var ref domain.ThumbnailRef
		if err := rows.Scan(&ref.MediaID, &ref.Index); err != nil {
			return nil, err
		}
		refs = append(refs, ref)
	}
	return refs, rows.Err()
}

// deleteFolderCoverRows is deleteThumbnailRows for a DELETE FROM
// folder_thumbnail_files ... RETURNING folder_id.
func deleteFolderCoverRows(ctx context.Context, tx *sql.Tx, query string, args ...any) ([]int, error) {
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var folders []int
	for rows.Next() {
		var id int
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		folders = append(folders, id)
	}
	return folders, rows.Err()
}

// hiddenFoldersSQL lists folders hidden from their parent (show_as_child =
// false) with the library whose root contains them; plain SQL valid for both
// SQLite and Postgres.
const hiddenFoldersSQL = `SELECT h.id, h.path, lr.library_id, l.name, r.path
	FROM media_folders h
	JOIN library_roots lr ON 1 = 1
	JOIN media_folders r ON r.id = lr.folder_id
	JOIN libraries l ON l.id = lr.library_id
	WHERE NOT h.show_as_child AND (h.path = r.path OR h.path LIKE r.path || '/%')
	ORDER BY l.name, h.path`

func hiddenFolders(ctx context.Context, db *sql.DB) ([]domain.HiddenFolder, error) {
	rows, err := db.QueryContext(ctx, hiddenFoldersSQL)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []domain.HiddenFolder{}
	for rows.Next() {
		var item domain.HiddenFolder
		var folderPath, rootPath string
		if err := rows.Scan(&item.ID, &folderPath, &item.LibraryID, &item.LibraryName, &rootPath); err != nil {
			return nil, err
		}
		rel := strings.TrimPrefix(strings.TrimPrefix(folderPath, rootPath), "/")
		item.RelativePath = pathLabel(rootPath)
		if rel != "" {
			item.RelativePath += "/" + rel
		}
		item.Name = pathLabel(folderPath)
		out = append(out, item)
	}
	return out, rows.Err()
}

// hiddenFolderIDs is the set of folders hidden from their parent.
func hiddenFolderIDs(ctx context.Context, db *sql.DB) (map[int]bool, error) {
	rows, err := db.QueryContext(ctx, `SELECT id FROM media_folders WHERE NOT show_as_child`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int]bool{}
	for rows.Next() {
		var id int
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out[id] = true
	}
	return out, rows.Err()
}
