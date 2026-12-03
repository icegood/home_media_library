package api

import (
	"archive/zip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"golang.org/x/crypto/bcrypt"

	"media-library/backend/internal/applog"
	"media-library/backend/internal/domain"
	"media-library/backend/internal/embyimport"
	"media-library/backend/internal/gatewayconfig"
	"media-library/backend/internal/jobpool"
	"media-library/backend/internal/metadata"
	"media-library/backend/internal/poi"
	"media-library/backend/internal/scanner"
	"media-library/backend/internal/scheduler"
	"media-library/backend/internal/store"
	"media-library/backend/internal/transcode"
)

type API struct {
	// Store is the interactive connection used by HTTP handlers: UI reads and
	// writes always run here so a busy background job can never starve the
	// requests a user is waiting on.
	Store              store.Store
	// JobStore is a dedicated connection for background jobs (scans, metadata
	// renew, thumbnails, imports, job-state persistence). It keeps long job
	// work off the interactive connection. Falls back to Store for handlers.
	JobStore           store.Store
	Scanner            scanner.Scanner
	Transcoder         transcode.Service
	JWTSecret          []byte
	GatewayConfigPath  string
	CaddyDataDir       string
	GatewayEnabled     bool
	ThumbnailDir       string
	LogFile            string
	Shutdown           func()
	ContainerStop      func(context.Context) error
	WorkerPool         *jobpool.Pool
	OnLibrariesChanged func()
	Version            string
	Revision           string
	BuildDate          string
	jobMu              sync.Mutex
	jobCond            *sync.Cond
	jobs               map[string]*JobStatus
	jobCancels         map[string]context.CancelFunc
	jobContexts        map[string]context.Context
	jobSaves           map[string]time.Time
	folderRefsMu       sync.Mutex
	folderRefs         map[int]folderRefsEntry
}

type folderRefsEntry struct {
	refs []domain.ThumbnailRef
	at   time.Time
}

const folderRefsCacheTTL = time.Minute

type JobStatus = domain.BackgroundJob

type claims struct {
	UserID int         `json:"uid"`
	Role   domain.Role `json:"role"`
	jwt.RegisteredClaims
}

type principal struct {
	ID   int
	Role domain.Role
}

type contextKey string

const principalKey contextKey = "principal"

func (a *API) Handler() http.Handler {
	a.recoverJobs()
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, 200, map[string]string{"status": "ok"}) })
	mux.HandleFunc("GET /api/v1/setup", a.setupStatus)
	mux.HandleFunc("POST /api/v1/setup", a.setup)
	mux.HandleFunc("POST /api/v1/auth/login", a.login)
	mux.HandleFunc("POST /api/v1/auth/logout", a.logout)
	mux.HandleFunc("POST /api/v1/auth/forgot-password", a.forgotPassword)
	mux.HandleFunc("POST /api/v1/auth/reset-password", a.resetPassword)
	mux.Handle("GET /api/v1/me", a.auth(http.HandlerFunc(a.me)))
	mux.Handle("PUT /api/v1/me/password", a.auth(http.HandlerFunc(a.changePassword)))
	mux.Handle("PUT /api/v1/me/email", a.auth(http.HandlerFunc(a.setEmail)))
	mux.Handle("GET /api/v1/settings", a.auth(http.HandlerFunc(a.userSettings)))
	mux.Handle("PUT /api/v1/settings", a.auth(http.HandlerFunc(a.updateUserSettings)))
	mux.Handle("GET /api/v1/about", a.auth(http.HandlerFunc(a.about)))
	mux.Handle("GET /api/v1/libraries", a.auth(http.HandlerFunc(a.libraries)))
	mux.Handle("GET /api/v1/libraries/{id}/stats", a.auth(http.HandlerFunc(a.libraryStats)))
	mux.Handle("GET /api/v1/libraries/{id}/folders/{folderId}/stats", a.auth(http.HandlerFunc(a.folderStats)))
	mux.Handle("GET /api/v1/libraries/{id}/entries", a.auth(http.HandlerFunc(a.entries)))
	mux.Handle("GET /api/v1/libraries/{id}/folders/{folderId}", a.auth(http.HandlerFunc(a.folder)))
	mux.Handle("GET /api/v1/libraries/{id}/folders/{folderId}/entries", a.auth(http.HandlerFunc(a.folderEntries)))
	mux.Handle("GET /api/v1/libraries/{id}/folders/{folderId}/media", a.auth(http.HandlerFunc(a.folderMedia)))
	mux.Handle("GET /api/v1/libraries/{id}/media/neighbors", a.auth(http.HandlerFunc(a.mediaNeighbors)))
	mux.Handle("GET /api/v1/libraries/{id}/media", a.auth(http.HandlerFunc(a.libraryMedia)))
	mux.Handle("GET /api/v1/favorite-views", a.auth(http.HandlerFunc(a.favoriteViews)))
	mux.Handle("POST /api/v1/favorite-views", a.auth(http.HandlerFunc(a.createFavoriteView)))
	mux.Handle("PUT /api/v1/favorite-views/{viewId}", a.auth(http.HandlerFunc(a.updateFavoriteView)))
	mux.Handle("DELETE /api/v1/favorite-views/{viewId}", a.auth(http.HandlerFunc(a.deleteFavoriteView)))
	mux.Handle("GET /api/v1/favorite-views/{viewId}/media", a.auth(http.HandlerFunc(a.favoriteViewMedia)))
	mux.Handle("GET /api/v1/favorite-views/{viewId}/stats", a.auth(http.HandlerFunc(a.favoriteViewStats)))
	mux.Handle("GET /api/v1/media/{id}", a.auth(http.HandlerFunc(a.media)))
	mux.Handle("GET /api/v1/media/{id}/favorite-views", a.auth(http.HandlerFunc(a.mediaFavoriteViews)))
	mux.Handle("GET /api/v1/folders/{id}/favorite-views", a.auth(http.HandlerFunc(a.folderFavoriteViews)))
	mux.Handle("PUT /api/v1/favorite-views/{viewId}/media/{id}", a.auth(http.HandlerFunc(a.favoriteMedia)))
	mux.Handle("DELETE /api/v1/favorite-views/{viewId}/media/{id}", a.auth(http.HandlerFunc(a.unfavoriteMedia)))
	mux.Handle("PUT /api/v1/favorite-views/{viewId}/folders/{folderId}", a.auth(http.HandlerFunc(a.favoriteFolder)))
	mux.Handle("DELETE /api/v1/favorite-views/{viewId}/folders/{folderId}", a.auth(http.HandlerFunc(a.unfavoriteFolder)))
	mux.Handle("GET /api/v1/media/{id}/content", a.auth(http.HandlerFunc(a.content)))
	mux.Handle("POST /api/v1/archive", a.auth(http.HandlerFunc(a.archive)))
	mux.Handle("GET /api/v1/media/{id}/play", a.auth(http.HandlerFunc(a.play)))
	mux.Handle("GET /api/v1/media/{id}/thumbnail", a.auth(http.HandlerFunc(a.thumbnail)))
	mux.Handle("GET /api/v1/media/{id}/thumbnails", a.auth(http.HandlerFunc(a.videoThumbnails)))
	mux.Handle("GET /api/v1/folders/{id}/thumbnail", a.auth(http.HandlerFunc(a.folderThumbnail)))
	mux.Handle("PATCH /api/v1/media/{id}/gps", a.auth(http.HandlerFunc(a.gps)))
	mux.Handle("PATCH /api/v1/media/{id}/details", a.auth(http.HandlerFunc(a.mediaDetails)))
	mux.Handle("GET /api/v1/media/{id}/adjust", a.auth(http.HandlerFunc(a.getMediaAdjust)))
	mux.Handle("PUT /api/v1/media/{id}/adjust", a.auth(http.HandlerFunc(a.saveMediaAdjust)))
	mux.Handle("PATCH /api/v1/media/{id}/trajectory-start", a.auth(http.HandlerFunc(a.trajectoryStart)))
	mux.Handle("PATCH /api/v1/media/{id}/trajectory-end", a.auth(http.HandlerFunc(a.trajectoryEnd)))
	mux.Handle("PATCH /api/v1/media/{id}/trajectory-name", a.auth(http.HandlerFunc(a.trajectoryName)))
	mux.Handle("PATCH /api/v1/media/bulk", a.auth(http.HandlerFunc(a.bulkMediaUpdate)))
	mux.Handle("GET /api/v1/map", a.auth(http.HandlerFunc(a.mapItems)))
	mux.Handle("GET /api/v1/map/poi", a.auth(http.HandlerFunc(a.mapPOI)))
	mux.Handle("GET /api/v1/map/view", a.auth(http.HandlerFunc(a.mapView)))
	mux.Handle("POST /api/v1/admin/libraries", a.auth(a.admin(http.HandlerFunc(a.createLibrary))))
	mux.Handle("PUT /api/v1/admin/libraries/{id}", a.auth(a.admin(http.HandlerFunc(a.updateLibrary))))
	mux.Handle("POST /api/v1/admin/libraries/{id}/move-path", a.auth(a.admin(http.HandlerFunc(a.moveLibraryPath))))
	mux.Handle("DELETE /api/v1/admin/libraries/{id}", a.auth(a.admin(http.HandlerFunc(a.deleteLibrary))))
	mux.Handle("POST /api/v1/admin/libraries/{id}/scan", a.auth(a.admin(http.HandlerFunc(a.scanLibrary))))
	mux.Handle("POST /api/v1/admin/libraries/{id}/metadata/renew", a.auth(a.admin(http.HandlerFunc(a.metadataRenew))))
	mux.Handle("POST /api/v1/admin/libraries/{id}/thumbnails", a.auth(a.admin(http.HandlerFunc(a.thumbnailLibrary))))
	mux.Handle("GET /api/v1/admin/scheduled-tasks", a.auth(a.admin(http.HandlerFunc(a.scheduledTasks))))
	mux.Handle("POST /api/v1/admin/scheduled-tasks", a.auth(a.admin(http.HandlerFunc(a.createScheduledTask))))
	mux.Handle("PUT /api/v1/admin/scheduled-tasks/{id}", a.auth(a.admin(http.HandlerFunc(a.updateScheduledTask))))
	mux.Handle("DELETE /api/v1/admin/scheduled-tasks/{id}", a.auth(a.admin(http.HandlerFunc(a.deleteScheduledTask))))
	mux.Handle("GET /api/v1/admin/jobs", a.auth(a.admin(http.HandlerFunc(a.jobsList))))
	mux.Handle("GET /api/v1/admin/logs", a.auth(a.admin(http.HandlerFunc(a.logs))))
	mux.Handle("GET /api/v1/admin/logs/download", a.auth(a.admin(http.HandlerFunc(a.downloadLogs))))
	mux.Handle("DELETE /api/v1/admin/logs", a.auth(a.admin(http.HandlerFunc(a.clearLogs))))
	mux.Handle("POST /api/v1/admin/jobs/{id}/pause", a.auth(a.admin(http.HandlerFunc(a.pauseJob))))
	mux.Handle("POST /api/v1/admin/jobs/{id}/resume", a.auth(a.admin(http.HandlerFunc(a.resumeJob))))
	mux.Handle("POST /api/v1/admin/jobs/{id}/cancel", a.auth(a.admin(http.HandlerFunc(a.cancelJob))))
	mux.Handle("POST /api/v1/admin/thumbnails/orphans", a.auth(a.admin(http.HandlerFunc(a.cleanupOrphanThumbnails))))
	mux.Handle("POST /api/v1/admin/db/vacuum", a.auth(a.admin(http.HandlerFunc(a.vacuumDB))))
	mux.Handle("POST /api/v1/admin/shutdown", a.auth(a.admin(http.HandlerFunc(a.shutdown))))
	mux.Handle("GET /api/v1/admin/users", a.auth(a.admin(http.HandlerFunc(a.users))))
	mux.Handle("POST /api/v1/admin/users", a.auth(a.admin(http.HandlerFunc(a.createUser))))
	mux.Handle("PUT /api/v1/admin/users/{id}", a.auth(a.admin(http.HandlerFunc(a.updateUser))))
	mux.Handle("GET /api/v1/admin/libraries/{id}/access", a.auth(a.admin(http.HandlerFunc(a.libraryAccess))))
	mux.Handle("PUT /api/v1/admin/libraries/{id}/access/{userId}", a.auth(a.admin(http.HandlerFunc(a.setAccess))))
	mux.Handle("POST /api/v1/admin/import/emby", a.auth(a.admin(http.HandlerFunc(a.importEmby))))
	mux.Handle("GET /api/v1/admin/filesystem", a.auth(a.admin(http.HandlerFunc(a.filesystem))))
	mux.Handle("GET /api/v1/admin/settings", a.auth(a.admin(http.HandlerFunc(a.getSettings))))
	mux.Handle("GET /api/v1/admin/hidden-folders", a.auth(a.admin(http.HandlerFunc(a.hiddenFolders))))
	mux.Handle("PUT /api/v1/admin/folders/{id}/show-as-child", a.auth(a.admin(http.HandlerFunc(a.setFolderShowAsChild))))
	mux.Handle("PUT /api/v1/admin/settings", a.auth(a.admin(http.HandlerFunc(a.updateSettings))))
	mux.HandleFunc("GET /swagger", a.swaggerRedirect)
	mux.HandleFunc("GET /swagger/", a.swaggerUI)
	mux.HandleFunc("GET /swagger/openapi.yaml", a.swaggerSpec)
	return logRequests(securityHeaders(cors(mux)))
}

func (a *API) setupStatus(w http.ResponseWriter, r *http.Request) {
	applog.Printf(applog.Info, "setup status probe from %s", remoteAddr(r))
	required, err := a.Store.SetupRequired(r.Context())
	if err != nil {
		problem(w, http.StatusInternalServerError, "could not read setup status")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"required": required})
}

func (a *API) setup(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Login    string `json:"login"`
		Password string `json:"password"`
	}
	if json.NewDecoder(r.Body).Decode(&input) != nil {
		problem(w, http.StatusBadRequest, "invalid JSON")
		return
	}
	login := normalizeLogin(input.Login)
	if !validLogin(login) {
		problem(w, http.StatusBadRequest, "login must contain 3 to 64 letters, numbers, dots, dashes, or underscores")
		return
	}
	if !validatePassword(w, input.Password) {
		return
	}
	user := domain.User{ID: domain.InvalidID, Login: login, Role: domain.RoleAdmin}
	user, err := a.Store.CreateInitialAdmin(r.Context(), user, input.Password)
	if err != nil {
		if errors.Is(err, store.ErrConflict) {
			problem(w, http.StatusConflict, "initial setup is already complete")
			return
		}
		problem(w, http.StatusInternalServerError, "could not create administrator")
		return
	}
	writeJSON(w, http.StatusCreated, user)
}

func (a *API) login(w http.ResponseWriter, r *http.Request) {
	var input struct{ Login, Password string }
	if json.NewDecoder(r.Body).Decode(&input) != nil {
		problem(w, 400, "invalid JSON")
		return
	}
	login := normalizeLogin(input.Login)
	applog.Printf(applog.Info, "login attempt for %q from %s", login, remoteAddr(r))
	user, err := a.Store.Authenticate(r.Context(), login, input.Password)
	if err != nil {
		applog.Printf(applog.Warn, "failed login for %q from %s", login, remoteAddr(r))
		problem(w, 401, "invalid credentials")
		return
	}
	applog.Printf(applog.Info, "session started for user %q (id %d) from %s", user.Login, user.ID, remoteAddr(r))
	now := time.Now()
	sessionMaxAge := time.Duration(a.serverSettings(r.Context()).SessionMaxAgeHours) * time.Hour
	token := jwt.NewWithClaims(jwt.SigningMethodHS256, claims{UserID: user.ID, Role: user.Role,
		RegisteredClaims: jwt.RegisteredClaims{IssuedAt: jwt.NewNumericDate(now), ExpiresAt: jwt.NewNumericDate(now.Add(sessionMaxAge))}})
	signed, err := token.SignedString(a.JWTSecret)
	if err != nil {
		problem(w, 500, "could not create token")
		return
	}
	secureCookie := r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
	http.SetCookie(w, &http.Cookie{Name: "media_session", Value: signed, Path: "/", HttpOnly: true,
		SameSite: http.SameSiteStrictMode, Secure: secureCookie, MaxAge: int(sessionMaxAge.Seconds())})
	writeJSON(w, 200, map[string]any{"user": user})
}

func (a *API) logout(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, &http.Cookie{Name: "media_session", Value: "", Path: "/", HttpOnly: true,
		SameSite: http.SameSiteStrictMode, Secure: r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https"), MaxAge: -1})
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (a *API) me(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	user, err := a.Store.User(r.Context(), p.ID)
	if err != nil {
		problem(w, 404, "user not found")
		return
	}
	writeJSON(w, 200, user)
}

func (a *API) about(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"product":        "Media Library",
		"version":        a.Version,
		"revision":       a.Revision,
		"buildDate":      a.BuildDate,
		"goVersion":      runtime.Version(),
		"gatewayEnabled": a.GatewayEnabled,
	})
}

func (a *API) changePassword(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	var input struct {
		Current string `json:"currentPassword"`
		New     string `json:"newPassword"`
	}
	if json.NewDecoder(r.Body).Decode(&input) != nil {
		problem(w, http.StatusBadRequest, "invalid JSON")
		return
	}
	if !validatePassword(w, input.New) {
		return
	}
	user, err := a.Store.User(r.Context(), p.ID)
	if err != nil {
		problem(w, http.StatusNotFound, "user not found")
		return
	}
	if bcrypt.CompareHashAndPassword([]byte(user.PasswordHash), []byte(input.Current)) != nil {
		problem(w, http.StatusForbidden, "current password is incorrect")
		return
	}
	if err := a.Store.UpdatePassword(r.Context(), p.ID, input.New); err != nil {
		problem(w, http.StatusInternalServerError, "could not update password")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (a *API) setEmail(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	var input struct {
		Email string `json:"email"`
	}
	if json.NewDecoder(r.Body).Decode(&input) != nil {
		problem(w, http.StatusBadRequest, "invalid JSON")
		return
	}
	email := strings.ToLower(strings.TrimSpace(input.Email))
	if email != "" && !validEmail(email) {
		problem(w, http.StatusBadRequest, "enter a valid email address")
		return
	}
	if err := a.Store.SetUserEmail(r.Context(), p.ID, email); err != nil {
		if errors.Is(err, store.ErrConflict) {
			problem(w, http.StatusConflict, "this email is already in use by another account")
			return
		}
		if errors.Is(err, store.ErrNotFound) {
			problem(w, http.StatusNotFound, "user not found")
			return
		}
		problem(w, http.StatusInternalServerError, "could not save email")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"email": email})
}

func (a *API) forgotPassword(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Email string `json:"email"`
	}
	if json.NewDecoder(r.Body).Decode(&input) != nil {
		problem(w, http.StatusBadRequest, "invalid JSON")
		return
	}
	email := strings.ToLower(strings.TrimSpace(input.Email))
	if !validEmail(email) {
		problem(w, http.StatusBadRequest, "enter a valid email address")
		return
	}
	settings := a.serverSettings(r.Context())
	smtp := settings.SMTP()
	if !smtp.Enabled() {
		writeJSON(w, http.StatusOK, map[string]any{"sent": false, "reason": "smtpNotConfigured"})
		return
	}
	user, err := a.Store.UserByEmail(r.Context(), email)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]bool{"sent": true})
		return
	}
	token := passwordResetToken()
	expiresAt := time.Now().UTC().Add(time.Hour)
	if err := a.Store.CreatePasswordResetToken(r.Context(), user.ID, hashToken(token), expiresAt); err != nil {
		problem(w, http.StatusInternalServerError, "could not create a reset link")
		return
	}
	link := a.appBaseURL(r, settings) + "/reset?token=" + url.QueryEscape(token)
	body := "A password reset was requested for your " + a.appName() + " account.\n\n" +
		"Open this link to choose a new password (valid for one hour):\n\n" + link + "\n\n" +
		"If you did not request this, you can safely ignore this email."
	if err := smtp.Send(user.Email, "Password reset for "+a.appName(), body); err != nil {
		applog.Printf(applog.Error, "password reset email to %q failed: %v", user.Email, err)
		writeJSON(w, http.StatusOK, map[string]bool{"sent": true})
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"sent": true})
}

func (a *API) resetPassword(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Token    string `json:"token"`
		Password string `json:"password"`
	}
	if json.NewDecoder(r.Body).Decode(&input) != nil {
		problem(w, http.StatusBadRequest, "invalid JSON")
		return
	}
	if !validatePassword(w, input.Password) {
		return
	}
	if strings.TrimSpace(input.Token) == "" {
		problem(w, http.StatusBadRequest, "reset token is missing")
		return
	}
	userID, err := a.Store.ConsumePasswordResetToken(r.Context(), hashToken(input.Token))
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			problem(w, http.StatusBadRequest, "this reset link is invalid or has expired")
			return
		}
		problem(w, http.StatusInternalServerError, "could not use the reset link")
		return
	}
	if err := a.Store.UpdatePassword(r.Context(), userID, input.Password); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			problem(w, http.StatusBadRequest, "this reset link is invalid or has expired")
			return
		}
		problem(w, http.StatusInternalServerError, "could not update password")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func passwordResetToken() string {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return ""
	}
	return hex.EncodeToString(raw)
}

