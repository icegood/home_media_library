package scanner

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sync"

	"media-library/backend/internal/applog"
	"media-library/backend/internal/domain"
	"media-library/backend/internal/jobpool"
	"media-library/backend/internal/metadata"
	"media-library/backend/internal/store"
)

type Scanner struct {
	Store    store.Store
	Metadata metadata.Extractor
	Progress func(path string, media bool) error
	// TotalReady, when set, is called once per root with the number of media
	// files found by the walk, right before imports start.
	TotalReady func(total int)
	// JobID, when set, scopes queued media imports in the shared worker pool
	// so pause/resume/cancel applies to this job.
	JobID string
	// WorkerPool, when set, runs media imports on the shared pool instead of
	// spawning per-scan goroutines. SetCapacity changes made while the job is
	// paused apply automatically to work submitted after the change.
	WorkerPool *jobpool.Pool
	// Paused, when set, reports whether the surrounding job is currently
	// paused. It is consulted at submit time so work queued while the job is
	// paused starts parked (and releases workers to other jobs).
	Paused func() bool
	// Removed, when set, receives the thumbnails of vanished media and folders
	// each time a scanned root or folder has been pruned.
	Removed func(refs domain.ThumbnailCleanupRefs)
}

func (s Scanner) WithRemoved(removed func(refs domain.ThumbnailCleanupRefs)) Scanner {
	s.Removed = removed
	return s
}

func (s Scanner) prune(ctx context.Context, folderID int, keepFolders, keepMedia map[int]bool) error {
	refs, err := s.Store.PruneFolder(ctx, folderID, keepFolders, keepMedia)
	if err != nil {
		return err
	}
	if s.Removed != nil {
		s.Removed(refs)
	}
	return nil
}

func (s Scanner) WithPool(jobID string, pool *jobpool.Pool, paused func() bool) Scanner {
	s.JobID = jobID
	s.WorkerPool = pool
	s.Paused = paused
	return s
}

func (s Scanner) WithTotalReady(totalReady func(total int)) Scanner {
	s.TotalReady = totalReady
	return s
}

func (s Scanner) Scan(ctx context.Context, library domain.Library) (err error) {
	for _, root := range library.Roots {
		if err := s.scanRoot(ctx, library, root); err != nil {
			return fmt.Errorf("scan root %q: %w", root.Path, err)
		}
	}
	return nil
}

// ScanFolder rescans only the subtree beneath folderID. Relative paths stay
// library-relative, and pruning is limited to that subtree (so sibling folders
// and their media are left untouched).
func (s Scanner) ScanFolder(ctx context.Context, library domain.Library, folderID int) error {
	folder, err := s.Store.Folder(ctx, folderID)
	if err != nil {
		return err
	}
	rootPath := s.Store.RootPathForFolder(ctx, folderID)
	if rootPath == "" {
		return fmt.Errorf("folder %d is not beneath any library root", folderID)
	}
	root, err := s.resolve(rootPath)
	if err != nil {
		return err
	}
	return s.walk(ctx, root, folder.Path, folder.ID)
}

func (s Scanner) WithProgress(progress func(path string, media bool) error) Scanner {
	s.Progress = progress
	return s
}

func (s Scanner) scanRoot(ctx context.Context, _ domain.Library, mapping domain.LibraryRoot) error {
	root, err := s.resolve(mapping.Path)
	if err != nil {
		return err
	}
	rootFolder, err := s.Store.UpsertFolder(ctx, domain.MediaFolder{
		ID: mapping.ID, ParentID: domain.InvalidID, Path: root, RelativePath: "",
	})
	if err != nil {
		return err
	}
	return s.walk(ctx, root, root, rootFolder.ID)
}

