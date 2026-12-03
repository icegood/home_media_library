package store_test

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"media-library/backend/internal/domain"
	"media-library/backend/internal/store"
)

func openSQLite(t *testing.T) (*store.SQLite, string) {
	t.Helper()
	dbFile := filepath.Join(t.TempDir(), "media-library.db")
	repository, err := store.NewSQLite(dbFile)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { repository.Close() })
	return repository, dbFile
}

func TestSQLiteUsesWriteAheadLog(t *testing.T) {
	_, dbFile := openSQLite(t)
	db, err := sql.Open("sqlite", dbFile)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var mode string
	if err := db.QueryRow(`PRAGMA journal_mode`).Scan(&mode); err != nil {
		t.Fatal(err)
	}
	if mode != "wal" {
		t.Fatalf("journal_mode = %q, want wal", mode)
	}
}

func TestSQLiteInitialAdminPersistsAcrossRestart(t *testing.T) {
	repository, dbFile := openSQLite(t)
	if required, err := repository.SetupRequired(context.Background()); err != nil || !required {
		t.Fatalf("setup should be required on empty db: required=%v err=%v", required, err)
	}
	if _, err := repository.CreateInitialAdmin(context.Background(), domain.User{
		ID: domain.InvalidID, Login: "owner",
	}, "a-secure-password"); err != nil {
		t.Fatal(err)
	}
	if err := repository.Close(); err != nil {
		t.Fatal(err)
	}

	restarted, err := store.NewSQLite(dbFile)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	required, err := restarted.SetupRequired(context.Background())
	if err != nil || required {
		t.Fatalf("setup reopened after restart: required=%v err=%v", required, err)
	}
	user, err := restarted.Authenticate(context.Background(), "owner", "a-secure-password")
	if err != nil || user.Role != domain.RoleAdmin {
		t.Fatalf("persisted login failed: user=%#v err=%v", user, err)
	}
	if _, err := restarted.CreateInitialAdmin(context.Background(), domain.User{
		ID: domain.InvalidID, Login: "intruder",
	}, "x"); err != store.ErrConflict {
		t.Fatalf("second admin should be rejected: err=%v", err)
	}
}

func TestSQLiteApplicationSettingsPersistAcrossRestart(t *testing.T) {
	repository, dbFile := openSQLite(t)
	settings, err := repository.ServerSettings(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	settings.SMTPHost = "smtp.example.com"
	if err := repository.SaveServerSettings(context.Background(), settings); err != nil {
		t.Fatal(err)
	}
	if err := repository.Close(); err != nil {
		t.Fatal(err)
	}
	restarted, err := store.NewSQLite(dbFile)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	settings, err = restarted.ServerSettings(context.Background())
	if err != nil || settings.SMTPHost != "smtp.example.com" {
		t.Fatalf("persisted smtpHost = %q, err=%v", settings.SMTPHost, err)
	}
}

func TestSQLiteBackgroundJobsPersistAcrossRestart(t *testing.T) {
	repository, dbFile := openSQLite(t)
	library, err := repository.CreateLibrary(context.Background(), domain.Library{Name: "Trips"})
	if err != nil {
		t.Fatal(err)
	}
	started := time.Now().UTC()
	job := domain.BackgroundJob{
		ID: "job-1", Category: "scan", Type: "scan", LibraryID: library.ID, LibraryName: library.Name,
		Status: "running", Cancelable: true, CurrentPath: "/media/a", Processed: 7, Total: 20,
		StartedAt: started, Options: map[string]any{"recreateExisting": false},
	}
	if err := repository.SaveJob(context.Background(), job); err != nil {
		t.Fatal(err)
	}
	if err := repository.Close(); err != nil {
		t.Fatal(err)
	}
	restarted, err := store.NewSQLite(dbFile)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	jobs, err := restarted.UnfinishedJobs(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(jobs) != 1 || jobs[0].ID != "job-1" || jobs[0].Processed != 7 || jobs[0].Status != "running" {
		t.Fatalf("unexpected persisted jobs: %#v", jobs)
	}
	finished := started.Add(time.Minute)
	jobs[0].Status = "done"
	jobs[0].Cancelable = false
	jobs[0].FinishedAt = &finished
	if err := restarted.SaveJob(context.Background(), jobs[0]); err != nil {
		t.Fatal(err)
	}
	if err := restarted.DeleteFinishedJobsBefore(context.Background(), finished.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	jobs, err = restarted.Jobs(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(jobs) != 0 {
		t.Fatalf("finished job was not pruned: %#v", jobs)
	}
}

func TestSQLiteLibraryStatePersistsInternalPathsAcrossRestart(t *testing.T) {
	repository, dbFile := openSQLite(t)
	mediaRoot := t.TempDir()
	root := filepath.Join(mediaRoot, "photos")
	folderPath := filepath.Join(root, "Camera")
	mediaPath := filepath.Join(folderPath, "one.jpg")
	library := domain.Library{ID: domain.InvalidID, Name: "Photos", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: root}}}
	library, err := repository.CreateLibrary(context.Background(), library)
	if err != nil {
		t.Fatal(err)
	}
	folder, err := repository.UpsertFolder(context.Background(), domain.MediaFolder{ID: domain.InvalidID, ParentID: library.Roots[0].ID, Path: folderPath, RelativePath: "Camera"})
	if err != nil {
		t.Fatal(err)
	}
	media, err := repository.UpsertMedia(context.Background(), domain.Media{
		ID: domain.InvalidID, FolderID: folder.ID, Path: mediaPath, RelativePath: "Camera/one.jpg",
		Name: "one.jpg", Kind: domain.KindImage, MIMEType: "image/jpeg",
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := repository.Close(); err != nil {
		t.Fatal(err)
	}
	restarted, err := store.NewSQLite(dbFile)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	loadedFolder, err := restarted.Folder(context.Background(), folder.ID)
	if err != nil {
		t.Fatal(err)
	}
	loadedMedia, err := restarted.Media(context.Background(), media.ID)
	if err != nil {
		t.Fatal(err)
	}
	if loadedFolder.Path != folderPath || loadedMedia.Path != mediaPath {
		t.Fatalf("paths not persisted: folder=%q media=%q", loadedFolder.Path, loadedMedia.Path)
	}
	if loadedMedia.Kind != domain.KindImage || loadedMedia.MIMEType != "image/jpeg" {
		t.Fatalf("mime/kind not persisted: %#v", loadedMedia)
	}
}

func TestSQLiteMoveLibraryPathRewritesFolderAndMediaPrefixes(t *testing.T) {
	repository, _ := openSQLite(t)
	ctx := context.Background()
	oldRoot := filepath.Join(t.TempDir(), "old")
	newRoot := filepath.Join(t.TempDir(), "new")
	library, err := repository.CreateLibrary(ctx, domain.Library{ID: domain.InvalidID, Name: "Photos", Watch: true, Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: oldRoot}}})
	if err != nil {
		t.Fatal(err)
	}
	child, err := repository.UpsertFolder(ctx, domain.MediaFolder{ID: domain.InvalidID, ParentID: library.Roots[0].ID, Path: filepath.Join(oldRoot, "Camera")})
	if err != nil {
		t.Fatal(err)
	}
	media, err := repository.UpsertMedia(ctx, domain.Media{ID: domain.InvalidID, FolderID: child.ID, Path: filepath.Join(oldRoot, "Camera", "one.jpg"), Name: "one.jpg", Kind: domain.KindImage, MIMEType: "image/jpeg"})
	if err != nil {
		t.Fatal(err)
	}

	result, err := repository.MoveLibraryPath(ctx, library.ID, oldRoot, newRoot)
	if err != nil {
		t.Fatal(err)
	}
	if result.Folders != 2 || result.Media != 1 {
		t.Fatalf("move result = %#v, want 2 folders and 1 media", result)
	}
	loaded, err := repository.Library(ctx, library.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(loaded.Roots) != 1 || loaded.Roots[0].Path != newRoot {
		t.Fatalf("moved root = %#v", loaded.Roots)
	}
	// Relocating a root must not disturb the library-level watch flag.
	if !loaded.Watch {
		t.Fatal("watch flag lost while moving a root path")
	}
	loadedFolder, err := repository.Folder(ctx, child.ID)
	if err != nil {
		t.Fatal(err)
	}
	if loadedFolder.Path != filepath.Join(newRoot, "Camera") {
		t.Fatalf("moved folder path = %q", loadedFolder.Path)
	}
	loadedMedia, err := repository.MediaByPath(ctx, filepath.Join(newRoot, "Camera", "one.jpg"))
	if err != nil {
		t.Fatal(err)
	}
	if loadedMedia.ID != media.ID {
		t.Fatalf("moved media id = %d, want %d", loadedMedia.ID, media.ID)
	}
	if _, err := repository.MediaByPath(ctx, filepath.Join(oldRoot, "Camera", "one.jpg")); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("old media path still resolves: %v", err)
	}
	if _, err := repository.MoveLibraryPath(ctx, library.ID, oldRoot, newRoot); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("old root lookup error = %v, want ErrNotFound", err)
	}
}

func TestSQLiteImportedEmbySHA1PasswordAuthenticatesAndUpgradesToBcrypt(t *testing.T) {
	repository, dbFile := openSQLite(t)
	result, err := repository.ImportSnapshot(context.Background(), domain.ImportSnapshot{Users: []domain.User{{
		ID: 1, Login: "ice", Role: domain.RoleRegular,
		PasswordHash: "emby-sha1:5baa61e4c9b93f3f0682250b6cf8331b7ee68fd8",
	}}})
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Users) != 1 || result.Users[0].TemporaryPassword != "" {
		t.Fatalf("import should keep Emby password without temporary password: %#v", result.Users)
	}
	if _, err := repository.Authenticate(context.Background(), "ice", "password"); err != nil {
		t.Fatalf("Emby SHA1 login failed: %v", err)
	}
	if err := repository.Close(); err != nil {
		t.Fatal(err)
	}
	restarted, err := store.NewSQLite(dbFile)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	if _, err := restarted.Authenticate(context.Background(), "ice", "password"); err != nil {
		t.Fatalf("upgraded bcrypt login failed after restart: %v", err)
	}
}