func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func (a *API) appBaseURL(r *http.Request, settings domain.ServerSettings) string {
	host := strings.TrimSpace(settings.PublicDNS)
	if host == "" {
		host = r.Host
	}
	if settings.HTTPSEnabled {
		return "https://" + host
	}
	return "http://" + host
}

func (a *API) appName() string {
	return "Media Library"
}

func validEmail(value string) bool {
	if len(value) < 3 || len(value) > 254 || !strings.Contains(value, "@") {
		return false
	}
	// Addresses end up in SMTP commands and mail headers: no whitespace or
	// control characters (CR/LF would allow header injection).
	for _, character := range value {
		if character <= ' ' || character == 0x7f {
			return false
		}
	}
	at := strings.LastIndex(value, "@")
	domainPart := value[at+1:]
	if at == 0 || domainPart == "" || !strings.Contains(domainPart, ".") {
		return false
	}
	return true
}

func (a *API) userSettings(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	settings, err := a.Store.UserSettings(r.Context(), p.ID)
	if err != nil {
		problem(w, http.StatusInternalServerError, "could not read user settings")
		return
	}
	if light, ok := normalizeMapTileSource(settings.MapTileProviderLight, false); ok {
		settings.MapTileProviderLight = light
	}
	if dark, ok := normalizeMapTileSource(settings.MapTileProviderDark, true); ok {
		settings.MapTileProviderDark = dark
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"theme":                 settings.Theme,
		"codec":                 settings.Codec,
		"zoom":                  settings.Zoom,
		"dateFormat":            settings.DateFormat,
		"streamChunkSize":       settings.StreamChunkSize,
		"language":              settings.Language,
		"defaultThumbImage":     settings.DefaultThumbImage,
		"defaultThumbVideo":     settings.DefaultThumbVideo,
		"defaultThumbFolder":    settings.DefaultThumbFolder,
"mapTileProviderLight":  settings.MapTileProviderLight,
		"mapTileProviderDark":   settings.MapTileProviderDark,
		"mapMaxZoom":            settings.MapMaxZoom,
		"mapTileProviders":      a.mapTileProvidersJSON(r.Context()),
		"poiProviderLight":      settings.POIProviderLight,
		"poiProviderDark":       settings.POIProviderDark,
		"poiProviders":          redactPOIProviders(a.poiProvidersJSON(r.Context())),
		"thumbMin":           settings.ThumbMin,
		"thumbMax":           settings.ThumbMax,
		"playCacheForward":   settings.PlayCacheForward,
		"playCacheBackward":  settings.PlayCacheBackward,
		"playCacheKeep":      settings.PlayCacheKeep,
		"showTranscodeReason":    settings.ShowTranscodeReason,
	})
}

// poiProvidersJSON returns the POI provider options as a shallow copy that is
// always a non-nil map, so the JSON payload is stable for all clients.
func (a *API) poiProvidersJSON(ctx context.Context) map[string]map[string]string {
	providers := a.serverSettings(ctx).POIProviders
	if providers == nil {
		return map[string]map[string]string{"overpass": {}}
	}
	copy := make(map[string]map[string]string, len(providers))
	for id, options := range providers {
		if options == nil {
			options = map[string]string{}
		}
		copy[id] = options
	}
	if _, ok := copy["overpass"]; !ok {
		copy["overpass"] = map[string]string{}
	}
	return copy
}

// redactPOIProviders blanks the POI provider credentials for non-admin
// payloads. POI lookups are proxied by the server, so the browser never needs
// the Geoapify key or the Mapbox token; only the provider ids are kept.
func redactPOIProviders(providers map[string]map[string]string) map[string]map[string]string {
	out := make(map[string]map[string]string, len(providers))
	for id, options := range providers {
		clean := make(map[string]string, len(options))
		for key, value := range options {
			if key == "apiKey" || key == "token" {
				value = ""
			}
			clean[key] = value
		}
		out[id] = clean
	}
	return out
}

// mapTileProvidersJSON returns the provider options as a shallow copy that is
// always a non-nil map, so the JSON payload is stable for all clients.
func (a *API) mapTileProvidersJSON(ctx context.Context) map[string]map[string]string {
	providers := a.serverSettings(ctx).MapTileProviders
	if providers == nil {
		return map[string]map[string]string{}
	}
	copy := make(map[string]map[string]string, len(providers))
	for id, options := range providers {
		if options == nil {
			options = map[string]string{}
		}
		copy[id] = options
	}
	return copy
}

func (a *API) updateUserSettings(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	var input struct {
		Theme              string `json:"theme"`
		Codec              string `json:"codec"`
		Zoom               int    `json:"zoom"`
		DateFormat         string `json:"dateFormat"`
		Language           string `json:"language"`
		StreamChunkSize    int    `json:"streamChunkSize"`
		DefaultThumbImage  string `json:"defaultThumbImage"`
		DefaultThumbVideo  string `json:"defaultThumbVideo"`
		DefaultThumbFolder string `json:"defaultThumbFolder"`
		MapTileProviderLight string `json:"mapTileProviderLight"`
		MapTileProviderDark  string `json:"mapTileProviderDark"`
		MapMaxZoom           int    `json:"mapMaxZoom"`
		POIProviderLight     string `json:"poiProviderLight"`
		POIProviderDark      string `json:"poiProviderDark"`
		ThumbMin             int    `json:"thumbMin"`
		ThumbMax             int    `json:"thumbMax"`
		LegacyThumbMin       int    `json:"mapThumbMin"`
		LegacyThumbMax       int    `json:"mapThumbMax"`
		// Pointers: 0 is a real choice (no caching), so only an absent field
		// falls back to the default.
		PlayCacheForward  *int `json:"playCacheForward"`
		PlayCacheBackward *int `json:"playCacheBackward"`
		PlayCacheKeep     *int `json:"playCacheKeep"`
		ShowTranscodeReason   *bool `json:"showTranscodeReason"`
	}
	if json.NewDecoder(r.Body).Decode(&input) != nil {
		problem(w, http.StatusBadRequest, "invalid JSON")
		return
	}
	input.Theme = strings.TrimSpace(input.Theme)
	if input.Theme != "light" && input.Theme != "dark" && input.Theme != "system" && input.Theme != "forest" {
		problem(w, http.StatusBadRequest, "theme must be light, dark, forest, or system")
		return
	}
	schema, err := transcode.ParseSchema(input.Codec)
	if err != nil {
		problem(w, http.StatusBadRequest, "codec must be a valid transcode schema (e.g. h264-aac-mp4, vp9-opus-webm)")
		return
	}
	zoom := input.Zoom
	if zoom == 0 {
		zoom = 100
	}
	if zoom < 80 || zoom > 140 {
		problem(w, http.StatusBadRequest, "zoom must be between 80 and 140")
		return
	}
	chunk := input.StreamChunkSize
	if chunk == 0 {
		chunk = domain.DefaultUserSettings().StreamChunkSize
	}
	if chunk < 1 || chunk > 10000 {
		problem(w, http.StatusBadRequest, "stream chunk size must be between 1 and 10000")
		return
	}
	thumbs := domain.DefaultUserSettings()
	thumbs.DefaultThumbImage, err = normalizeDefaultThumb(input.DefaultThumbImage)
	if err != nil {
		problem(w, http.StatusBadRequest, err.Error())
		return
	}
	thumbs.DefaultThumbVideo, err = normalizeDefaultThumb(input.DefaultThumbVideo)
	if err != nil {
		problem(w, http.StatusBadRequest, err.Error())
		return
	}
	thumbs.DefaultThumbFolder, err = normalizeDefaultThumb(input.DefaultThumbFolder)
	if err != nil {
		problem(w, http.StatusBadRequest, err.Error())
		return
	}
	lightSource, ok := normalizeMapTileSource(input.MapTileProviderLight, false)
	if !ok {
		problem(w, http.StatusBadRequest, "light map tile source must be osm, esri, esri:satellite, carto, carto:voyager, carto:light, mapy:basic, mapy:outdoor, mapy:winter, or mapy:aerial")
		return
	}
	darkSource, ok := normalizeMapTileSource(input.MapTileProviderDark, true)
	if !ok {
		problem(w, http.StatusBadRequest, "dark map tile source must be osm, esri, esri:satellite, carto, carto:voyager, carto:dark, mapy:basic, mapy:outdoor, mapy:winter, or mapy:aerial")
		return
	}
	maxZoom := input.MapMaxZoom
	if maxZoom == 0 {
		maxZoom = domain.DefaultUserSettings().MapMaxZoom
	}
	if maxZoom < 1 || maxZoom > 24 {
		problem(w, http.StatusBadRequest, "map max zoom must be between 1 and 24")
		return
	}
	lightPOI, ok := normalizePOISource(input.POIProviderLight)
	if !ok {
		problem(w, http.StatusBadRequest, "light POI source must be overpass, geoapify, or mapbox")
		return
	}
	darkPOI, ok := normalizePOISource(input.POIProviderDark)
	if !ok {
		problem(w, http.StatusBadRequest, "dark POI source must be overpass, geoapify, or mapbox")
		return
	}
	thumbMin := input.ThumbMin
	if thumbMin == 0 {
		thumbMin = input.LegacyThumbMin
	}
	if thumbMin == 0 {
		thumbMin = domain.DefaultUserSettings().ThumbMin
	}
	if thumbMin < 40 || thumbMin > 640 {
		problem(w, http.StatusBadRequest, "thumbnail min must be between 40 and 640")
		return
	}
	thumbMax := input.ThumbMax
	if thumbMax == 0 {
		thumbMax = input.LegacyThumbMax
	}
	if thumbMax < 0 || thumbMax > 640 {
		problem(w, http.StatusBadRequest, "thumbnail max must be 0 (no cap) or between 40 and 640")
		return
	}
	if thumbMax > 0 && thumbMax < thumbMin {
		problem(w, http.StatusBadRequest, "thumbnail max must not be below the min")
		return
	}
	playForward, err := playCacheCount(input.PlayCacheForward, domain.DefaultUserSettings().PlayCacheForward, "play cache forward")
	if err != nil {
		problem(w, http.StatusBadRequest, err.Error())
		return
	}
	playBackward, err := playCacheCount(input.PlayCacheBackward, domain.DefaultUserSettings().PlayCacheBackward, "play cache backward")
	if err != nil {
		problem(w, http.StatusBadRequest, err.Error())
		return
	}
	playKeep, err := playCacheCount(input.PlayCacheKeep, domain.DefaultUserSettings().PlayCacheKeep, "play cache keep")
	if err != nil {
		problem(w, http.StatusBadRequest, err.Error())
		return
	}
	showTranscodeReason := domain.DefaultUserSettings().ShowTranscodeReason
	if input.ShowTranscodeReason != nil {
		showTranscodeReason = *input.ShowTranscodeReason
	}
	settings := domain.UserSettings{Theme: input.Theme, Codec: schema.ID, Zoom: zoom, DateFormat: input.DateFormat, StreamChunkSize: chunk,
		DefaultThumbImage: thumbs.DefaultThumbImage, DefaultThumbVideo: thumbs.DefaultThumbVideo, DefaultThumbFolder: thumbs.DefaultThumbFolder, Language: input.Language,
		MapTileProviderLight: lightSource, MapTileProviderDark: darkSource, MapMaxZoom: maxZoom,
		POIProviderLight: lightPOI, POIProviderDark: darkPOI,
		ThumbMin: thumbMin, ThumbMax: thumbMax,
		PlayCacheForward: playForward, PlayCacheBackward: playBackward, PlayCacheKeep: playKeep,
		ShowTranscodeReason: showTranscodeReason}
	settings.DateFormat = normalizeDateFormat(settings.DateFormat)
	settings.Language = normalizeLanguage(settings.Language)
	if err := a.Store.SaveUserSettings(r.Context(), p.ID, settings); err != nil {
		problem(w, http.StatusInternalServerError, "could not save user settings")
		return
	}
	writeJSON(w, http.StatusOK, settings)
}

// playCacheCount validates a play-mode cache count: any integer from 0 up, or
// domain.PlayCacheUnlimited. An absent value takes the default.
func playCacheCount(value *int, fallback int, name string) (int, error) {
	if value == nil {
		return fallback, nil
	}
	if *value < domain.PlayCacheUnlimited {
		return 0, fmt.Errorf("%s must be 0 or more, or %d for unlimited", name, domain.PlayCacheUnlimited)
	}
	return *value, nil
}

// normalizeMapTileSource validates and normalizes a user-chosen map tile
// source (provider or provider:sub-provider) for a mode. Empty values fall
// back to the keyless OSM provider; a bare "carto" becomes "carto:voyager".
// Mapy.com map sets (basic, outdoor, winter, aerial) are valid in both modes.
func normalizeMapTileSource(value string, dark bool) (string, bool) {
	value = strings.TrimSpace(value)
	switch value {
	case "", "osm", "esri", "carto", "carto:voyager", "esri:satellite", "mapy:basic", "mapy:outdoor", "mapy:winter", "mapy:aerial":
		if value == "carto" {
			value = "carto:voyager"
		}
		return value, true
	}
	if dark && value == "carto:dark" || !dark && value == "carto:light" {
		return value, true
	}
	return "", false
}

// normalizePOISource validates a user-chosen POI provider id. Empty falls back
// to the keyless Overpass provider; else the id must be one of the fixed set.
func normalizePOISource(value string) (string, bool) {
	value = strings.TrimSpace(value)
	switch value {
	case "", "overpass":
		return "overpass", true
	}
	if value == "geoapify" || value == "mapbox" {
		return value, true
	}
	return "", false
}

// normalizeDefaultThumb validates a default-thumbnail picture id. The catalog
// of ids lives in the web UI; unknown ids fall back to the default there, so
// the backend only checks the shape.
func normalizeDefaultThumb(value string) (string, error) {
	value = strings.ToLower(strings.TrimSpace(value))
	if value == "" {
		return "mountains", nil
	}
	if len(value) > 32 {
		return "", errors.New("default thumbnail picture id is too long")
	}
	for _, character := range value {
		if character >= 'a' && character <= 'z' || character >= '0' && character <= '9' || character == '-' {
			continue
		}
		return "", errors.New("default thumbnail picture id may only contain lowercase letters, digits, and dashes")
	}
	return value, nil
}

func normalizeDateFormat(value string) string {
	value = strings.ToLower(strings.TrimSpace(value))
	switch value {
	case "iso", "dmy", "dmy-ss", "mdy", "mdy-ss":
		return value
	default:
		return "auto"
	}
}

func (a *API) libraries(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	items, err := a.Store.LibrariesForUser(r.Context(), p.ID, p.Role == domain.RoleAdmin)
	if err != nil {
		problem(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, items)
}

func (a *API) folderMedia(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	folderID, ok := pathID(w, r, "folderId")
	if !ok {
		return
	}
	if !a.requireRead(w, r, p, id) || !a.requireFolderVisible(w, r, p, folderID) {
		return
	}
	items, err := a.Store.MediaForFolder(r.Context(), p.ID, id, folderID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			problem(w, http.StatusNotFound, "folder not found in library")
			return
		}
		problem(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, items)
}

// mediaNeighbors returns an anchor media plus a bounded before/after window in
// a name- or date-sorted scope. It backs the viewer's root= navigation so the
// client never has to fetch an entire subtree to walk the list one item at a
// time. Scopes: folder=0/"all" (whole library) or a folder subtree. The sort
// keyset mirrors the client sortMedia ordering.
func (a *API) mediaNeighbors(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	if !a.requireRead(w, r, p, id) {
		return
	}
	query := r.URL.Query()
	anchorID, err := strconv.Atoi(query.Get("anchor"))
	if err != nil || anchorID <= 0 {
		problem(w, 400, "anchor media id is required")
		return
	}
	folderID := 0
	if raw := query.Get("folder"); raw != "" && raw != "0" && raw != "all" {
		parsed, parseErr := strconv.Atoi(raw)
		if parseErr != nil || parsed <= 0 {
			problem(w, 400, "folder must be a positive folder id, 0, or \"all\"")
			return
		}
		folderID = parsed
		// A folder of another library is "not found"; a hidden one is denied.
		if _, err := a.Store.FolderChain(r.Context(), id, folderID); err != nil {
			if errors.Is(err, store.ErrNotFound) {
				problem(w, http.StatusNotFound, "folder not found in library")
				return
			}
			problem(w, http.StatusInternalServerError, err.Error())
			return
		}
		if !a.requireFolderVisible(w, r, p, folderID) {
			return
		}
	}
	sort := query.Get("sort")
	switch sort {
	case "", "name", "date", "date-asc":
	default:
		problem(w, 400, "sort must be one of: name, date, date-asc")
		return
	}
	if sort == "" {
		sort = "name"
	}
	kind, ok := normalizeKinds(query.Get("kind"))
	if !ok {
		problem(w, 400, "kind must be a comma list of: image, video, document")
		return
	}
	gps := query.Get("gps")
	switch gps {
	case "", "gps", "nogps":
	default:
		problem(w, 400, "gps must be one of: gps, nogps")
		return
	}
	before, after := 1, 1
	if raw := query.Get("before"); raw != "" {
		before, err = strconv.Atoi(raw)
		if err != nil || before < 0 || before > 50 {
			problem(w, 400, "before must be an integer between 0 and 50")
			return
		}
	}
	if raw := query.Get("after"); raw != "" {
		after, err = strconv.Atoi(raw)
		if err != nil || after < 0 || after > 50 {
			problem(w, 400, "after must be an integer between 0 and 50")
			return
		}
	}
	// The scope and the anchor are caller-supplied: a folder of another
	// library or an unreadable anchor would otherwise leak media the user has
	// no access to.
	if folderID > 0 {
		if _, err := a.Store.FolderChain(r.Context(), id, folderID); err != nil {
			if errors.Is(err, store.ErrNotFound) {
				problem(w, http.StatusNotFound, "folder not found in library")
				return
			}
			problem(w, 500, err.Error())
			return
		}
	}
	if !a.requireMediaRead(w, r, p, anchorID) {
		return
	}
	result, err := a.Store.MediaNeighbors(r.Context(), p.ID, id, folderID, anchorID, sort, kind, gps, before, after)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			problem(w, http.StatusNotFound, "media not found")
			return
		}
		problem(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, result)
}

func (a *API) libraryStats(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	if !a.requireRead(w, r, p, id) {
		return
	}
	stats, err := a.Store.LibraryStats(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			problem(w, http.StatusNotFound, "library not found")
			return
		}
		problem(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, stats)
}

func (a *API) folderStats(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	folderID, ok := pathID(w, r, "folderId")
	if !ok {
		return
	}
	if !a.requireRead(w, r, p, id) || !a.requireFolderVisible(w, r, p, folderID) {
		return
	}
	stats, err := a.Store.FolderStats(r.Context(), p.ID, id, folderID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			problem(w, http.StatusNotFound, "folder not found in library")
			return
		}
		problem(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, stats)
}

func (a *API) favoriteViewStats(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	viewID, ok := pathID(w, r, "viewId")
	if !ok {
		return
	}
	stats, err := a.Store.FavoriteViewStats(r.Context(), p.ID, viewID, p.Role == domain.RoleAdmin)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			problem(w, http.StatusNotFound, "favorite view not found")
			return
		}
		problem(w, statusFor(err), "could not compute favorite view statistics")
		return
	}
	writeJSON(w, http.StatusOK, stats)
}

func pageSlice[T any](r *http.Request, items []T) []T {
	q := r.URL.Query()
	if q.Get("offset") == "" && q.Get("limit") == "" {
		return items
	}
	offset, _ := strconv.Atoi(q.Get("offset"))
	limit, _ := strconv.Atoi(q.Get("limit"))
	if offset < 0 {
		offset = 0
	}
	if offset > len(items) {
		offset = len(items)
	}
	items = items[offset:]
	if limit > 0 && limit < len(items) {
		items = items[:limit]
	}
	return items
}

func (a *API) entries(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	if !a.requireRead(w, r, p, id) {
		return
	}
	items, err := a.Store.Entries(r.Context(), p.ID, id, "")
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			problem(w, http.StatusNotFound, "library not found")
			return
		}
		problem(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, pageSlice(r, items))
}

func (a *API) folderEntries(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	folderID, ok := pathID(w, r, "folderId")
	if !ok {
		return
	}
	if !a.requireRead(w, r, p, id) || !a.requireFolderVisible(w, r, p, folderID) {
		return
	}
	result, err := a.Store.EntriesForFolder(r.Context(), p.ID, id, folderID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			problem(w, http.StatusNotFound, "folder not found in library")
			return
		}
		problem(w, http.StatusInternalServerError, err.Error())
		return
	}
	result.Entries = pageSlice(r, result.Entries)
	writeJSON(w, http.StatusOK, result)
}

func (a *API) folder(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	folderID, ok := pathID(w, r, "folderId")
	if !ok {
		return
	}
	if !a.requireRead(w, r, p, id) || !a.requireFolderVisible(w, r, p, folderID) {
		return
	}
	if _, err := a.Store.FolderChain(r.Context(), id, folderID); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			problem(w, http.StatusNotFound, "folder not found in library")
			return
		}
		problem(w, http.StatusInternalServerError, err.Error())
		return
	}
	folder, err := a.Store.Folder(r.Context(), folderID)
	if err != nil {
		problem(w, http.StatusNotFound, "folder not found")
		return
	}
	writeJSON(w, http.StatusOK, folder)
}

