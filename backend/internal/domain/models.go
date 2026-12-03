package domain

import (
	"encoding/json"
	"strconv"
	"strings"
	"time"

	"media-library/backend/internal/mail"
)

type Role string

const (
	RoleAdmin   Role = "admin"
	RoleRegular Role = "regular"
)

const InvalidID = -1

const MaxVideoThumbnailCount = 100

type User struct {
	ID           int    `json:"id"`
	Login        string `json:"login"`
	Role         Role   `json:"role"`
	Email        string `json:"email"`
	PasswordHash string `json:"-"`
}

type LibraryUserAccess struct {
	User    User `json:"user"`
	Allowed bool `json:"allowed"`
}

type ServerSettings struct {
	HTTPEnabled                      bool   `json:"httpEnabled"`
	HTTPSEnabled                     bool   `json:"httpsEnabled"`
	PublicDNS                        string `json:"publicDns"`
	ACMEEmail                        string `json:"acmeEmail"`
	ThumbnailWidth                   int    `json:"thumbnailWidth"`
	ThumbnailHeight                  int    `json:"thumbnailHeight"`
	WorkerPoolSize                   int    `json:"workerPoolSize"`
	VideoThumbnailFirstSeconds       int    `json:"videoThumbnailFirstSeconds"`
	VideoThumbnailMaxCount           int    `json:"videoThumbnailMaxCount"`
	VideoThumbnailMinIntervalSeconds int    `json:"videoThumbnailMinIntervalSeconds"`
	SessionMaxAgeHours               int    `json:"sessionMaxAgeHours"`
	FinishedJobRetentionMinutes      int    `json:"finishedJobRetentionMinutes"`
	LogLevel                         string `json:"logLevel"`
	LogRotateMaxSizeMB               int    `json:"logRotateMaxSizeMB"`
	LogRotateMaxBackups              int    `json:"logRotateMaxBackups"`
	LogRotateMaxAgeDays              int    `json:"logRotateMaxAgeDays"`
	SMTPHost                         string `json:"smtpHost"`
	SMTPPort                         int    `json:"smtpPort"`
	SMTPUsername                     string `json:"smtpUsername"`
	SMTPPassword                     string `json:"smtpPassword"`
	SMTPFrom                         string `json:"smtpFrom"`
	// MapTileProviders carries per-provider configuration options for the
	// media map's tile sources. The provider list is fixed for now (osm, esri,
	// carto, mapy), but each provider holds free-form options; carto and mapy
	// use one: {"apiKey": "..."} — the CARTO Basemaps / Mapy.com REST API key
	// used to build tile URLs. The key is a public client-side key by nature (the browser sends
	// it to the tile server), so it ships in the settings payloads.
	MapTileProviders map[string]map[string]string `json:"mapTileProviders,omitempty"`

	// POIProviders carries per-provider configuration options for the points
	// of interest overlay on the media map. Fixed providers: overpass (no key,
	// optional "endpoint" override), geoapify ({"apiKey":"..."}), mapbox
	// ({"token":"..."}). Keys ship to the client so it may build provider URLs
	// directly where the provider allows it.
	POIProviders map[string]map[string]string `json:"poiProviders,omitempty"`
}

// SMTP returns the configured outbound mail settings.
func (s ServerSettings) SMTP() mail.SMTPConfig {
	return mail.SMTPConfig{
		Host:     strings.TrimSpace(s.SMTPHost),
		Port:     s.SMTPPort,
		Username: s.SMTPUsername,
		Password: s.SMTPPassword,
		From:     strings.TrimSpace(s.SMTPFrom),
	}
}

func DefaultServerSettings() ServerSettings {
	return ServerSettings{
		HTTPEnabled:                      true,
		HTTPSEnabled:                     false,
		PublicDNS:                        "",
		ACMEEmail:                        "",
		ThumbnailWidth:                   640,
		ThumbnailHeight:                  480,
		WorkerPoolSize:                   4,
		VideoThumbnailFirstSeconds:       5,
		VideoThumbnailMaxCount:           MaxVideoThumbnailCount,
		VideoThumbnailMinIntervalSeconds: 120,
		SessionMaxAgeHours:               720,
		FinishedJobRetentionMinutes:      10,
		LogLevel:                         "I",
		LogRotateMaxSizeMB:               10,
		LogRotateMaxBackups:              5,
		LogRotateMaxAgeDays:              30,
		SMTPPort:                         587,
	}
}