func TestSQLiteCreateLibraryRegistersRootFolderFirst(t *testing.T) {
	repository, _ := openSQLite(t)
	rootPath := filepath.Join(t.TempDir(), "photos")
	library := domain.Library{
		ID: domain.InvalidID, Name: "Photos",
		Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: rootPath}},
	}
	var err error
	library, err = repository.CreateLibrary(context.Background(), library)
	if err != nil {
		t.Fatal(err)
	}
	stored, err := repository.Library(context.Background(), library.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(stored.Roots) != 1 || stored.Roots[0].ID == domain.InvalidID {
		t.Fatalf("root folder id was not assigned: %#v", stored.Roots)
	}
	folder, err := repository.Folder(context.Background(), stored.Roots[0].ID)
	if err != nil {
		t.Fatalf("root folder was not added to media_folders first: %v", err)
	}
	if folder.Path != rootPath {
		t.Fatalf("folder path = %q, want %q", folder.Path, rootPath)
	}
}

func TestSQLiteLibraryNamesAreUniqueCaseInsensitive(t *testing.T) {
	repository, _ := openSQLite(t)
	first, err := repository.CreateLibrary(context.Background(), domain.Library{Name: "Photos",
		Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: filepath.Join(t.TempDir(), "photos")}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repository.CreateLibrary(context.Background(), domain.Library{Name: " photos ",
		Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: filepath.Join(t.TempDir(), "other")}},
	}); err != store.ErrConflict {
		t.Fatalf("duplicate library name error = %v, want ErrConflict", err)
	}
	second, err := repository.CreateLibrary(context.Background(), domain.Library{Name: "Videos",
		Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: filepath.Join(t.TempDir(), "videos")}},
	})
	if err != nil {
		t.Fatal(err)
	}
	second.Name = "PHOTOS"
	if _, err := repository.UpdateLibrary(context.Background(), second); err != store.ErrConflict {
		t.Fatalf("duplicate rename error = %v, want ErrConflict", err)
	}
	first.Name = " photos "
	if _, err := repository.UpdateLibrary(context.Background(), first); err != nil {
		t.Fatalf("same library rename with different casing should be allowed: %v", err)
	}
}

func TestSQLiteRegularLibraryListingDoesNotEraseStoredRootPaths(t *testing.T) {
	repository, _ := openSQLite(t)
	rootPath := filepath.Join(t.TempDir(), "photos")
	library := domain.Library{
		ID: domain.InvalidID, Name: "Photos",
		Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: rootPath}},
	}
	var err error
	library, err = repository.CreateLibrary(context.Background(), library)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repository.ImportSnapshot(context.Background(), domain.ImportSnapshot{Users: []domain.User{{
		ID: 1, Login: "regular", Role: domain.RoleRegular,
	}}}); err != nil {
		t.Fatal(err)
	}
	if err := repository.SetAccess(context.Background(), library.ID, 1, true); err != nil {
		t.Fatal(err)
	}
	visible, err := repository.LibrariesForUser(context.Background(), 1, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(visible) != 1 || visible[0].Roots[0].Path != "" {
		t.Fatalf("regular response should hide root path: %#v", visible)
	}
	stored, err := repository.Library(context.Background(), library.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Roots[0].Path != rootPath {
		t.Fatalf("stored root path was erased by regular listing: %q, want %q", stored.Roots[0].Path, rootPath)
	}
}

func TestSQLiteLibraryStats(t *testing.T) {
	repository, _ := openSQLite(t)
	root := filepath.Join(t.TempDir(), "photos")
	library := domain.Library{ID: domain.InvalidID, Name: "Photos", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: root}}}
	var err error
	library, err = repository.CreateLibrary(context.Background(), library)
	if err != nil {
		t.Fatal(err)
	}
	folder, err := repository.UpsertFolder(context.Background(), domain.MediaFolder{ID: domain.InvalidID, ParentID: library.Roots[0].ID, Path: filepath.Join(root, "Camera"), RelativePath: "Camera"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repository.UpsertMedia(context.Background(), domain.Media{ID: domain.InvalidID, FolderID: folder.ID, Path: filepath.Join(root, "Camera", "one.jpg"), Name: "one.jpg", Kind: domain.KindImage, MIMEType: "image/jpeg"}); err != nil {
		t.Fatal(err)
	}
	if _, err := repository.UpsertMedia(context.Background(), domain.Media{ID: domain.InvalidID, FolderID: folder.ID, Path: filepath.Join(root, "Camera", "two.mp4"), Name: "two.mp4", Kind: domain.KindVideo, MIMEType: "video/mp4"}); err != nil {
		t.Fatal(err)
	}
	if _, err := repository.UpsertMedia(context.Background(), domain.Media{ID: domain.InvalidID, FolderID: folder.ID, Path: filepath.Join(root, "Camera", "readme.pdf"), Name: "readme.pdf", Kind: domain.KindDocument, MIMEType: "application/pdf"}); err != nil {
		t.Fatal(err)
	}
	stats, err := repository.LibraryStats(context.Background(), library.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stats.Images != 1 || stats.Videos != 1 || stats.Documents != 1 {
		t.Fatalf("unexpected stats: %#v", stats)
	}
}

func TestSQLiteLibraryWatchIsPerLibrary(t *testing.T) {
	repository, _ := openSQLite(t)
	base := t.TempDir()
	firstRoot := filepath.Join(base, "photos")
	secondRoot := filepath.Join(base, "videos")
	otherRoot := filepath.Join(base, "other")
	// One library flag covers every one of its roots.
	library := domain.Library{ID: domain.InvalidID, Name: "Watched", Watch: true, Roots: []domain.LibraryRoot{
		{ID: domain.InvalidID, Path: firstRoot},
		{ID: domain.InvalidID, Path: secondRoot},
	}}
	created, err := repository.CreateLibrary(context.Background(), library)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repository.CreateLibrary(context.Background(), domain.Library{ID: domain.InvalidID, Name: "Plain", Roots: []domain.LibraryRoot{
		{ID: domain.InvalidID, Path: otherRoot},
	}}); err != nil {
		t.Fatal(err)
	}
	stored, err := repository.Library(context.Background(), created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !stored.Watch {
		t.Fatal("library watch flag not persisted on create")
	}
	watched, err := repository.WatchedRoots(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(watched) != 2 {
		t.Fatalf("watched roots = %#v, want both roots of the watched library", watched)
	}
	for _, root := range watched {
		if root.LibraryID != created.ID {
			t.Fatalf("un-watched library %d leaked into the watched set", root.LibraryID)
		}
	}
	listed, err := repository.LibrariesForUser(context.Background(), 0, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(listed) != 2 {
		t.Fatalf("listed %d libraries, want 2", len(listed))
	}
	for _, item := range listed {
		// Only the opted-in library reports watching; the flag is per library.
		if item.Watch != (item.ID == created.ID) {
			t.Fatalf("library %d watch = %v, want %v", item.ID, item.Watch, item.ID == created.ID)
		}
	}
	// Turning the library flag off must remove all of its roots.
	stored.Watch = false
	if _, err := repository.UpdateLibrary(context.Background(), stored); err != nil {
		t.Fatal(err)
	}
	watched, err = repository.WatchedRoots(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(watched) != 0 {
		t.Fatalf("watch flag not cleared: %#v", watched)
	}
}

func TestSQLiteDeleteLibraryRemovesOnlyUnsharedMedia(t *testing.T) {
	repository, _ := openSQLite(t)
	root := t.TempDir()
	shared := filepath.Join(root, "shared")
	private := filepath.Join(root, "private")
	first := domain.Library{ID: domain.InvalidID, Name: "First", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: shared}, {ID: domain.InvalidID, Path: private}}}
	second := domain.Library{ID: domain.InvalidID, Name: "Second", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: shared}}}
	var err error
	first, err = repository.CreateLibrary(context.Background(), first)
	if err != nil {
		t.Fatal(err)
	}
	second, err = repository.CreateLibrary(context.Background(), second)
	if err != nil {
		t.Fatal(err)
	}
	first, _ = repository.Library(context.Background(), first.ID)
	second, _ = repository.Library(context.Background(), second.ID)
	var sharedRootID, privateRootID int
	for _, root := range first.Roots {
		if root.Path == shared {
			sharedRootID = root.ID
		}
		if root.Path == private {
			privateRootID = root.ID
		}
	}
	if sharedRootID == 0 || privateRootID == 0 {
		t.Fatalf("could not locate roots: %#v", first.Roots)
	}
	if sharedRootID != second.Roots[0].ID {
		t.Fatalf("shared root must have same folder id: %d != %d", sharedRootID, second.Roots[0].ID)
	}
	sharedMedia, err := repository.UpsertMedia(context.Background(), domain.Media{ID: domain.InvalidID, FolderID: sharedRootID, Path: filepath.Join(shared, "shared.jpg"), Name: "shared.jpg", Kind: domain.KindImage, MIMEType: "image/jpeg"})
	if err != nil {
		t.Fatal(err)
	}
	privateMedia, err := repository.UpsertMedia(context.Background(), domain.Media{ID: domain.InvalidID, FolderID: privateRootID, Path: filepath.Join(private, "private.jpg"), Name: "private.jpg", Kind: domain.KindImage, MIMEType: "image/jpeg"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repository.DeleteLibrary(context.Background(), first.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := repository.Media(context.Background(), sharedMedia.ID); err != nil {
		t.Fatalf("shared media should remain because another library owns its root: %v", err)
	}
	if _, err := repository.Media(context.Background(), privateMedia.ID); err == nil {
		t.Fatal("private media should be deleted with its only library")
	}
}

func TestSQLiteFavoriteViews(t *testing.T) {
	repository, _ := openSQLite(t)
	root := filepath.Join(t.TempDir(), "photos")
	library := domain.Library{ID: domain.InvalidID, Name: "Photos", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: root}}}
	var err error
	library, err = repository.CreateLibrary(context.Background(), library)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repository.ImportSnapshot(context.Background(), domain.ImportSnapshot{Users: []domain.User{{
		ID: 1, Login: "regular", Role: domain.RoleRegular,
	}}}); err != nil {
		t.Fatal(err)
	}
	if err := repository.SetAccess(context.Background(), library.ID, 1, true); err != nil {
		t.Fatal(err)
	}
	media, err := repository.UpsertMedia(context.Background(), domain.Media{ID: domain.InvalidID, FolderID: library.Roots[0].ID, Path: filepath.Join(root, "one.jpg"), Name: "one.jpg", Kind: domain.KindImage, MIMEType: "image/jpeg"})
	if err != nil {
		t.Fatal(err)
	}
	view, err := repository.CreateFavoriteView(context.Background(), 1, "My Favorites")
	if err != nil {
		t.Fatal(err)
	}
	favorite, err := repository.SetFavorite(context.Background(), 1, view.ID, media.ID, true)
	if err != nil {
		t.Fatal(err)
	}
	if !favorite.Favorite {
		t.Fatalf("media not marked favorite: %#v", favorite)
	}
	isFavorite, err := repository.IsFavorite(context.Background(), 1, media.ID)
	if err != nil || !isFavorite {
		t.Fatalf("IsFavorite = %v, err=%v", isFavorite, err)
	}
	views, err := repository.FavoriteViews(context.Background(), 1)
	if err != nil {
		t.Fatal(err)
	}
	if len(views) != 1 || views[0].Name != "My Favorites" || views[0].Count != 1 {
		t.Fatalf("unexpected views: %#v", views)
	}
	list, err := repository.FavoriteMedia(context.Background(), 1, view.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || list[0].ID != media.ID {
		t.Fatalf("favorite media list = %#v", list)
	}
	if _, err := repository.SetFavorite(context.Background(), 1, view.ID, media.ID, false); err != nil {
		t.Fatal(err)
	}
	isFavorite, err = repository.IsFavorite(context.Background(), 1, media.ID)
	if err != nil || isFavorite {
		t.Fatalf("media should no longer be favorite: %v, err=%v", isFavorite, err)
	}
}

func TestSQLiteMediaForLibraryFavoriteFlags(t *testing.T) {
	repository, _ := openSQLite(t)
	root := filepath.Join(t.TempDir(), "photos")
	library := domain.Library{ID: domain.InvalidID, Name: "Family", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: root}}}
	library, err := repository.CreateLibrary(context.Background(), library)
	if err != nil {
		t.Fatal(err)
	}
	mediaIDs := []int{}
	for _, name := range []string{"one.jpg", "two.jpg", "three.jpg"} {
		media, err := repository.UpsertMedia(context.Background(), domain.Media{ID: domain.InvalidID, FolderID: library.Roots[0].ID, Path: filepath.Join(root, name), Name: name, Kind: domain.KindImage, MIMEType: "image/jpeg"})
		if err != nil {
			t.Fatal(err)
		}
		mediaIDs = append(mediaIDs, media.ID)
	}
	if _, err := repository.ImportSnapshot(context.Background(), domain.ImportSnapshot{Users: []domain.User{{
		ID: 1, Login: "regular", Role: domain.RoleRegular,
	}}}); err != nil {
		t.Fatal(err)
	}
	if err := repository.SetAccess(context.Background(), library.ID, 1, true); err != nil {
		t.Fatal(err)
	}
	view, err := repository.CreateFavoriteView(context.Background(), 1, "My Favorites")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repository.SetFavorite(context.Background(), 1, view.ID, mediaIDs[0], true); err != nil {
		t.Fatal(err)
	}
	if _, err := repository.SetFavorite(context.Background(), 1, view.ID, mediaIDs[2], true); err != nil {
		t.Fatal(err)
	}
	items, err := repository.MediaForLibrary(context.Background(), 1, library.ID)
	if err != nil {
		t.Fatal(err)
	}
	favorites := map[int]bool{}
	for _, item := range items {
		if item.Favorite {
			favorites[item.ID] = true
		}
	}
	if len(favorites) != 2 || !favorites[mediaIDs[0]] || favorites[mediaIDs[1]] || !favorites[mediaIDs[2]] {
		t.Fatalf("favorite flags from MediaForLibrary = %#v", favorites)
	}
	membership, err := repository.FavoriteViewsForMedia(context.Background(), 1, mediaIDs[0])
	if err != nil {
		t.Fatal(err)
	}
	if len(membership) != 1 || !membership[0].Contains || membership[0].ID != view.ID || membership[0].Count != 2 {
		t.Fatalf("favorite view membership for favorite media = %#v", membership)
	}
	membership, err = repository.FavoriteViewsForMedia(context.Background(), 1, mediaIDs[1])
	if err != nil {
		t.Fatal(err)
	}
	if len(membership) != 1 || membership[0].Contains {
		t.Fatalf("favorite view membership for non-favorite media = %#v", membership)
	}
}

func TestSQLiteMediaForSubtreeScansFullRowsAndStaysWithinSubtree(t *testing.T) {
	repository, _ := openSQLite(t)
	verifyMediaForSubtree(t, repository)
}

func TestSQLiteMediaBatch(t *testing.T) {
	repository, _ := openSQLite(t)
	root := filepath.Join(t.TempDir(), "photos")
	library := domain.Library{ID: domain.InvalidID, Name: "Photos", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: root}}}
	var err error
	library, err = repository.CreateLibrary(context.Background(), library)
	if err != nil {
		t.Fatal(err)
	}
	subfolder, err := repository.UpsertFolder(context.Background(), domain.MediaFolder{
		ID: domain.InvalidID, ParentID: library.Roots[0].ID, Path: filepath.Join(root, "Camera"), RelativePath: "Camera",
	})
	if err != nil {
		t.Fatal(err)
	}
	first, err := repository.UpsertMedia(context.Background(), domain.Media{
		ID: domain.InvalidID, FolderID: subfolder.ID, Path: filepath.Join(root, "Camera", "one.jpg"), Name: "one.jpg", Kind: domain.KindImage, MIMEType: "image/jpeg",
	})
	if err != nil {
		t.Fatal(err)
	}
	second, err := repository.UpsertMedia(context.Background(), domain.Media{
		ID: domain.InvalidID, FolderID: subfolder.ID, Path: filepath.Join(root, "Camera", "two.jpg"), Name: "two.jpg", Kind: domain.KindImage, MIMEType: "image/jpeg",
	})
	if err != nil {
		t.Fatal(err)
	}
	batch, err := repository.MediaBatch(context.Background(), []int{first.ID, second.ID, first.ID, 999999})
	if err != nil {
		t.Fatal(err)
	}
	if len(batch) != 2 {
		t.Fatalf("MediaBatch = %d items, want 2 (missing and duplicate ids skipped)", len(batch))
	}
	byID := map[int]domain.Media{}
	for _, item := range batch {
		byID[item.ID] = item
	}
	if byID[first.ID].Name != "one.jpg" || byID[second.ID].RelativePath != "Camera/two.jpg" {
		t.Fatalf("MediaBatch contents = %#v", batch)
	}
	if empty, err := repository.MediaBatch(context.Background(), nil); err != nil || len(empty) != 0 {
		t.Fatalf("MediaBatch(nil) = %#v, err=%v", empty, err)
	}
}