func (a *API) libraryMedia(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	if !a.requireRead(w, r, p, id) {
		return
	}
	items, err := a.Store.MediaForLibrary(r.Context(), p.ID, id)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			problem(w, http.StatusNotFound, "library not found")
			return
		}
		problem(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, items)
}

func (a *API) media(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	item, err := a.Store.Media(r.Context(), id)
	if err != nil {
		problem(w, 404, "media not found")
		return
	}
	if !a.requireMediaRead(w, r, p, item.ID) {
		return
	}
	item = a.withFavorite(r.Context(), p, item)
	writeJSON(w, 200, item)
}

func (a *API) favoriteViews(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	views, err := a.Store.FavoriteViews(r.Context(), p.ID)
	if err != nil {
		problem(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, views)
}

func (a *API) mediaFavoriteViews(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	mediaID, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	if !a.requireMediaRead(w, r, p, mediaID) {
		return
	}
	views, err := a.Store.FavoriteViewsForMedia(r.Context(), p.ID, mediaID)
	if err != nil {
		problem(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, views)
}

func (a *API) folderFavoriteViews(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	folderID, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	views, err := a.Store.FavoriteViewsForFolder(r.Context(), p.ID, folderID)
	if err != nil {
		problem(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, views)
}

func (a *API) createFavoriteView(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	var input struct {
		Name string `json:"name"`
	}
	if json.NewDecoder(r.Body).Decode(&input) != nil {
		problem(w, 400, "invalid JSON")
		return
	}
	view, err := a.Store.CreateFavoriteView(r.Context(), p.ID, input.Name)
	if err != nil {
		problem(w, 400, "favorite view name is required")
		return
	}
	writeJSON(w, http.StatusCreated, view)
}

func (a *API) updateFavoriteView(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	viewID, ok := pathID(w, r, "viewId")
	if !ok {
		return
	}
	var input struct {
		Name string `json:"name"`
	}
	if json.NewDecoder(r.Body).Decode(&input) != nil {
		problem(w, 400, "invalid JSON")
		return
	}
	view, err := a.Store.UpdateFavoriteView(r.Context(), p.ID, viewID, input.Name)
	if err != nil {
		problem(w, statusFor(err), "favorite view not found")
		return
	}
	writeJSON(w, 200, view)
}

func (a *API) deleteFavoriteView(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	viewID, ok := pathID(w, r, "viewId")
	if !ok {
		return
	}
	if err := a.Store.DeleteFavoriteView(r.Context(), p.ID, viewID); err != nil {
		problem(w, statusFor(err), "favorite view not found")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *API) favoriteViewMedia(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	viewID, ok := pathID(w, r, "viewId")
	if !ok {
		return
	}
	full := r.URL.Query().Get("full") == "true"
	expand := r.URL.Query().Get("expand") == "true"
	type itemView struct {
		ID       int    `json:"id"`
		Name     string `json:"name"`
		MIMEType string `json:"mimeType,omitempty"`
		IsFolder bool   `json:"isFolder,omitempty"`
	}
	var media []domain.Media
	var err error
	if expand {
		media, err = a.Store.FavoriteMediaExpanded(r.Context(), p.ID, viewID, p.Role == domain.RoleAdmin)
	} else {
		media, err = a.Store.FavoriteMedia(r.Context(), p.ID, viewID, p.Role == domain.RoleAdmin)
	}
	if err != nil {
		problem(w, statusFor(err), "favorite view not found")
		return
	}
	if full {
		writeJSON(w, 200, media)
		return
	}
	items := []itemView{}
	folders, err := a.Store.FavoriteFolders(r.Context(), p.ID, viewID)
	if err == nil {
		admin := p.Role == domain.RoleAdmin
		for _, f := range folders {
			if readable, err := a.Store.CanReadFolder(r.Context(), p.ID, f.ID, admin); err != nil || !readable {
				continue
			}
			items = append(items, itemView{ID: f.ID, Name: f.Name, IsFolder: true})
		}
	}
	for _, m := range media {
		items = append(items, itemView{ID: m.ID, Name: m.Name, MIMEType: m.MIMEType})
	}
	writeJSON(w, 200, items)
}

func (a *API) favoriteMedia(w http.ResponseWriter, r *http.Request) {
	a.setFavorite(w, r, true)
}

func (a *API) unfavoriteMedia(w http.ResponseWriter, r *http.Request) {
	a.setFavorite(w, r, false)
}

func (a *API) setFavorite(w http.ResponseWriter, r *http.Request, favorite bool) {
	p := current(r)
	mediaID, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	if !a.requireMediaRead(w, r, p, mediaID) {
		return
	}
	viewID, ok := pathID(w, r, "viewId")
	if !ok {
		return
	}
	item, err := a.Store.SetFavorite(r.Context(), p.ID, viewID, mediaID, favorite)
	if err != nil {
		problem(w, statusFor(err), "favorite view not found")
		return
	}
	item = a.withFavorite(r.Context(), p, item)
	writeJSON(w, 200, item)
}

func (a *API) withFavorite(ctx context.Context, p principal, item domain.Media) domain.Media {
	favorite, err := a.Store.IsFavorite(ctx, p.ID, item.ID)
	if err == nil {
		item.Favorite = favorite
	}
	return item
}

func (a *API) favoriteFolder(w http.ResponseWriter, r *http.Request) {
	a.setFavoriteFolder(w, r, true)
}

func (a *API) unfavoriteFolder(w http.ResponseWriter, r *http.Request) {
	a.setFavoriteFolder(w, r, false)
}

func (a *API) setFavoriteFolder(w http.ResponseWriter, r *http.Request, favorite bool) {
	p := current(r)
	folderID, ok := pathID(w, r, "folderId")
	if !ok {
		return
	}
	viewID, ok := pathID(w, r, "viewId")
	if !ok {
		return
	}
	if favorite && !a.requireFolderRead(w, r, p, folderID) {
		return
	}
	if err := a.Store.SetFavoriteFolder(r.Context(), p.ID, viewID, folderID, favorite); err != nil {
		problem(w, statusFor(err), "favorite view not found")
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true})
}

func (a *API) gps(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	item, err := a.Store.Media(r.Context(), id)
	if err != nil {
		problem(w, 404, "media not found")
		return
	}
	if !a.requireMediaRead(w, r, p, item.ID) {
		return
	}
	var patch domain.GPSPatch
	if json.NewDecoder(r.Body).Decode(&patch) != nil {
		problem(w, 400, "invalid JSON")
		return
	}
	if patch.GPS != nil {
		canonical, ok := domain.CanonicalGPS(*patch.GPS)
		if !ok {
			problem(w, 400, "gps must use valid latitude,longitude format")
			return
		}
		patch.GPS = &canonical
	}
	item, err = a.Store.UpdateGPS(r.Context(), item.ID, patch)
	if err != nil {
		problem(w, 500, err.Error())
		return
	}
	item = a.withFavorite(r.Context(), p, item)
	writeJSON(w, 200, item)
}

func (a *API) mediaDetails(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	item, err := a.Store.Media(r.Context(), id)
	if err != nil {
		problem(w, 404, "media not found")
		return
	}
	if !a.requireMediaRead(w, r, p, item.ID) {
		return
	}
	var patch domain.MediaDetailsPatch
	if json.NewDecoder(r.Body).Decode(&patch) != nil {
		problem(w, 400, "invalid JSON")
		return
	}
	if patch.Name != nil {
		name := strings.TrimSpace(*patch.Name)
		if name == "" {
			problem(w, 400, "name is required")
			return
		}
		patch.Name = &name
	}
	if patch.GPS != nil && strings.TrimSpace(*patch.GPS) != "" {
		canonical, ok := domain.CanonicalGPS(*patch.GPS)
		if !ok {
			problem(w, 400, "gps must use valid latitude,longitude format")
			return
		}
		patch.GPS = &canonical
	}
	if patch.GPS != nil && strings.TrimSpace(*patch.GPS) == "" {
		empty := ""
		patch.GPS = &empty
	}
	if patch.TakenAt != nil {
		normalized, ok := normalizeMediaDate(*patch.TakenAt)
		if !ok {
			problem(w, 400, "takenAt must be a valid date/time")
			return
		}
		patch.TakenAt = &normalized
	}
	item, err = a.Store.UpdateMediaDetails(r.Context(), item.ID, patch)
	if err != nil {
		problem(w, 500, err.Error())
		return
	}
	item = a.withFavorite(r.Context(), p, item)
	writeJSON(w, 200, item)
}

func (a *API) getMediaAdjust(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	item, err := a.Store.Media(r.Context(), id)
	if err != nil {
		problem(w, 404, "media not found")
		return
	}
	if !a.requireMediaRead(w, r, p, item.ID) {
		return
	}
	adjust, err := a.Store.MediaAdjust(r.Context(), id)
	if err != nil {
		problem(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, adjust)
}

func (a *API) saveMediaAdjust(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	item, err := a.Store.Media(r.Context(), id)
	if err != nil {
		problem(w, 404, "media not found")
		return
	}
	if !a.requireMediaRead(w, r, p, item.ID) {
		return
	}
	var adjust domain.MediaAdjust
	if json.NewDecoder(r.Body).Decode(&adjust) != nil {
		problem(w, 400, "invalid JSON")
		return
	}
	adjust.Brightness = clamp64(adjust.Brightness, 0.2, 3.0)
	adjust.Hue = clamp64(adjust.Hue, -360, 360)
	adjust.Saturation = clamp64(adjust.Saturation, 0, 4)
	adjust.Gamma = clamp64(adjust.Gamma, 0.2, 3.0)
	adjust.Contrast = clamp64(adjust.Contrast, 0.2, 3.0)
	switch adjust.Rotation {
	case 0, 90, 180, 270:
	default:
		adjust.Rotation = ((adjust.Rotation % 360) + 360) % 360
		adjust.Rotation = (adjust.Rotation / 90) * 90
	}
	if err := a.Store.SaveMediaAdjust(r.Context(), id, adjust); err != nil {
		problem(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, adjust)
}

func clamp64(value, min, max float64) float64 {
	if value < min {
		return min
	}
	if value > max {
		return max
	}
	return value
}

func (a *API) trajectoryStart(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	item, err := a.Store.Media(r.Context(), id)
	if err != nil {
		problem(w, 404, "media not found")
		return
	}
	if !a.requireMediaRead(w, r, p, item.ID) {
		return
	}
	var body struct {
		FolderID *int  `json:"folderId"`
		Start    *bool `json:"start"`
	}
	if json.NewDecoder(r.Body).Decode(&body) != nil || body.FolderID == nil || body.Start == nil {
		problem(w, 400, "invalid JSON")
		return
	}
	if !a.requireFolderRead(w, r, p, *body.FolderID) {
		return
	}
	if err := a.Store.SetTrajectoryStart(r.Context(), *body.FolderID, id, *body.Start); err != nil {
		problem(w, 500, err.Error())
		return
	}
	start := *body.Start
	writeJSON(w, 200, struct {
		FolderID        int  `json:"folderId"`
		MediaID         int  `json:"mediaId"`
		Start           bool `json:"start"`
		TrajectoryStart bool `json:"trajectoryStart"`
	}{FolderID: *body.FolderID, MediaID: id, Start: start, TrajectoryStart: start})
}

func (a *API) trajectoryEnd(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	item, err := a.Store.Media(r.Context(), id)
	if err != nil {
		problem(w, 404, "media not found")
		return
	}
	if !a.requireMediaRead(w, r, p, item.ID) {
		return
	}
	var body struct {
		FolderID *int  `json:"folderId"`
		End      *bool `json:"end"`
	}
	if json.NewDecoder(r.Body).Decode(&body) != nil || body.FolderID == nil || body.End == nil {
		problem(w, 400, "invalid JSON")
		return
	}
	if !a.requireFolderRead(w, r, p, *body.FolderID) {
		return
	}
	if err := a.Store.SetTrajectoryEnd(r.Context(), *body.FolderID, id, *body.End); err != nil {
		problem(w, 500, err.Error())
		return
	}
	end := *body.End
	writeJSON(w, 200, struct {
		FolderID      int  `json:"folderId"`
		MediaID       int  `json:"mediaId"`
		End           bool `json:"end"`
		TrajectoryEnd bool `json:"trajectoryEnd"`
	}{FolderID: *body.FolderID, MediaID: id, End: end, TrajectoryEnd: end})
}

func (a *API) trajectoryName(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	item, err := a.Store.Media(r.Context(), id)
	if err != nil {
		problem(w, 404, "media not found")
		return
	}
	if !a.requireMediaRead(w, r, p, item.ID) {
		return
	}
	var body struct {
		FolderID *int   `json:"folderId"`
		Name     *string `json:"name"`
	}
	if json.NewDecoder(r.Body).Decode(&body) != nil || body.FolderID == nil || body.Name == nil {
		problem(w, 400, "invalid JSON")
		return
	}
	if !a.requireFolderRead(w, r, p, *body.FolderID) {
		return
	}
	if err := a.Store.SetTrajectoryName(r.Context(), *body.FolderID, id, *body.Name); err != nil {
		problem(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, struct {
		FolderID int    `json:"folderId"`
		MediaID  int    `json:"mediaId"`
		Name     string `json:"name"`
	}{FolderID: *body.FolderID, MediaID: id, Name: *body.Name})
}

func (a *API) bulkMediaUpdate(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	var patch domain.BulkMediaPatch
	if json.NewDecoder(r.Body).Decode(&patch) != nil {
		problem(w, 400, "invalid JSON")
		return
	}
	applog.Printf(applog.Debug, "bulkMediaUpdate user=%d ids=%d folders=%d gps=%v takenAt=%v shift=%v notes=%v", p.ID, len(patch.SelectedIDs), len(patch.SelectedFolders), patch.GPS != nil, patch.TakenAt != nil, patch.ShiftMinutes != nil, patch.Notes != nil)
	if patch.ShiftMinutes != nil && patch.TakenAt != nil {
		problem(w, 400, "cannot combine shiftMinutes with takenAt")
		return
	}
	// Every target must be readable, exactly like the single-item edit
	// endpoints; otherwise any user could rewrite media of other libraries.
	patch.SelectedIDs = dedupeInts(patch.SelectedIDs)
	patch.SelectedFolders = dedupeInts(patch.SelectedFolders)
	if p.Role != domain.RoleAdmin {
		for _, mediaID := range patch.SelectedIDs {
			if !a.requireMediaRead(w, r, p, mediaID) {
				return
			}
		}
		for _, folderID := range patch.SelectedFolders {
			if !a.requireFolderRead(w, r, p, folderID) {
				return
			}
		}
	}
	// Every field present is applied, in one request: GPS, then the date
	// (set or shift), then notes. Each is validated before anything is written.
	var (
		gps       string
		lat, lng  float64
		takenAt   string
		hasGPS    = patch.GPS != nil
		hasSet    = patch.TakenAt != nil
		hasShift  = patch.ShiftMinutes != nil && *patch.ShiftMinutes != 0
		hasNotes  = patch.Notes != nil
	)
	if hasGPS {
		canonical, ok := domain.CanonicalGPS(strings.TrimSpace(*patch.GPS))
		if !ok {
			problem(w, 400, "gps must use valid latitude,longitude format")
			return
		}
		gps = canonical
		lat, lng = domain.GPSCoords(canonical)
	}
	if hasSet {
		normalized, ok := normalizeMediaDate(*patch.TakenAt)
		if !ok {
			problem(w, 400, "takenAt must be a valid date/time")
			return
		}
		takenAt = normalized
	}
	if !hasGPS && !hasSet && !hasShift && !hasNotes {
		problem(w, 400, "nothing to update")
		return
	}
	storeStart := time.Now()
	merged := map[int]*domain.BulkMediaResult{}
	order := []int{}
	merge := func(batch []domain.BulkMediaResult) {
		for _, item := range batch {
			entry, ok := merged[item.ID]
			if !ok {
				copied := domain.BulkMediaResult{ID: item.ID}
				entry = &copied
				merged[item.ID] = entry
				order = append(order, item.ID)
			}
			if item.GPS != "" {
				entry.GPS = item.GPS
			}
			if item.TakenAt != "" {
				entry.TakenAt = item.TakenAt
			}
			if item.Notes != nil {
				entry.Notes = item.Notes
			}
		}
	}
	steps := []func() ([]domain.BulkMediaResult, error){}
	if hasGPS {
		steps = append(steps, func() ([]domain.BulkMediaResult, error) {
			return a.Store.BulkUpdateMediaGPS(r.Context(), patch.SelectedIDs, patch.SelectedFolders, gps, lat, lng)
		})
	}
	if hasSet {
		steps = append(steps, func() ([]domain.BulkMediaResult, error) {
			return a.Store.BulkUpdateMediaSetTime(r.Context(), patch.SelectedIDs, patch.SelectedFolders, takenAt)
		})
	} else if hasShift {
		steps = append(steps, func() ([]domain.BulkMediaResult, error) {
			return a.Store.BulkUpdateMediaShiftTime(r.Context(), patch.SelectedIDs, patch.SelectedFolders, *patch.ShiftMinutes)
		})
	}
	if hasNotes {
		notes := strings.TrimSpace(*patch.Notes)
		steps = append(steps, func() ([]domain.BulkMediaResult, error) {
			return a.Store.BulkUpdateMediaNotes(r.Context(), patch.SelectedIDs, patch.SelectedFolders, notes)
		})
	}
	for _, step := range steps {
		batch, err := step()
		if err != nil {
			applog.Printf(applog.Error, "bulkMediaUpdate store error: %v (%s)", err, time.Since(storeStart).Round(time.Millisecond))
			problem(w, 500, err.Error())
			return
		}
		merge(batch)
	}
	results := make([]domain.BulkMediaResult, 0, len(order))
	for _, id := range order {
		results = append(results, *merged[id])
	}
	applog.Printf(applog.Debug, "bulkMediaUpdate done %d items (%s)", len(results), time.Since(storeStart).Round(time.Millisecond))
	writeJSON(w, 200, results)
}

// normalizeLanguage validates the UI language setting; unknown values fall
// back to following the browser ("auto"). Stored "ru" values from before
// Russian was removed also normalize to "auto".
func normalizeLanguage(value string) string {
	switch strings.TrimSpace(value) {
	case "en":
		return "en"
	case "ua":
		return "ua"
	case "de":
		return "de"
	case "nl":
		return "nl"
	case "fi":
		return "fi"
	case "sv":
		return "sv"
	case "pl":
		return "pl"
	case "che":
		return "che"
	case "slo":
		return "slo"
	case "hu":
		return "hu"
	case "es":
		return "es"
	case "it":
		return "it"
	case "sl":
		return "sl"
	case "no":
		return "no"
	case "pt":
		return "pt"
	default:
		return "auto"
	}
}

func normalizeMediaDate(value string) (string, bool) {
	value = strings.TrimSpace(value)
	if value == "" {
		return "", true
	}
	layouts := []string{
		time.RFC3339Nano,
		"2006-01-02T15:04",
		"2006-01-02T15:04:05",
		"2006-01-02 15:04:05",
		"2006-01-02",
	}
	for _, layout := range layouts {
		if parsed, err := time.Parse(layout, value); err == nil {
			return parsed.UTC().Format(time.RFC3339), true
		}
	}
	return "", false
}

func (a *API) content(w http.ResponseWriter, r *http.Request) {
	item, file, ok := a.openMedia(w, r)
	if !ok {
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		problem(w, 500, "could not read media")
		return
	}
	w.Header().Set("Content-Type", item.MIMEType)
	// The viewer prefetches prev/next media bytes to keep play-mode paging
	// instant; private caching preserves that behavior while revalidation
	// ensures a changed file is observed after an external edit.
	w.Header().Set("Cache-Control", "private, no-cache")
	if r.URL.Query().Get("download") != "" {
		w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": item.Name}))
	}
	http.ServeContent(w, r, item.Name, info.ModTime(), file)
}

const maxArchiveFiles = 1000

func (a *API) archive(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	var input struct {
		IDs     []int `json:"ids"`
		Folders []int `json:"folders"`
	}
	if json.NewDecoder(r.Body).Decode(&input) != nil || (len(input.IDs) == 0 && len(input.Folders) == 0) {
		problem(w, http.StatusBadRequest, "media ids or folders are required")
		return
	}
	if len(input.IDs) > maxArchiveFiles || len(input.Folders) > maxArchiveFiles {
		problem(w, http.StatusBadRequest, fmt.Sprintf("too many files: %d > %d", len(input.IDs)+len(input.Folders), maxArchiveFiles))
		return
	}
	unique := dedupeInts(input.IDs)
	items, err := a.Store.MediaBatch(r.Context(), unique)
	if err != nil {
		problem(w, http.StatusInternalServerError, err.Error())
		return
	}
	if len(items) != len(unique) {
		problem(w, http.StatusNotFound, "some media items were not found")
		return
	}
	folderItems, err := a.Store.MediaInFolders(r.Context(), dedupeInts(input.Folders))
	if err != nil {
		problem(w, http.StatusInternalServerError, err.Error())
		return
	}
	seen := map[int]bool{}
	for _, item := range items {
		seen[item.ID] = true
	}
	for _, item := range folderItems {
		if !seen[item.ID] {
			seen[item.ID] = true
			items = append(items, item)
		}
	}
	if len(items) > maxArchiveFiles {
		problem(w, http.StatusBadRequest, fmt.Sprintf("too many files: %d > %d", len(items), maxArchiveFiles))
		return
	}
	for _, item := range items {
		if !a.requireMediaRead(w, r, p, item.ID) {
			return
		}
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": "media-archive.zip"}))
	archive := zip.NewWriter(w)
	defer archive.Close()
	used := map[string]bool{}
	for _, item := range items {
		file, err := os.Open(item.Path)
		if err != nil {
			continue
		}
		entry, err := archive.Create(archiveEntryName(item, used))
		if err == nil {
			_, err = io.Copy(entry, file)
		}
		file.Close()
		if err != nil {
			return
		}
	}
}

// archiveEntryName prefers the library-relative path so folder archives keep
// their on-disk structure; exact duplicates get a numeric suffix.
func archiveEntryName(item domain.Media, used map[string]bool) string {
	name := filepath.ToSlash(filepath.Clean(strings.TrimPrefix(item.RelativePath, "/")))
	base := filepath.Base(name)
	if name == "" || name == "." || base == "" || base == "/" || strings.HasPrefix(name, "../") || strings.Contains(name, "/../") {
		fallback := fmt.Sprintf("file_%d%s", item.ID, filepath.Ext(item.Name))
		name = fallback
		base = fallback
	}
	dir := filepath.Dir(name)
	stem := strings.TrimSuffix(base, filepath.Ext(base))
	candidate := name
	for suffix := 2; used[candidate]; suffix++ {
		if dir == "." || dir == "" {
			candidate = fmt.Sprintf("%s (%d)%s", stem, suffix, filepath.Ext(base))
		} else {
			candidate = fmt.Sprintf("%s (%d)%s", name[:len(name)-len(base)]+stem, suffix, filepath.Ext(base))
		}
	}
	used[candidate] = true
	return candidate
}

// servesOriginal reports whether /play streams the file unchanged: always for
// direct=1 (the browser tries the original whatever its codecs and asks for a
// transcode itself when it cannot decode it), never for transcode=1 (that
// request, also when the source already has the target codec: the browser may
// reject only this file's profile), otherwise when the advertised codecs cover
// the source video with a matching audio codec and container.
func servesOriginal(query url.Values, sourceCodec transcode.Codec, sourceAudio, mimeType string) bool {
	if query.Get("direct") == "1" {
		return true
	}
	if query.Get("transcode") == "1" {
		return false
	}
	return codecSet(query.Get("codecs"))[sourceCodec] && transcode.DirectPlayAudioSupported(sourceCodec, sourceAudio) &&
		transcode.DirectPlayContainerSupported(sourceCodec, mimeType)
}

func (a *API) play(w http.ResponseWriter, r *http.Request) {
	item, file, ok := a.openMedia(w, r)
	if !ok {
		return
	}
	defer file.Close()
	if item.Kind != domain.KindVideo {
		problem(w, http.StatusBadRequest, "media is not a video")
		return
	}
	sourceCodec, err := a.Transcoder.Probe(r.Context(), file.Name())
	if err != nil {
		problem(w, http.StatusUnprocessableEntity, err.Error())
		return
	}
	sourceAudio, err := a.Transcoder.ProbeAudio(r.Context(), file.Name())
	if err != nil {
		problem(w, http.StatusUnprocessableEntity, err.Error())
		return
	}
	forced := r.URL.Query().Get("direct") == "1"
	if servesOriginal(r.URL.Query(), sourceCodec, sourceAudio, item.MIMEType) {
		applog.Printf(applog.Debug, "direct play media %d (%s) for user %d: source video %s, forced %v", item.ID, item.RelativePath, current(r).ID, sourceCodec, forced)
		info, err := file.Stat()
		if err != nil {
			problem(w, http.StatusInternalServerError, "could not read video")
			return
		}
		w.Header().Set("X-Media-Playback", "original")
		w.Header().Set("Content-Type", item.MIMEType)
		http.ServeContent(w, r, item.Name, info.ModTime(), file)
		return
	}
	settings, err := a.Store.UserSettings(r.Context(), current(r).ID)
	if err != nil {
		problem(w, http.StatusInternalServerError, "could not read user settings")
		return
	}
	schema, err := transcode.ParseSchema(settings.Codec)
	if err != nil {
		problem(w, http.StatusInternalServerError, "invalid stored transcode schema")
		return
	}
	transcoder := a.Transcoder
	transcoder.Target = schema
	if !codecSet(r.URL.Query().Get("codecs"))[schema.Video] {
		problem(w, http.StatusNotAcceptable, "browser does not support source or configured transcode codec")
		return
	}
	applog.Printf(applog.Info, "transcoding media %d (%s) for user %d: source video %s -> schema %s", item.ID, item.RelativePath, current(r).ID, sourceCodec, schema.ID)
	w.Header().Set("X-Media-Playback", "transcoded")
	w.Header().Set("Content-Type", transcoder.ContentType())
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_ = transcoder.Stream(r.Context(), file.Name(), w, startSeconds(r))
}

func startSeconds(r *http.Request) float64 {
	raw := strings.TrimSpace(r.URL.Query().Get("start"))
	if raw == "" {
		return 0
	}
	value, err := strconv.ParseFloat(raw, 64)
	if err != nil || value < 0 {
		return 0
	}
	return value
}

func codecSet(value string) map[transcode.Codec]bool {
	result := map[transcode.Codec]bool{}
	for _, raw := range strings.Split(value, ",") {
		if codec, err := transcode.ParseCodec(raw); err == nil {
			result[codec] = true
		}
	}
	return result
}

func (a *API) thumbnail(w http.ResponseWriter, r *http.Request) {
	item, file, ok := a.openMedia(w, r)
	if !ok {
		return
	}
	defer file.Close()
	index := 0
	if raw := strings.TrimSpace(r.URL.Query().Get("index")); raw != "" {
		value, err := strconv.Atoi(raw)
		if err != nil || value < 0 {
			problem(w, http.StatusBadRequest, "thumbnail index must be a non-negative integer")
			return
		}
		index = value
	}
	target := a.thumbnailPath(item.ID, index)
	if !usableThumbnail(target) {
		if _, err := os.Stat(target); err != nil && !errors.Is(err, os.ErrNotExist) {
			problem(w, http.StatusInternalServerError, "could not read thumbnail storage")
			return
		}
		if item.ThumbnailError != "" {
			problem(w, http.StatusUnprocessableEntity, "thumbnail skipped because previous error is not cleared: "+item.ThumbnailError)
			return
		}
		problem(w, http.StatusNotFound, "thumbnail not generated yet")
		return
	}
	if item.Kind == domain.KindVideo && index >= len(a.videoThumbnailTimes(r.Context(), item)) {
		problem(w, http.StatusNotFound, "thumbnail not configured for this video")
		return
	}
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("Cache-Control", "private, no-cache")
	http.ServeFile(w, r, target)
}

func (a *API) thumbnailPath(mediaID int, index int) string {
	return filepath.Join(a.thumbnailRoot(), "media", thumbnailBucket(mediaID), fmt.Sprintf("%d_%d.jpg", mediaID, index))
}

func usableThumbnail(target string) bool {
	info, err := os.Stat(target)
	return err == nil && info.Size() > 0
}

func (a *API) folderThumbnailPath(folderID int) string {
	return filepath.Join(a.thumbnailRoot(), "folders", thumbnailBucket(folderID), fmt.Sprintf("%d_0.jpg", folderID))
}

func (a *API) thumbnailRoot() string {
	if a.ThumbnailDir == "" {
		return "/thumbnails"
	}
	return a.ThumbnailDir
}

func thumbnailBucket(id int) string {
	if id < 0 {
		return "invalid"
	}
	return strconv.Itoa(id / 1000)
}

func parseIndexedThumbnailName(name string) (int, int, bool) {
	base := strings.TrimSuffix(name, filepath.Ext(name))
	parts := strings.Split(base, "_")
	if len(parts) != 2 {
		return domain.InvalidID, domain.InvalidID, false
	}
	id, err := strconv.Atoi(parts[0])
	if err != nil {
		return domain.InvalidID, domain.InvalidID, false
	}
	index, err := strconv.Atoi(parts[1])
	if err != nil {
		return domain.InvalidID, domain.InvalidID, false
	}
	return id, index, true
}

// cleanupThumbnailRefs deletes the files of thumbnails whose rows are gone.
func (a *API) cleanupThumbnailRefs(refs domain.ThumbnailRefs) {
	mediaDirs := map[string]bool{}
	for _, ref := range refs.Media {
		target := a.thumbnailPath(ref.MediaID, ref.Index)
		if err := os.Remove(target); err != nil && !errors.Is(err, os.ErrNotExist) {
			applog.Printf(applog.Warn, "could not delete thumbnail file %s: %s", target, err)
			continue
		}
		mediaDirs[filepath.Dir(target)] = true
		applog.Printf(applog.Info, "deleted thumbnail file %s", target)
	}
	for dir := range mediaDirs {
		if err := os.Remove(dir); err != nil && !errors.Is(err, os.ErrNotExist) && !errors.Is(err, syscall.ENOTEMPTY) {
			applog.Printf(applog.Warn, "could not delete thumbnail folder %s: %s", dir, err)
		}
	}
	for _, folderID := range refs.Folders {
		target := a.folderThumbnailPath(folderID)
		if err := os.Remove(target); err != nil && !errors.Is(err, os.ErrNotExist) {
			applog.Printf(applog.Warn, "could not delete folder thumbnail file %s: %s", target, err)
			continue
		}
		applog.Printf(applog.Info, "deleted folder thumbnail file %s", target)
	}
}

func (a *API) generateImageThumbnail(ctx context.Context, source string, index int, target string) error {
	if index != 0 {
		return fmt.Errorf("images only have thumbnail index 0")
	}
	return a.generateThumbnail(ctx, source, target, []string{"-i", source, "-frames:v", "1"})
}

func (a *API) generateVideoThumbnail(ctx context.Context, source string, item domain.Media, index int, target string) error {
	times := a.videoThumbnailTimes(ctx, item)
	if index < 0 || index >= len(times) {
		return fmt.Errorf("thumbnail index is outside configured video thumbnail count")
	}
	seekSeconds := times[index]
	return a.generateThumbnail(ctx, source, target, []string{"-ss", fmt.Sprintf("%d", seekSeconds), "-i", source, "-frames:v", "1"})
}

func (a *API) generateThumbnail(ctx context.Context, source, target string, inputArgs []string) error {
	width, height := a.thumbnailDimensions(ctx)
	targetDir := filepath.Dir(target)
	if err := os.MkdirAll(targetDir, 0o770); err != nil {
		return fmt.Errorf("could not prepare thumbnail storage: %w", err)
	}
	_ = os.Chmod(targetDir, 0o770)
	temp, err := os.CreateTemp(targetDir, ".thumb-*.jpg")
	if err != nil {
		return fmt.Errorf("could not create thumbnail temp file: %w", err)
	}
	tempName := temp.Name()
	_ = temp.Close()
	defer os.Remove(tempName)
	args := []string{"-hide_banner", "-loglevel", "error"}
	args = append(args, inputArgs...)
	filter := fmt.Sprintf(
		"scale=%d:%d:force_original_aspect_ratio=decrease,pad=%d:%d:(ow-iw)/2:(oh-ih)/2",
		width, height, width, height,
	)
	args = append(args, "-vf", filter, "-q:v", "3", "-y", tempName)
	cmd := exec.CommandContext(ctx, "ffmpeg", args...)
	if output, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("could not create thumbnail: %s", strings.TrimSpace(string(output)))
	}
	info, err := os.Stat(tempName)
	if err != nil {
		return fmt.Errorf("could not stat generated thumbnail: %w", err)
	}
	if info.Size() == 0 {
		return fmt.Errorf("ffmpeg produced an empty thumbnail (seek is likely past the end of the media)")
	}
	_ = os.Chmod(tempName, 0o660)
	if err := os.Rename(tempName, target); err != nil {
		return fmt.Errorf("could not store thumbnail: %w", err)
	}
	_ = os.Chmod(target, 0o660)
	return nil
}

func (a *API) thumbnailDimensions(ctx context.Context) (int, int) {
	settings := a.serverSettingsFor(ctx)
	return settings.ThumbnailWidth, settings.ThumbnailHeight
}

func (a *API) videoThumbnailTiming(ctx context.Context) (int, int, int) {
	settings := a.serverSettingsFor(ctx)
	first := settings.VideoThumbnailFirstSeconds
	maxCount := settings.VideoThumbnailMaxCount
	minInterval := settings.VideoThumbnailMinIntervalSeconds
	if maxCount < 1 {
		maxCount = 1
	}
	if maxCount > domain.MaxVideoThumbnailCount {
		maxCount = domain.MaxVideoThumbnailCount
	}
	if minInterval < 1 {
		minInterval = 120
	}
	return first, maxCount, minInterval
}

func (a *API) videoThumbnailTimes(ctx context.Context, item domain.Media) []int {
	first, maxCount, minInterval := a.videoThumbnailTiming(ctx)
	duration := metadataDurationSeconds(item.Metadata)
	if duration > 0 && float64(first) >= duration {
		return []int{}
	}
	if duration <= 0 || maxCount == 1 || duration <= float64(first) {
		return []int{first}
	}
	remaining := math.Max(1, duration-float64(first))
	possibleByMinInterval := int(math.Ceil(remaining / float64(minInterval)))
	if possibleByMinInterval < 1 {
		possibleByMinInterval = 1
	}
	count := maxCount
	if possibleByMinInterval < count {
		count = possibleByMinInterval
	}
	if count <= 1 {
		return []int{first}
	}
	step := math.Max(float64(minInterval), remaining/float64(count))
	times := make([]int, 0, count)
	previous := -1
	for index := 0; index < count; index++ {
		second := int(math.Round(float64(first) + float64(index)*step))
		if second <= previous {
			second = previous + 1
		}
		if float64(second) >= duration {
			break
		}
		if second != previous {
			times = append(times, second)
			previous = second
		}
	}
	if len(times) == 0 {
		return []int{first}
	}
	return times
}

func (a *API) videoThumbnails(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	item, err := a.Store.Media(r.Context(), id)
	if err != nil {
		problem(w, http.StatusNotFound, "media not found")
		return
	}
	if item.Kind != domain.KindVideo {
		problem(w, http.StatusBadRequest, "media is not a video")
		return
	}
	if !a.requireMediaRead(w, r, current(r), item.ID) {
		return
	}
	times := a.videoThumbnailTimes(r.Context(), item)
	out := []map[string]any{}
	for index, second := range times {
		out = append(out, map[string]any{
			"index": index, "timeSeconds": second,
			"url": fmt.Sprintf("/api/v1/media/%d/thumbnail?index=%d", item.ID, index),
		})
	}
	writeJSON(w, http.StatusOK, out)
}

func metadataDurationSeconds(metadata map[string]any) float64 {
	ffprobe, ok := metadata["ffprobe"].(map[string]any)
	if !ok {
		return 0
	}
	format, ok := ffprobe["format"].(map[string]any)
	if !ok {
		return 0
	}
	switch value := format["duration"].(type) {
	case string:
		parsed, _ := strconv.ParseFloat(value, 64)
		return parsed
	case float64:
		return value
	default:
		return 0
	}
}

func (a *API) folderThumbnail(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	if !a.requireFolderVisible(w, r, current(r), id) {
		return
	}
	folder, err := a.Store.Folder(r.Context(), id)
	if err != nil {
		problem(w, http.StatusNotFound, "folder not found")
		return
	}
	refs := a.folderThumbnailRefs(r.Context(), folder.ID, 3)
	if len(refs) == 0 {
		problem(w, http.StatusNotFound, "folder thumbnail unavailable")
		return
	}
	if !a.requireMediaRead(w, r, current(r), refs[0].MediaID) {
		return
	}
	target := a.folderThumbnailPath(folder.ID)
	if _, err := os.Stat(target); err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			problem(w, http.StatusInternalServerError, "could not read folder thumbnail")
			return
		}
		problem(w, http.StatusNotFound, "folder thumbnail not generated yet")
		return
	}
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("Cache-Control", "private, no-cache")
	http.ServeFile(w, r, target)
}

func (a *API) folderThumbnailRefs(ctx context.Context, folderID, limit int) []domain.ThumbnailRef {
	provider, ok := a.Store.(interface {
		FolderCoverMedia(context.Context, int, int) ([]domain.Media, error)
	})
	if !ok {
		return nil
	}
	a.folderRefsMu.Lock()
	if entry, hit := a.folderRefs[folderID]; hit && time.Since(entry.at) < folderRefsCacheTTL {
		refs := entry.refs
		a.folderRefsMu.Unlock()
		return refs
	}
	a.folderRefsMu.Unlock()
	covers, err := provider.FolderCoverMedia(ctx, folderID, limit)
	if err != nil {
		return nil
	}
	refs := coverRefs(covers)
	a.folderRefsMu.Lock()
	if a.folderRefs == nil {
		a.folderRefs = map[int]folderRefsEntry{}
	}
	a.folderRefs[folderID] = folderRefsEntry{refs: refs, at: time.Now()}
	a.folderRefsMu.Unlock()
	return refs
}

func (a *API) generateFolderThumbnail(ctx context.Context, folderID int, covers []domain.Media, target string) error {
	width, height := a.thumbnailDimensions(ctx)
	part := width / 3
	if part < 1 {
		part = 1
	}
	targetDir := filepath.Dir(target)
	if err := os.MkdirAll(targetDir, 0o770); err != nil {
		return err
	}
	_ = os.Chmod(targetDir, 0o770)
	inputs := []string{}
	filters := []string{}
	for index := 0; index < 3; index++ {
		sourceThumb, err := a.ensureThumbnailForItem(ctx, covers[index%len(covers)], 0)
		if err != nil {
			return err
		}
		inputs = append(inputs, "-i", sourceThumb)
		filters = append(filters, fmt.Sprintf("[%d:v]scale=%d:%d:force_original_aspect_ratio=increase,crop=%d:%d[v%d]", index, part, height, part, height, index))
	}
	temp, err := os.CreateTemp(targetDir, ".folder-thumb-*.jpg")
	if err != nil {
		return err
	}
	tempName := temp.Name()
	_ = temp.Close()
	defer os.Remove(tempName)
	filter := strings.Join(filters, ";") + ";[v0][v1][v2]hstack=inputs=3"
	args := append([]string{"-hide_banner", "-loglevel", "error"}, inputs...)
	args = append(args, "-filter_complex", filter, "-q:v", "3", "-y", tempName)
	if output, err := exec.CommandContext(ctx, "ffmpeg", args...).CombinedOutput(); err != nil {
		return fmt.Errorf("could not create folder thumbnail: %s", strings.TrimSpace(string(output)))
	}
	_ = os.Chmod(tempName, 0o660)
	if err := os.Rename(tempName, target); err != nil {
		return err
	}
	_ = os.Chmod(target, 0o660)
	if err := a.storeFor(ctx).UpsertFolderThumbnail(ctx, domain.FolderThumbnail{FolderID: folderID, MIMEType: "image/jpeg", Sources: coverRefs(covers)}); err != nil {
		return err
	}
	return nil
}

func coverRefs(covers []domain.Media) []domain.ThumbnailRef {
	refs := make([]domain.ThumbnailRef, len(covers))
	for index, item := range covers {
		refs[index] = domain.ThumbnailRef{MediaID: item.ID}
	}
	return refs
}

func (a *API) ensureThumbnailForItem(ctx context.Context, item domain.Media, index int) (string, error) {
	if item.Kind == domain.KindDocument {
		return "", fmt.Errorf("document media cannot be rendered to a thumbnail: %s", item.RelativePath)
	}
	target := a.thumbnailPath(item.ID, index)
	if usableThumbnail(target) {
		_ = a.storeFor(ctx).UpsertThumbnail(ctx, domain.Thumbnail{
			MediaID: item.ID, Index: index, Path: target, MIMEType: "image/jpeg",
		})
		return target, nil
	}
	if item.ThumbnailError != "" {
		// A stored error is not a permanent veto: only the serving endpoint
		// honours it, and only to explain the gap. Both callers here are
		// background jobs that must retry, otherwise a transient failure
		// (an unreadable file, a full disk) would keep the thumbnail and every
		// folder cover built from it missing forever.
		applog.Printf(applog.Info, "retrying thumbnail for %s after previous error: %s", item.RelativePath, item.ThumbnailError)
	}
	source, err := a.mediaSourcePath(ctx, item)
	if err != nil {
		return "", err
	}
	if item.Kind == domain.KindVideo {
		err = a.generateVideoThumbnail(ctx, source, item, index, target)
	} else {
		err = a.generateImageThumbnail(ctx, source, index, target)
	}
	if err != nil {
		return "", err
	}
	_ = a.storeFor(ctx).UpsertThumbnail(ctx, domain.Thumbnail{
		MediaID: item.ID, Index: index, Path: target, MIMEType: "image/jpeg",
	})
	if item.ThumbnailError != "" {
		if err := a.storeFor(ctx).SetMediaActionError(ctx, item.ID, "thumbnail", ""); err != nil {
			applog.Printf(applog.Warn, "could not clear thumbnail error for %s: %s", item.RelativePath, err)
		}
	}
	return target, nil
}

func (a *API) mediaSourcePath(ctx context.Context, item domain.Media) (string, error) {
	if item.Path != "" {
		return item.Path, nil
	}
	folder, err := a.storeFor(ctx).Folder(ctx, item.FolderID)
	if err != nil {
		return "", err
	}
	return filepath.Join(folder.Path, item.Name), nil
}

func (a *API) openMedia(w http.ResponseWriter, r *http.Request) (domain.Media, *os.File, bool) {
	p := current(r)
	id, ok := pathID(w, r, "id")
	if !ok {
		return domain.Media{}, nil, false
	}
	item, err := a.Store.Media(r.Context(), id)
	if err != nil {
		problem(w, 404, "media not found")
		return item, nil, false
	}
	if !a.requireMediaRead(w, r, p, item.ID) {
		return item, nil, false
	}
	target := item.Path
	if target == "" {
		folder, err := a.Store.Folder(r.Context(), item.FolderID)
		if err != nil {
			problem(w, 404, "media folder not found")
			return item, nil, false
		}
		target = filepath.Join(folder.Path, item.Name)
	}
	target, _ = filepath.Abs(target)
	file, err := os.Open(target)
	if err != nil {
		problem(w, 404, "media file unavailable")
		return item, nil, false
	}
	return item, file, true
}

// mapScope parses the library / folder / favorite scope of a map request and
// checks the caller may read it; ok is false once a problem has been written.
func (a *API) mapScope(w http.ResponseWriter, r *http.Request, p principal) (libraryID, folderID, favoriteID int, ok bool) {
	if raw := r.URL.Query().Get("library"); raw != "" {
		id, err := strconv.Atoi(raw)
		if err != nil || id <= 0 {
			problem(w, http.StatusBadRequest, "invalid library")
			return 0, 0, 0, false
		}
		if !a.requireRead(w, r, p, id) {
			return 0, 0, 0, false
		}
		libraryID = id
	}
	if raw := r.URL.Query().Get("folder"); raw != "" {
		fid, err := strconv.Atoi(raw)
		if err != nil || fid <= 0 {
			problem(w, http.StatusBadRequest, "invalid folder")
			return 0, 0, 0, false
		}
		if libraryID <= 0 {
			problem(w, http.StatusBadRequest, "folder requires library")
			return 0, 0, 0, false
		}
		if !a.requireFolderVisible(w, r, p, fid) {
			return 0, 0, 0, false
		}
		if _, err := a.Store.EntriesForFolder(r.Context(), p.ID, libraryID, fid); err != nil {
			if errors.Is(err, store.ErrNotFound) {
				problem(w, http.StatusNotFound, "folder not found in library")
				return 0, 0, 0, false
			}
			problem(w, http.StatusInternalServerError, err.Error())
			return 0, 0, 0, false
		}
		folderID = fid
	}
	if raw := r.URL.Query().Get("favorite"); raw != "" {
		fid, err := strconv.Atoi(raw)
		if err != nil || fid <= 0 {
			problem(w, http.StatusBadRequest, "invalid favorite")
			return 0, 0, 0, false
		}
		views, err := a.Store.FavoriteViews(r.Context(), p.ID)
		if err != nil {
			problem(w, 500, err.Error())
			return 0, 0, 0, false
		}
		if !slices.ContainsFunc(views, func(view domain.FavoriteView) bool { return view.ID == fid }) {
			problem(w, http.StatusNotFound, "favorite view not found")
			return 0, 0, 0, false
		}
		favoriteID = fid
	}
	return libraryID, folderID, favoriteID, true
}

func (a *API) mapItems(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	libraryID, folderID, favoriteID, ok := a.mapScope(w, r, p)
	if !ok {
		return
	}
	items, err := func() ([]domain.MapMedia, error) {
		raw := r.URL.Query().Get("bbox")
		if raw == "" {
			return a.Store.GeotaggedMedia(r.Context(), p.ID, p.Role == domain.RoleAdmin, libraryID, folderID, favoriteID)
		}
		bounds, message := parseMapBBox(raw)
		if message != "" {
			problem(w, http.StatusBadRequest, message)
			return nil, errSkip
		}
		return a.Store.MediaInArea(r.Context(), p.ID, p.Role == domain.RoleAdmin, libraryID, folderID, favoriteID, bounds)
	}()
	if errors.Is(err, errSkip) {
		return
	}
	if err != nil {
		problem(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, items)
}

// parseMapBBox parses a "west,south,east,north" box in degrees; message is the
// problem text when it is malformed.
func parseMapBBox(raw string) (domain.Bounds, string) {
	parts := strings.Split(raw, ",")
	if len(parts) != 4 {
		return domain.Bounds{}, "invalid bbox, want west,south,east,north"
	}
	values := make([]float64, 4)
	for i, part := range parts {
		value, err := strconv.ParseFloat(strings.TrimSpace(part), 64)
		if err != nil {
			return domain.Bounds{}, "invalid bbox"
		}
		values[i] = value
	}
	if values[0] < -180 || values[2] > 180 || values[1] < -90 || values[3] > 90 || values[0] >= values[2] || values[1] >= values[3] {
		return domain.Bounds{}, "invalid bbox"
	}
	return domain.Bounds{West: values[0], South: values[1], East: values[2], North: values[3]}, ""
}

// mapView serves the clustered markers of one map viewport: the scope's
// geotagged media inside bbox grouped in SQL into grid cells of cell degrees,
// plus the extent of the whole scope. bbox defaults to the whole world.
func (a *API) mapView(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	libraryID, folderID, favoriteID, ok := a.mapScope(w, r, p)
	if !ok {
		return
	}
	bounds := domain.Bounds{West: -180, South: -90, East: 180, North: 90}
	if raw := r.URL.Query().Get("bbox"); raw != "" {
		parsed, message := parseMapBBox(raw)
		if message != "" {
			problem(w, http.StatusBadRequest, message)
			return
		}
		bounds = parsed
	}
	cell, err := strconv.ParseFloat(r.URL.Query().Get("cell"), 64)
	if err != nil || cell < 0.00001 || cell > 90 || math.IsNaN(cell) {
		problem(w, http.StatusBadRequest, "invalid cell, want degrees between 0.00001 and 90")
		return
	}
	view, err := a.Store.MapView(r.Context(), p.ID, p.Role == domain.RoleAdmin, libraryID, folderID, favoriteID, bounds, cell)
	if err != nil {
		problem(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, view)
}

// mapPOI serves points of interest from the selected provider for a bounding
// box. The provider is chosen per user (theme-relative) — "overpass",
// "geoapify", or "mapbox" — and resolves against the configured POI provider
// keys/endpoints from server settings. Requests are cached server-side.
func (a *API) mapPOI(w http.ResponseWriter, r *http.Request) {
	p := current(r)
	bboxRaw := r.URL.Query().Get("bbox")
	catRaw := r.URL.Query().Get("categories")
	theme := r.URL.Query().Get("theme")
	if theme == "" {
		theme = "light"
	}
	parts := strings.Split(bboxRaw, ",")
	if len(parts) != 4 {
		problem(w, http.StatusBadRequest, "invalid bbox, want west,south,east,north")
		return
	}
	values := make([]float64, 4)
	for i, part := range parts {
		value, err := strconv.ParseFloat(strings.TrimSpace(part), 64)
		if err != nil {
			problem(w, http.StatusBadRequest, "invalid bbox")
			return
		}
		values[i] = value
	}
	if values[0] < -180 || values[2] > 180 || values[1] < -90 || values[3] > 90 || values[0] >= values[2] || values[1] >= values[3] {
		problem(w, http.StatusBadRequest, "invalid bbox")
		return
	}
	categories := make([]poi.CategoryID, 0, 8)
	for _, raw := range strings.Split(catRaw, ",") {
		cat := poi.CategoryID(strings.TrimSpace(raw))
		if cat == "" || !poi.ValidCategories[cat] {
			continue
		}
		categories = append(categories, cat)
	}
	if len(categories) == 0 {
		writeJSON(w, http.StatusOK, []poi.POI{})
		return
	}

	settings, err := a.Store.UserSettings(r.Context(), p.ID)
	if err != nil {
		problem(w, http.StatusInternalServerError, "could not read user settings")
		return
	}
	providerID := settings.POIProviderDark
	if theme != "dark" && theme != "forest" {
		providerID = settings.POIProviderLight
	}
	if providerID == "" {
		providerID = "overpass"
	}
	if providerID != "overpass" && providerID != "geoapify" && providerID != "mapbox" {
		problem(w, http.StatusBadRequest, "unknown POI provider configured")
		return
	}

	ss := a.serverSettings(r.Context())
	key := ""
	if ss.POIProviders != nil {
		if opts, ok := ss.POIProviders[providerID]; ok {
			switch providerID {
			case "overpass":
				key = opts["endpoint"]
			case "geoapify":
				key = opts["apiKey"]
			case "mapbox":
				key = opts["token"]
			}
		}
	}
	items, err := poi.Fetch(r.Context(), providerID, key, poi.BBox{West: values[0], South: values[1], East: values[2], North: values[3]}, categories)
	if err != nil {
		problem(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, items)
}

func (a *API) createLibrary(w http.ResponseWriter, r *http.Request) {
	name, roots, watch, ok := a.libraryInput(w, r)
	if !ok {
		return
	}
	library := scanner.NewLibrary(name, roots)
	library.Watch = watch
	library, err := a.Store.CreateLibrary(r.Context(), library)
	if err != nil {
		if errors.Is(err, store.ErrConflict) {
			problem(w, http.StatusConflict, "library name already exists")
			return
		}
		problem(w, 409, err.Error())
		return
	}
	if a.OnLibrariesChanged != nil {
		a.OnLibrariesChanged()
	}
	writeJSON(w, 201, library)
}

func (a *API) updateLibrary(w http.ResponseWriter, r *http.Request) {
	name, roots, watch, ok := a.libraryInput(w, r)
	if !ok {
		return
	}
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	existing, err := a.Store.Library(r.Context(), id)
	if err != nil {
		problem(w, 404, "library not found")
		return
	}
	existing.Name = name
	existing.Roots = roots
	existing.Watch = watch
	// A removed root drops its index and, with it, the thumbnail files.
	removed, err := a.Store.UpdateLibrary(r.Context(), existing)
	if err != nil {
		if errors.Is(err, store.ErrConflict) {
			problem(w, http.StatusConflict, "library name already exists")
			return
		}
		problem(w, 409, err.Error())
		return
	}
	a.cleanupThumbnailRefs(removed)
	if a.OnLibrariesChanged != nil {
		a.OnLibrariesChanged()
	}
	updated, _ := a.Store.Library(r.Context(), existing.ID)
	writeJSON(w, 200, updated)
}

func (a *API) moveLibraryPath(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	var input struct {
		OldPath string `json:"oldPath"`
		NewPath string `json:"newPath"`
	}
	if json.NewDecoder(r.Body).Decode(&input) != nil {
		problem(w, http.StatusBadRequest, "invalid JSON")
		return
	}
	input.OldPath = strings.TrimSpace(input.OldPath)
	input.NewPath = strings.TrimSpace(input.NewPath)
	if input.OldPath == "" || input.NewPath == "" || !filepath.IsAbs(input.OldPath) || !filepath.IsAbs(input.NewPath) {
		problem(w, http.StatusBadRequest, "oldPath and newPath must be absolute paths")
		return
	}
	newPath, err := a.Scanner.NormalizeRoot(input.NewPath)
	if err != nil {
		problem(w, http.StatusBadRequest, "new path is not an accessible directory: "+err.Error())
		return
	}

	a.jobMu.Lock()
	activeJob := false
	for _, job := range a.jobs {
		if job.LibraryID == id && (job.Status == "running" || job.Status == "paused" || job.Status == "cancelling") {
			activeJob = true
			break
		}
	}
	a.jobMu.Unlock()
	if activeJob {
		problem(w, http.StatusConflict, "stop the library's active jobs before moving its path")
		return
	}

	result, err := a.Store.MoveLibraryPath(r.Context(), id, input.OldPath, newPath)
	if err != nil {
		switch {
		case errors.Is(err, store.ErrNotFound):
			problem(w, http.StatusNotFound, "old path is not a root of this library")
		case errors.Is(err, store.ErrNestedRoot):
			problem(w, http.StatusConflict, "new path overlaps another root in this library")
		case errors.Is(err, store.ErrConflict):
			problem(w, http.StatusConflict, "path move conflicts with existing folders or shared library roots")
		default:
			problem(w, http.StatusInternalServerError, "could not move library path")
		}
		return
	}
	if a.OnLibrariesChanged != nil {
		a.OnLibrariesChanged()
	}
	writeJSON(w, http.StatusOK, result)
}

func (a *API) deleteLibrary(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	removed, err := a.Store.DeleteLibrary(r.Context(), id)
	if err != nil {
		problem(w, 404, "library not found")
		return
	}
	a.cleanupThumbnailRefs(removed)
	if err := a.Store.DeleteScheduledTasksForLibrary(r.Context(), id); err != nil {
		applog.Printf(applog.Error, "could not remove scheduled tasks for deleted library %d: %v", id, err)
	}
	if a.OnLibrariesChanged != nil {
		a.OnLibrariesChanged()
	}
	w.WriteHeader(http.StatusNoContent)
}

// libraryInput validates a create/update payload. Watch is a library-level
// flag: one boolean opts every root of the library into filesystem watching.
func (a *API) libraryInput(w http.ResponseWriter, r *http.Request) (string, []domain.LibraryRoot, bool, bool) {
	var input struct {
		Name  string `json:"name"`
		Watch bool   `json:"watch"`
		Roots []struct {
			Path string `json:"path"`
		} `json:"roots"`
	}
	if json.NewDecoder(r.Body).Decode(&input) != nil || strings.TrimSpace(input.Name) == "" || len(input.Roots) == 0 {
		problem(w, 400, "name and at least one root are required")
		return "", nil, false, false
	}
	roots := make([]domain.LibraryRoot, 0, len(input.Roots))
	paths := map[string]bool{}
	for _, root := range input.Roots {
		root.Path = strings.TrimSpace(root.Path)
		if root.Path == "" {
			problem(w, 400, "root paths are required")
			return "", nil, false, false
		}
		canonicalPath, err := a.Scanner.NormalizeRoot(root.Path)
		if err != nil {
			problem(w, 400, "invalid root path: "+err.Error())
			return "", nil, false, false
		}
		root.Path = canonicalPath
		if paths[root.Path] {
			problem(w, 400, "root paths must be unique")
			return "", nil, false, false
		}
		paths[root.Path] = true
		roots = append(roots, domain.LibraryRoot{ID: domain.InvalidID, Path: root.Path})
	}
	return strings.TrimSpace(input.Name), roots, input.Watch, true
}

func (a *API) scanLibrary(w http.ResponseWriter, r *http.Request) {
	library, rootID, ok := a.jobScope(w, r)
	if !ok {
		return
	}
	job := a.startScanJob(library, rootID)
	writeJSON(w, http.StatusAccepted, job)
}

func (a *API) thumbnailLibrary(w http.ResponseWriter, r *http.Request) {
	library, rootID, ok := a.jobScope(w, r)
	if !ok {
		return
	}
	var input struct {
		RecreateExisting bool `json:"recreateExisting"`
		FoldersOnly      bool `json:"foldersOnly"`
	}
	if r.Body != nil && r.ContentLength != 0 {
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
			problem(w, http.StatusBadRequest, "invalid thumbnail refresh request")
			return
		}
	}
	job := a.startThumbnailJob(library, rootID, input.RecreateExisting, input.RecreateExisting && input.FoldersOnly)
	writeJSON(w, http.StatusAccepted, job)
}

func (a *API) metadataRenew(w http.ResponseWriter, r *http.Request) {
	library, rootID, ok := a.jobScope(w, r)
	if !ok {
		return
	}
	var input struct {
		RecreateExisting bool `json:"recreateExisting"`
		UpdateGps        bool `json:"updateGps"`
		UpdateTakenAt    bool `json:"updateTakenAt"`
	}
	if r.Body != nil && r.ContentLength != 0 {
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
			problem(w, http.StatusBadRequest, "invalid metadata renew request")
			return
		}
	}
	job := a.startMetadataRenewJob(library, rootID, input.RecreateExisting, input.UpdateGps, input.UpdateTakenAt)
	// Log the effective job parameters (including the dedupe result) so the
	// admin log viewer shows exactly what every metadata refresh ran with.
	applog.Printf(applog.Info, "metadata renew job %s: library=%d(%s) scope=%s recreateExisting=%v updateGps=%v updateTakenAt=%v requested by user %d from %s",
		job.ID, library.ID, library.Name, job.RootPath, input.RecreateExisting, input.UpdateGps, input.UpdateTakenAt, current(r).ID, remoteAddr(r))
	writeJSON(w, http.StatusAccepted, job)
}

// jobScope resolves the inputs shared by the scan/thumbnail/metadata-renew
// starters: the library named by the {id} path segment and the optional
// ?root= folder id used to scope the job to one folder (0 = whole library).
// It writes the matching problem response and returns ok=false when either
// is missing or invalid — crucially, a malformed ?root= aborts the request
// instead of silently starting a whole-library job.
func (a *API) jobScope(w http.ResponseWriter, r *http.Request) (domain.Library, int, bool) {
	id, ok := pathID(w, r, "id")
	if !ok {
		return domain.Library{}, 0, false
	}
	library, err := a.Store.Library(r.Context(), id)
	if err != nil {
		problem(w, http.StatusNotFound, "library not found")
		return domain.Library{}, 0, false
	}
	rootID := 0
	if raw := r.URL.Query().Get("root"); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed <= 0 {
			problem(w, http.StatusBadRequest, "invalid root folder")
			return domain.Library{}, 0, false
		}
		if _, err := a.Store.FolderChain(r.Context(), library.ID, parsed); err != nil {
			problem(w, http.StatusNotFound, "folder not found in library")
			return domain.Library{}, 0, false
		}
		rootID = parsed
	}
	return library, rootID, true
}

// optionInt/optionBool read values back from a persisted job's Options map
// (JSON-decoded, so numbers arrive as float64) with zero-value fallbacks.
func optionInt(options map[string]any, key string) int {
	if value, ok := options[key].(float64); ok {
		return int(value)
	}
	return 0
}

func optionBool(options map[string]any, key string) bool {
	value, _ := options[key].(bool)
	return value
}

// activeJob returns a snapshot of an active (running or paused) job of the
// same category, library and folder scope. Running two jobs of the same kind
// on the same scope would duplicate work and spawn competing thumbnail chains,
// so starters return the existing job instead. The scope is part of the match:
// a folder-scoped request must never silently return (or be swallowed by) a
// whole-library job that happens to still be active, and different folders of
// one library are independent work.
func (a *API) activeJob(category string, libraryID int, scopeFolderID int) (JobStatus, bool) {
	a.jobMu.Lock()
	defer a.jobMu.Unlock()
	for _, job := range a.jobs {
		if job.Category == category && job.LibraryID == libraryID && job.ScopeFolderID == scopeFolderID && (job.Status == "running" || job.Status == "paused") {
			return *job, true
		}
	}
	return JobStatus{}, false
}

func (a *API) startMetadataRenewJob(library domain.Library, rootID int, recreateExisting, updateGps, updateTakenAt bool) JobStatus {
	if existing, ok := a.activeJob("metadata-renew", library.ID, rootID); ok {
		return existing
	}
	return a.startJob(a.newJob("metadata-renew", library, rootID, map[string]any{"recreateExisting": recreateExisting, "updateGps": updateGps, "updateTakenAt": updateTakenAt, "rootId": rootID}), func(job *JobStatus) error {
		return a.runMetadataRenewJob(job, library, rootID, recreateExisting, updateGps, updateTakenAt)
	})
}

func (a *API) runMetadataRenewJob(job *JobStatus, library domain.Library, rootID int, recreateExisting, updateGps, updateTakenAt bool) error {
	ctx := a.jobContext(context.Background(), job.ID)
	extractor := metadata.New()
	var items []domain.Media
	var err error
	if rootID != 0 {
		items, err = a.jobStore().MediaForSubtree(ctx, rootID)
	} else {
		items, err = a.jobStore().MediaForLibrary(ctx, 0, library.ID)
	}
	if err != nil {
		return err
	}
	// Documents carry no extractable metadata, so the renew job skips them.
	filtered := items[:0]
	for _, item := range items {
		if item.Kind != domain.KindDocument {
			filtered = append(filtered, item)
		}
	}
	items = filtered
	// Resume after a restart: MediaForLibrary returns items in a stable
	// relative-path order, so skipping the persisted Processed count continues
	// where the interrupted run stopped (off by at most one save interval).
	// Files added or removed between the runs can shift the offset; any item
	// skipped this way is picked up by the next renew.
	items = applyRenewResume(items, job.Processed)
	a.updateJob(job.ID, func(job *JobStatus) { job.Total = len(items) + job.Processed })
	// All three renew options map 1:1 onto the write policy: checked → the
	// freshly extracted value replaces whatever is stored; unchecked → it is
	// only written where the field is still empty. The store enforces this per
	// column (see domain.MetadataWriteOptions).
	opts := domain.MetadataWriteOptions{RecreateExisting: recreateExisting, UpdateGPS: updateGps, UpdateTakenAt: updateTakenAt}
	if len(items) > 0 {
		work := make([]jobpool.Work, len(items))
		for i, item := range items {
			item := item
			work[i] = func(ctx context.Context) error {
				a.updateJob(job.ID, func(job *JobStatus) { job.CurrentPath = item.RelativePath })
				if renewUnchanged(item, opts) {
					a.updateJob(job.ID, func(job *JobStatus) { job.Processed++ })
					return nil
				}
				extracted, err := extractor.Extract(ctx, item.Path, item.MIMEType)
				metadataError := ""
				if err != nil {
					metadataError = err.Error()
				} else {
					metadataError = extracted.Error
				}
				// Files whose container carries no date tags (MPEG-PS, plain AVI)
				// renew from the filesystem mtime, mirroring the import-time
				// fallback in the scanner; only when the job is allowed to
				// overwrite taken-at.
				takenAt := extracted.TakenAt
				if takenAt == "" && updateTakenAt {
					if info, statErr := os.Stat(item.Path); statErr == nil {
						takenAt = metadata.TakenAtOrDefault(extracted.TakenAt, info.ModTime())
					}
				}
				if err := a.jobStore().UpdateMediaMetadata(ctx, item.ID, extracted.Metadata, extracted.GPS, takenAt, metadataError, opts); err != nil {
					applog.Printf(applog.Error, "metadata renew failed for %s: %s", item.RelativePath, err)
					a.updateJob(job.ID, func(job *JobStatus) {
						job.Error = fmt.Sprintf("%s: %v", item.RelativePath, err)
						job.Processed++
					})
					return nil
				}
				a.updateJob(job.ID, func(job *JobStatus) { job.Processed++ })
				return nil
			}
		}
		if err := a.runWork(job.ID, ctx, work); err != nil {
			return err
		}
	}
	return nil
}

// renewUnchanged reports whether a renew would leave the row as it is: with no
// overwrite option set, a row holding successfully extracted metadata keeps
// every field, so the costly extraction is skipped. Failed rows (stored
// metadata error) and empty rows are always re-extracted. Skipping is done per
// item rather than by filtering the list so the resume offset stays stable.
func renewUnchanged(item domain.Media, opts domain.MetadataWriteOptions) bool {
	if opts.RecreateExisting || opts.UpdateGPS || opts.UpdateTakenAt {
		return false
	}
	return len(item.Metadata) > 0 && item.MetadataError == ""
}

// normalizeKinds validates a comma list of media kinds and returns it in a
// fixed order without duplicates; "" (or every kind) means no kind filter.
func normalizeKinds(raw string) (string, bool) {
	if strings.TrimSpace(raw) == "" {
		return "", true
	}
	seen := map[string]bool{}
	for _, part := range strings.Split(raw, ",") {
		part = strings.TrimSpace(part)
		switch part {
		case "image", "video", "document":
			seen[part] = true
		default:
			return "", false
		}
	}
	kinds := []string{}
	for _, kind := range []string{"image", "video", "document"} {
		if seen[kind] {
			kinds = append(kinds, kind)
		}
	}
	if len(kinds) == 3 {
		return "", true
	}
	return strings.Join(kinds, ","), true
}

// applyRenewResume drops the first processed items from a stable-ordered list
// so an interrupted renew continues instead of re-extracting everything.
func applyRenewResume(items []domain.Media, processed int) []domain.Media {
	if processed <= 0 {
		return items
	}
	if processed >= len(items) {
		return nil
	}
	return items[processed:]
}

func (a *API) startScanJob(library domain.Library, rootID ...int) JobStatus {
	scope := 0
	if len(rootID) > 0 {
		scope = rootID[0]
	}
	if existing, ok := a.activeJob("scan", library.ID, scope); ok {
		return existing
	}
	return a.startJob(a.newJob("scan", library, scope, map[string]any{"rootId": scope}), func(job *JobStatus) error {
		return a.runScanJob(job, library, scope)
	})
}

func (a *API) runScanJob(job *JobStatus, library domain.Library, rootID int) error {
	ctx := a.jobContext(context.Background(), job.ID)
	if rootID != 0 {
		if _, err := a.storeFor(ctx).Folder(ctx, rootID); err != nil {
			return err
		}
	}
	scanner := a.Scanner.WithProgress(func(path string, media bool) error {
		// The walk (media=false) blocks while the job is paused. Media imports
		// run on the shared worker pool, which parks paused jobs' work, so they
		// must not block here.
		if !media {
			if err := a.waitJobRunnable(context.Background(), job.ID); err != nil {
				return err
			}
		}
		a.updateJob(job.ID, func(job *JobStatus) {
			job.CurrentPath = path
			if media {
				job.Processed++
			}
		})
		return nil
	}).WithTotalReady(func(total int) {
		a.updateJob(job.ID, func(job *JobStatus) { job.Total = total })
	}).WithPool(job.ID, a.WorkerPool, func() bool {
		return a.jobPaused(job.ID)
	}).WithRemoved(a.cleanupThumbnailRefs)
	if rootID == 0 {
		if err := scanner.Scan(ctx, library); err != nil {
			return err
		}
	} else {
		if err := scanner.ScanFolder(ctx, library, rootID); err != nil {
			return err
		}
	}
	a.startThumbnailJob(library, rootID, false, false)
	return nil
}

// startThumbnailJob starts a thumbnail refresh. foldersOnly limits it to folder
// covers; media thumbnails are then neither removed nor regenerated.
func (a *API) startThumbnailJob(library domain.Library, rootID int, recreate, foldersOnly bool) JobStatus {
	if existing, ok := a.activeThumbnailJob(library.ID, rootID, foldersOnly); ok {
		return existing
	}
	options := map[string]any{"recreateExisting": recreate, "foldersOnly": foldersOnly, "rootId": rootID}
	return a.startJob(a.newJob("thumbnail-create", library, rootID, options), func(job *JobStatus) error {
		return a.runThumbnailJob(job, library, rootID, recreate, foldersOnly)
	})
}

// activeThumbnailJob is activeJob for thumbnail refreshes. A folder-covers job
// must not absorb a full one: the refresh that follows a scan would then never
// create thumbnails for the new media.
func (a *API) activeThumbnailJob(libraryID, scopeFolderID int, foldersOnly bool) (JobStatus, bool) {
	a.jobMu.Lock()
	defer a.jobMu.Unlock()
	for _, job := range a.jobs {
		if job.Category == "thumbnail-create" && job.LibraryID == libraryID && job.ScopeFolderID == scopeFolderID &&
			(job.Status == "running" || job.Status == "paused") && optionBool(job.Options, "foldersOnly") == foldersOnly {
			return *job, true
		}
	}
	return JobStatus{}, false
}

func (a *API) cleanupOrphanThumbnails(w http.ResponseWriter, r *http.Request) {
	job := a.startOrphanThumbnailCleanupJob()
	writeJSON(w, http.StatusAccepted, job)
}

func (a *API) startOrphanThumbnailCleanupJob() JobStatus {
	if existing, ok := a.activeJob("orphan-thumbnail-cleanup", 0, 0); ok {
		return existing
	}
	return a.startJob(a.newJob("orphan-thumbnail-cleanup", domain.Library{ID: 0, Name: "All libraries"}, 0, nil), func(job *JobStatus) error {
		return a.runOrphanThumbnailCleanupJob(job)
	})
}

// storedThumbnailSets loads the thumbnail and folder cover rows for lookups.
func (a *API) storedThumbnailSets(ctx context.Context) (map[domain.ThumbnailRef]bool, map[int]bool, error) {
	stored, err := a.storeFor(ctx).StoredThumbnails(ctx)
	if err != nil {
		return nil, nil, err
	}
	media := make(map[domain.ThumbnailRef]bool, len(stored.Media))
	for _, ref := range stored.Media {
		media[ref] = true
	}
	covers := make(map[int]bool, len(stored.Folders))
	for _, id := range stored.Folders {
		covers[id] = true
	}
	return media, covers, nil
}

func (a *API) runOrphanThumbnailCleanupJob(job *JobStatus) error {
	ctx := a.jobContext(context.Background(), job.ID)
	type cleanupTask struct {
		path     string
		mediaID  int
		index    int
		folderID int
	}
	tasks := []cleanupTask{}
	root := a.thumbnailRoot()
	entries, err := os.ReadDir(root)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		if entry.Name() == "folders" {
			folderRoot := filepath.Join(root, "folders")
			folderEntries, err := os.ReadDir(folderRoot)
			if err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
			for _, folderEntry := range folderEntries {
				if !folderEntry.IsDir() {
					continue
				}
				files, err := os.ReadDir(filepath.Join(folderRoot, folderEntry.Name()))
				if err != nil {
					return err
				}
				for _, file := range files {
					if file.IsDir() || strings.ToLower(filepath.Ext(file.Name())) != ".jpg" {
						continue
					}
					folderID, _, ok := parseIndexedThumbnailName(file.Name())
					if !ok {
						continue
					}
					tasks = append(tasks, cleanupTask{path: filepath.Join(folderRoot, folderEntry.Name(), file.Name()), folderID: folderID})
				}
			}
			continue
		}
		if entry.Name() == "media" {
			mediaRoot := filepath.Join(root, "media")
			mediaEntries, err := os.ReadDir(mediaRoot)
			if err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
			for _, mediaEntry := range mediaEntries {
				if !mediaEntry.IsDir() {
					continue
				}
				files, err := os.ReadDir(filepath.Join(mediaRoot, mediaEntry.Name()))
				if err != nil {
					return err
				}
				for _, file := range files {
					if file.IsDir() || strings.ToLower(filepath.Ext(file.Name())) != ".jpg" {
						continue
					}
					mediaID, index, ok := parseIndexedThumbnailName(file.Name())
					if !ok {
						continue
					}
					tasks = append(tasks, cleanupTask{path: filepath.Join(mediaRoot, mediaEntry.Name(), file.Name()), mediaID: mediaID, index: index})
				}
			}
			continue
		}
	}
	a.updateJob(job.ID, func(job *JobStatus) { job.Total = len(tasks) })
	storedMedia, storedCovers, err := a.storedThumbnailSets(ctx)
	if err != nil {
		return err
	}
	for _, task := range tasks {
		if err := a.waitJobRunnable(ctx, job.ID); err != nil {
			return err
		}
		a.updateJob(job.ID, func(job *JobStatus) { job.CurrentPath = task.path })
		keep := storedCovers[task.folderID]
		if task.folderID == 0 {
			keep = storedMedia[domain.ThumbnailRef{MediaID: task.mediaID, Index: task.index}]
		}
		// A file without a row may have just been written by a thumbnail job, so
		// it is looked up again before it is deleted.
		if keep {
			err = nil
		} else if task.folderID != 0 {
			_, err = a.storeFor(ctx).FolderThumbnailFile(ctx, task.folderID)
			keep = err == nil
		} else {
			_, err = a.storeFor(ctx).Thumbnail(ctx, task.mediaID, task.index)
			keep = err == nil
		}
		if !keep {
			if err != nil && !errors.Is(err, store.ErrNotFound) {
				return err
			}
			if err := os.Remove(task.path); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
		}
		a.updateJob(job.ID, func(job *JobStatus) { job.Processed++ })
	}
	return nil
}

func (a *API) runThumbnailJob(job *JobStatus, library domain.Library, rootID int, recreate, foldersOnly bool) error {
	ctx := a.jobContext(context.Background(), job.ID)
	var items []domain.Media
	var folders []domain.MediaFolder
	var err error
	if rootID != 0 {
		items, err = a.jobStore().MediaForSubtree(ctx, rootID)
		if err != nil {
			return err
		}
		folders, err = a.jobStore().FoldersForSubtree(ctx, rootID)
	} else {
		items, err = a.jobStore().MediaForLibrary(ctx, 0, library.ID)
		if err != nil {
			return err
		}
		folders, err = a.jobStore().FoldersForLibrary(ctx, library.ID)
	}
	if err != nil {
		return err
	}
	if foldersOnly {
		items = nil
	}
	storedMedia, storedCovers, err := a.storedThumbnailSets(ctx)
	if err != nil {
		return err
	}
	total := 0
	for _, item := range items {
		if item.Kind == domain.KindDocument {
			continue
		}
		if item.Kind == domain.KindVideo {
			total += len(a.videoThumbnailTimes(ctx, item))
		} else {
			total++
		}
	}
	total += len(folders)
	a.updateJob(job.ID, func(job *JobStatus) { job.Total = total })
	type thumbnailTask struct {
		item  domain.Media
		index int
	}
	tasks := []thumbnailTask{}
	for _, item := range items {
		if item.Kind == domain.KindDocument {
			continue
		}
		indexes := []int{0}
		if item.Kind == domain.KindVideo {
			times := a.videoThumbnailTimes(ctx, item)
			indexes = make([]int, len(times))
			for index := range times {
				indexes[index] = index
			}
		}
		for _, index := range indexes {
			tasks = append(tasks, thumbnailTask{item: item, index: index})
		}
	}
	if len(tasks) > 0 {
		work := make([]jobpool.Work, len(tasks))
		for i, task := range tasks {
			task := task
			work[i] = func(ctx context.Context) error {
				item := task.item
				index := task.index
				a.updateJob(job.ID, func(job *JobStatus) { job.CurrentPath = item.RelativePath })
				// A stored thumbnail error is a statistic, not a lock: it never
				// keeps an item out of a refresh. Recreate deletes the file so it
				// is rebuilt; missing-only leaves a thumbnail alone that has both
				// its row and its file.
				if !recreate && storedMedia[domain.ThumbnailRef{MediaID: item.ID, Index: index}] && usableThumbnail(a.thumbnailPath(item.ID, index)) {
					a.updateJob(job.ID, func(job *JobStatus) { job.Processed++ })
					return nil
				}
				if recreate {
					_ = os.Remove(a.thumbnailPath(item.ID, index))
				}
				if _, err := a.ensureThumbnailForItem(ctx, item, index); err != nil {
					applog.Printf(applog.Error, "thumbnail failed for %s: %s", item.RelativePath, err)
					_ = a.storeFor(ctx).SetMediaActionError(ctx, item.ID, "thumbnail", err.Error())
					a.updateJob(job.ID, func(job *JobStatus) {
						job.Error = fmt.Sprintf("%s: %v", item.RelativePath, err)
						job.Processed++
					})
					return nil
				}
				a.updateJob(job.ID, func(job *JobStatus) { job.Processed++ })
				return nil
			}
		}
		if err := a.runWork(job.ID, ctx, work); err != nil {
			return err
		}
	}
	for _, folder := range folders {
		if err := a.waitJobRunnable(ctx, job.ID); err != nil {
			return err
		}
		a.updateJob(job.ID, func(job *JobStatus) { job.CurrentPath = folder.RelativePath })
		target := a.folderThumbnailPath(folder.ID)
		if !recreate && storedCovers[folder.ID] {
			if _, err := os.Stat(target); err == nil {
				a.updateJob(job.ID, func(job *JobStatus) { job.Processed++ })
				continue
			}
		}
		covers, err := a.storeFor(ctx).FolderCoverMedia(ctx, folder.ID, 3)
		if err != nil || len(covers) == 0 {
			a.updateJob(job.ID, func(job *JobStatus) { job.Processed++ })
			continue
		}
		if recreate {
			_ = os.Remove(target)
		}
		if _, err := os.Stat(target); errors.Is(err, os.ErrNotExist) {
			err = a.generateFolderThumbnail(ctx, folder.ID, covers, target)
		} else if err == nil {
			err = a.storeFor(ctx).UpsertFolderThumbnail(ctx, domain.FolderThumbnail{FolderID: folder.ID, MIMEType: "image/jpeg", Sources: coverRefs(covers)})
		}
		if err != nil {
			applog.Printf(applog.Error, "folder thumbnail failed for %s: %s", folder.RelativePath, err)
			a.updateJob(job.ID, func(job *JobStatus) { job.Error = fmt.Sprintf("%s: %v", folder.RelativePath, err) })
		}
		a.updateJob(job.ID, func(job *JobStatus) { job.Processed++ })
	}
	return nil
}

func (a *API) newJob(kind string, library domain.Library, rootID int, options map[string]any) JobStatus {
	rootPath := ""
	if len(library.Roots) > 0 {
		rootPath = library.Roots[0].Path
	}
	scope := rootID
	folderName := ""
	if scope != 0 {
		if folder, err := a.Store.Folder(context.Background(), rootID); err == nil {
			rootPath = folder.Path
			// The jobs list labels a scoped job with the folder's full path so
			// the row identifies the exact folder across libraries.
			folderName = folder.Path
		}
	}
	if folderName != "" {
		// Persisted inside options_json so the jobs list can label a scoped job
		// with its folder name across restarts (see jobsWhere in the stores).
		if options == nil {
			options = map[string]any{}
		}
		options["folderName"] = folderName
	}
	now := time.Now()
	return JobStatus{
		ID: strconv.FormatInt(now.UnixNano(), 36), Category: kind, Type: kind, LibraryID: library.ID, LibraryName: library.Name,
		RootPath: rootPath, Status: "running", Cancelable: true, StartedAt: now, Options: options, ScopeFolderID: scope, ScopeFolderName: folderName,
	}
}

func (a *API) startJob(job JobStatus, run func(*JobStatus) error) JobStatus {
	ctx, cancel := context.WithCancel(context.Background())
	a.jobMu.Lock()
	if a.jobs == nil {
		a.jobs = map[string]*JobStatus{}
	}
	if a.jobCancels == nil {
		a.jobCancels = map[string]context.CancelFunc{}
	}
	if a.jobContexts == nil {
		a.jobContexts = map[string]context.Context{}
	}
	if a.jobSaves == nil {
		a.jobSaves = map[string]time.Time{}
	}
	copy := job
	a.jobs[job.ID] = &copy
	a.jobCancels[job.ID] = cancel
	a.jobContexts[job.ID] = ctx
	a.jobMu.Unlock()
	// The map entry is mutated under jobMu by updateJob; the runner and the
	// caller each get their own snapshot so nothing reads it unlocked.
	snapshot := job
	runSnapshot := job
	if err := a.jobStore().SaveJob(context.Background(), snapshot); err != nil {
		applog.Printf(applog.Error, "could not persist job %s: %v", snapshot.ID, err)
	}
	go a.runJob(&runSnapshot, run, cancel)
	return snapshot
}

func (a *API) runJob(snapshot *JobStatus, run func(*JobStatus) error, cancel context.CancelFunc) {
	defer cancel()
	err := run(snapshot)
	now := time.Now()
	a.updateJob(snapshot.ID, func(job *JobStatus) {
		job.FinishedAt = &now
		job.Cancelable = false
		job.Paused = false
		if err != nil {
			if errors.Is(err, context.Canceled) {
				job.Status = "cancelled"
			} else {
				job.Status = "failed"
				job.Error = err.Error()
				applog.Printf(applog.Error, "%s job %s failed: %v", job.Category, job.ID, err)
			}
		} else {
			job.Status = "done"
		}
	})
	a.jobMu.Lock()
	delete(a.jobCancels, snapshot.ID)
	delete(a.jobContexts, snapshot.ID)
	delete(a.jobSaves, snapshot.ID)
	a.jobMu.Unlock()
}

func (a *API) recoverJobs() {
	jobs, err := a.jobStore().UnfinishedJobs(context.Background())
	if err != nil {
		applog.Printf(applog.Error, "could not load unfinished jobs: %v", err)
		return
	}
	for _, job := range jobs {
		if job.Status == "cancelling" {
			now := time.Now()
			job.Status = "cancelled"
			job.Paused = false
			job.Cancelable = false
			job.FinishedAt = &now
			_ = a.jobStore().SaveJob(context.Background(), job)
			continue
		}
		library := domain.Library{ID: 0, Name: "All libraries"}
		if job.LibraryID != 0 {
			var err error
			library, err = a.jobStore().Library(context.Background(), job.LibraryID)
			if err != nil {
				now := time.Now()
				job.Status = "failed"
				job.Error = "library not found during job recovery"
				job.Cancelable = false
				job.FinishedAt = &now
				_ = a.jobStore().SaveJob(context.Background(), job)
				continue
			}
		}
		if job.Status != "paused" {
			job.Status = "running"
			job.Paused = false
		}
		job.Cancelable = true
		if job.Options == nil {
			job.Options = map[string]any{}
		}
		switch job.Category {
		case "scan":
			rootID := optionInt(job.Options, "rootId")
			a.startJob(job, func(job *JobStatus) error { return a.runScanJob(job, library, rootID) })
		case "thumbnail-create":
			recreate := optionBool(job.Options, "recreateExisting")
			foldersOnly := optionBool(job.Options, "foldersOnly")
			rootID := optionInt(job.Options, "rootId")
			a.startJob(job, func(job *JobStatus) error { return a.runThumbnailJob(job, library, rootID, recreate, foldersOnly) })
		case "metadata-renew":
			recreate := optionBool(job.Options, "recreateExisting")
			updateGps := optionBool(job.Options, "updateGps")
			updateTakenAt := optionBool(job.Options, "updateTakenAt")
			rootID := optionInt(job.Options, "rootId")
			a.startJob(job, func(job *JobStatus) error { return a.runMetadataRenewJob(job, library, rootID, recreate, updateGps, updateTakenAt) })
		case "orphan-thumbnail-cleanup":
			a.startJob(job, func(job *JobStatus) error { return a.runOrphanThumbnailCleanupJob(job) })
		case "vacuum":
			now := time.Now()
			job.Status = "failed"
			job.Error = "vacuum interrupted by restart"
			job.Paused = false
			job.Cancelable = false
			job.FinishedAt = &now
			_ = a.jobStore().SaveJob(context.Background(), job)
		}
	}
}

func (a *API) jobContext(parent context.Context, id string) context.Context {
	a.jobMu.Lock()
	base := a.jobContexts[id]
	a.jobMu.Unlock()
	if base == nil {
		return parent
	}
	ctx, cancel := context.WithCancel(parent)
	// Attach the dedicated job store so every helper (thumbnail construction,
	// refs cleanup, source resolution) runs its DB work on the background
	// connection instead of whichever store built the request.
	ctx = context.WithValue(ctx, storeCtxKey{}, a.jobStore())
	go func() {
		defer cancel()
		select {
		case <-parent.Done():
		case <-base.Done():
		}
	}()
	return ctx
}

// storeCtxKey is the context key carrying the dedicated job store into
// background work spawned by jobs.
type storeCtxKey struct{}

// storeFor resolves the store a background helper should use: the dedicated
// job store when ctx carries it (i.e. inside jobs), the interactive store
// otherwise (HTTP handlers).
func (a *API) storeFor(ctx context.Context) store.Store {
	if s, ok := ctx.Value(storeCtxKey{}).(store.Store); ok && s != nil {
		return s
	}
	return a.Store
}

// jobPauseCond returns the condition variable bound to jobMu, creating it on
// first use (the API struct is built as a literal in main and tests).
func (a *API) jobPauseCond() *sync.Cond {
	if a.jobCond == nil {
		a.jobCond = sync.NewCond(&a.jobMu)
	}
	return a.jobCond
}

// waitJobRunnable blocks while the job is paused and returns as soon as the
// job resumes, is cancelled, or ctx is done. Wakeups are event-driven: every
// job state change (controlJob/updateJob) broadcasts on the shared cond.
func (a *API) waitJobRunnable(ctx context.Context, id string) error {
	a.jobMu.Lock()
	defer a.jobMu.Unlock()
	cond := a.jobPauseCond()
	stop := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			a.jobMu.Lock()
			a.jobPauseCond().Broadcast()
			a.jobMu.Unlock()
		case <-stop:
		}
	}()
	defer close(stop)
	for {
		job := a.jobs[id]
		cancelling := job != nil && job.Status == "cancelling"
		paused := job != nil && job.Paused
		if cancelling {
			return context.Canceled
		}
		if !paused || ctx.Err() != nil {
			return ctx.Err()
		}
		cond.Wait()
	}
}

// jobPaused reports the job's current pause state.
func (a *API) jobPaused(id string) bool {
	a.jobMu.Lock()
	defer a.jobMu.Unlock()
	job := a.jobs[id]
	return job != nil && job.Paused
}

// runWork runs work on the shared worker pool, or sequentially when no pool is
// configured (e.g. in tests). It returns when all work finished, the first
// work item failed, or the job's context was cancelled.
func (a *API) runWork(jobID string, ctx context.Context, work []jobpool.Work) error {
	if a.WorkerPool == nil {
		for _, fn := range work {
			if err := fn(ctx); err != nil {
				return err
			}
		}
		return nil
	}
	a.WorkerPool.Submit(jobID, ctx, a.jobPaused(jobID), work)
	return a.WorkerPool.Wait(ctx, jobID)
}

func (a *API) updateJob(id string, update func(*JobStatus)) {
	var copy JobStatus
	should := false
	a.jobMu.Lock()
	if job := a.jobs[id]; job != nil {
		update(job)
		copy = *job
		now := time.Now()
		should = shouldPersistJobProgress(copy, a.jobSaves[id], now)
		if should {
			a.jobSaves[id] = now
		}
		a.jobPauseCond().Broadcast()
	}
	a.jobMu.Unlock()
	if should {
		if err := a.jobStore().SaveJob(context.Background(), copy); err != nil {
			applog.Printf(applog.Error, "could not persist job %s: %v", copy.ID, err)
		}
	}
}

// jobProgressSaveInterval throttles walk-phase progress writes (CurrentPath
// ticks with no processed items yet), so the store is not hit once per
// directory on large trees.
const jobProgressSaveInterval = 2 * time.Second

func shouldPersistJobProgress(job JobStatus, lastSave time.Time, now time.Time) bool {
	if job.ID == "" {
		return false
	}
	if job.FinishedAt != nil || job.Status == "paused" || job.Status == "cancelling" || job.Status == "cancelled" || job.Status == "failed" || job.Status == "done" {
		return true
	}
	if job.Total > 0 && job.Processed == 0 {
		// The first of these updates persists immediately (zero lastSave);
		// later ones are pure path ticks.
		return now.Sub(lastSave) >= jobProgressSaveInterval
	}
	return job.Processed%10 == 0
}

func (a *API) jobsList(w http.ResponseWriter, r *http.Request) {
	a.pruneFinishedJobs(time.Now())
	items, err := a.Store.Jobs(r.Context())
	if err != nil {
		problem(w, http.StatusInternalServerError, "could not read jobs")
		return
	}
	a.jobMu.Lock()
	live := map[string]JobStatus{}
	for id, job := range a.jobs {
		live[id] = *job
	}
	a.jobMu.Unlock()
	seen := map[string]bool{}
	for index := range items {
		if job, ok := live[items[index].ID]; ok {
			items[index] = job
		}
		seen[items[index].ID] = true
	}
	for id, job := range live {
		if !seen[id] {
			items = append(items, job)
		}
	}
	sort.Slice(items, func(i, j int) bool { return items[i].StartedAt.After(items[j].StartedAt) })
	writeJSON(w, http.StatusOK, items)
}

func (a *API) scheduledTasks(w http.ResponseWriter, r *http.Request) {
	tasks, err := a.Store.ScheduledTasks(r.Context())
	if err != nil {
		problem(w, http.StatusInternalServerError, "could not read scheduled tasks")
		return
	}
	writeJSON(w, http.StatusOK, tasks)
}

func (a *API) createScheduledTask(w http.ResponseWriter, r *http.Request) {
	task, ok := a.scheduledTaskInput(w, r, false)
	if !ok {
		return
	}
	created, err := a.Store.CreateScheduledTask(r.Context(), task)
	if err != nil {
		problem(w, http.StatusInternalServerError, "could not create scheduled task")
		return
	}
	writeJSON(w, http.StatusCreated, created)
}

func (a *API) updateScheduledTask(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	task, ok := a.scheduledTaskInput(w, r, true)
	if !ok {
		return
	}
	task.ID = id
	existing, err := a.Store.ScheduledTask(r.Context(), id)
	if err != nil {
		problem(w, statusFor(err), "scheduled task not found")
		return
	}
	task.LastRunAt = existing.LastRunAt
	if err := a.Store.UpdateScheduledTask(r.Context(), task); err != nil {
		problem(w, statusFor(err), "scheduled task not found")
		return
	}
	tasks, err := a.Store.ScheduledTasks(r.Context())
	if err != nil {
		problem(w, http.StatusInternalServerError, "could not read scheduled tasks")
		return
	}
	for _, item := range tasks {
		if item.ID == id {
			writeJSON(w, http.StatusOK, item)
			return
		}
	}
	writeJSON(w, http.StatusOK, task)
}

func (a *API) deleteScheduledTask(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	if err := a.Store.DeleteScheduledTask(r.Context(), id); err != nil {
		problem(w, statusFor(err), "scheduled task not found")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *API) scheduledTaskInput(w http.ResponseWriter, r *http.Request, editing bool) (domain.ScheduledTask, bool) {
	var input struct {
		Name      string `json:"name"`
		TaskType  string `json:"taskType"`
		LibraryID int    `json:"libraryId"`
		Cron      string `json:"cron"`
		Enabled   *bool  `json:"enabled"`
	}
	if json.NewDecoder(r.Body).Decode(&input) != nil {
		problem(w, http.StatusBadRequest, "invalid JSON")
		return domain.ScheduledTask{}, false
	}
	task := domain.ScheduledTask{
		Name:      strings.TrimSpace(input.Name),
		TaskType:  strings.TrimSpace(input.TaskType),
		LibraryID: input.LibraryID,
		Cron:      strings.TrimSpace(input.Cron),
		Enabled:   true,
	}
	if input.Enabled != nil {
		task.Enabled = *input.Enabled
	}
	if task.Name == "" {
		problem(w, http.StatusBadRequest, "name is required")
		return domain.ScheduledTask{}, false
	}
	switch task.TaskType {
	case "scan", "thumbnail-create":
		if task.LibraryID == 0 {
			problem(w, http.StatusBadRequest, "libraryId is required for scan and thumbnail tasks")
			return domain.ScheduledTask{}, false
		}
	case "vacuum":
		if !editing {
			task.LibraryID = 0
		}
	default:
		problem(w, http.StatusBadRequest, "taskType must be one of: scan, thumbnail-create, vacuum")
		return domain.ScheduledTask{}, false
	}
	now := task.NextRunAt
	if now.IsZero() {
		now = time.Now().UTC()
	}
	next, err := scheduler.Next(task.Cron, now)
	if err != nil {
		problem(w, http.StatusBadRequest, "invalid cron expression: "+err.Error())
		return domain.ScheduledTask{}, false
	}
	task.NextRunAt = next
	return task, true
}

func (a *API) StartScan(library domain.Library) error {
	a.startScanJob(library)
	return nil
}

func (a *API) StartThumbnails(library domain.Library) error {
	a.startThumbnailJob(library, 0, false, false)
	return nil
}

func (a *API) StartVacuum() error {
	if _, ok := a.startVacuumJob(); !ok {
		applog.Printf(applog.Warn, "vacuum is not supported by the configured database store; skipping scheduled vacuum")
	}
	return nil
}

// vacuumDB starts a database vacuum in the background, like the scheduled
// vacuum task, but on demand from the admin panel.
func (a *API) vacuumDB(w http.ResponseWriter, r *http.Request) {
	job, ok := a.startVacuumJob()
	if !ok {
		problem(w, http.StatusBadRequest, "vacuum is not supported by the configured database store")
		return
	}
	writeJSON(w, http.StatusAccepted, job)
}

// startVacuumJob starts a database vacuum background job. The second return
// value is false when the configured store does not support vacuuming.
func (a *API) startVacuumJob() (JobStatus, bool) {
	if existing, ok := a.activeJob("vacuum", 0, 0); ok {
		return existing, true
	}
	provider, ok := a.Store.(interface {
		Vacuum(context.Context) error
	})
	if !ok {
		return JobStatus{}, false
	}
	job := a.newJob("vacuum", domain.Library{ID: 0, Name: "Database maintenance"}, 0, nil)
	job.Cancelable = false
	return a.startJob(job, func(job *JobStatus) error {
		a.updateJob(job.ID, func(job *JobStatus) { job.Total = 1 })
		if err := provider.Vacuum(context.Background()); err != nil {
			return err
		}
		a.updateJob(job.ID, func(job *JobStatus) { job.Processed = 1 })
		return nil
	}), true
}

func (a *API) logs(w http.ResponseWriter, r *http.Request) {
	limit := 300
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed < 1 || parsed > 2000 {
			problem(w, http.StatusBadRequest, "log limit must be between 1 and 2000")
			return
		}
		limit = parsed
	}
	path := a.LogFile
	if strings.TrimSpace(path) == "" {
		path = "/runtime/app-config/logs/app.log"
	}
	lines, err := tailLogLines(path, limit)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeJSON(w, http.StatusOK, map[string]any{"path": path, "lines": []string{}})
			return
		}
		problem(w, http.StatusInternalServerError, "could not read logs")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"path": path, "lines": lines})
}