type UserSettings struct {
	Theme string `json:"theme"`
	Codec string `json:"codec"`
	Zoom  int    `json:"zoom"`
	// DateFormat controls how dates are rendered (and pasted back) in the web
	// UI: "auto" uses the browser locale, explicit ids select a fixed layout.
	DateFormat string `json:"dateFormat"`
	// StreamChunkSize is the number of media items the folder browser fetches
	// and reveals per step while scrolling; smaller batches show first items
	// sooner, larger batches load big folders with fewer requests.
	StreamChunkSize int `json:"streamChunkSize"`
	// Language selects the UI translation: "auto" follows the browser, else a
	// supported language id ("en", "ua", "de", "nl", "fi", "sv", "pl", "che",
	// "slo", "hu", "es", "it", "sl", "no", "pt").
	Language string `json:"language"`
	// DefaultThumbImage/Video/Folder pick the placeholder picture shown for
	// media whose thumbnail has not been generated yet. Values are ids in the
	// web UI's built-in picture catalog.
	DefaultThumbImage  string `json:"defaultThumbImage"`
	DefaultThumbVideo  string `json:"defaultThumbVideo"`
	DefaultThumbFolder string `json:"defaultThumbFolder"`
	// MapTileProviderLight/Dark pick the tile source shown on the media map,
	// independently for light and dark themes. A source is either a bare
	// provider ("osm", "esri") or a provider with a sub-provider style
	// ("carto:voyager", "carto:light", "carto:dark") or the satellite imagery
	// style ("esri:satellite") or a Mapy.com map set ("mapy:basic",
	// "mapy:outdoor", "mapy:winter", "mapy:aerial"). "carto" is accepted and normalized to
	// "carto:voyager". The provider list is fixed; per-provider options (like
	// the carto API key) live in ServerSettings.MapTileProviders.
	MapTileProviderLight string `json:"mapTileProviderLight"`
	MapTileProviderDark  string `json:"mapTileProviderDark"`
	// MapMaxZoom caps how far the media map can zoom in. The value is a
	// Leaflet zoom level; going past the tile provider's native maximum just
	// upscales the best available tiles, which is why the web UI documents a
	// per-provider recommended level next to the option (OSM 19, CARTO/Esri 20).
	MapMaxZoom int `json:"mapMaxZoom"`

	// POIProviderLight/Dark pick the points-of-interest source shown on the
	// media map, independently for light and dark themes. A source is a bare
	// provider id ("overpass", "geoapify", "mapbox"). Per-provider config
	// (keys, custom endpoint) lives in ServerSettings.POIProviders.
	POIProviderLight string `json:"poiProviderLight"`
	POIProviderDark  string `json:"poiProviderDark"`
	// ThumbMin is the smallest width, in CSS px, thumbnails may get — the lower
	// bound of the UI size bar and of the growable map side panels (Selected
	// area and No GPS). When ThumbMax is 0 the panels' tiles grow freely to
	// fill them; setting both to the same value freezes the tile size so
	// widening a panel only adds columns.
	ThumbMin int `json:"thumbMin"`
	// ThumbMax caps how wide thumbnails may grow, in CSS px. 0 means no cap
	// (map-panel tiles scale with the panel; the UI size bar caps at 640).
	ThumbMax int `json:"thumbMax"`
	// PlayCacheForward/Backward are how many items ahead of / behind the one
	// on screen play mode keeps downloaded, so paging either way is instant.
	// Any count from 0 (no caching that way) up is allowed; PlayCacheUnlimited
	// keeps the whole list in that direction.
	PlayCacheForward  int `json:"playCacheForward"`
	PlayCacheBackward int `json:"playCacheBackward"`
	// PlayCacheKeep keeps items that were already downloaded while they stay
	// within this many items of the current one, even outside the forward /
	// backward window; beyond it their memory is released. 0 releases them as
	// soon as they leave the window; PlayCacheUnlimited keeps everything
	// loaded during the play session.
	PlayCacheKeep int `json:"playCacheKeep"`
	// ShowTranscodeReason shows the play-mode badge that explains how a video
	// is played: orange "Transcoded" with the reasons, or green "Direct play".
	ShowTranscodeReason bool `json:"showTranscodeReason"`
}

// PlayCacheUnlimited is the play-mode cache count meaning "every item".
const PlayCacheUnlimited = -1