// walk walks the tree beneath start, upserting folders and queueing media
// imports. root is the library root used as the relative-path base; startID is
// the folder that bounds the walk and the pruning.
func (s Scanner) walk(ctx context.Context, root, start string, startID int) error {
	seenFolders := map[int]bool{startID: true}
	seenMedia := map[int]bool{}
	var seenMediaMu sync.Mutex
	folderIDs := map[string]int{filepath.Clean(start): startID}
	type mediaTask struct {
		filePath string
		mimeType string
		parentID int
	}
	tasks := []mediaTask{}
	if err := filepath.WalkDir(start, func(filePath string, entry fs.DirEntry, walkErr error) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if s.Progress != nil && (walkErr != nil || entry == nil || entry.IsDir()) {
			if err := s.Progress(filePath, false); err != nil {
				return err
			}
		}
		if walkErr != nil {
			if filePath == start || entry == nil {
				return walkErr
			}
			// One unreadable entry (lost+found, a folder owned by another
			// user, a file removed mid-walk) must not abort the whole scan.
			// Rows already indexed beneath it are kept rather than pruned,
			// so a transient permission problem never drops user data.
			applog.Printf(applog.Warn, "scan skipped %s: %v", filePath, walkErr)
			if entry.IsDir() {
				if id, ok := folderIDs[filepath.Clean(filePath)]; ok {
					if err := s.keepIndexedSubtree(ctx, id, seenFolders, seenMedia); err != nil {
						return err
					}
				}
				return filepath.SkipDir
			}
			return nil
		}
		if entry.Type()&os.ModeSymlink != 0 {
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if entry.IsDir() {
			relative, err := filepath.Rel(root, filePath)
			if err != nil {
				return err
			}
			if relative == "." {
				return nil
			}
			relative = filepath.ToSlash(relative)
			parentID, ok := folderIDs[filepath.Clean(filepath.Dir(filePath))]
			if !ok {
				parentID = domain.InvalidID
			}
			folder, err := s.Store.UpsertFolder(ctx, domain.MediaFolder{
				ID: domain.InvalidID, ParentID: parentID, Path: filePath, RelativePath: relative,
			})
			if err != nil {
				return err
			}
			folderIDs[filepath.Clean(filePath)] = folder.ID
			seenFolders[folder.ID] = true
			return nil
		}
		mimeType, ok := s.mimeTypeForPath(ctx, entry.Name())
		if !ok {
			return nil
		}
		tasks = append(tasks, mediaTask{
			filePath: filePath, mimeType: mimeType,
			parentID: folderIDs[filepath.Clean(filepath.Dir(filePath))],
		})
		return nil
	}); err != nil {
		return err
	}
	if s.TotalReady != nil {
		s.TotalReady(len(tasks))
	}
	if len(tasks) > 0 {
		if s.WorkerPool != nil {
			work := make([]jobpool.Work, len(tasks))
			for i, task := range tasks {
				task := task
				work[i] = func(ctx context.Context) error {
					mediaID, err := s.importMedia(ctx, root, task.filePath, task.mimeType, task.parentID)
					if err != nil {
						return err
					}
					if mediaID == domain.InvalidID {
						return nil
					}
					seenMediaMu.Lock()
					seenMedia[mediaID] = true
					seenMediaMu.Unlock()
					return nil
				}
			}
			paused := s.Paused != nil && s.Paused()
			s.WorkerPool.Submit(s.JobID, ctx, paused, work)
			if err := s.WorkerPool.Wait(ctx, s.JobID); err != nil {
				return err
			}
			return s.prune(ctx, startID, seenFolders, seenMedia)
		}
		for _, task := range tasks {
			if err := ctx.Err(); err != nil {
				return err
			}
			mediaID, err := s.importMedia(ctx, root, task.filePath, task.mimeType, task.parentID)
			if err != nil {
				return err
			}
			if mediaID == domain.InvalidID {
				continue
			}
			seenMediaMu.Lock()
			seenMedia[mediaID] = true
			seenMediaMu.Unlock()
		}
	}
	return s.prune(ctx, startID, seenFolders, seenMedia)
}