// downloadLogs streams the full application log file as an attachment.
func (a *API) downloadLogs(w http.ResponseWriter, r *http.Request) {
	path := a.LogFile
	if strings.TrimSpace(path) == "" {
		path = "/runtime/app-config/logs/app.log"
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, filepath.Base(path)))
	http.ServeFile(w, r, path)
	applog.Printf(applog.Info, "application log file downloaded by admin user %d", current(r).ID)
}

// clearLogs empties the application log file. The API keeps its file handle
// open for appending, so truncating in place is enough to reset it.
func (a *API) clearLogs(w http.ResponseWriter, r *http.Request) {
	path := a.LogFile
	if strings.TrimSpace(path) == "" {
		path = "/runtime/app-config/logs/app.log"
	}
	err := applog.ClearFile()
	if err != nil && !errors.Is(err, applog.ErrNotConfigured) {
		problem(w, http.StatusInternalServerError, "could not clear log file")
		return
	}
	if errors.Is(err, applog.ErrNotConfigured) {
		file, openErr := os.OpenFile(path, os.O_WRONLY|os.O_CREATE, 0o600)
		if openErr != nil {
			problem(w, http.StatusInternalServerError, "could not open log file")
			return
		}
		if err := file.Truncate(0); err != nil {
			_ = file.Close()
			problem(w, http.StatusInternalServerError, "could not clear log file")
			return
		}
		if err := file.Close(); err != nil {
			problem(w, http.StatusInternalServerError, "could not close log file")
			return
		}
	}
	applog.Printf(applog.Info, "application logs cleared by admin user %d", current(r).ID)
	writeJSON(w, http.StatusOK, map[string]any{"path": path})
}