func TestSQLiteFolderChain(t *testing.T) {
	repository, _ := openSQLite(t)
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "photos")
	library := domain.Library{ID: domain.InvalidID, Name: "Photos", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: root}}}
	library, err := repository.CreateLibrary(ctx, library)
	if err != nil {
		t.Fatal(err)
	}
	rootFolder := library.Roots[0]
	camera, err := repository.UpsertFolder(ctx, domain.MediaFolder{
		ID: domain.InvalidID, ParentID: rootFolder.ID, Path: filepath.Join(root, "Camera"), RelativePath: "Camera",
	})
	if err != nil {
		t.Fatal(err)
	}
	day1, err := repository.UpsertFolder(ctx, domain.MediaFolder{
		ID: domain.InvalidID, ParentID: camera.ID, Path: filepath.Join(root, "Camera", "Day1"), RelativePath: "Camera/Day1",
	})
	if err != nil {
		t.Fatal(err)
	}
	chain, err := repository.FolderChain(ctx, library.ID, day1.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(chain) != 3 {
		t.Fatalf("FolderChain = %d items, want 3", len(chain))
	}
	if chain[0].ID != rootFolder.ID || chain[1].ID != camera.ID || chain[2].ID != day1.ID {
		t.Fatalf("FolderChain order = [%d %d %d], want [%d %d %d]", chain[0].ID, chain[1].ID, chain[2].ID, rootFolder.ID, camera.ID, day1.ID)
	}
	if chain[0].ParentID != domain.InvalidID || chain[2].ParentID != camera.ID {
		t.Fatalf("FolderChain parent ids = [%d %d %d], want [-1 %d %d]", chain[0].ParentID, chain[1].ParentID, chain[2].ParentID, rootFolder.ID, camera.ID)
	}
	if chain[0].RelativePath != "" || chain[1].RelativePath != "Camera" || chain[2].RelativePath != "Camera/Day1" {
		t.Fatalf("FolderChain relative paths = [%q %q %q], want [\"\" Camera Camera/Day1]", chain[0].RelativePath, chain[1].RelativePath, chain[2].RelativePath)
	}
	if chain[2].Name != "Day1" {
		t.Fatalf("FolderChain leaf name = %q, want Day1", chain[2].Name)
	}

	rootChain, err := repository.FolderChain(ctx, library.ID, rootFolder.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(rootChain) != 1 || rootChain[0].ID != rootFolder.ID {
		t.Fatalf("FolderChain for root = %+v, want just the root", rootChain)
	}

	other := domain.Library{ID: domain.InvalidID, Name: "Other", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: filepath.Join(t.TempDir(), "other")}}}
	other, err = repository.CreateLibrary(ctx, other)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repository.FolderChain(ctx, other.ID, day1.ID); err != store.ErrNotFound {
		t.Fatalf("FolderChain across libraries err = %v, want ErrNotFound", err)
	}
	if _, err := repository.FolderChain(ctx, library.ID, 999999); err != store.ErrNotFound {
		t.Fatalf("FolderChain unknown folder err = %v, want ErrNotFound", err)
	}
}

func TestSQLiteCreateLibraryRejectsNestedRoots(t *testing.T) {
	repository, _ := openSQLite(t)
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "photos")
	nested := domain.Library{ID: domain.InvalidID, Name: "Photos", Roots: []domain.LibraryRoot{
		{ID: domain.InvalidID, Path: root},
		{ID: domain.InvalidID, Path: filepath.Join(root, "trips")},
	}}
	if _, err := repository.CreateLibrary(ctx, nested); !errors.Is(err, store.ErrNestedRoot) {
		t.Fatalf("CreateLibrary nested roots err = %v, want ErrNestedRoot", err)
	}

	library := domain.Library{ID: domain.InvalidID, Name: "Photos", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: root}}}
	library, err := repository.CreateLibrary(ctx, library)
	if err != nil {
		t.Fatal(err)
	}
	library.Roots = append(library.Roots, domain.LibraryRoot{ID: domain.InvalidID, Path: filepath.Join(root, "trips")})
	if _, err := repository.UpdateLibrary(ctx, library); !errors.Is(err, store.ErrNestedRoot) {
		t.Fatalf("UpdateLibrary nested roots err = %v, want ErrNestedRoot", err)
	}
	loaded, err := repository.Library(ctx, library.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(loaded.Roots) != 1 || loaded.Roots[0].Path != root {
		t.Fatalf("Library after rejected update = %#v, want single root %q", loaded.Roots, root)
	}
}