func DefaultUserSettings() UserSettings {
	return UserSettings{
		Theme: "light", Codec: "h264-aac-mp4", Zoom: 100, DateFormat: "auto", StreamChunkSize: 10000, Language: "auto",
		DefaultThumbImage: "mountains", DefaultThumbVideo: "mountains", DefaultThumbFolder: "mountains",
		MapTileProviderLight: "osm", MapTileProviderDark: "osm",
		MapMaxZoom: 19,
		ThumbMin: 90, ThumbMax: 0,
		PlayCacheForward: 3, PlayCacheBackward: 1,
		ShowTranscodeReason: true,
	}
}

// UnmarshalJSON keeps reading persisted settings written by older builds: the
// thumbnail bounds used to be called mapThumbMin/mapThumbMax. It always starts
// from the defaults, overlays the stored fields, and lets legacy keys fill in
// only when their new counterparts are absent.
func (u *UserSettings) UnmarshalJSON(data []byte) error {
	*u = DefaultUserSettings()
	type userSettings UserSettings
	var plain struct {
		*userSettings
		LegacyThumbMin *int `json:"mapThumbMin"`
		LegacyThumbMax *int `json:"mapThumbMax"`
	}
	plain.userSettings = (*userSettings)(u)
	if err := json.Unmarshal(data, &plain); err != nil {
		return err
	}
	if u.ThumbMin == 0 && plain.LegacyThumbMin != nil && *plain.LegacyThumbMin > 0 {
		u.ThumbMin = *plain.LegacyThumbMin
	}
	if u.ThumbMax == 0 && plain.LegacyThumbMax != nil && *plain.LegacyThumbMax > 0 {
		u.ThumbMax = *plain.LegacyThumbMax
	}
	return nil
}

type ScheduledTask struct {
	ID        int        `json:"id"`
	Name      string     `json:"name"`
	TaskType  string     `json:"taskType"`
	LibraryID int        `json:"libraryId"`
	Cron      string     `json:"cron"`
	Enabled   bool       `json:"enabled"`
	LastRunAt *time.Time `json:"lastRunAt,omitempty"`
	NextRunAt time.Time  `json:"nextRunAt"`
}

// MetadataWriteOptions selects how freshly extracted values are applied to an
// existing media row by UpdateMediaMetadata. Each flag governs one field: when
// set the stored value is overwritten; when clear an already-populated value
// survives and only empty rows are filled. An absent extracted value never
// wipes stored data.
type MetadataWriteOptions struct {
	// RecreateExisting rewrites stored metadata JSON (and its error) for media
	// that already have metadata.
	RecreateExisting bool
	// UpdateGPS overwrites existing coordinates.
	UpdateGPS bool
	// UpdateTakenAt overwrites an existing taken-at timestamp.
	UpdateTakenAt bool
}

type BackgroundJob struct {
	ID          string         `json:"id"`
	Category    string         `json:"category"`
	Type        string         `json:"type"`
	LibraryID   int            `json:"libraryId"`
	LibraryName string         `json:"libraryName"`
	RootPath    string         `json:"rootPath"`
	Status      string         `json:"status"`
	Paused      bool           `json:"paused"`
	Cancelable  bool           `json:"cancelable"`
	CurrentPath string         `json:"currentPath"`
	Processed   int            `json:"processed"`
	Total       int            `json:"total"`
	Error       string         `json:"error"`
	StartedAt   time.Time      `json:"startedAt"`
	FinishedAt  *time.Time     `json:"finishedAt,omitempty"`
	Options     map[string]any `json:"options,omitempty"`
	ScopeFolderID int          `json:"scopeFolderId,omitempty"`
	// ScopeFolderName is the full path of the scope folder, shown in the
	// jobs list instead of the library name when a job targets one folder. It
	// is persisted inside Options (options_json) and restored on load.
	ScopeFolderName string `json:"scopeFolderName,omitempty"`
}

type ImportedUser struct {
	User              User   `json:"user"`
	TemporaryPassword string `json:"temporaryPassword,omitempty"`
	Existed           bool   `json:"existed"`
}

type ImportAccess struct {
	LibraryID int `json:"libraryId"`
	UserID    int `json:"userId"`
}

type ImportSnapshot struct {
	Users     []User         `json:"users"`
	Libraries []Library      `json:"libraries"`
	Access    []ImportAccess `json:"access"`
}

type ImportResult struct {
	Users     []ImportedUser `json:"users"`
	Libraries []Library      `json:"libraries"`
	Access    []ImportAccess `json:"access"`
}

type Library struct {
	ID   int    `json:"id"`
	Name string `json:"name"`
	// Watch enables inotify-triggered incremental rescans for every root of
	// this library (opt-in, off by default). It is a library setting: roots
	// are watched together or not at all.
	Watch bool           `json:"watch"`
	Roots []LibraryRoot  `json:"roots"`
	Stats KindStats      `json:"stats"`
}