func remoteAddr(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func (a *API) shutdown(w http.ResponseWriter, r *http.Request) {
	mode := strings.TrimSpace(r.URL.Query().Get("mode"))
	if mode == "" {
		mode = "docker"
	}
	if mode != "docker" && mode != "signal" {
		problem(w, http.StatusBadRequest, "shutdown mode must be docker or signal")
		return
	}
	if mode == "docker" && a.ContainerStop == nil {
		problem(w, http.StatusServiceUnavailable, "docker container stop is not available")
		return
	}
	if mode == "signal" && a.Shutdown == nil {
		problem(w, http.StatusServiceUnavailable, "server shutdown is not available")
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]string{"status": "stopping", "mode": mode})
	go func() {
		time.Sleep(200 * time.Millisecond)
		applog.Printf(applog.Warn, "server shutdown requested by admin using %s mode", mode)
		if mode == "docker" {
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			if err := a.ContainerStop(ctx); err != nil {
				applog.Printf(applog.Error, "docker container stop failed: %s", err)
			}
			return
		}
		a.Shutdown()
	}()
}

func tailLogLines(path string, limit int) ([]string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	text := strings.TrimRight(string(data), "\n")
	if text == "" {
		return []string{}, nil
	}
	lines := strings.Split(text, "\n")
	if len(lines) > limit {
		lines = lines[len(lines)-limit:]
	}
	return lines, nil
}