func TestSQLiteFolderChainNestedAcrossLibraries(t *testing.T) {
	repository, _ := openSQLite(t)
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "photos")
	wide := domain.Library{ID: domain.InvalidID, Name: "Wide", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: root}}}
	wide, err := repository.CreateLibrary(ctx, wide)
	if err != nil {
		t.Fatal(err)
	}
	narrow := domain.Library{ID: domain.InvalidID, Name: "Narrow", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: filepath.Join(root, "trips")}}}
	narrow, err = repository.CreateLibrary(ctx, narrow)
	if err != nil {
		t.Fatal(err)
	}
	trips, err := repository.UpsertFolder(ctx, domain.MediaFolder{
		ID: domain.InvalidID, ParentID: wide.Roots[0].ID, Path: filepath.Join(root, "trips"), RelativePath: "trips",
	})
	if err != nil {
		t.Fatal(err)
	}
	day1, err := repository.UpsertFolder(ctx, domain.MediaFolder{
		ID: domain.InvalidID, ParentID: trips.ID, Path: filepath.Join(root, "trips", "2024"), RelativePath: "trips/2024",
	})
	if err != nil {
		t.Fatal(err)
	}

	wideChain, err := repository.FolderChain(ctx, wide.ID, day1.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(wideChain) != 3 || wideChain[0].ID != wide.Roots[0].ID || wideChain[1].ID != trips.ID || wideChain[2].ID != day1.ID {
		t.Fatalf("wide chain = %#v, want [%d trips %d]", wideChain, wide.Roots[0].ID, day1.ID)
	}
	if wideChain[1].RelativePath != "trips" || wideChain[2].RelativePath != "trips/2024" {
		t.Fatalf("wide chain relative paths = [%q %q %q]", wideChain[0].RelativePath, wideChain[1].RelativePath, wideChain[2].RelativePath)
	}

	// Cross-library nesting is not rejected at create time: the inner library's
	// root is nested beneath the outer one, and the chain is cut at the nearest
	// ancestor that is a root of the requested library.
	narrowChain, err := repository.FolderChain(ctx, narrow.ID, day1.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(narrowChain) != 2 || narrowChain[0].ID != trips.ID || narrowChain[1].ID != day1.ID {
		t.Fatalf("narrow chain = %#v, want [trips %d]", narrowChain, day1.ID)
	}
	if narrowChain[0].RelativePath != "" || narrowChain[1].RelativePath != "2024" {
		t.Fatalf("narrow chain relative paths = [%q %q], want [\"\" 2024]", narrowChain[0].RelativePath, narrowChain[1].RelativePath)
	}
	if narrowRootChain, err := repository.FolderChain(ctx, narrow.ID, trips.ID); err != nil || len(narrowRootChain) != 1 || narrowRootChain[0].ID != trips.ID {
		t.Fatalf("narrow root chain = %#v err=%v, want just trips", narrowRootChain, err)
	}
	if _, err := repository.FolderChain(ctx, narrow.ID, wide.Roots[0].ID); err != store.ErrNotFound {
		t.Fatalf("narrow foreign folder err = %v, want ErrNotFound", err)
	}
}

func TestSQLiteThumbnailUpsertAndRead(t *testing.T) {
	repository, _ := openSQLite(t)
	root := filepath.Join(t.TempDir(), "photos")
	library := domain.Library{ID: domain.InvalidID, Name: "Photos", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: root}}}
	var err error
	library, err = repository.CreateLibrary(context.Background(), library)
	if err != nil {
		t.Fatal(err)
	}
	media, err := repository.UpsertMedia(context.Background(), domain.Media{ID: domain.InvalidID, FolderID: library.Roots[0].ID, Path: filepath.Join(root, "clip.mp4"), Name: "clip.mp4", Kind: domain.KindVideo, MIMEType: "video/mp4"})
	if err != nil {
		t.Fatal(err)
	}
	if err := repository.UpsertThumbnail(context.Background(), domain.Thumbnail{MediaID: media.ID, Index: 3, MIMEType: "image/jpeg"}); err != nil {
		t.Fatal(err)
	}
	thumbnail, err := repository.Thumbnail(context.Background(), media.ID, 3)
	if err != nil {
		t.Fatal(err)
	}
	if thumbnail.MediaID != media.ID || thumbnail.Index != 3 || thumbnail.MIMEType != "image/jpeg" {
		t.Fatalf("unexpected thumbnail: %#v", thumbnail)
	}
	if err := repository.UpsertThumbnail(context.Background(), domain.Thumbnail{MediaID: media.ID, Index: 3, MIMEType: "image/png"}); err != nil {
		t.Fatal(err)
	}
	thumbnail, err = repository.Thumbnail(context.Background(), media.ID, 3)
	if err != nil {
		t.Fatal(err)
	}
	if thumbnail.MIMEType != "image/png" {
		t.Fatalf("thumbnail mime not updated: %#v", thumbnail)
	}
}

func TestSQLiteAccessControlForRegularUser(t *testing.T) {
	repository, _ := openSQLite(t)
	root := filepath.Join(t.TempDir(), "photos")
	library := domain.Library{ID: domain.InvalidID, Name: "Photos", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: root}}}
	var err error
	library, err = repository.CreateLibrary(context.Background(), library)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repository.ImportSnapshot(context.Background(), domain.ImportSnapshot{Users: []domain.User{{
		ID: 1, Login: "regular", Role: domain.RoleRegular,
	}}}); err != nil {
		t.Fatal(err)
	}
	media, err := repository.UpsertMedia(context.Background(), domain.Media{ID: domain.InvalidID, FolderID: library.Roots[0].ID, Path: filepath.Join(root, "one.jpg"), Name: "one.jpg", Kind: domain.KindImage, MIMEType: "image/jpeg"})
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := repository.CanRead(context.Background(), 1, library.ID, false); err != nil || ok {
		t.Fatalf("read should be denied before access: ok=%v err=%v", ok, err)
	}
	if err := repository.SetAccess(context.Background(), library.ID, 1, true); err != nil {
		t.Fatal(err)
	}
	if ok, err := repository.CanRead(context.Background(), 1, library.ID, false); err != nil || !ok {
		t.Fatalf("read should be allowed after access: ok=%v err=%v", ok, err)
	}
	if ok, err := repository.CanReadMedia(context.Background(), 1, media.ID, false); err != nil || !ok {
		t.Fatalf("media read should be allowed after access: ok=%v err=%v", ok, err)
	}
}

func TestSQLitePruneFolderLeavesSkippedSubtreeUntouched(t *testing.T) {
	repository, _ := openSQLite(t)
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "photos")
	library, err := repository.CreateLibrary(ctx, domain.Library{ID: domain.InvalidID, Name: "Photos", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: root}}})
	if err != nil {
		t.Fatal(err)
	}
	rootID := library.Roots[0].ID
	addFolder := func(parentID int, relative string) domain.MediaFolder {
		t.Helper()
		folder, err := repository.UpsertFolder(ctx, domain.MediaFolder{ID: domain.InvalidID, ParentID: parentID, Path: filepath.Join(root, relative), RelativePath: relative})
		if err != nil {
			t.Fatal(err)
		}
		return folder
	}
	addMedia := func(folder domain.MediaFolder) domain.Media {
		t.Helper()
		media, err := repository.UpsertMedia(ctx, domain.Media{ID: domain.InvalidID, FolderID: folder.ID, Path: filepath.Join(folder.Path, "one.jpg"), Name: "one.jpg", Kind: domain.KindImage, MIMEType: "image/jpeg"})
		if err != nil {
			t.Fatal(err)
		}
		return media
	}
	locked := addFolder(rootID, "Locked")
	inner := addFolder(locked.ID, "Locked/Inner")
	gone := addFolder(rootID, "Gone")
	lockedMedia, innerMedia, goneMedia := addMedia(locked), addMedia(inner), addMedia(gone)
	if _, err := repository.PruneFolder(ctx, rootID, map[int]bool{rootID: true, locked.ID: true}, nil, map[int]bool{locked.ID: true}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []int{lockedMedia.ID, innerMedia.ID} {
		if _, err := repository.Media(ctx, id); err != nil {
			t.Fatalf("media %d beneath the skipped folder was pruned: %v", id, err)
		}
	}
	if _, err := repository.Folder(ctx, inner.ID); err != nil {
		t.Fatalf("folder beneath the skipped folder was pruned: %v", err)
	}
	if _, err := repository.Media(ctx, goneMedia.ID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("vanished media outside the skipped folder was kept: %v", err)
	}
	if _, err := repository.Folder(ctx, gone.ID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("vanished folder outside the skipped folder was kept: %v", err)
	}
	// Covers and relative paths come from single queries over the remaining rows.
	covers, err := repository.FolderCoverMedia(ctx, rootID, 3)
	if err != nil {
		t.Fatal(err)
	}
	if len(covers) != 2 || covers[0].RelativePath != "Locked/Inner/one.jpg" || covers[1].RelativePath != "Locked/one.jpg" {
		t.Fatalf("cover media = %#v", covers)
	}
}

