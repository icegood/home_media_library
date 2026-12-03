package store

import (
	"context"
	"errors"
	"time"

	"media-library/backend/internal/domain"
)

var (
	ErrNotFound   = errors.New("not found")
	ErrForbidden  = errors.New("forbidden")
	ErrConflict   = errors.New("conflict")
	ErrNestedRoot = errors.New("nested root folders are not allowed")
)

type Store interface {
	SetupRequired(ctx context.Context) (bool, error)
	CreateInitialAdmin(ctx context.Context, user domain.User, password string) (domain.User, error)
	ServerSettings(ctx context.Context) (domain.ServerSettings, error)
	SaveServerSettings(ctx context.Context, settings domain.ServerSettings) error
	MIMETypeForExtension(ctx context.Context, extension string) (string, error)
	UserSettings(ctx context.Context, userID int) (domain.UserSettings, error)
	SaveUserSettings(ctx context.Context, userID int, settings domain.UserSettings) error
	Authenticate(ctx context.Context, login, password string) (domain.User, error)
	User(ctx context.Context, id int) (domain.User, error)
	Users(ctx context.Context) ([]domain.User, error)
	CreateUser(ctx context.Context, user domain.User, password string) (domain.User, error)
	UpdateUser(ctx context.Context, user domain.User, password string) (domain.User, error)
	SetUserEmail(ctx context.Context, userID int, email string) error
	UserByEmail(ctx context.Context, email string) (domain.User, error)
	UpdatePassword(ctx context.Context, userID int, password string) error
	CreatePasswordResetToken(ctx context.Context, userID int, tokenHash string, expiresAt time.Time) error
	ConsumePasswordResetToken(ctx context.Context, tokenHash string) (int, error)
	ImportSnapshot(ctx context.Context, snapshot domain.ImportSnapshot) (domain.ImportResult, error)
	LibrariesForUser(ctx context.Context, userID int, admin bool) ([]domain.Library, error)
	Library(ctx context.Context, id int) (domain.Library, error)
	LibraryStats(ctx context.Context, libraryID int) (domain.KindStats, error)
	FolderStats(ctx context.Context, userID, libraryID, folderID int) (domain.KindStats, error)
	FavoriteViewStats(ctx context.Context, userID, viewID int, admin bool) (domain.KindStats, error)
	Folder(ctx context.Context, id int) (domain.MediaFolder, error)
	FolderChain(ctx context.Context, libraryID, folderID int) ([]domain.MediaFolder, error)
	// HiddenFolders lists folders hidden from their parent (show_as_child =
	// false): left out of the parent's folder list, timelines, maps and stats,
	// and unreadable for non-admins.
	HiddenFolders(ctx context.Context) ([]domain.HiddenFolder, error)
	SetFolderShowAsChild(ctx context.Context, folderID int, show bool) error
	CanRead(ctx context.Context, userID, libraryID int, admin bool) (bool, error)
	CanReadMedia(ctx context.Context, userID, mediaID int, admin bool) (bool, error)
	CanReadFolder(ctx context.Context, userID, folderID int, admin bool) (bool, error)
	Entries(ctx context.Context, userID, libraryID int, relativeDir string) ([]domain.Entry, error)
	EntriesForFolder(ctx context.Context, userID, libraryID, folderID int) (domain.FolderEntries, error)
	Media(ctx context.Context, id int) (domain.Media, error)
	MediaBatch(ctx context.Context, ids []int) ([]domain.Media, error)
	MediaByPath(ctx context.Context, path string) (domain.Media, error)
	FavoriteViews(ctx context.Context, userID int) ([]domain.FavoriteView, error)
	FavoriteViewsForMedia(ctx context.Context, userID, mediaID int) ([]domain.FavoriteViewMembership, error)
	FavoriteViewsForFolder(ctx context.Context, userID, folderID int) ([]domain.FavoriteViewMembership, error)
	CreateFavoriteView(ctx context.Context, userID int, name string) (domain.FavoriteView, error)
	UpdateFavoriteView(ctx context.Context, userID, viewID int, name string) (domain.FavoriteView, error)
	DeleteFavoriteView(ctx context.Context, userID, viewID int) error
	FavoriteMedia(ctx context.Context, userID, viewID int, admin bool) ([]domain.Media, error)
	FavoriteMediaExpanded(ctx context.Context, userID, viewID int, admin bool) ([]domain.Media, error)
	FavoriteFolders(ctx context.Context, userID, viewID int) ([]domain.MediaFolder, error)
	SetFavoriteFolder(ctx context.Context, userID, viewID, folderID int, favorite bool) error
	SetFavorite(ctx context.Context, userID, viewID, mediaID int, favorite bool) (domain.Media, error)
	IsFavorite(ctx context.Context, userID, mediaID int) (bool, error)
	UpdateGPS(ctx context.Context, id int, patch domain.GPSPatch) (domain.Media, error)
	UpdateMediaDetails(ctx context.Context, id int, patch domain.MediaDetailsPatch) (domain.Media, error)
	MediaAdjust(ctx context.Context, mediaID int) (domain.MediaAdjust, error)
	SaveMediaAdjust(ctx context.Context, mediaID int, adjust domain.MediaAdjust) error
	SetTrajectoryStart(ctx context.Context, folderID, mediaID int, start bool) error
	SetTrajectoryEnd(ctx context.Context, folderID, mediaID int, end bool) error
	SetTrajectoryName(ctx context.Context, folderID, mediaID int, name string) error
	BulkUpdateMediaGPS(ctx context.Context, ids []int, folderIDs []int, gps string, lat, lng float64) ([]domain.BulkMediaResult, error)
	BulkUpdateMediaSetTime(ctx context.Context, ids []int, folderIDs []int, takenAt string) ([]domain.BulkMediaResult, error)
	BulkUpdateMediaShiftTime(ctx context.Context, ids []int, folderIDs []int, shiftMinutes float64) ([]domain.BulkMediaResult, error)
	BulkUpdateMediaNotes(ctx context.Context, ids []int, folderIDs []int, notes string) ([]domain.BulkMediaResult, error)
	GeotaggedMedia(ctx context.Context, userID int, admin bool, libraryID, folderID, favoriteID int) ([]domain.MapMedia, error)
	MediaInArea(ctx context.Context, userID int, admin bool, libraryID, folderID, favoriteID int, bounds domain.Bounds) ([]domain.MapMedia, error)
	// MapView groups the scope's geotagged media inside bounds into grid cells
	// of cell degrees in SQL, and reports the extent of the whole scope.
	MapView(ctx context.Context, userID int, admin bool, libraryID, folderID, favoriteID int, bounds domain.Bounds, cell float64) (domain.MapView, error)
	MediaForLibrary(ctx context.Context, userID, libraryID int) ([]domain.Media, error)
	MediaInFolders(ctx context.Context, folderIDs []int) ([]domain.Media, error)
	WatchedRoots(ctx context.Context) ([]domain.WatchedRoot, error)
	MediaForFolder(ctx context.Context, userID, libraryID, folderID int) ([]domain.Media, error)
	MediaNeighbors(ctx context.Context, userID, libraryID, folderID, anchorID int, sort, kind, gps string, before, after int) (domain.MediaNeighbors, error)
	MediaForSubtree(ctx context.Context, folderID int) ([]domain.Media, error)
	FoldersForLibrary(ctx context.Context, libraryID int) ([]domain.MediaFolder, error)
	FoldersForSubtree(ctx context.Context, folderID int) ([]domain.MediaFolder, error)
	RootPathForFolder(ctx context.Context, folderID int) string
	UpdateMediaMetadata(ctx context.Context, id int, metadata map[string]any, gps string, takenAt string, metadataError string, opts domain.MetadataWriteOptions) error
	SetMediaActionError(ctx context.Context, id int, action, message string) error
	// PruneFolder, UpdateLibrary and DeleteLibrary return the thumbnails of the
	// media and folders they removed, so the caller can delete the files.
	// PruneFolder leaves everything beneath skipFolders untouched.
	PruneFolder(ctx context.Context, rootFolderID int, keepFolders, keepMedia, skipFolders map[int]bool) (domain.ThumbnailRefs, error)
	CreateLibrary(ctx context.Context, library domain.Library) (domain.Library, error)
	UpdateLibrary(ctx context.Context, library domain.Library) (domain.ThumbnailRefs, error)
	MoveLibraryPath(ctx context.Context, libraryID int, oldPath, newPath string) (domain.LibraryPathMoveResult, error)
	DeleteLibrary(ctx context.Context, id int) (domain.ThumbnailRefs, error)
	LibraryAccess(ctx context.Context, libraryID int) ([]domain.LibraryUserAccess, error)
	SetAccess(ctx context.Context, libraryID, userID int, allowed bool) error
	UpsertFolder(ctx context.Context, folder domain.MediaFolder) (domain.MediaFolder, error)
	UpsertMedia(ctx context.Context, media domain.Media) (domain.Media, error)
	Thumbnail(ctx context.Context, mediaID int, index int) (domain.Thumbnail, error)
	FolderThumbnailFile(ctx context.Context, folderID int) (domain.FolderThumbnail, error)
	FolderCoverMedia(ctx context.Context, folderID int, limit int) ([]domain.Media, error)
	// StoredThumbnails lists every thumbnail and folder cover row, for jobs that
	// compare them with the files on disk.
	StoredThumbnails(ctx context.Context) (domain.ThumbnailRefs, error)
	UpsertFolderThumbnail(ctx context.Context, thumbnail domain.FolderThumbnail) error
	UpsertThumbnail(ctx context.Context, thumbnail domain.Thumbnail) error
	SaveJob(ctx context.Context, job domain.BackgroundJob) error
	Jobs(ctx context.Context) ([]domain.BackgroundJob, error)
	UnfinishedJobs(ctx context.Context) ([]domain.BackgroundJob, error)
	DeleteFinishedJobsBefore(ctx context.Context, before time.Time) error
	ScheduledTasks(ctx context.Context) ([]domain.ScheduledTask, error)
	ScheduledTask(ctx context.Context, id int) (domain.ScheduledTask, error)
	CreateScheduledTask(ctx context.Context, task domain.ScheduledTask) (domain.ScheduledTask, error)
	UpdateScheduledTask(ctx context.Context, task domain.ScheduledTask) error
	DeleteScheduledTask(ctx context.Context, id int) error
	DeleteScheduledTasksForLibrary(ctx context.Context, libraryID int) error
	DisableScheduledTask(ctx context.Context, id int) error
	DueScheduledTasks(ctx context.Context, now time.Time) ([]domain.ScheduledTask, error)
	MarkScheduledTaskRun(ctx context.Context, id int, lastRunAt, nextRunAt time.Time) error
}

// restoreJobScope re-derives the folder-scope fields the jobs table has no
// columns for. The API's newJob persists the scope (rootId, folderName) inside
// options_json, so every store loader must fold them back into the struct
// after unmarshalling — otherwise resumed and listed jobs lose their scope
// label and the dedupe guard treats them as whole-library.
func restoreJobScope(job *domain.BackgroundJob) {
	if job.ScopeFolderID == 0 {
		if rootID, ok := job.Options["rootId"].(float64); ok {
			job.ScopeFolderID = int(rootID)
		}
	}
	if name, ok := job.Options["folderName"].(string); ok {
		job.ScopeFolderName = name
	}
}