func (a *API) pruneFinishedJobs(now time.Time) {
	jobSettings, _ := a.jobStore().ServerSettings(context.Background())
	keepFinishedFor := time.Duration(jobSettings.FinishedJobRetentionMinutes) * time.Minute
	if err := a.jobStore().DeleteFinishedJobsBefore(context.Background(), now.Add(-keepFinishedFor)); err != nil {
		applog.Printf(applog.Error, "could not prune finished jobs: %v", err)
	}
	a.jobMu.Lock()
	defer a.jobMu.Unlock()
	for id, job := range a.jobs {
		if job.FinishedAt == nil {
			continue
		}
		if now.Sub(*job.FinishedAt) > keepFinishedFor {
			delete(a.jobs, id)
			delete(a.jobCancels, id)
			delete(a.jobContexts, id)
			delete(a.jobSaves, id)
		}
	}
}

func (a *API) pauseJob(w http.ResponseWriter, r *http.Request) {
	job, ok := a.controlJob(r.PathValue("id"), func(job *JobStatus) error {
		if !job.Cancelable || job.Status != "running" {
			return ErrInvalidJobState
		}
		job.Paused = true
		job.Status = "paused"
		return nil
	})
	if !ok {
		problem(w, http.StatusNotFound, "job not found")
		return
	}
	if job.Error == ErrInvalidJobState.Error() {
		problem(w, http.StatusConflict, "job cannot be paused")
		return
	}
	a.WorkerPool.SetJobPaused(job.ID, true)
	writeJSON(w, http.StatusOK, job)
}