func TestSQLitePruneFolderKeepsRoot(t *testing.T) {
	repository, _ := openSQLite(t)
	root := filepath.Join(t.TempDir(), "photos")
	library := domain.Library{ID: domain.InvalidID, Name: "Photos", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: root}}}
	var err error
	library, err = repository.CreateLibrary(context.Background(), library)
	if err != nil {
		t.Fatal(err)
	}
	folder, err := repository.UpsertFolder(context.Background(), domain.MediaFolder{ID: domain.InvalidID, ParentID: library.Roots[0].ID, Path: filepath.Join(root, "Camera"), RelativePath: "Camera"})
	if err != nil {
		t.Fatal(err)
	}
	media, err := repository.UpsertMedia(context.Background(), domain.Media{ID: domain.InvalidID, FolderID: folder.ID, Path: filepath.Join(root, "Camera", "one.jpg"), Name: "one.jpg", Kind: domain.KindImage, MIMEType: "image/jpeg"})
	if err != nil {
		t.Fatal(err)
	}
	kept, err := repository.UpsertMedia(context.Background(), domain.Media{ID: domain.InvalidID, FolderID: folder.ID, Path: filepath.Join(root, "Camera", "keep.jpg"), Name: "keep.jpg", Kind: domain.KindImage, MIMEType: "image/jpeg"})
	if err != nil {
		t.Fatal(err)
	}
	gone, err := repository.UpsertFolder(context.Background(), domain.MediaFolder{ID: domain.InvalidID, ParentID: library.Roots[0].ID, Path: filepath.Join(root, "Gone"), RelativePath: "Gone"})
	if err != nil {
		t.Fatal(err)
	}
	for _, thumbnail := range []domain.Thumbnail{{MediaID: media.ID, Index: 0}, {MediaID: media.ID, Index: 1}, {MediaID: kept.ID, Index: 0}} {
		thumbnail.MIMEType = "image/jpeg"
		if err := repository.UpsertThumbnail(context.Background(), thumbnail); err != nil {
			t.Fatal(err)
		}
	}
	for _, id := range []int{folder.ID, gone.ID} {
		if err := repository.UpsertFolderThumbnail(context.Background(), domain.FolderThumbnail{FolderID: id, MIMEType: "image/jpeg"}); err != nil {
			t.Fatal(err)
		}
	}
	removed, err := repository.PruneFolder(context.Background(), library.Roots[0].ID,
		map[int]bool{folder.ID: true}, map[int]bool{kept.ID: true}, nil)
	if err != nil {
		t.Fatal(err)
	}
	// Exactly the thumbnails of what was pruned are reported, for file cleanup.
	thumbnails := map[domain.ThumbnailRef]bool{}
	for _, ref := range removed.Media {
		thumbnails[ref] = true
	}
	if len(removed.Media) != 2 || !thumbnails[domain.ThumbnailRef{MediaID: media.ID, Index: 0}] || !thumbnails[domain.ThumbnailRef{MediaID: media.ID, Index: 1}] {
		t.Fatalf("removed media thumbnails = %#v", removed.Media)
	}
	if len(removed.Folders) != 1 || removed.Folders[0] != gone.ID {
		t.Fatalf("removed folder covers = %#v, want only folder %d", removed.Folders, gone.ID)
	}
	if _, err := repository.Thumbnail(context.Background(), kept.ID, 0); err != nil {
		t.Fatalf("thumbnail of kept media should survive: %v", err)
	}
	if _, err := repository.FolderThumbnailFile(context.Background(), folder.ID); err != nil {
		t.Fatalf("cover of kept folder should survive: %v", err)
	}
	if _, err := repository.Media(context.Background(), media.ID); err == nil {
		t.Fatal("unkept media should be pruned")
	}
	if _, err := repository.Media(context.Background(), kept.ID); err != nil {
		t.Fatalf("kept media should survive: %v", err)
	}
	if _, err := repository.Folder(context.Background(), library.Roots[0].ID); err != nil {
		t.Fatalf("root folder should survive prune: %v", err)
	}
}