type FavoriteView struct {
	ID    int    `json:"id"`
	Name  string `json:"name"`
	Count int    `json:"count"`
}

// FavoriteViewMembership is a favorite view annotated with whether a specific
// media item belongs to it.
type FavoriteViewMembership struct {
	FavoriteView
	Contains bool `json:"contains"`
}

// KindStats is the statistics shape used everywhere (library listings,
// per-library endpoint, folder and favorite-view menus): image/video/document counts.
type KindStats struct {
	Images    int `json:"images"`
	Videos    int `json:"videos"`
	Documents int `json:"documents"`
}

// HiddenFolder is a folder hidden from its parent (show_as_child = false),
// listed on the admin page with the library that contains it.
type HiddenFolder struct {
	ID           int    `json:"id"`
	Name         string `json:"name"`
	LibraryID    int    `json:"libraryId"`
	LibraryName  string `json:"libraryName"`
	RelativePath string `json:"relativePath"`
}

type LibraryRoot struct {
	// ID is the media_folders.id value selected as this library root.
	ID   int    `json:"id"`
	Path string `json:"path,omitempty"`
}

type LibraryPathMoveResult struct {
	Folders int `json:"folders"`
	Media   int `json:"media"`
}

// WatchedRoot is a library root of a library flagged for filesystem watching.
type WatchedRoot struct {
	LibraryID int    `json:"libraryId"`
	Path      string `json:"path"`
}

type Kind string

const (
	KindImage   Kind = "image"
	KindVideo   Kind = "video"
	KindDocument Kind = "document"
)

func KindFromMIME(mimeType string) Kind {
	if len(mimeType) >= len("video/") && mimeType[:len("video/")] == "video/" {
		return KindVideo
	}
	if len(mimeType) >= len("text/") && mimeType[:len("text/")] == "text/" || mimeType == "application/pdf" {
		return KindDocument
	}
	return KindImage
}

type Media struct {
	ID              int            `json:"id"`
	FolderID        int            `json:"folderId"`
	Path            string         `json:"-"`
	RelativePath    string         `json:"relativePath"`
	Name            string         `json:"name"`
	Kind            Kind           `json:"kind"`
	MIMEType        string         `json:"mimeType"`
	Size            int64          `json:"size"`
	Metadata        map[string]any `json:"metadata"`
	GPS             string         `json:"gps"`
	TakenAt         string         `json:"takenAt"`
	Notes           string         `json:"notes"`
	MetadataError   string         `json:"metadataError,omitempty"`
	ThumbnailError  string         `json:"thumbnailError,omitempty"`
	Favorite        bool           `json:"favorite,omitempty"`
	TrajectoryStart bool           `json:"trajectoryStart,omitempty"`
	TrajectoryEnd   bool           `json:"trajectoryEnd,omitempty"`
	TrajectoryName  string         `json:"trajectoryName,omitempty"`
}

// MediaNeighbors is the anchor media plus its before/after window in a
// time- or name-sorted scope (the viewer's `root=` navigation).
type MediaNeighbors struct {
	Anchor Media   `json:"anchor"`
	Before []Media `json:"before"`
	After  []Media `json:"after"`
}

type MapMedia struct {
	Media
	LibraryID       int    `json:"libraryId"`
	TrajectoryStart bool   `json:"trajectoryStart,omitempty"`
	TrajectoryEnd   bool   `json:"trajectoryEnd,omitempty"`
	TrajectoryName  string `json:"trajectoryName,omitempty"`
}

type MediaFolder struct {
	ID           int    `json:"id"`
	ParentID     int    `json:"parentId"`
	Path         string `json:"-"`
	RelativePath string `json:"relativePath"`
	Name         string `json:"name"`
}

type Thumbnail struct {
	MediaID  int    `json:"mediaId"`
	Index    int    `json:"index"`
	Path     string `json:"-"`
	MIMEType string `json:"mimeType"`
}

type ThumbnailRef struct {
	MediaID int `json:"mediaId"`
	Index   int `json:"index"`
}

// ThumbnailCleanupRefs are thumbnails whose rows were deleted with their media
// or folder and whose files are left to delete.
type ThumbnailCleanupRefs struct {
	Media   []ThumbnailRef
	Folders []int
}

type FolderThumbnail struct {
	FolderID int            `json:"folderId"`
	Path     string         `json:"-"`
	MIMEType string         `json:"mimeType"`
	Sources  []ThumbnailRef `json:"sources"`
}