func (a *API) resumeJob(w http.ResponseWriter, r *http.Request) {
	job, ok := a.controlJob(r.PathValue("id"), func(job *JobStatus) error {
		if !job.Cancelable || !job.Paused {
			return ErrInvalidJobState
		}
		job.Paused = false
		job.Status = "running"
		return nil
	})
	if !ok {
		problem(w, http.StatusNotFound, "job not found")
		return
	}
	if job.Error == ErrInvalidJobState.Error() {
		problem(w, http.StatusConflict, "job cannot be resumed")
		return
	}
	a.WorkerPool.SetJobPaused(job.ID, false)
	writeJSON(w, http.StatusOK, job)
}

func (a *API) cancelJob(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var cancel context.CancelFunc
	job, ok := a.controlJob(id, func(job *JobStatus) error {
		if !job.Cancelable || job.Status == "done" || job.Status == "failed" || job.Status == "cancelled" {
			return ErrInvalidJobState
		}
		job.Paused = false
		job.Status = "cancelling"
		cancel = a.jobCancels[id]
		return nil
	})
	if !ok {
		problem(w, http.StatusNotFound, "job not found")
		return
	}
	if job.Error == ErrInvalidJobState.Error() {
		problem(w, http.StatusConflict, "job cannot be cancelled")
		return
	}
	if cancel != nil {
		cancel()
	}
	a.WorkerPool.CancelJob(id)
	writeJSON(w, http.StatusOK, job)
}

var (
	ErrInvalidJobState = errors.New("invalid job state")
	// errSkip unwinds the map handler closure after a response has already been
	// written (e.g. a 400 for a malformed bbox).
	errSkip = errors.New("skip")
)

func (a *API) controlJob(id string, update func(*JobStatus) error) (JobStatus, bool) {
	var copy JobStatus
	a.jobMu.Lock()
	job := a.jobs[id]
	if job == nil {
		a.jobMu.Unlock()
		return JobStatus{}, false
	}
	copy = *job
	if err := update(job); err != nil {
		a.jobMu.Unlock()
		copy.Error = err.Error()
		return copy, true
	}
	a.jobPauseCond().Broadcast()
	copy = *job
	a.jobMu.Unlock()
	if err := a.jobStore().SaveJob(context.Background(), copy); err != nil {
		applog.Printf(applog.Error, "could not persist job %s: %v", copy.ID, err)
	}
	return copy, true
}

func (a *API) setAccess(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Allowed bool `json:"allowed"`
	}
	if json.NewDecoder(r.Body).Decode(&input) != nil {
		problem(w, 400, "invalid JSON")
		return
	}
	libraryID, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	userID, ok := pathID(w, r, "userId")
	if !ok {
		return
	}
	if err := a.Store.SetAccess(r.Context(), libraryID, userID, input.Allowed); err != nil {
		problem(w, 404, err.Error())
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// hiddenFolders lists the folders hidden from their parent, for the admin
// page (the only place that links to them).
func (a *API) hiddenFolders(w http.ResponseWriter, r *http.Request) {
	items, err := a.Store.HiddenFolders(r.Context())
	if err != nil {
		problem(w, http.StatusInternalServerError, "could not read hidden folders")
		return
	}
	writeJSON(w, http.StatusOK, items)
}

// setFolderShowAsChild hides a folder from its parent (false) or shows it
// again (true).
func (a *API) setFolderShowAsChild(w http.ResponseWriter, r *http.Request) {
	var input struct {
		ShowAsChild *bool `json:"showAsChild"`
	}
	if json.NewDecoder(r.Body).Decode(&input) != nil || input.ShowAsChild == nil {
		problem(w, 400, "invalid JSON")
		return
	}
	folderID, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	if err := a.Store.SetFolderShowAsChild(r.Context(), folderID, *input.ShowAsChild); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			problem(w, http.StatusNotFound, "folder not found")
			return
		}
		problem(w, http.StatusInternalServerError, "could not update folder")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *API) users(w http.ResponseWriter, r *http.Request) {
	users, err := a.Store.Users(r.Context())
	if err != nil {
		problem(w, http.StatusInternalServerError, "could not read users")
		return
	}
	writeJSON(w, http.StatusOK, users)
}

func (a *API) createUser(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Login    string      `json:"login"`
		Role     domain.Role `json:"role"`
		Password string      `json:"password"`
	}
	if json.NewDecoder(r.Body).Decode(&input) != nil {
		problem(w, http.StatusBadRequest, "invalid JSON")
		return
	}
	if !validLogin(normalizeLogin(input.Login)) {
		problem(w, http.StatusBadRequest, "login must contain 3 to 64 letters, numbers, dots, dashes, or underscores")
		return
	}
	if !validatePassword(w, input.Password) {
		return
	}
	user, err := a.Store.CreateUser(r.Context(), domain.User{Login: input.Login, Role: input.Role}, input.Password)
	if err != nil {
		problem(w, http.StatusBadRequest, "login and role are required and password is mandatory")
		return
	}
	writeJSON(w, http.StatusCreated, user)
}