func TestSQLiteScheduledTasksLifecycle(t *testing.T) {
	repository, _ := openSQLite(t)
	ctx := context.Background()
	library, err := repository.CreateLibrary(ctx, domain.Library{Name: "Family"})
	if err != nil {
		t.Fatal(err)
	}
	past := time.Now().UTC().Add(-time.Hour)
	future := time.Now().UTC().Add(24 * time.Hour)
	created, err := repository.CreateScheduledTask(ctx, domain.ScheduledTask{
		Name: "Nightly scan", TaskType: "scan", LibraryID: library.ID,
		Cron: "0 3 * * *", Enabled: true, NextRunAt: past,
	})
	if err != nil {
		t.Fatal(err)
	}
	if created.ID == 0 {
		t.Fatal("created task should have an id")
	}
	stored, err := repository.ScheduledTask(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Name != "Nightly scan" || stored.TaskType != "scan" || !stored.Enabled {
		t.Fatalf("unexpected stored task: %#v", stored)
	}
	due, err := repository.DueScheduledTasks(ctx, time.Now().UTC())
	if err != nil {
		t.Fatal(err)
	}
	if len(due) != 1 || due[0].ID != created.ID {
		t.Fatalf("expected one due task: %#v", due)
	}
	if err := repository.MarkScheduledTaskRun(ctx, created.ID, past, future); err != nil {
		t.Fatal(err)
	}
	stored, _ = repository.ScheduledTask(ctx, created.ID)
	if stored.LastRunAt == nil || !stored.LastRunAt.UTC().Equal(past.UTC()) {
		t.Fatalf("last run not recorded: %#v", stored.LastRunAt)
	}
	if !stored.NextRunAt.UTC().Equal(future.UTC()) {
		t.Fatalf("next run not updated: %v", stored.NextRunAt)
	}
	if err := repository.DisableScheduledTask(ctx, created.ID); err != nil {
		t.Fatal(err)
	}
	due, err = repository.DueScheduledTasks(ctx, time.Now().UTC())
	if err != nil {
		t.Fatal(err)
	}
	if len(due) != 0 {
		t.Fatalf("disabled task should not be due: %#v", due)
	}
	if err := repository.DeleteScheduledTask(ctx, created.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := repository.ScheduledTask(ctx, created.ID); err != store.ErrNotFound {
		t.Fatalf("deleted task should be not found: %v", err)
	}
}

func TestSQLiteScheduledTasksRemovedWithLibrary(t *testing.T) {
	repository, _ := openSQLite(t)
	ctx := context.Background()
	library, err := repository.CreateLibrary(ctx, domain.Library{Name: "Family"})
	if err != nil {
		t.Fatal(err)
	}
	libraryTask, err := repository.CreateScheduledTask(ctx, domain.ScheduledTask{
		Name: "Scan", TaskType: "scan", LibraryID: library.ID, Cron: "0 3 * * *",
		Enabled: true, NextRunAt: time.Now().UTC().Add(time.Hour),
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repository.CreateScheduledTask(ctx, domain.ScheduledTask{
		Name: "Vacuum", TaskType: "vacuum", LibraryID: 0, Cron: "0 4 * * *",
		Enabled: true, NextRunAt: time.Now().UTC().Add(time.Hour),
	}); err != nil {
		t.Fatal(err)
	}
	if err := repository.DeleteScheduledTasksForLibrary(ctx, library.ID); err != nil {
		t.Fatal(err)
	}
	tasks, err := repository.ScheduledTasks(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(tasks) != 1 || tasks[0].ID == libraryTask.ID {
		t.Fatalf("library tasks should be removed, remaining: %#v", tasks)
	}
}

func TestSQLiteVacuumJobCategoryPersists(t *testing.T) {
	repository, _ := openSQLite(t)
	job := domain.BackgroundJob{
		ID: "vacuum-1", Category: "vacuum", Type: "vacuum", LibraryName: "Database maintenance",
		Status: "done", StartedAt: time.Now().UTC(),
	}
	if err := repository.SaveJob(context.Background(), job); err != nil {
		t.Fatalf("vacuum job category must be allowed by the schema: %v", err)
	}
	jobs, err := repository.Jobs(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(jobs) != 1 || jobs[0].Category != "vacuum" {
		t.Fatalf("vacuum job not persisted: %#v", jobs)
	}
}

func TestSQLiteTHMExtensionMapsToImageJPEG(t *testing.T) {
	repository, _ := openSQLite(t)
	mimeType, err := repository.MIMETypeForExtension(context.Background(), ".thm")
	if err != nil {
		t.Fatal(err)
	}
	if mimeType != "image/jpeg" {
		t.Fatalf("THM mime = %q, want image/jpeg", mimeType)
	}
}

func TestSQLite3GPPExtensionMapsToVideo3GPP(t *testing.T) {
	repository, _ := openSQLite(t)
	mimeType, err := repository.MIMETypeForExtension(context.Background(), ".3gp")
	if err != nil {
		t.Fatal(err)
	}
	if mimeType != "video/3gpp" {
		t.Fatalf("3GP mime = %q, want video/3gpp", mimeType)
	}
}

// TestSQLiteSeparateHandlesOnSameFile verifies the dual-connection layout the
// server uses: one interactive handle and one dedicated job handle opened on
// the same file can operate concurrently, and a write committed by one handle
// is immediately visible from the other. This guards against regressions that
// would let a background job wedge the single connection a UI is reading.
func TestSQLiteSeparateHandlesOnSameFile(t *testing.T) {
	dbFile := filepath.Join(t.TempDir(), "media-library.db")
	repository, err := store.NewSQLite(dbFile)
	if err != nil {
		t.Fatal(err)
	}
	defer repository.Close()
	jobStore, err := store.NewSQLite(dbFile)
	if err != nil {
		t.Fatal(err)
	}
	defer jobStore.Close()

	ctx := context.Background()
	if _, err := repository.CreateInitialAdmin(ctx, domain.User{
		ID: domain.InvalidID, Login: "owner",
	}, "a-secure-password"); err != nil {
		t.Fatal(err)
	}

	// Writes through the job handle are visible to the interactive handle...
	if err := jobStore.SaveUserSettings(ctx, 1, domain.UserSettings{Theme: "dark", StreamChunkSize: 40}); err != nil {
		t.Fatal(err)
	}
	readBack, err := repository.UserSettings(ctx, 1)
	if err != nil {
		t.Fatal(err)
	}
	if readBack.StreamChunkSize != 40 {
		t.Fatalf("interactive handle did not see job-handle write: %+v", readBack)
	}

	// ...and both handles stay usable under concurrent reads/writes.
	done := make(chan error, 2)
	go func() {
		var err error
		for i := 0; i < 20 && err == nil; i++ {
			_, err = jobStore.ServerSettings(ctx)
		}
		done <- err
	}()
	go func() {
		var err error
		for i := 0; i < 20 && err == nil; i++ {
			if _, err = repository.ServerSettings(ctx); err == nil {
				_, err = repository.Authenticate(ctx, "owner", "a-secure-password")
			}
		}
		done <- err
	}()
	for i := 0; i < 2; i++ {
		if err := <-done; err != nil {
			t.Fatalf("concurrent handle access failed: %v", err)
		}
	}
}

func TestSQLiteFolderScopedMapEnrichesTrajectoryFromOwnFolder(t *testing.T) {
	repository, _ := openSQLite(t)
	ctx := context.Background()
	root := t.TempDir()
	library, err := repository.CreateLibrary(ctx, domain.Library{ID: domain.InvalidID, Name: "Trails", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: root}}})
	if err != nil {
		t.Fatal(err)
	}
	sub, err := repository.UpsertFolder(ctx, domain.MediaFolder{ID: domain.InvalidID, ParentID: library.Roots[0].ID, Path: filepath.Join(root, "day1"), RelativePath: "day1"})
	if err != nil {
		t.Fatal(err)
	}
	media, err := repository.UpsertMedia(ctx, domain.Media{ID: domain.InvalidID, FolderID: sub.ID, Path: filepath.Join(root, "day1", "a.jpg"), Name: "a.jpg", Kind: domain.KindImage, MIMEType: "image/jpeg", Size: 10, Metadata: map[string]any{}})
	if err != nil {
		t.Fatal(err)
	}
	gps := "50.45,30.52"
	if _, err := repository.UpdateMediaDetails(ctx, media.ID, domain.MediaDetailsPatch{GPS: &gps}); err != nil {
		t.Fatal(err)
	}
	// The media card attaches trajectory markers to the (media, folder) pair —
	// here the subfolder. When the map is scoped to that same folder the marker
	// surfaces; when it is scoped to the ancestor root it must not, because the
	// marker belongs to the child folder's trajectory.
	if err := repository.SetTrajectoryStart(ctx, sub.ID, media.ID, true); err != nil {
		t.Fatal(err)
	}
	name := "Evening loop"
	if err := repository.SetTrajectoryName(ctx, sub.ID, media.ID, name); err != nil {
		t.Fatal(err)
	}

	items, err := repository.GeotaggedMedia(ctx, 1, true, library.ID, sub.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || items[0].ID != media.ID {
		t.Fatalf("expected one map item, got %#v", items)
	}
	if !items[0].TrajectoryStart || items[0].TrajectoryName != name {
		t.Fatalf("expected start flag + name on the marker's own folder map, got start=%v name=%q", items[0].TrajectoryStart, items[0].TrajectoryName)
	}
	// The same media still appears on the ancestor map (the trajectory is built
	// from all media inside the folder) but carries no start/end flag.
	parentItems, err := repository.GeotaggedMedia(ctx, 1, true, library.ID, library.Roots[0].ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(parentItems) != 1 || parentItems[0].ID != media.ID {
		t.Fatalf("expected the media on the ancestor map, got %#v", parentItems)
	}
	if parentItems[0].TrajectoryStart {
		t.Fatalf("marker bound to a child folder must not surface on the ancestor map, got %#v", parentItems[0])
	}
	area, err := repository.MediaInArea(ctx, 1, true, library.ID, sub.ID, 0, domain.Bounds{North: 51, South: 50, East: 31, West: 30})
	if err != nil {
		t.Fatal(err)
	}
	if len(area) != 1 || !area[0].TrajectoryStart || area[0].TrajectoryName != name {
		t.Fatalf("expected area item with start flag, got %#v", area)
	}
}

func TestSQLiteMapRowsLeaveOutMetadata(t *testing.T) {
	repository, _ := openSQLite(t)
	ctx := context.Background()
	root := t.TempDir()
	library, err := repository.CreateLibrary(ctx, domain.Library{ID: domain.InvalidID, Name: "Trails", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: root}}})
	if err != nil {
		t.Fatal(err)
	}
	media, err := repository.UpsertMedia(ctx, domain.Media{ID: domain.InvalidID, FolderID: library.Roots[0].ID, Path: filepath.Join(root, "a.jpg"), Name: "a.jpg", Kind: domain.KindImage, MIMEType: "image/jpeg", Size: 10, Metadata: map[string]any{"exif": map[string]any{"Model": "X100"}}})
	if err != nil {
		t.Fatal(err)
	}
	gps := "50.45,30.52"
	if _, err := repository.UpdateMediaDetails(ctx, media.ID, domain.MediaDetailsPatch{GPS: &gps}); err != nil {
		t.Fatal(err)
	}
	// Map rows carry no camera metadata (most of a row's size); the full row
	// still has it.
	items, err := repository.GeotaggedMedia(ctx, 1, true, library.ID, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	area, err := repository.MediaInArea(ctx, 1, true, library.ID, 0, 0, domain.Bounds{North: 51, South: 50, East: 31, West: 30})
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || len(items[0].Metadata) != 0 || items[0].GPS != gps || len(area) != 1 || len(area[0].Metadata) != 0 {
		t.Fatalf("expected one map row without metadata, got %#v / %#v", items, area)
	}
	full, err := repository.Media(ctx, media.ID)
	if err != nil {
		t.Fatal(err)
	}
	if full.Metadata["exif"] == nil {
		t.Fatalf("full row lost its metadata: %#v", full.Metadata)
	}
}

func TestSQLiteMapFavoriteFilterIsDeep(t *testing.T) {
	repository, _ := openSQLite(t)
	ctx := context.Background()
	root := t.TempDir()
	library, err := repository.CreateLibrary(ctx, domain.Library{ID: domain.InvalidID, Name: "Trails", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: root}}})
	if err != nil {
		t.Fatal(err)
	}
	trip, err := repository.UpsertFolder(ctx, domain.MediaFolder{ID: domain.InvalidID, ParentID: library.Roots[0].ID, Path: filepath.Join(root, "trip"), RelativePath: "trip"})
	if err != nil {
		t.Fatal(err)
	}
	day, err := repository.UpsertFolder(ctx, domain.MediaFolder{ID: domain.InvalidID, ParentID: trip.ID, Path: filepath.Join(root, "trip", "day1"), RelativePath: "trip/day1"})
	if err != nil {
		t.Fatal(err)
	}
	add := func(folderID int, path string) domain.Media {
		media, err := repository.UpsertMedia(ctx, domain.Media{ID: domain.InvalidID, FolderID: folderID, Path: path, Name: filepath.Base(path), Kind: domain.KindImage, MIMEType: "image/jpeg", Size: 10, Metadata: map[string]any{}})
		if err != nil {
			t.Fatal(err)
		}
		gps := "50.45,30.52"
		if _, err := repository.UpdateMediaDetails(ctx, media.ID, domain.MediaDetailsPatch{GPS: &gps}); err != nil {
			t.Fatal(err)
		}
		return media
	}
	mentioned := add(library.Roots[0].ID, filepath.Join(root, "a.jpg"))
	add(library.Roots[0].ID, filepath.Join(root, "b.jpg"))
	nested := add(day.ID, filepath.Join(root, "trip", "day1", "c.jpg"))
	if _, err := repository.ImportSnapshot(ctx, domain.ImportSnapshot{Users: []domain.User{{ID: 1, Login: "owner", Role: domain.RoleAdmin}}}); err != nil {
		t.Fatal(err)
	}
	view, err := repository.CreateFavoriteView(ctx, 1, "Best")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repository.SetFavorite(ctx, 1, view.ID, mentioned.ID, true); err != nil {
		t.Fatal(err)
	}
	if err := repository.SetFavoriteFolder(ctx, 1, view.ID, trip.ID, true); err != nil {
		t.Fatal(err)
	}
	// The view lists a.jpg directly and the trip folder, whose subfolder holds
	// c.jpg; b.jpg is not in it.
	ids := func(items []domain.MapMedia) []int {
		out := []int{}
		for _, item := range items {
			out = append(out, item.ID)
		}
		slices.Sort(out)
		return out
	}
	want := []int{mentioned.ID, nested.ID}
	slices.Sort(want)
	for _, libraryID := range []int{0, library.ID} {
		items, err := repository.GeotaggedMedia(ctx, 1, true, libraryID, 0, view.ID)
		if err != nil {
			t.Fatal(err)
		}
		area, err := repository.MediaInArea(ctx, 1, true, libraryID, 0, view.ID, domain.Bounds{North: 51, South: 50, East: 31, West: 30})
		if err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(ids(items), want) || !slices.Equal(ids(area), want) {
			t.Fatalf("library %d: favorite map = %v, area = %v, want %v", libraryID, ids(items), ids(area), want)
		}
	}
}

func TestSQLiteMapViewGroupsPointsInSQL(t *testing.T) {
	repository, _ := openSQLite(t)
	ctx := context.Background()
	root := t.TempDir()
	library, err := repository.CreateLibrary(ctx, domain.Library{ID: domain.InvalidID, Name: "Trails", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: root}}})
	if err != nil {
		t.Fatal(err)
	}
	ids := []int{}
	for index, gps := range []string{"50.4501,30.5201", "50.4502,30.5202", "48.85,2.35"} {
		media, err := repository.UpsertMedia(ctx, domain.Media{ID: domain.InvalidID, FolderID: library.Roots[0].ID, Path: filepath.Join(root, fmt.Sprintf("%d.jpg", index)), Name: fmt.Sprintf("%d.jpg", index), Kind: domain.KindImage, MIMEType: "image/jpeg", Size: 10, Metadata: map[string]any{}})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := repository.UpdateMediaDetails(ctx, media.ID, domain.MediaDetailsPatch{GPS: &gps}); err != nil {
			t.Fatal(err)
		}
		ids = append(ids, media.ID)
	}
	world := domain.Bounds{West: -180, South: -90, East: 180, North: 90}
	view, err := repository.MapView(ctx, 1, true, library.ID, 0, 0, world, 0.5)
	if err != nil {
		t.Fatal(err)
	}
	// Kyiv's two points share a cell, Paris has its own: two rows, not three.
	if len(view.Clusters) != 2 {
		t.Fatalf("clusters = %#v", view.Clusters)
	}
	byCount := map[int]domain.MapCluster{}
	for _, cluster := range view.Clusters {
		byCount[cluster.Count] = cluster
	}
	kyiv, paris := byCount[2], byCount[1]
	if kyiv.ID != ids[0] || kyiv.Name != "" || kyiv.South > 50.4501 || kyiv.North < 50.4502 || paris.ID != ids[2] || paris.Name != "2.jpg" || paris.GPS != "48.85,2.35" {
		t.Fatalf("kyiv = %#v, paris = %#v", kyiv, paris)
	}
	if view.Extent == nil || view.Extent.South != 48.85 || view.Extent.North != 50.4502 || view.Extent.West != 2.35 {
		t.Fatalf("extent = %#v", view.Extent)
	}
	// A fine grid splits Kyiv; a viewport around Paris drops Kyiv's rows.
	if view, err = repository.MapView(ctx, 1, true, library.ID, 0, 0, world, 0.00001); err != nil || len(view.Clusters) != 3 {
		t.Fatalf("fine grid = %#v, %v", view.Clusters, err)
	}
	if view, err = repository.MapView(ctx, 1, true, 0, 0, 0, domain.Bounds{West: 2, South: 48, East: 3, North: 49}, 0.5); err != nil || len(view.Clusters) != 1 || view.Clusters[0].ID != ids[2] {
		t.Fatalf("paris viewport = %#v, %v", view.Clusters, err)
	}
	// A regular user without access sees nothing.
	if view, err = repository.MapView(ctx, 7, false, 0, 0, 0, world, 0.5); err != nil || len(view.Clusters) != 0 || view.Extent != nil {
		t.Fatalf("no-access view = %#v, %v", view, err)
	}
}

func TestSQLiteMapIncludesTrajectoryMarkersWithoutGPS(t *testing.T) {
	repository, _ := openSQLite(t)
	ctx := context.Background()
	root := t.TempDir()
	library, err := repository.CreateLibrary(ctx, domain.Library{ID: domain.InvalidID, Name: "Trails", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: root}}})
	if err != nil {
		t.Fatal(err)
	}
	sub, err := repository.UpsertFolder(ctx, domain.MediaFolder{ID: domain.InvalidID, ParentID: library.Roots[0].ID, Path: filepath.Join(root, "day1"), RelativePath: "day1"})
	if err != nil {
		t.Fatal(err)
	}
	gpsMedia, err := repository.UpsertMedia(ctx, domain.Media{
		ID: domain.InvalidID, FolderID: sub.ID, Path: filepath.Join(root, "day1", "a.jpg"), Name: "a.jpg",
		Kind: domain.KindImage, MIMEType: "image/jpeg", Size: 10, Metadata: map[string]any{},
	})
	if err != nil {
		t.Fatal(err)
	}
	gps := "50.45,30.52"
	if _, err := repository.UpdateMediaDetails(ctx, gpsMedia.ID, domain.MediaDetailsPatch{GPS: &gps}); err != nil {
		t.Fatal(err)
	}
	// A trajectory start on an item with NO GPS must still surface on the map:
	// the frontend uses the flags to segment tracks even when the marker itself
	// has no coordinates. The map is scoped to the marker's own folder.
	marker, err := repository.UpsertMedia(ctx, domain.Media{
		ID: domain.InvalidID, FolderID: sub.ID, Path: filepath.Join(root, "day1", "b.jpg"), Name: "b.jpg",
		Kind: domain.KindImage, MIMEType: "image/jpeg", Size: 10, Metadata: map[string]any{},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := repository.SetTrajectoryStart(ctx, sub.ID, marker.ID, true); err != nil {
		t.Fatal(err)
	}

	items, err := repository.GeotaggedMedia(ctx, 1, true, library.ID, sub.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	byID := map[int]domain.MapMedia{}
	for _, item := range items {
		byID[item.ID] = item
	}
	if !byID[marker.ID].TrajectoryStart {
		t.Fatalf("map should include the GPS-less trajectory marker with its start flag, got %#v", items)
	}
	if byID[gpsMedia.ID].TrajectoryStart {
		t.Fatalf("geotagged media must not pick up a start flag from a different item, got %#v", byID[gpsMedia.ID])
	}
	// Scoped to the ancestor root the same items appear but the marker's flag is
	// suppressed, because the marker belongs to the child folder.
	parentItems, err := repository.GeotaggedMedia(ctx, 1, true, library.ID, library.Roots[0].ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	parentByID := map[int]domain.MapMedia{}
	for _, item := range parentItems {
		parentByID[item.ID] = item
	}
	if parentByID[marker.ID].TrajectoryStart {
		t.Fatalf("child-folder marker must not surface on the ancestor map, got %#v", parentByID[marker.ID])
	}
	area, err := repository.MediaInArea(ctx, 1, true, library.ID, sub.ID, 0, domain.Bounds{North: 51, South: 50, East: 31, West: 30})
	if err != nil {
		t.Fatal(err)
	}
	// A box selection lists only media whose point lies inside the box: a
	// GPS-less trajectory marker has no point, so it is never selected.
	if len(area) != 1 || area[0].ID != gpsMedia.ID {
		t.Fatalf("expected only the geotagged item in the area result, got %#v", area)
	}
}

func TestSQLiteBulkUpdateMediaShiftTime(t *testing.T) {
	repository, _ := openSQLite(t)
	root := filepath.Join(t.TempDir(), "photos")
	library := domain.Library{ID: domain.InvalidID, Name: "Photos", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: root}}}
	library, err := repository.CreateLibrary(context.Background(), library)
	if err != nil {
		t.Fatal(err)
	}
	camera, err := repository.UpsertFolder(context.Background(), domain.MediaFolder{ID: domain.InvalidID, ParentID: library.Roots[0].ID, Path: filepath.Join(root, "Camera"), RelativePath: "Camera"})
	if err != nil {
		t.Fatal(err)
	}
	day, err := repository.UpsertFolder(context.Background(), domain.MediaFolder{ID: domain.InvalidID, ParentID: camera.ID, Path: filepath.Join(root, "Camera", "day1"), RelativePath: "Camera/day1"})
	if err != nil {
		t.Fatal(err)
	}
	other, err := repository.UpsertFolder(context.Background(), domain.MediaFolder{ID: domain.InvalidID, ParentID: library.Roots[0].ID, Path: filepath.Join(root, "Other"), RelativePath: "Other"})
	if err != nil {
		t.Fatal(err)
	}
	insert := func(folder domain.MediaFolder, name string, takenAt string) domain.Media {
		media, err := repository.UpsertMedia(context.Background(), domain.Media{
			ID: domain.InvalidID, FolderID: folder.ID, Path: filepath.Join(root, folder.RelativePath, name),
			Name: name, Kind: domain.KindImage, MIMEType: "image/jpeg", TakenAt: takenAt,
		})
		if err != nil {
			t.Fatal(err)
		}
		return media
	}
	inCamera := insert(camera, "one.jpg", "2020-01-01T12:00:00Z")
	inDay := insert(day, "two.jpg", "2021-06-15T08:30:00Z")
	untouched := insert(other, "three.jpg", "2019-03-03T03:03:00Z")
	read := func(media domain.Media) string {
		got, err := repository.Media(context.Background(), media.ID)
		if err != nil {
			t.Fatal(err)
		}
		return got.TakenAt
	}
	// IDs-only selection must shift exactly the picked rows (regression: the
	// shift value used to be bound to the first id position and ids shifted by
	// the minute count).
	results, err := repository.BulkUpdateMediaShiftTime(context.Background(), []int{inCamera.ID}, nil, 90)
	if err != nil {
		t.Fatal(err)
	}
	if len(results) != 1 || results[0].ID != inCamera.ID {
		t.Fatalf("ids-only shift targeted %#v, want only %d", results, inCamera.ID)
	}
	if got := read(inCamera); got != "2020-01-01T13:30:00Z" {
		t.Fatalf("inCamera takenAt = %q after +90min, want 2020-01-01T13:30:00Z", got)
	}
	if got := read(inDay); got != "2021-06-15T08:30:00Z" {
		t.Fatalf("inDay must be untouched by ids-only shift, got %q", got)
	}
	// Folder selection recurses into subfolders and must apply the same offset.
	results, err = repository.BulkUpdateMediaShiftTime(context.Background(), nil, []int{camera.ID}, -60)
	if err != nil {
		t.Fatal(err)
	}
	if len(results) != 2 {
		t.Fatalf("folder shift targeted %d rows, want 2", len(results))
	}
	if got := read(inCamera); got != "2020-01-01T12:30:00Z" {
		t.Fatalf("inCamera takenAt = %q after -60min, want 2020-01-01T12:30:00Z", got)
	}
	if got := read(inDay); got != "2021-06-15T07:30:00Z" {
		t.Fatalf("inDay takenAt = %q after -60min, want 2021-06-15T07:30:00Z", got)
	}
	if got := read(untouched); got != "2019-03-03T03:03:00Z" {
		t.Fatalf("untouched must keep its own time after folder shift, got %q", got)
	}
}

func TestSQLiteBulkUpdateMediaSetTimeAndGPSByFolder(t *testing.T) {
	repository, _ := openSQLite(t)
	root := filepath.Join(t.TempDir(), "photos")
	library := domain.Library{ID: domain.InvalidID, Name: "Photos", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: root}}}
	library, err := repository.CreateLibrary(context.Background(), library)
	if err != nil {
		t.Fatal(err)
	}
	camera, err := repository.UpsertFolder(context.Background(), domain.MediaFolder{ID: domain.InvalidID, ParentID: library.Roots[0].ID, Path: filepath.Join(root, "Camera"), RelativePath: "Camera"})
	if err != nil {
		t.Fatal(err)
	}
	day, err := repository.UpsertFolder(context.Background(), domain.MediaFolder{ID: domain.InvalidID, ParentID: camera.ID, Path: filepath.Join(root, "Camera", "day1"), RelativePath: "Camera/day1"})
	if err != nil {
		t.Fatal(err)
	}
	insert := func(folder domain.MediaFolder, name string, takenAt string) domain.Media {
		media, err := repository.UpsertMedia(context.Background(), domain.Media{
			ID: domain.InvalidID, FolderID: folder.ID, Path: filepath.Join(root, folder.RelativePath, name),
			Name: name, Kind: domain.KindImage, MIMEType: "image/jpeg", TakenAt: takenAt,
		})
		if err != nil {
			t.Fatal(err)
		}
		return media
	}
	inCamera := insert(camera, "one.jpg", "2020-01-01T12:00:00Z")
	inDay := insert(day, "two.jpg", "2021-06-15T08:30:00Z")
	// Folder recursion via CTE also carries the SET clause args in SQLite; a
	// positional mismatch silently wrote the wrong column values.
	results, err := repository.BulkUpdateMediaSetTime(context.Background(), nil, []int{camera.ID}, "2022-05-05T05:05:00Z")
	if err != nil {
		t.Fatal(err)
	}
	if len(results) != 2 {
		t.Fatalf("set-time targeted %d rows, want 2", len(results))
	}
	for _, id := range []int{inCamera.ID, inDay.ID} {
		got, err := repository.Media(context.Background(), id)
		if err != nil {
			t.Fatal(err)
		}
		if got.TakenAt != "2022-05-05T05:05:00Z" {
			t.Fatalf("media %d takenAt = %q, want 2022-05-05T05:05:00Z", id, got.TakenAt)
		}
	}
	if _, err := repository.BulkUpdateMediaGPS(context.Background(), nil, []int{camera.ID}, "50.45,30.52", 50.45, 30.52); err != nil {
		t.Fatal(err)
	}
	for _, id := range []int{inCamera.ID, inDay.ID} {
		got, err := repository.Media(context.Background(), id)
		if err != nil {
			t.Fatal(err)
		}
		if got.GPS != "50.45,30.52" {
			t.Fatalf("media %d gps = %q, want 50.45,30.52", id, got.GPS)
		}
	}
}