type Entry struct {
	ID               int            `json:"id"`
	Name             string         `json:"name"`
	RelativePath     string         `json:"relativePath"`
	Type             string         `json:"type"`
	Media            *Media         `json:"media,omitempty"`
	Folder           *MediaFolder   `json:"folder,omitempty"`
	FolderThumbnails []ThumbnailRef `json:"folderThumbnails,omitempty"`
	FolderThumbnail  int            `json:"folderThumbnail,omitempty"`
}

type FolderEntries struct {
	Entries []Entry       `json:"entries"`
	Chain   []MediaFolder `json:"chain"`
}

type GPSPatch struct {
	GPS *string `json:"gps"`
}

// Bounds is a geographic rectangle in WGS84 degrees: west/east longitudes and
// south/north latitudes, in the same order as the GeoJSON bbox array.
type Bounds struct {
	West  float64 `json:"west"`
	South float64 `json:"south"`
	East  float64 `json:"east"`
	North float64 `json:"north"`
}

// MapCluster is one grid cell of geotagged media on a map view: the point
// count, the centroid and the box of its points (to list the cell's media on
// demand). A one-point cell also names its media.
type MapCluster struct {
	Count int     `json:"count"`
	Lat   float64 `json:"lat"`
	Lng   float64 `json:"lng"`
	West  float64 `json:"west"`
	South float64 `json:"south"`
	East  float64 `json:"east"`
	North float64 `json:"north"`
	ID    int     `json:"id"`
	Name  string  `json:"name,omitempty"`
	GPS   string  `json:"gps,omitempty"`
}

// MapView is what a map draws for a viewport: the cells of its media and the
// extent of the whole scope (nil when it has no geotagged media), so the map
// can fit the scope without loading every point.
type MapView struct {
	Clusters []MapCluster `json:"clusters"`
	Extent   *Bounds      `json:"extent"`
}

type MediaDetailsPatch struct {
	Name    *string `json:"name"`
	GPS     *string `json:"gps"`
	TakenAt *string `json:"takenAt"`
	Notes   *string `json:"notes"`
}

// MediaAdjust stores per-media display values the viewer applies when showing
// a media item, so a user can brighten, recolor, or rotate a clip without
// touching the source file. Brightness/Contrast/Saturation/Gamma are multipliers
// around 1.0 (1.0 = unchanged); Hue is a CSS hue-rotate angle in degrees (0 =
// unchanged); Rotation is a CSS rotation in degrees (0/90/180/270); FlipH and
// FlipV mirror the media left-right and top-bottom (applied before rotating).
// DefaultMediaAdjust returns the identity (nothing changed).
type MediaAdjust struct {
	Brightness float64 `json:"brightness"`
	Hue        float64 `json:"hue"`
	Saturation float64 `json:"saturation"`
	Gamma      float64 `json:"gamma"`
	Contrast   float64 `json:"contrast"`
	Rotation   int     `json:"rotation"`
	FlipH      bool    `json:"flipH"`
	FlipV      bool    `json:"flipV"`
}

func DefaultMediaAdjust() MediaAdjust {
	return MediaAdjust{Brightness: 1, Saturation: 1, Gamma: 1, Contrast: 1}
}

type BulkMediaPatch struct {
	SelectedIDs     []int    `json:"selectedIds"`
	SelectedFolders []int    `json:"selectedFolders"`
	GPS             *string  `json:"gps"`
	TakenAt         *string  `json:"takenAt"`
	ShiftMinutes    *float64 `json:"shiftMinutes"`
	// Notes, when present, replaces the notes of every target with the same text.
	Notes *string `json:"notes"`
}

type BulkMediaResult struct {
	ID      int    `json:"id"`
	TakenAt string `json:"takenAt,omitempty"`
	GPS     string `json:"gps,omitempty"`
	Notes   *string `json:"notes,omitempty"`
}

func CanonicalGPS(value string) (string, bool) {
	parts := strings.Split(value, ",")
	if len(parts) != 2 {
		return "", false
	}
	latitude, err1 := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64)
	longitude, err2 := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
	if err1 != nil || err2 != nil || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180 {
		return "", false
	}
	return strconv.FormatFloat(latitude, 'f', -1, 64) + "," + strconv.FormatFloat(longitude, 'f', -1, 64), true
}

func GPSCoords(canonical string) (float64, float64) {
	parts := strings.Split(canonical, ",")
	if len(parts) != 2 {
		return 0, 0
	}
	lat, _ := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64)
	lng, _ := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
	return lat, lng
}