func (a *API) updateUser(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	var input struct {
		Login    string      `json:"login"`
		Role     domain.Role `json:"role"`
		Password string      `json:"password"`
	}
	if json.NewDecoder(r.Body).Decode(&input) != nil {
		problem(w, http.StatusBadRequest, "invalid JSON")
		return
	}
	// Imported accounts may carry logins outside the current rules; only a
	// changed login has to satisfy them.
	if existing, err := a.Store.User(r.Context(), id); err == nil && normalizeLogin(input.Login) != existing.Login && !validLogin(normalizeLogin(input.Login)) {
		problem(w, http.StatusBadRequest, "login must contain 3 to 64 letters, numbers, dots, dashes, or underscores")
		return
	}
	if input.Password != "" && !validatePassword(w, input.Password) {
		return
	}
	user, err := a.Store.UpdateUser(r.Context(), domain.User{ID: id, Login: input.Login, Role: input.Role}, input.Password)
	if err != nil {
		problem(w, statusFor(err), "user not found or invalid")
		return
	}
	writeJSON(w, http.StatusOK, user)
}

func (a *API) libraryAccess(w http.ResponseWriter, r *http.Request) {
	libraryID, ok := pathID(w, r, "id")
	if !ok {
		return
	}
	access, err := a.Store.LibraryAccess(r.Context(), libraryID)
	if err != nil {
		problem(w, statusFor(err), "library not found")
		return
	}
	writeJSON(w, http.StatusOK, access)
}

func (a *API) importEmby(w http.ResponseWriter, r *http.Request) {
	var input embyimport.Options
	if json.NewDecoder(r.Body).Decode(&input) != nil {
		problem(w, http.StatusBadRequest, "invalid JSON")
		return
	}
	snapshot, err := embyimport.Read(r.Context(), input)
	if err != nil {
		problem(w, http.StatusUnprocessableEntity, err.Error())
		return
	}
	result, err := a.Store.ImportSnapshot(r.Context(), snapshot)
	if err != nil {
		problem(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (a *API) filesystem(w http.ResponseWriter, r *http.Request) {
	target := strings.TrimSpace(r.URL.Query().Get("path"))
	if target == "" {
		target = "/"
	}
	target, err := filepath.Abs(target)
	if err != nil {
		problem(w, http.StatusBadRequest, "invalid path")
		return
	}
	if evaluated, evalErr := filepath.EvalSymlinks(target); evalErr == nil {
		target = evaluated
	}
	entries, err := os.ReadDir(target)
	if err != nil {
		problem(w, http.StatusBadRequest, "directory is not readable")
		return
	}
	directories := make([]map[string]string, 0)
	for _, entry := range entries {
		if !entry.IsDir() || entry.Type()&os.ModeSymlink != 0 {
			continue
		}
		directories = append(directories, map[string]string{
			"name": entry.Name(),
			"path": filepath.ToSlash(filepath.Join(target, entry.Name())),
		})
	}
	sort.Slice(directories, func(i, j int) bool { return directories[i]["name"] < directories[j]["name"] })
	writeJSON(w, http.StatusOK, map[string]any{
		"root":        "/",
		"path":        filepath.ToSlash(target),
		"parent":      filesystemParent(target),
		"directories": directories,
	})
}

func filesystemParent(target string) string {
	parent := filepath.Dir(target)
	if filepath.Clean(parent) == filepath.Clean(target) {
		return ""
	}
	return filepath.ToSlash(parent)
}

func (a *API) getSettings(w http.ResponseWriter, r *http.Request) {
	settings := a.serverSettings(r.Context())
	// Without the optional gateway container HTTPS cannot be served, so the
	// effective transport is always HTTP-only and the HTTPS fields are hidden.
	if !a.GatewayEnabled {
		settings.HTTPEnabled = true
		settings.HTTPSEnabled = false
		settings.PublicDNS = ""
		settings.ACMEEmail = ""
	}
	transport := gatewayconfig.FromServerSettings(settings)
	certificateExpiresAt := ""
	if expires, ok := gatewayconfig.CertificateExpiration(a.CaddyDataDir, transport.PublicDNS); ok {
		certificateExpiresAt = expires.Format("2006-01-02")
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"httpEnabled":                      settings.HTTPEnabled,
		"httpsEnabled":                     settings.HTTPSEnabled,
		"publicDns":                        settings.PublicDNS,
		"acmeEmail":                        settings.ACMEEmail,
		"httpsCertificateExpiresAt":        certificateExpiresAt,
		"httpsGatewayEnabled":              a.GatewayEnabled,
		"thumbnailWidth":                   settings.ThumbnailWidth,
		"thumbnailHeight":                  settings.ThumbnailHeight,
		"workerPoolSize":                   settings.WorkerPoolSize,
		"videoThumbnailFirstSeconds":       settings.VideoThumbnailFirstSeconds,
		"videoThumbnailMaxCount":           settings.VideoThumbnailMaxCount,
		"videoThumbnailMinIntervalSeconds": settings.VideoThumbnailMinIntervalSeconds,
		"sessionMaxAgeHours":               settings.SessionMaxAgeHours,
		"finishedJobRetentionMinutes":      settings.FinishedJobRetentionMinutes,
		"logLevel":                         settings.LogLevel,
		"logRotateMaxSizeMB":               settings.LogRotateMaxSizeMB,
		"logRotateMaxBackups":              settings.LogRotateMaxBackups,
		"logRotateMaxAgeDays":              settings.LogRotateMaxAgeDays,
"smtpHost":              settings.SMTPHost,
		"smtpPort":              settings.SMTPPort,
		"smtpUsername":          settings.SMTPUsername,
		"smtpFrom":              settings.SMTPFrom,
		"mapTileProviders":      a.mapTileProvidersJSON(r.Context()),
		"poiProviders":          a.poiProvidersJSON(r.Context()),
	})
}

func (a *API) updateSettings(w http.ResponseWriter, r *http.Request) {
	input := a.serverSettings(r.Context())
	if json.NewDecoder(r.Body).Decode(&input) != nil {
		problem(w, http.StatusBadRequest, "invalid JSON")
		return
	}
	input.SMTPHost = strings.TrimSpace(input.SMTPHost)
	input.SMTPFrom = strings.TrimSpace(input.SMTPFrom)
	providers := map[string]map[string]string{}
	optionCount := 0
	for id, options := range input.MapTileProviders {
		if id != "osm" && id != "esri" && id != "carto" && id != "mapy" {
			continue
		}
		clean := map[string]string{}
		for key, value := range options {
			key = strings.TrimSpace(key)
			value = strings.TrimSpace(value)
			if key == "" || value == "" {
				continue
			}
			clean[key] = value
			optionCount++
		}
		providers[id] = clean
	}
	if optionCount > 64 {
		problem(w, http.StatusBadRequest, "too many map tile provider options (max 64)")
		return
	}
	input.MapTileProviders = providers
	// POI providers: overpass (endpoint override), geoapify (apiKey), mapbox (token).
	poiProviders := map[string]map[string]string{}
	poiOptionCount := 0
	for id, options := range input.POIProviders {
		if id != "overpass" && id != "geoapify" && id != "mapbox" {
			continue
		}
		clean := map[string]string{}
		for key, value := range options {
			key = strings.TrimSpace(key)
			value = strings.TrimSpace(value)
			if key == "" || value == "" {
				continue
			}
			if id == "overpass" && key != "endpoint" {
				continue
			}
			if id == "geoapify" && key != "apiKey" {
				continue
			}
			if id == "mapbox" && key != "token" {
				continue
			}
			clean[key] = value
			poiOptionCount++
		}
		poiProviders[id] = clean
	}
	if poiOptionCount > 64 {
		problem(w, http.StatusBadRequest, "too many map POI provider options (max 64)")
		return
	}
	input.POIProviders = poiProviders
	if input.SMTPHost != "" && (input.SMTPPort < 1 || input.SMTPPort > 65535) {
		problem(w, http.StatusBadRequest, "smtpPort must be between 1 and 65535")
		return
	}
	if input.SMTPPort == 0 {
		input.SMTPPort = 587
	}
	transport := gatewayconfig.Settings{
		HTTPEnabled: input.HTTPEnabled, HTTPSEnabled: input.HTTPSEnabled,
		PublicDNS: strings.TrimSpace(input.PublicDNS), ACMEEmail: strings.TrimSpace(input.ACMEEmail),
	}
	if !a.GatewayEnabled {
		// The gateway container is not part of this deployment, so HTTPS does
		// not exist: normalize the effective transport to HTTP-only.
		transport.HTTPEnabled = true
		transport.HTTPSEnabled = false
		transport.PublicDNS = ""
		transport.ACMEEmail = ""
	}
	if err := gatewayconfig.Validate(transport); err != nil {
		problem(w, http.StatusBadRequest, err.Error())
		return
	}
	if input.ThumbnailWidth < 64 || input.ThumbnailWidth > 4096 || input.ThumbnailHeight < 64 || input.ThumbnailHeight > 4096 {
		problem(w, http.StatusBadRequest, "thumbnail width and height must be between 64 and 4096")
		return
	}
	if input.WorkerPoolSize < 1 || input.WorkerPoolSize > 64 {
		problem(w, http.StatusBadRequest, "worker pool size must be between 1 and 64")
		return
	}
	if input.VideoThumbnailFirstSeconds < 0 || input.VideoThumbnailMaxCount < 1 || input.VideoThumbnailMaxCount > domain.MaxVideoThumbnailCount || input.VideoThumbnailMinIntervalSeconds < 1 {
		problem(w, http.StatusBadRequest, "video thumbnail first time must be non-negative, max count must be between 1 and "+strconv.Itoa(domain.MaxVideoThumbnailCount)+", and min interval must be positive")
		return
	}
	if input.SessionMaxAgeHours < 1 || input.SessionMaxAgeHours > 8760 {
		problem(w, http.StatusBadRequest, "session lifetime must be between 1 and 8760 hours")
		return
	}
	if input.FinishedJobRetentionMinutes < 1 || input.FinishedJobRetentionMinutes > 10080 {
		problem(w, http.StatusBadRequest, "finished job retention must be between 1 and 10080 minutes")
		return
	}
	logLevel, err := applog.ParseLevel(input.LogLevel)
	if err != nil {
		problem(w, http.StatusBadRequest, err.Error())
		return
	}
	if input.LogRotateMaxSizeMB < 1 || input.LogRotateMaxSizeMB > 1024 || input.LogRotateMaxBackups < 1 || input.LogRotateMaxBackups > 100 || input.LogRotateMaxAgeDays < 1 || input.LogRotateMaxAgeDays > 3650 {
		problem(w, http.StatusBadRequest, "log rotate size must be 1..1024 MB, backups 1..100, age 1..3650 days")
		return
	}
	input.HTTPEnabled = transport.HTTPEnabled
	input.HTTPSEnabled = transport.HTTPSEnabled
	input.PublicDNS = transport.PublicDNS
	input.ACMEEmail = transport.ACMEEmail
	input.LogLevel = applog.LevelString(logLevel)
	if err := a.Store.SaveServerSettings(r.Context(), input); err != nil {
		problem(w, http.StatusInternalServerError, "could not save settings")
		return
	}
	if a.WorkerPool != nil {
		a.WorkerPool.SetCapacity(input.WorkerPoolSize)
	}
	if a.GatewayConfigPath != "" {
		if err := gatewayconfig.Write(a.GatewayConfigPath, transport); err != nil {
			problem(w, http.StatusInternalServerError, "settings saved but gateway could not be reconfigured")
			return
		}
	}
	applog.SetLevel(logLevel)
	applog.SetRotation(applog.Rotation{MaxSizeMB: input.LogRotateMaxSizeMB,
		MaxBackups: input.LogRotateMaxBackups, MaxAgeDays: input.LogRotateMaxAgeDays})
	certificateExpiresAt := ""
	if expires, ok := gatewayconfig.CertificateExpiration(a.CaddyDataDir, transport.PublicDNS); ok {
		certificateExpiresAt = expires.Format("2006-01-02")
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"httpEnabled":  transport.HTTPEnabled,
		"httpsEnabled": transport.HTTPSEnabled, "publicDns": transport.PublicDNS,
		"acmeEmail":                 transport.ACMEEmail,
		"httpsCertificateExpiresAt": certificateExpiresAt,
		"thumbnailWidth":            input.ThumbnailWidth, "thumbnailHeight": input.ThumbnailHeight,
		"workerPoolSize":                   input.WorkerPoolSize,
		"videoThumbnailFirstSeconds":       input.VideoThumbnailFirstSeconds,
		"videoThumbnailMaxCount":           input.VideoThumbnailMaxCount,
		"videoThumbnailMinIntervalSeconds": input.VideoThumbnailMinIntervalSeconds,
		"sessionMaxAgeHours":               input.SessionMaxAgeHours,
		"finishedJobRetentionMinutes":      input.FinishedJobRetentionMinutes,
		"logLevel":                         applog.LevelString(logLevel),
		"logRotateMaxSizeMB":               input.LogRotateMaxSizeMB,
		"logRotateMaxBackups":              input.LogRotateMaxBackups,
		"logRotateMaxAgeDays":              input.LogRotateMaxAgeDays,
"smtpHost":              input.SMTPHost,
		"smtpPort":              input.SMTPPort,
		"smtpUsername":          input.SMTPUsername,
		"smtpFrom":              input.SMTPFrom,
		"mapTileProviders":      a.mapTileProvidersJSON(r.Context()),
		"poiProviders":          a.poiProvidersJSON(r.Context()),
	})
}

// jobStore returns the dedicated connection for background jobs, falling back
// to the interactive store so tests and callers that never set JobStore keep
// working.
func (a *API) jobStore() store.Store {
	if a.JobStore != nil {
		return a.JobStore
	}
	return a.Store
}

func (a *API) serverSettings(ctx context.Context) domain.ServerSettings {
	settings, err := a.Store.ServerSettings(ctx)
	if err != nil {
		return domain.DefaultServerSettings()
	}
	return settings
}

// serverSettingsFor resolves settings from the store the caller belongs to:
// the dedicated job store inside background jobs (ctx carries it), the
// interactive store otherwise.
func (a *API) serverSettingsFor(ctx context.Context) domain.ServerSettings {
	settings, err := a.storeFor(ctx).ServerSettings(ctx)
	if err != nil {
		return domain.DefaultServerSettings()
	}
	return settings
}

// validatePassword enforces the password rules shared by every endpoint that
// sets a password: non-empty and within bcrypt's 72-byte input limit.
func validatePassword(w http.ResponseWriter, password string) bool {
	if password == "" {
		problem(w, http.StatusBadRequest, "password is required")
		return false
	}
	if len(password) > 72 {
		problem(w, http.StatusBadRequest, "password must contain no more than 72 characters")
		return false
	}
	return true
}

func normalizeLogin(value string) string {
	return strings.ToLower(strings.TrimSpace(value))
}

func validLogin(value string) bool {
	if len(value) < 3 || len(value) > 64 {
		return false
	}
	for _, character := range value {
		if character >= 'a' && character <= 'z' || character >= '0' && character <= '9' ||
			character == '.' || character == '-' || character == '_' {
			continue
		}
		return false
	}
	return true
}

func (a *API) requireRead(w http.ResponseWriter, r *http.Request, p principal, libraryID int) bool {
	ok, err := a.Store.CanRead(r.Context(), p.ID, libraryID, p.Role == domain.RoleAdmin)
	if err != nil {
		problem(w, 404, "library not found")
		return false
	}
	if !ok {
		problem(w, 403, "access denied")
		return false
	}
	return true
}

func (a *API) requireMediaRead(w http.ResponseWriter, r *http.Request, p principal, mediaID int) bool {
	ok, err := a.Store.CanReadMedia(r.Context(), p.ID, mediaID, p.Role == domain.RoleAdmin)
	if err != nil {
		problem(w, 404, "media not found")
		return false
	}
	if !ok {
		problem(w, 403, "access denied")
		return false
	}
	return true
}

// requireFolderVisible guards folder-scoped routes: admins may open any
// folder (hidden ones included, from the admin page); regular users only
// folders inside a library they can read and not inside a folder hidden from
// its parent (show_as_child = false).
func (a *API) requireFolderVisible(w http.ResponseWriter, r *http.Request, p principal, folderID int) bool {
	if p.Role == domain.RoleAdmin {
		return true
	}
	return a.requireFolderRead(w, r, p, folderID)
}

func (a *API) requireFolderRead(w http.ResponseWriter, r *http.Request, p principal, folderID int) bool {
	ok, err := a.Store.CanReadFolder(r.Context(), p.ID, folderID, p.Role == domain.RoleAdmin)
	if err != nil {
		problem(w, 404, "folder not found")
		return false
	}
	if !ok {
		problem(w, 403, "access denied")
		return false
	}
	return true
}

func (a *API) auth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		header := strings.TrimSpace(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
		if header == "" {
			if cookie, err := r.Cookie("media_session"); err == nil {
				header = cookie.Value
			}
		}
		token, err := jwt.ParseWithClaims(header, &claims{}, func(t *jwt.Token) (any, error) {
			if t.Method != jwt.SigningMethodHS256 {
				return nil, errors.New("unexpected signing method")
			}
			return a.JWTSecret, nil
		})
		if err != nil || !token.Valid {
			problem(w, 401, "authentication required")
			return
		}
		c := token.Claims.(*claims)
		// The token only proves who the caller is. The role is read from the
		// store on every request so a demoted or deleted account loses its
		// rights immediately instead of at token expiry.
		user, err := a.Store.User(r.Context(), c.UserID)
		if err != nil {
			problem(w, 401, "authentication required")
			return
		}
		ctx := context.WithValue(r.Context(), principalKey, principal{ID: user.ID, Role: user.Role})
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

func (a *API) admin(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if current(r).Role != domain.RoleAdmin {
			problem(w, 403, "admin role required")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func current(r *http.Request) principal { return r.Context().Value(principalKey).(principal) }

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
func problem(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

func dedupeInts(ids []int) []int {
	seen := make(map[int]bool, len(ids))
	out := make([]int, 0, len(ids))
	for _, id := range ids {
		if !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}
	return out
}

func pathID(w http.ResponseWriter, r *http.Request, name string) (int, bool) {
	raw := strings.TrimSpace(r.PathValue(name))
	id, err := strconv.Atoi(raw)
	if err != nil || id < domain.InvalidID {
		problem(w, http.StatusBadRequest, name+" must be an integer id")
		return domain.InvalidID, false
	}
	if id == domain.InvalidID {
		problem(w, http.StatusBadRequest, name+" must be a real id")
		return domain.InvalidID, false
	}
	return id, true
}

func statusFor(err error) int {
	if errors.Is(err, store.ErrNotFound) {
		return http.StatusNotFound
	}
	if errors.Is(err, store.ErrForbidden) {
		return http.StatusForbidden
	}
	return http.StatusBadRequest
}

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "same-origin")
		next.ServeHTTP(w, r)
	})
}

// cors allows browser-like cross-origin calls from the Capacitor WebView and
// local development origins (any origin whose host is "localhost"). The native
// app boots from the bundled https://localhost origin and probes the self-hosted
// server with a plain fetch before navigating there, so that first request is a
// genuinely cross-origin one that CORS must allow. After navigation the WebView
// is same-origin with the API and CORS no longer applies.
func cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin != "" {
			u, err := url.Parse(origin)
			if err == nil && (u.Scheme == "capacitor" || u.Scheme == "http" || u.Scheme == "https") && u.Hostname() == "localhost" {
				h := w.Header()
				h.Set("Access-Control-Allow-Origin", origin)
				h.Add("Vary", "Origin")
				if r.Method == http.MethodOptions && r.Header.Get("Access-Control-Request-Method") != "" {
					h.Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
					h.Set("Access-Control-Allow-Headers", "Content-Type")
					h.Set("Access-Control-Max-Age", "86400")
					w.WriteHeader(http.StatusNoContent)
					return
				}
			}
		}
		next.ServeHTTP(w, r)
	})
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (r *statusRecorder) WriteHeader(status int) {
	r.status = status
	r.ResponseWriter.WriteHeader(status)
}

func (r *statusRecorder) Write(b []byte) (int, error) {
	if r.status == 0 {
		r.status = http.StatusOK
	}
	return r.ResponseWriter.Write(b)
}

// Flush forwards flushes from streaming handlers such as video playback.
func (r *statusRecorder) Flush() {
	if f, ok := r.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// logRequests writes one debug line per API call so the log file shows live
// activity instead of appearing dead during normal use. The line is emitted via
// defer so every call is logged, including handlers that fail or panic.
func logRequests(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		recorder := &statusRecorder{ResponseWriter: w}
		start := time.Now()
		defer func() {
			status := recorder.status
			if status == 0 {
				status = http.StatusOK
			}
			applog.Printf(applog.Debug, "http %s %s -> %d (%s)", r.Method, r.URL.RequestURI(), status, time.Since(start).Round(time.Millisecond))
		}()
		next.ServeHTTP(recorder, r)
	})
}