func TestSQLiteMediaAdjust(t *testing.T) {
	ctx := context.Background()
	repository, _ := openSQLite(t)
	admin, err := repository.CreateInitialAdmin(ctx, domain.User{ID: domain.InvalidID, Login: "admin"}, "password")
	if err != nil {
		t.Fatal(err)
	}
	lib, err := repository.CreateLibrary(ctx, domain.Library{ID: domain.InvalidID, Name: "Lib",
		Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: t.TempDir()}}})
	if err != nil {
		t.Fatal(err)
	}
	media, err := repository.UpsertMedia(ctx, domain.Media{
		ID: domain.InvalidID, FolderID: lib.Roots[0].ID,
		Path: filepath.Join(t.TempDir(), "v.mp4"), Name: "v.mp4",
		Kind: domain.KindVideo, MIMEType: "video/mp4", Size: 10,
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = admin
	defaults, err := repository.MediaAdjust(ctx, media.ID)
	if err != nil {
		t.Fatal(err)
	}
	if defaults.Brightness != 1 || defaults.Saturation != 1 || defaults.Gamma != 1 || defaults.Contrast != 1 || defaults.Hue != 0 || defaults.Rotation != 0 || defaults.FlipH || defaults.FlipV {
		t.Fatalf("defaults = %+v", defaults)
	}
	saved := domain.MediaAdjust{Brightness: 1.4, Hue: 20, Saturation: 0.5, Gamma: 2.0, Contrast: 1.1, Rotation: 90, FlipH: true}
	if err := repository.SaveMediaAdjust(ctx, media.ID, saved); err != nil {
		t.Fatal(err)
	}
	got, err := repository.MediaAdjust(ctx, media.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.Brightness != 1.4 || got.Hue != 20 || got.Saturation != 0.5 || got.Gamma != 2.0 || got.Contrast != 1.1 || got.Rotation != 90 || !got.FlipH || got.FlipV {
		t.Fatalf("read back = %+v", got)
	}
	overwritten := domain.MediaAdjust{Brightness: 0.9, Hue: -10, Saturation: 2, Gamma: 0.6, Contrast: 0.8, Rotation: 270}
	if err := repository.SaveMediaAdjust(ctx, media.ID, overwritten); err != nil {
		t.Fatal(err)
	}
	got2, err := repository.MediaAdjust(ctx, media.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got2.Brightness != 0.9 || got2.Hue != -10 || got2.Saturation != 2 || got2.Gamma != 0.6 || got2.Contrast != 0.8 || got2.Rotation != 270 || got2.FlipH || got2.FlipV {
		t.Fatalf("overwrite = %+v", got2)
	}
}

func TestSQLiteUpdateLibraryDropsIndexOfRemovedRootUnlessSharedOrCovered(t *testing.T) {
	repository, _ := openSQLite(t)
	ctx := context.Background()
	base := t.TempDir()
	rootA := filepath.Join(base, "a")
	rootB := filepath.Join(base, "b")
	rootC := filepath.Join(base, "c")
	library, err := repository.CreateLibrary(ctx, domain.Library{ID: domain.InvalidID, Name: "Main", Roots: []domain.LibraryRoot{
		{ID: domain.InvalidID, Path: rootA}, {ID: domain.InvalidID, Path: rootB}, {ID: domain.InvalidID, Path: rootC}}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repository.CreateLibrary(ctx, domain.Library{ID: domain.InvalidID, Name: "Other", Roots: []domain.LibraryRoot{
		{ID: domain.InvalidID, Path: rootB}}}); err != nil {
		t.Fatal(err)
	}
	media := map[string]domain.Media{}
	for _, root := range library.Roots {
		sub, err := repository.UpsertFolder(ctx, domain.MediaFolder{ID: domain.InvalidID, ParentID: root.ID, Path: filepath.Join(root.Path, "sub"), RelativePath: "sub"})
		if err != nil {
			t.Fatal(err)
		}
		item, err := repository.UpsertMedia(ctx, domain.Media{ID: domain.InvalidID, FolderID: sub.ID, Path: filepath.Join(sub.Path, "x.jpg"),
			RelativePath: "sub/x.jpg", Name: "x.jpg", Kind: domain.KindImage, MIMEType: "image/jpeg"})
		if err != nil {
			t.Fatal(err)
		}
		media[root.Path] = item
	}
	// An empty folder under the kept root must survive the cleanup.
	empty, err := repository.UpsertFolder(ctx, domain.MediaFolder{ID: domain.InvalidID, ParentID: library.Roots[2].ID, Path: filepath.Join(rootC, "empty"), RelativePath: "empty"})
	if err != nil {
		t.Fatal(err)
	}
	library.Roots = []domain.LibraryRoot{{ID: domain.InvalidID, Path: rootC}}
	if _, err := repository.UpdateLibrary(ctx, library); err != nil {
		t.Fatal(err)
	}
	if _, err := repository.Media(ctx, media[rootA].ID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("media under removed root still indexed: %v", err)
	}
	if _, err := repository.Media(ctx, media[rootB].ID); err != nil {
		t.Fatalf("media under root shared with another library was deleted: %v", err)
	}
	if _, err := repository.Media(ctx, media[rootC].ID); err != nil {
		t.Fatalf("media under kept root was deleted: %v", err)
	}
	if _, err := repository.Folder(ctx, empty.ID); err != nil {
		t.Fatalf("empty folder under kept root was deleted: %v", err)
	}
}

func TestSQLiteFolderTimelineUsesMarkersOfTheListedFolder(t *testing.T) {
	repository, _ := openSQLite(t)
	ctx := context.Background()
	root := t.TempDir()
	library, err := repository.CreateLibrary(ctx, domain.Library{ID: domain.InvalidID, Name: "Trips", Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: root}}})
	if err != nil {
		t.Fatal(err)
	}
	parent := library.Roots[0].ID
	sub, err := repository.UpsertFolder(ctx, domain.MediaFolder{ID: domain.InvalidID, ParentID: parent, Path: filepath.Join(root, "day1"), RelativePath: "day1"})
	if err != nil {
		t.Fatal(err)
	}
	gps := "50.45,30.52"
	add := func(name string) domain.Media {
		t.Helper()
		media, err := repository.UpsertMedia(ctx, domain.Media{ID: domain.InvalidID, FolderID: sub.ID, Path: filepath.Join(root, "day1", name), Name: name, Kind: domain.KindImage, MIMEType: "image/jpeg", Size: 10, Metadata: map[string]any{}})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := repository.UpdateMediaDetails(ctx, media.ID, domain.MediaDetailsPatch{GPS: &gps}); err != nil {
			t.Fatal(err)
		}
		return media
	}
	first, last := add("a.jpg"), add("b.jpg")
	// Markers set on the parent folder's timeline belong to the parent, even
	// though the photos live in the subfolder.
	if err := repository.SetTrajectoryStart(ctx, parent, first.ID, true); err != nil {
		t.Fatal(err)
	}
	if err := repository.SetTrajectoryEnd(ctx, parent, last.ID, true); err != nil {
		t.Fatal(err)
	}
	flags := func(items []domain.Media) (start, end bool) {
		for _, item := range items {
			start = start || (item.ID == first.ID && item.TrajectoryStart)
			end = end || (item.ID == last.ID && item.TrajectoryEnd)
		}
		return start, end
	}
	parentTimeline, err := repository.MediaForFolder(ctx, 1, library.ID, parent)
	if err != nil {
		t.Fatal(err)
	}
	if start, end := flags(parentTimeline); !start || !end {
		t.Fatalf("parent timeline must show the parent's markers, got start=%v end=%v", start, end)
	}
	parentMap, err := repository.GeotaggedMedia(ctx, 1, true, library.ID, parent, 0)
	if err != nil {
		t.Fatal(err)
	}
	mapStart, mapEnd := false, false
	for _, item := range parentMap {
		mapStart = mapStart || (item.ID == first.ID && item.TrajectoryStart)
		mapEnd = mapEnd || (item.ID == last.ID && item.TrajectoryEnd)
	}
	if !mapStart || !mapEnd {
		t.Fatalf("parent map must show the same markers as the parent timeline, got start=%v end=%v", mapStart, mapEnd)
	}
	subTimeline, err := repository.MediaForFolder(ctx, 1, library.ID, sub.ID)
	if err != nil {
		t.Fatal(err)
	}
	if start, end := flags(subTimeline); start || end {
		t.Fatalf("subfolder timeline must not show the parent's markers, got start=%v end=%v", start, end)
	}
	// And the other way round: a subfolder marker stays on the subfolder.
	if err := repository.SetTrajectoryStart(ctx, parent, first.ID, false); err != nil {
		t.Fatal(err)
	}
	if err := repository.SetTrajectoryStart(ctx, sub.ID, first.ID, true); err != nil {
		t.Fatal(err)
	}
	subTimeline, err = repository.MediaForFolder(ctx, 1, library.ID, sub.ID)
	if err != nil {
		t.Fatal(err)
	}
	if start, _ := flags(subTimeline); !start {
		t.Fatal("subfolder timeline must show the subfolder's own marker")
	}
	parentTimeline, err = repository.MediaForFolder(ctx, 1, library.ID, parent)
	if err != nil {
		t.Fatal(err)
	}
	if start, _ := flags(parentTimeline); start {
		t.Fatal("parent timeline must not show a marker set on the subfolder")
	}
}