func (s Scanner) importMedia(ctx context.Context, root, filePath string, mimeType string, parentID int) (int, error) {
	if s.Progress != nil {
		if err := s.Progress(filePath, true); err != nil {
			return domain.InvalidID, err
		}
	}
	info, err := os.Stat(filePath)
	if errors.Is(err, fs.ErrNotExist) {
		// Removed between the walk and the import (a temp file, a move in
		// progress): nothing to index, and pruning drops any stale row.
		return domain.InvalidID, nil
	}
	if err != nil {
		return domain.InvalidID, err
	}
	relative, err := filepath.Rel(root, filePath)
	if err != nil {
		return domain.InvalidID, err
	}
	relative = filepath.ToSlash(relative)
	// The refresh job only imports new files; rows that already exist are not
	// rewritten or re-extracted. User edits (GPS, name, taken-at) are applied
	// through the dedicated update endpoints, so they are never lost here.
	if existing, existingErr := s.Store.MediaByPath(ctx, filePath); existingErr == nil {
		return existing.ID, nil
	}
	isDocument := domain.KindFromMIME(mimeType) == domain.KindDocument
	var extracted metadata.Result
	metadataError := ""
	if isDocument {
		// Documents carry no EXIF/ffprobe metadata; their GPS comes from the
		// media edit/PATCH endpoints instead, so skip extraction entirely.
		extracted.Metadata = map[string]any{}
	} else {
		extracted, err = s.metadata().Extract(ctx, filePath, mimeType)
		if err != nil {
			metadataError = err.Error()
		} else {
			metadataError = extracted.Error
		}
		if metadataError != "" {
			applog.Printf(applog.Error, "metadata failed for %s: %s", filePath, metadataError)
		}
	}
	takenAt := metadata.TakenAtOrDefault(extracted.TakenAt, info.ModTime())
	media, err := s.Store.UpsertMedia(ctx, domain.Media{
		ID: domain.InvalidID, FolderID: parentID, Path: filePath, RelativePath: relative, Name: filepath.Base(filePath),
		Kind: domain.KindFromMIME(mimeType), MIMEType: mimeType, Size: info.Size(),
		Metadata: extracted.Metadata, GPS: extracted.GPS, TakenAt: takenAt, MetadataError: metadataError,
	})
	if err != nil {
		return domain.InvalidID, err
	}
	return media.ID, nil
}

// keepIndexedSubtree marks every folder and media row already stored beneath
// folderID as seen, so pruning leaves a subtree the walk could not read alone.
func (s Scanner) keepIndexedSubtree(ctx context.Context, folderID int, folders, media map[int]bool) error {
	subFolders, err := s.Store.FoldersForSubtree(ctx, folderID)
	if err != nil {
		return err
	}
	for _, folder := range subFolders {
		folders[folder.ID] = true
	}
	items, err := s.Store.MediaForSubtree(ctx, folderID)
	if err != nil {
		return err
	}
	for _, item := range items {
		media[item.ID] = true
	}
	return nil
}

func (s Scanner) mimeTypeForPath(ctx context.Context, path string) (string, bool) {
	mimeType, err := s.Store.MIMETypeForExtension(ctx, filepath.Ext(path))
	return mimeType, err == nil
}

func (s Scanner) MIMETypeForPath(ctx context.Context, path string) (string, bool) {
	return s.mimeTypeForPath(ctx, path)
}

func (s Scanner) metadata() metadata.Extractor {
	if s.Metadata.ExifTool == "" && s.Metadata.FFProbe == "" && s.Metadata.Timeout == 0 {
		return metadata.New()
	}
	return s.Metadata
}

func (s Scanner) resolve(configured string) (string, error) {
	target, err := filepath.Abs(configured)
	if err != nil {
		return "", err
	}
	if evaluated, evalErr := filepath.EvalSymlinks(target); evalErr == nil {
		target = evaluated
	}
	info, err := os.Stat(target)
	if err != nil {
		return "", err
	}
	if !info.IsDir() {
		return "", fmt.Errorf("library path is not a directory")
	}
	return target, nil
}

func (s Scanner) NormalizeRoot(configured string) (string, error) {
	return s.resolve(configured)
}

func NewLibrary(name string, roots []domain.LibraryRoot) domain.Library {
	for index := range roots {
		roots[index].Path = filepath.ToSlash(filepath.Clean(roots[index].Path))
		if roots[index].ID == 0 {
			roots[index].ID = domain.InvalidID
		}
	}
	return domain.Library{ID: domain.InvalidID, Name: name, Roots: roots}
}
