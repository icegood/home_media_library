package api_test

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/bcrypt"

	"media-library/backend/internal/api"
	"media-library/backend/internal/domain"
	"media-library/backend/internal/scanner"
	"media-library/backend/internal/store"
)

const secret = "test-secret-with-at-least-thirty-two-characters"

type fixture struct {
	handler      http.Handler
	store        store.Store
	mediaRoot    string
	thumbnailDir string
	libraryID    int
	folderID     int
	photoID      int
	aliceID      int
}

func openSQLite(t *testing.T) *store.SQLite {
	t.Helper()
	repository, err := store.NewSQLite(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { repository.Close() })
	return repository
}

func seededPassword(t *testing.T) string {
	t.Helper()
	hash, err := bcrypt.GenerateFromPassword([]byte("password"), bcrypt.DefaultCost)
	if err != nil {
		t.Fatal(err)
	}
	return string(hash)
}

func setup(t *testing.T) fixture {
	t.Helper()
	repository := openSQLite(t)
	if _, err := repository.CreateInitialAdmin(context.Background(), domain.User{ID: domain.InvalidID, Login: "admin"}, "password"); err != nil {
		t.Fatal(err)
	}
	imported, err := repository.ImportSnapshot(context.Background(), domain.ImportSnapshot{Users: []domain.User{
		{ID: 2, Login: "alice", Role: domain.RoleRegular, PasswordHash: seededPassword(t)},
		{ID: 3, Login: "bob", Role: domain.RoleRegular, PasswordHash: seededPassword(t)},
	}})
	if err != nil {
		t.Fatal(err)
	}
	aliceID := imported.Users[0].User.ID
	mediaRoot := t.TempDir()
	_ = os.MkdirAll(filepath.Join(mediaRoot, "new"), 0o755)
	_ = os.MkdirAll(filepath.Join(mediaRoot, "archive"), 0o755)
	familyPath := filepath.Join(mediaRoot, "family")
	_ = os.MkdirAll(filepath.Join(familyPath, "2025"), 0o755)
	library, _ := repository.CreateLibrary(context.Background(), domain.Library{ID: domain.InvalidID, Name: "Family",
		Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: familyPath}}})
	_ = repository.SetAccess(context.Background(), library.ID, aliceID, true)
	folder, _ := repository.UpsertFolder(context.Background(), domain.MediaFolder{ID: domain.InvalidID, ParentID: library.Roots[0].ID, Path: filepath.Join(familyPath, "2025"), RelativePath: "2025"})
	_ = os.WriteFile(filepath.Join(familyPath, "2025", "trip.jpg"), []byte("image"), 0o644)
	photo, _ := repository.UpsertMedia(context.Background(), domain.Media{ID: domain.InvalidID, FolderID: folder.ID, Path: filepath.Join(familyPath, "2025", "trip.jpg"), RelativePath: "2025/trip.jpg", Name: "trip.jpg", Kind: domain.KindImage, MIMEType: "image/jpeg", TakenAt: "2025-05-06T07:08:09Z"})
	thumbnailDir := t.TempDir()
	return fixture{handler: (&api.API{
		Store: repository, Scanner: scanner.Scanner{Store: repository},
		JWTSecret: []byte(secret), ThumbnailDir: thumbnailDir,
		Version: "0.1.0-test", Revision: "abc123", BuildDate: "2026-01-02T03:04:05Z",
	}).Handler(), store: repository, mediaRoot: mediaRoot, thumbnailDir: thumbnailDir, libraryID: library.ID, folderID: folder.ID, photoID: photo.ID, aliceID: aliceID}
}

func login(t *testing.T, h http.Handler, login string) string {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"login": login, "password": "password"})
	response := httptest.NewRecorder()
	h.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", bytes.NewReader(body)))
	if response.Code != http.StatusOK {
		t.Fatalf("login status = %d: %s", response.Code, response.Body)
	}
	for _, cookie := range response.Result().Cookies() {
		if cookie.Name == "media_session" {
			return cookie.Value
		}
	}
	t.Fatalf("login did not set media_session cookie: %#v", response.Result().Cookies())
	return ""
}

func request(h http.Handler, method, path, session string, body []byte) *httptest.ResponseRecorder {
	response := httptest.NewRecorder()
	req := httptest.NewRequest(method, path, bytes.NewReader(body))
	if session != "" {
		req.AddCookie(&http.Cookie{Name: "media_session", Value: session})
	}
	h.ServeHTTP(response, req)
	return response
}

func TestLibraryAccessIsPerUser(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	bob := login(t, f.handler, "bob")
	if got := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/libraries/%d/entries", f.libraryID), alice, nil).Code; got != http.StatusOK {
		t.Fatalf("alice status = %d", got)
	}
	if got := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/libraries/%d/entries", f.libraryID), bob, nil).Code; got != http.StatusForbidden {
		t.Fatalf("bob status = %d", got)
	}
}

func TestFolderStatsAggregateRecursively(t *testing.T) {
	f := setup(t)
	admin := login(t, f.handler, "admin")
	library, err := f.store.Library(context.Background(), f.libraryID)
	if err != nil {
		t.Fatal(err)
	}
	sub, err := f.store.UpsertFolder(context.Background(), domain.MediaFolder{
		ID: domain.InvalidID, ParentID: f.folderID,
		Path: filepath.Join(f.mediaRoot, "family", "2025", "deep"), RelativePath: "2025/deep",
	})
	if err != nil {
		t.Fatal(err)
	}
	videoPath := filepath.Join(f.mediaRoot, "family", "2025", "deep", "clip.mp4")
	if err := os.MkdirAll(filepath.Dir(videoPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(videoPath, []byte("video"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.UpsertMedia(context.Background(), domain.Media{
		ID: domain.InvalidID, FolderID: sub.ID, Path: videoPath, RelativePath: "2025/deep/clip.mp4",
		Name: "clip.mp4", Kind: domain.KindVideo, MIMEType: "video/mp4", Size: 5,
	}); err != nil {
		t.Fatal(err)
	}
	statsURL := fmt.Sprintf("/api/v1/libraries/%d/folders/%d/stats", f.libraryID, f.folderID)
	response := request(f.handler, http.MethodGet, statsURL, admin, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("stats status = %d: %s", response.Code, response.Body)
	}
	var stats domain.KindStats
	if err := json.Unmarshal(response.Body.Bytes(), &stats); err != nil {
		t.Fatal(err)
	}
	if stats.Images != 1 || stats.Videos != 1 {
		t.Fatalf("stats = %#v, want 1 image (direct) + 1 video (nested)", stats)
	}
	if _, err := f.store.Library(context.Background(), library.ID); err != nil {
		t.Fatal(err)
	}
}

func TestFavoriteViewStatsCountFolderContents(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	create := request(f.handler, http.MethodPost, "/api/v1/favorite-views", alice, []byte(`{"name":"Stats"}`))
	var view domain.FavoriteView
	if err := json.NewDecoder(create.Body).Decode(&view); err != nil {
		t.Fatal(err)
	}
	if response := request(f.handler, http.MethodPut, fmt.Sprintf("/api/v1/favorite-views/%d/media/%d", view.ID, f.photoID), alice, nil); response.Code != http.StatusOK {
		t.Fatalf("favorite media status = %d: %s", response.Code, response.Body)
	}
	library, err := f.store.Library(context.Background(), f.libraryID)
	if err != nil {
		t.Fatal(err)
	}
	folder, err := f.store.UpsertFolder(context.Background(), domain.MediaFolder{
		ID: domain.InvalidID, ParentID: library.Roots[0].ID,
		Path: filepath.Join(f.mediaRoot, "family", "trip"), RelativePath: "trip",
	})
	if err != nil {
		t.Fatal(err)
	}
	extraPath := filepath.Join(f.mediaRoot, "family", "trip", "pic.png")
	if err := os.MkdirAll(filepath.Dir(extraPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(extraPath, []byte("png"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.UpsertMedia(context.Background(), domain.Media{
		ID: domain.InvalidID, FolderID: folder.ID, Path: extraPath, RelativePath: "trip/pic.png",
		Name: "pic.png", Kind: domain.KindImage, MIMEType: "image/png", Size: 3,
	}); err != nil {
		t.Fatal(err)
	}
	if response := request(f.handler, http.MethodPut, fmt.Sprintf("/api/v1/favorite-views/%d/folders/%d", view.ID, folder.ID), alice, nil); response.Code != http.StatusOK {
		t.Fatalf("favorite folder status = %d: %s", response.Code, response.Body)
	}
	response := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/favorite-views/%d/stats", view.ID), alice, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("favorite stats status = %d: %s", response.Code, response.Body)
	}
	var stats domain.KindStats
	if err := json.Unmarshal(response.Body.Bytes(), &stats); err != nil {
		t.Fatal(err)
	}
	if stats.Images != 2 || stats.Videos != 0 {
		t.Fatalf("stats = %#v, want 2 images (mention + folder content)", stats)
	}
}

func TestLibrariesListEmbedsRecursiveStats(t *testing.T) {
	f := setup(t)
	admin := login(t, f.handler, "admin")
	response := request(f.handler, http.MethodGet, "/api/v1/libraries", admin, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("libraries status = %d: %s", response.Code, response.Body)
	}
	var libraries []domain.Library
	if err := json.Unmarshal(response.Body.Bytes(), &libraries); err != nil {
		t.Fatal(err)
	}
	var family *domain.Library
	for index := range libraries {
		if libraries[index].ID == f.libraryID {
			family = &libraries[index]
		}
	}
	if family == nil {
		t.Fatalf("library %d missing from list", f.libraryID)
	}
	// Fixture holds the 2025 subfolder (1 folder below root) with trip.jpg.
	if family.Stats.Images != 1 || family.Stats.Videos != 0 {
		t.Fatalf("embedded stats = %#v, want 1 image / 0 videos", family.Stats)
	}
}

func TestFolderEntriesIncludeChain(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	bob := login(t, f.handler, "bob")
	entriesURL := fmt.Sprintf("/api/v1/libraries/%d/folders/%d/entries", f.libraryID, f.folderID)

	response := request(f.handler, http.MethodGet, entriesURL, alice, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("entries status = %d: %s", response.Code, response.Body)
	}
	var result domain.FolderEntries
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	library, err := f.store.Library(context.Background(), f.libraryID)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Chain) != 2 || result.Chain[0].ID != library.Roots[0].ID || result.Chain[1].ID != f.folderID {
		t.Fatalf("chain = %#v, want [root %d] then %d", result.Chain, library.Roots[0].ID, f.folderID)
	}
	if result.Chain[1].RelativePath != "2025" {
		t.Fatalf("chain leaf relative path = %q, want 2025", result.Chain[1].RelativePath)
	}
	if got := request(f.handler, http.MethodGet, entriesURL, bob, nil).Code; got != http.StatusForbidden {
		t.Fatalf("bob entries status = %d, want 403", got)
	}
	missing := fmt.Sprintf("/api/v1/libraries/%d/folders/999999/entries", f.libraryID)
	if got := request(f.handler, http.MethodGet, missing, alice, nil).Code; got != http.StatusNotFound {
		t.Fatalf("missing folder entries status = %d, want 404", got)
	}
}

func TestEntriesRangeParams(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")

	if _, err := f.store.UpsertMedia(context.Background(), domain.Media{ID: domain.InvalidID,
		FolderID: f.folderID, Path: filepath.Join(f.mediaRoot, "family", "2025", "zeta.jpg"),
		RelativePath: "2025/zeta.jpg", Name: "zeta.jpg", Kind: domain.KindImage, MIMEType: "image/jpeg"}); err != nil {
		t.Fatal(err)
	}

	fetchEntries := func(url string) []map[string]any {
		t.Helper()
		response := request(f.handler, http.MethodGet, url, alice, nil)
		if response.Code != http.StatusOK {
			t.Fatalf("entries status = %d: %s", response.Code, response.Body)
		}
		var items []map[string]any
		if err := json.Unmarshal(response.Body.Bytes(), &items); err != nil {
			t.Fatal(err)
		}
		return items
	}

	rootURL := fmt.Sprintf("/api/v1/libraries/%d/entries", f.libraryID)
	root := fetchEntries(rootURL)
	if len(root) != 1 {
		t.Fatalf("root returned %d entries, want single root wrapper", len(root))
	}
	if got := fetchEntries(rootURL + "?offset=5"); len(got) != 0 {
		t.Fatalf("root offset past end returned %d entries, want 0", len(got))
	}
	if got := fetchEntries(rootURL + "?limit=1"); len(got) != 1 {
		t.Fatalf("root limit=1 returned %d entries, want 1", len(got))
	}

	folderURL := fmt.Sprintf("/api/v1/libraries/%d/folders/%d/entries", f.libraryID, f.folderID)
	fullFolder := request(f.handler, http.MethodGet, folderURL, alice, nil)
	var fullResult domain.FolderEntries
	if err := json.Unmarshal(fullFolder.Body.Bytes(), &fullResult); err != nil {
		t.Fatal(err)
	}
	all := fullResult.Entries
	if len(all) != 2 || fullResult.Chain == nil {
		t.Fatalf("folder entries = %#v, want 2 media entries with chain", all)
	}

	window := request(f.handler, http.MethodGet, folderURL+"?offset=1&limit=1", alice, nil)
	var folderResult domain.FolderEntries
	if err := json.Unmarshal(window.Body.Bytes(), &folderResult); err != nil {
		t.Fatal(err)
	}
	if folderResult.Chain == nil {
		t.Fatal("chain must always be present")
	}
	if len(folderResult.Entries) != 1 || folderResult.Entries[0].ID != all[1].ID {
		t.Fatalf("folder window = %#v, want only entry %d", folderResult.Entries, all[1].ID)
	}

	folderOffset := request(f.handler, http.MethodGet, folderURL+"?offset=1", alice, nil)
	var offsetResult domain.FolderEntries
	if err := json.Unmarshal(folderOffset.Body.Bytes(), &offsetResult); err != nil {
		t.Fatal(err)
	}
	offset := offsetResult.Entries
	if len(offset) != 1 || offset[0].ID != all[1].ID {
		t.Fatalf("folder offset=1 = %#v, want entry %d", offset, all[1].ID)
	}

	folderPast := request(f.handler, http.MethodGet, folderURL+"?offset=10", alice, nil)
	var pastResult domain.FolderEntries
	if err := json.Unmarshal(folderPast.Body.Bytes(), &pastResult); err != nil {
		t.Fatal(err)
	}
	if len(pastResult.Entries) != 0 {
		t.Fatalf("folder offset past end returned %d entries, want 0", len(pastResult.Entries))
	}
}

func TestUserSettingsLanguage(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	settingsURL := "/api/v1/settings"

	for _, lang := range []string{"en", "ua", "de", "nl", "fi", "sv", "pl", "che", "slo", "hu", "es", "it", "sl", "no", "pt"} {
		body, _ := json.Marshal(map[string]any{"theme": "light", "codec": "h264-aac-mp4", "zoom": 100,
			"dateFormat": "auto", "streamChunkSize": 10000, "defaultThumbImage": "mountains",
			"defaultThumbVideo": "mountains", "defaultThumbFolder": "mountains", "language": lang})
		if got := request(f.handler, http.MethodPut, settingsURL, alice, body).Code; got != http.StatusOK {
			t.Fatalf("put settings with %s status = %d", lang, got)
		}
		refetched := request(f.handler, http.MethodGet, settingsURL, alice, nil)
		var updated domain.UserSettings
		if err := json.Unmarshal(refetched.Body.Bytes(), &updated); err != nil {
			t.Fatal(err)
		}
		if updated.Language != lang {
			t.Fatalf("saved language = %q, want %s", updated.Language, lang)
		}
	}

	for _, removed := range []string{"ru", "klingon"} {
		body, _ := json.Marshal(map[string]any{"theme": "light", "codec": "h264-aac-mp4", "zoom": 100,
			"dateFormat": "auto", "streamChunkSize": 10000, "defaultThumbImage": "mountains",
			"defaultThumbVideo": "mountains", "defaultThumbFolder": "mountains", "language": removed})
		if got := request(f.handler, http.MethodPut, settingsURL, alice, body).Code; got != http.StatusOK {
			t.Fatalf("put settings with unknown language status = %d", got)
		}
		refetched := request(f.handler, http.MethodGet, settingsURL, alice, nil)
		var updated domain.UserSettings
		if err := json.Unmarshal(refetched.Body.Bytes(), &updated); err != nil {
			t.Fatal(err)
		}
		if updated.Language != "auto" {
			t.Fatalf("unsupported language %q should normalize to auto, got %q", removed, updated.Language)
		}
	}
}

func TestUserSettingsStreamChunkSize(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	settingsURL := "/api/v1/settings"

	response := request(f.handler, http.MethodGet, settingsURL, alice, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("get settings status = %d: %s", response.Code, response.Body)
	}
	var fetched domain.UserSettings
	if err := json.Unmarshal(response.Body.Bytes(), &fetched); err != nil {
		t.Fatal(err)
	}
	if fetched.StreamChunkSize != 10000 {
		t.Fatalf("default stream chunk size = %d, want 10000", fetched.StreamChunkSize)
	}

	body, _ := json.Marshal(map[string]any{"theme": "dark", "codec": "h264-aac-mp4", "zoom": 100,
		"dateFormat": "auto", "streamChunkSize": 25, "defaultThumbImage": "mountains",
		"defaultThumbVideo": "mountains", "defaultThumbFolder": "mountains"})
	saved := request(f.handler, http.MethodPut, settingsURL, alice, body)
	if saved.Code != http.StatusOK {
		t.Fatalf("put settings status = %d: %s", saved.Code, saved.Body)
	}
	refetched := request(f.handler, http.MethodGet, settingsURL, alice, nil)
	var updated domain.UserSettings
	if err := json.Unmarshal(refetched.Body.Bytes(), &updated); err != nil {
		t.Fatal(err)
	}
	if updated.StreamChunkSize != 25 {
		t.Fatalf("saved stream chunk size = %d, want 25", updated.StreamChunkSize)
	}

	bad, _ := json.Marshal(map[string]any{"theme": "dark", "codec": "h264-aac-mp4", "zoom": 100,
		"dateFormat": "auto", "streamChunkSize": 10001, "defaultThumbImage": "mountains",
		"defaultThumbVideo": "mountains", "defaultThumbFolder": "mountains"})
	if got := request(f.handler, http.MethodPut, settingsURL, alice, bad).Code; got != http.StatusBadRequest {
		t.Fatalf("stream chunk size 10001 status = %d, want 400", got)
	}
	big, _ := json.Marshal(map[string]any{"theme": "dark", "codec": "h264-aac-mp4", "zoom": 100,
		"dateFormat": "auto", "streamChunkSize": 5000, "defaultThumbImage": "mountains",
		"defaultThumbVideo": "mountains", "defaultThumbFolder": "mountains"})
	savedBig := request(f.handler, http.MethodPut, settingsURL, alice, big)
	if savedBig.Code != http.StatusOK {
		t.Fatalf("stream chunk size 5000 status = %d: %s", savedBig.Code, savedBig.Body)
	}
}

func TestUserSettingsMapTileSourceValidation(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	settingsURL := "/api/v1/settings"

	cases := []struct {
		light, dark string
		wantCode    int
	}{
		{light: "osm", dark: "osm", wantCode: http.StatusOK},
		{light: "esri", dark: "esri", wantCode: http.StatusOK},
		{light: "esri:satellite", dark: "esri:satellite", wantCode: http.StatusOK},
		{light: "carto", dark: "carto", wantCode: http.StatusOK}, // bare carto normalizes to carto:voyager
		{light: "carto:voyager", dark: "carto:voyager", wantCode: http.StatusOK},
		{light: "carto:light", dark: "carto:dark", wantCode: http.StatusOK},
		{light: "carto:dark", dark: "carto:dark", wantCode: http.StatusBadRequest},     // dark sub-provider in the light theme
		{light: "carto:light", dark: "carto:light", wantCode: http.StatusBadRequest},   // light sub-provider in the dark theme
		{light: "esri:satellite", dark: "carto:light", wantCode: http.StatusBadRequest}, // carto:light is dark-theme-invalid
		{light: "mapy:basic", dark: "mapy:outdoor", wantCode: http.StatusOK},
		{light: "mapy:winter", dark: "mapy:aerial", wantCode: http.StatusOK},
		{light: "mapy", dark: "mapy:basic", wantCode: http.StatusBadRequest},
		{light: "mapy:basic", dark: "mapy:names-overlay", wantCode: http.StatusBadRequest},
		{light: "google", dark: "google", wantCode: http.StatusBadRequest},
		{light: "esri:sat", dark: "esri:satellite", wantCode: http.StatusBadRequest},
		{light: "", dark: "foo:bar", wantCode: http.StatusBadRequest},
	}
	for _, tc := range cases {
		body, _ := json.Marshal(map[string]any{"theme": "dark", "codec": "h264-aac-mp4", "zoom": 100,
			"dateFormat": "auto", "streamChunkSize": 10000, "defaultThumbImage": "mountains",
			"defaultThumbVideo": "mountains", "defaultThumbFolder": "mountains",
			"mapTileProviderLight": tc.light, "mapTileProviderDark": tc.dark})
		response := request(f.handler, http.MethodPut, settingsURL, alice, body)
		if response.Code != tc.wantCode {
			t.Fatalf("light=%q dark=%q status = %d, want %d: %s", tc.light, tc.dark, response.Code, tc.wantCode, response.Body)
		}
		if tc.wantCode != http.StatusOK {
			continue
		}
		refetched := request(f.handler, http.MethodGet, settingsURL, alice, nil)
		var updated domain.UserSettings
		if err := json.Unmarshal(refetched.Body.Bytes(), &updated); err != nil {
			t.Fatal(err)
		}
		normalizedLight := tc.light
		if normalizedLight == "carto" {
			normalizedLight = "carto:voyager"
		}
		normalizedDark := tc.dark
		if normalizedDark == "carto" {
			normalizedDark = "carto:voyager"
		}
		if tc.light != "" && (updated.MapTileProviderLight != normalizedLight || updated.MapTileProviderDark != normalizedDark) {
			t.Fatalf("light=%q dark=%q saved as light=%q dark=%q", tc.light, tc.dark, updated.MapTileProviderLight, updated.MapTileProviderDark)
		}
	}
}

func TestUserSettingsThumbBounds(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	settingsURL := "/api/v1/settings"

	base := map[string]any{"theme": "light", "codec": "h264-aac-mp4", "zoom": 100,
		"dateFormat": "auto", "streamChunkSize": 10000, "defaultThumbImage": "mountains",
		"defaultThumbVideo": "mountains", "defaultThumbFolder": "mountains"}

	put := func(patch map[string]any) *httptest.ResponseRecorder {
		body := map[string]any{}
		for k, v := range base {
			body[k] = v
		}
		for k, v := range patch {
			body[k] = v
		}
		encoded, _ := json.Marshal(body)
		return request(f.handler, http.MethodPut, settingsURL, alice, encoded)
	}
	get := func() domain.UserSettings {
		refetched := request(f.handler, http.MethodGet, settingsURL, alice, nil)
		var updated domain.UserSettings
		if err := json.Unmarshal(refetched.Body.Bytes(), &updated); err != nil {
			t.Fatal(err)
		}
		return updated
	}

	if updated := get(); updated.ThumbMin != 90 || updated.ThumbMax != 0 {
		t.Fatalf("default thumb bounds = %d/%d, want 90/0", updated.ThumbMin, updated.ThumbMax)
	}

	if got := put(map[string]any{"thumbMin": 120, "thumbMax": 120}).Code; got != http.StatusOK {
		t.Fatalf("min=max put status = %d", got)
	}
	if updated := get(); updated.ThumbMin != 120 || updated.ThumbMax != 120 {
		t.Fatalf("min=max saved as %d/%d, want 120/120", updated.ThumbMin, updated.ThumbMax)
	}

	if got := put(map[string]any{"thumbMin": 90, "thumbMax": 200}).Code; got != http.StatusOK {
		t.Fatalf("capped put status = %d", got)
	}
	if updated := get(); updated.ThumbMax != 200 {
		t.Fatalf("capped max saved as %d, want 200", updated.ThumbMax)
	}

	if got := put(map[string]any{"thumbMin": 220}).Code; got != http.StatusOK {
		t.Fatalf("min-only put status = %d", got)
	}
	if updated := get(); updated.ThumbMin != 220 || updated.ThumbMax != 0 {
		t.Fatalf("min-only saved as %d/%d, want 220/0", updated.ThumbMin, updated.ThumbMax)
	}

	if got := put(map[string]any{"thumbMax": 150, "thumbMin": 200}).Code; got != http.StatusBadRequest {
		t.Fatalf("max below min status = %d, want 400", got)
	}
	if got := put(map[string]any{"thumbMin": 39}).Code; got != http.StatusBadRequest {
		t.Fatalf("min 39 status = %d, want 400", got)
	}
	if got := put(map[string]any{"thumbMax": 641}).Code; got != http.StatusBadRequest {
		t.Fatalf("max 641 status = %d, want 400", got)
	}

	if got := put(map[string]any{"mapThumbMin": 130, "mapThumbMax": 130}).Code; got != http.StatusOK {
		t.Fatalf("legacy-key put status = %d", got)
	}
	if updated := get(); updated.ThumbMin != 130 || updated.ThumbMax != 130 {
		t.Fatalf("legacy keys saved as %d/%d, want 130/130", updated.ThumbMin, updated.ThumbMax)
	}
}

func TestDeleteLibraryRemovesOrphanThumbnailFiles(t *testing.T) {
	f := setup(t)
	admin := login(t, f.handler, "admin")
	thumbDir := filepath.Join(f.thumbnailDir, "media", "0")
	if err := os.MkdirAll(thumbDir, 0o770); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(thumbDir, fmt.Sprintf("%d_0.jpg", f.photoID)), []byte("thumb"), 0o660); err != nil {
		t.Fatal(err)
	}
	if err := f.store.UpsertThumbnail(context.Background(), domain.Thumbnail{MediaID: f.photoID, Index: 0, MIMEType: "image/jpeg"}); err != nil {
		t.Fatal(err)
	}
	response := request(f.handler, http.MethodDelete, fmt.Sprintf("/api/v1/admin/libraries/%d", f.libraryID), admin, nil)
	if response.Code != http.StatusNoContent {
		t.Fatalf("delete status = %d: %s", response.Code, response.Body)
	}
	if _, err := os.Stat(thumbDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("thumbnail dir should be removed, stat err=%v", err)
	}
}

func TestScanDeletesThumbnailFilesOfVanishedMedia(t *testing.T) {
	f := setup(t)
	admin := login(t, f.handler, "admin")
	ctx := context.Background()
	vanishedDir := filepath.Join(f.mediaRoot, "family", "2025")
	mediaThumb := filepath.Join(f.thumbnailDir, "media", "0", fmt.Sprintf("%d_0.jpg", f.photoID))
	cover := filepath.Join(f.thumbnailDir, "folders", "0", fmt.Sprintf("%d_0.jpg", f.folderID))
	for _, target := range []string{mediaThumb, cover} {
		if err := os.MkdirAll(filepath.Dir(target), 0o770); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(target, []byte("thumb"), 0o660); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.store.UpsertThumbnail(ctx, domain.Thumbnail{MediaID: f.photoID, Index: 0, MIMEType: "image/jpeg"}); err != nil {
		t.Fatal(err)
	}
	if err := f.store.UpsertFolderThumbnail(ctx, domain.FolderThumbnail{FolderID: f.folderID, MIMEType: "image/jpeg"}); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(vanishedDir); err != nil {
		t.Fatal(err)
	}
	response := request(f.handler, http.MethodPost, fmt.Sprintf("/api/v1/admin/libraries/%d/scan", f.libraryID), admin, nil)
	if response.Code != http.StatusAccepted {
		t.Fatalf("scan status = %d: %s", response.Code, response.Body)
	}
	deadline := time.Now().Add(30 * time.Second)
	for {
		_, mediaErr := os.Stat(mediaThumb)
		_, coverErr := os.Stat(cover)
		if errors.Is(mediaErr, os.ErrNotExist) && errors.Is(coverErr, os.ErrNotExist) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("thumbnail files of vanished media were kept: media %v, cover %v", mediaErr, coverErr)
		}
		time.Sleep(25 * time.Millisecond)
	}
}

func TestScheduledTasksLifecycle(t *testing.T) {
	f := setup(t)
	admin := login(t, f.handler, "admin")

	createBody := fmt.Sprintf(`{"name":"Nightly scan","taskType":"scan","libraryId":%d,"cron":"0 3 * * *","enabled":true}`, f.libraryID)
	create := request(f.handler, http.MethodPost, "/api/v1/admin/scheduled-tasks", admin, []byte(createBody))
	if create.Code != http.StatusCreated {
		t.Fatalf("create status = %d: %s", create.Code, create.Body)
	}
	var task domain.ScheduledTask
	if err := json.Unmarshal(create.Body.Bytes(), &task); err != nil {
		t.Fatal(err)
	}
	if task.ID == 0 || task.NextRunAt.IsZero() {
		t.Fatalf("created task missing id or next run: %#v", task)
	}

	list := request(f.handler, http.MethodGet, "/api/v1/admin/scheduled-tasks", admin, nil)
	if list.Code != http.StatusOK {
		t.Fatalf("list status = %d: %s", list.Code, list.Body)
	}

	lastRun := time.Now().UTC().Add(-time.Hour)
	if err := f.store.MarkScheduledTaskRun(context.Background(), task.ID, lastRun, task.NextRunAt); err != nil {
		t.Fatal(err)
	}
	updateBody := fmt.Sprintf(`{"name":"Nightly scan","taskType":"scan","libraryId":%d,"cron":"0 4 * * *","enabled":true}`, f.libraryID)
	update := request(f.handler, http.MethodPut, fmt.Sprintf("/api/v1/admin/scheduled-tasks/%d", task.ID), admin, []byte(updateBody))
	if update.Code != http.StatusOK {
		t.Fatalf("update status = %d: %s", update.Code, update.Body)
	}
	var updated domain.ScheduledTask
	if err := json.Unmarshal(update.Body.Bytes(), &updated); err != nil {
		t.Fatal(err)
	}
	if updated.Cron != "0 4 * * *" {
		t.Fatalf("cron not updated: %#v", updated.Cron)
	}
	if updated.LastRunAt == nil || !updated.LastRunAt.UTC().Equal(lastRun.UTC()) {
		t.Fatalf("last run was not preserved on edit: %#v", updated.LastRunAt)
	}

	if bad := request(f.handler, http.MethodPost, "/api/v1/admin/scheduled-tasks", admin, []byte(`{"name":"bad","taskType":"vacuum","cron":"not a cron"}`)); bad.Code != http.StatusBadRequest {
		t.Fatalf("invalid cron status = %d: %s", bad.Code, bad.Body)
	}
	if noLib := request(f.handler, http.MethodPost, "/api/v1/admin/scheduled-tasks", admin, []byte(`{"name":"n","taskType":"scan","cron":"0 3 * * *"}`)); noLib.Code != http.StatusBadRequest {
		t.Fatalf("scan without library status = %d: %s", noLib.Code, noLib.Body)
	}
	if del := request(f.handler, http.MethodDelete, fmt.Sprintf("/api/v1/admin/scheduled-tasks/%d", task.ID), admin, nil); del.Code != http.StatusNoContent {
		t.Fatalf("delete status = %d: %s", del.Code, del.Body)
	}
}

func TestFavoritesArePerUserAndRespectReadAccess(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	bob := login(t, f.handler, "bob")
	create := request(f.handler, http.MethodPost, "/api/v1/favorite-views", alice, []byte(`{"name":"Best"}`))
	if create.Code != http.StatusCreated {
		t.Fatalf("create favorite view status = %d: %s", create.Code, create.Body)
	}
	var view domain.FavoriteView
	if err := json.NewDecoder(create.Body).Decode(&view); err != nil {
		t.Fatal(err)
	}
	if response := request(f.handler, http.MethodPut, fmt.Sprintf("/api/v1/favorite-views/%d/media/%d", view.ID, f.photoID), alice, nil); response.Code != http.StatusOK {
		t.Fatalf("alice favorite status = %d: %s", response.Code, response.Body)
	}
	if response := request(f.handler, http.MethodPut, fmt.Sprintf("/api/v1/favorite-views/%d/media/%d", view.ID, f.photoID), bob, nil); response.Code != http.StatusForbidden {
		t.Fatalf("bob favorite status = %d: %s", response.Code, response.Body)
	}
	response := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/favorite-views/%d/media", view.ID), alice, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("favorites status = %d: %s", response.Code, response.Body)
	}
	if !bytes.Contains(response.Body.Bytes(), []byte(fmt.Sprintf(`"id":%d`, f.photoID))) {
		t.Fatalf("favorite media missing from response: %s", response.Body)
	}
	response = request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/favorite-views/%d/media", view.ID), bob, nil)
	if response.Code != http.StatusNotFound || bytes.Contains(response.Body.Bytes(), []byte(fmt.Sprintf(`"id":%d`, f.photoID))) {
		t.Fatalf("bob favorites should not include photo: status=%d body=%s", response.Code, response.Body)
	}
	response = request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/media/%d/favorite-views", f.photoID), alice, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("membership status = %d: %s", response.Code, response.Body)
	}
	if !bytes.Contains(response.Body.Bytes(), []byte(fmt.Sprintf(`"id":%d`, view.ID))) || !bytes.Contains(response.Body.Bytes(), []byte(`"contains":true`)) {
		t.Fatalf("membership should mark the view as containing the media: %s", response.Body)
	}
	response = request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/media/%d/favorite-views", f.photoID), bob, nil)
	if response.Code != http.StatusForbidden {
		t.Fatalf("bob membership status = %d: %s", response.Code, response.Body)
	}
}

func TestOnlyAdminCanManageLibraries(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	admin := login(t, f.handler, "admin")
	payload := []byte(fmt.Sprintf(`{"name":"New","roots":[{"name":"new","path":%q},{"name":"archive","path":%q}]}`,
		filepath.Join(f.mediaRoot, "new"), filepath.Join(f.mediaRoot, "archive")))
	if got := request(f.handler, http.MethodPost, "/api/v1/admin/libraries", alice, payload).Code; got != http.StatusForbidden {
		t.Fatalf("regular user status = %d", got)
	}
	if got := request(f.handler, http.MethodPost, "/api/v1/admin/libraries", admin, payload).Code; got != http.StatusCreated {
		t.Fatalf("admin status = %d", got)
	}
	if got := request(f.handler, http.MethodDelete, fmt.Sprintf("/api/v1/admin/libraries/%d", f.libraryID), alice, nil).Code; got != http.StatusForbidden {
		t.Fatalf("regular delete status = %d", got)
	}
	if got := request(f.handler, http.MethodDelete, fmt.Sprintf("/api/v1/admin/libraries/%d", f.libraryID), admin, nil).Code; got != http.StatusNoContent {
		t.Fatalf("admin delete status = %d", got)
	}
}

func TestCreateLibraryRejectsNestedRoots(t *testing.T) {
	f := setup(t)
	admin := login(t, f.handler, "admin")
	payload := []byte(fmt.Sprintf(`{"name":"Nested","roots":[{"path":%q},{"path":%q}]}`,
		f.mediaRoot, filepath.Join(f.mediaRoot, "archive")))
	response := request(f.handler, http.MethodPost, "/api/v1/admin/libraries", admin, payload)
	if response.Code != http.StatusConflict {
		t.Fatalf("nested roots status = %d: %s, want 409", response.Code, response.Body)
	}
	if !strings.Contains(response.Body.String(), "nested") {
		t.Fatalf("expected nested-root message, got: %s", response.Body)
	}
}

func TestAdminCanMoveLibraryPathWithoutScanning(t *testing.T) {
	f := setup(t)
	admin := login(t, f.handler, "admin")
	oldRoot := filepath.Join(f.mediaRoot, "family")
	newRoot := filepath.Join(f.mediaRoot, "moved-family")
	if err := os.Rename(oldRoot, newRoot); err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(map[string]string{"oldPath": oldRoot, "newPath": newRoot})
	response := request(f.handler, http.MethodPost, fmt.Sprintf("/api/v1/admin/libraries/%d/move-path", f.libraryID), admin, payload)
	if response.Code != http.StatusOK {
		t.Fatalf("move path status = %d: %s", response.Code, response.Body)
	}
	var result domain.LibraryPathMoveResult
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if result.Folders != 2 || result.Media != 1 {
		t.Fatalf("move result = %#v, want 2 folders and 1 media", result)
	}
	library, err := f.store.Library(context.Background(), f.libraryID)
	if err != nil {
		t.Fatal(err)
	}
	if len(library.Roots) != 1 || library.Roots[0].Path != newRoot {
		t.Fatalf("library roots after move = %#v", library.Roots)
	}
	if got := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/media/%d/content", f.photoID), admin, nil); got.Code != http.StatusOK {
		t.Fatalf("moved media content status = %d: %s", got.Code, got.Body)
	}
}

func TestAdminCanBrowseFilesystem(t *testing.T) {
	f := setup(t)
	admin := login(t, f.handler, "admin")
	response := request(f.handler, http.MethodGet, "/api/v1/admin/filesystem?path="+url.QueryEscape(f.mediaRoot), admin, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("browse status = %d: %s", response.Code, response.Body)
	}
	if !bytes.Contains(response.Body.Bytes(), []byte(`"name":"archive"`)) || !bytes.Contains(response.Body.Bytes(), []byte(`"name":"new"`)) {
		t.Fatalf("expected media directories in response: %s", response.Body)
	}
	root := request(f.handler, http.MethodGet, "/api/v1/admin/filesystem?path=/", admin, nil)
	if root.Code != http.StatusOK {
		t.Fatalf("browse root status = %d: %s", root.Code, root.Body)
	}
}

func TestVisibleUserCanEditLocation(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	response := request(f.handler, http.MethodPatch, fmt.Sprintf("/api/v1/media/%d/gps", f.photoID), alice, []byte(`{"gps":"50.45, 30.52"}`))
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", response.Code, response.Body)
	}
	item, _ := f.store.Media(context.Background(), f.photoID)
	if item.GPS != "50.45,30.52" {
		t.Fatalf("GPS not persisted canonically: %#v", item)
	}
}

func TestTrajectoryStartToggleAllowedForAnyReader(t *testing.T) {
	f := setup(t)
	photo, _ := f.store.Media(context.Background(), f.photoID)
	photo.GPS = "50.45,30.52"
	if _, err := f.store.UpsertMedia(context.Background(), photo); err != nil {
		t.Fatal(err)
	}
	admin := login(t, f.handler, "admin")

	body, _ := json.Marshal(map[string]any{"folderId": f.folderID, "start": true})
	response := request(f.handler, http.MethodPatch, fmt.Sprintf("/api/v1/media/%d/trajectory-start", f.photoID), admin, body)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", response.Code, response.Body)
	}
	var out struct {
		FolderID        int  `json:"folderId"`
		MediaID         int  `json:"mediaId"`
		Start           bool `json:"start"`
		TrajectoryStart bool `json:"trajectoryStart"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out.FolderID != f.folderID || out.MediaID != f.photoID || !out.Start || !out.TrajectoryStart {
		t.Fatalf("unexpected response: %#v", out)
	}

	var items []domain.MapMedia
	response = request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/map?library=%d&folder=%d", f.libraryID, f.folderID), admin, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("map status = %d", response.Code)
	}
	if err := json.Unmarshal(response.Body.Bytes(), &items); err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || !items[0].TrajectoryStart {
		t.Fatalf("folder-scoped map flag not attached: %#v", items)
	}

	alice := login(t, f.handler, "alice")
	if got := request(f.handler, http.MethodPatch, fmt.Sprintf("/api/v1/media/%d/trajectory-start", f.photoID), alice, body).Code; got != http.StatusOK {
		t.Fatalf("alice status = %d, want 200 for any reader", got)
	}

	unset, _ := json.Marshal(map[string]any{"folderId": f.folderID, "start": false})
	response = request(f.handler, http.MethodPatch, fmt.Sprintf("/api/v1/media/%d/trajectory-start", f.photoID), admin, unset)
	if response.Code != http.StatusOK {
		t.Fatalf("unset status = %d: %s", response.Code, response.Body)
	}
	items = nil
	response = request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/map?library=%d&folder=%d", f.libraryID, f.folderID), admin, nil)
	if err := json.Unmarshal(response.Body.Bytes(), &items); err != nil {
		t.Fatal(err)
	}
	for _, item := range items {
		if item.TrajectoryStart {
			t.Fatalf("flag still set after unset: %#v", items)
		}
	}
}

func TestTrajectoryEndToggleAllowedForAnyReader(t *testing.T) {
	f := setup(t)
	photo, _ := f.store.Media(context.Background(), f.photoID)
	photo.GPS = "50.45,30.52"
	if _, err := f.store.UpsertMedia(context.Background(), photo); err != nil {
		t.Fatal(err)
	}
	admin := login(t, f.handler, "admin")

	body, _ := json.Marshal(map[string]any{"folderId": f.folderID, "end": true})
	response := request(f.handler, http.MethodPatch, fmt.Sprintf("/api/v1/media/%d/trajectory-end", f.photoID), admin, body)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", response.Code, response.Body)
	}
	var out struct {
		FolderID      int  `json:"folderId"`
		MediaID       int  `json:"mediaId"`
		End           bool `json:"end"`
		TrajectoryEnd bool `json:"trajectoryEnd"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out.FolderID != f.folderID || out.MediaID != f.photoID || !out.End || !out.TrajectoryEnd {
		t.Fatalf("unexpected response: %#v", out)
	}

	var items []domain.MapMedia
	response = request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/map?library=%d&folder=%d", f.libraryID, f.folderID), admin, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("map status = %d", response.Code)
	}
	if err := json.Unmarshal(response.Body.Bytes(), &items); err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || !items[0].TrajectoryEnd {
		t.Fatalf("folder-scoped map end flag not attached: %#v", items)
	}

	alice := login(t, f.handler, "alice")
	if got := request(f.handler, http.MethodPatch, fmt.Sprintf("/api/v1/media/%d/trajectory-end", f.photoID), alice, body).Code; got != http.StatusOK {
		t.Fatalf("alice status = %d, want 200 for any reader", got)
	}

	unset, _ := json.Marshal(map[string]any{"folderId": f.folderID, "end": false})
	response = request(f.handler, http.MethodPatch, fmt.Sprintf("/api/v1/media/%d/trajectory-end", f.photoID), admin, unset)
	if response.Code != http.StatusOK {
		t.Fatalf("unset status = %d: %s", response.Code, response.Body)
	}
	items = nil
	response = request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/map?library=%d&folder=%d", f.libraryID, f.folderID), admin, nil)
	if err := json.Unmarshal(response.Body.Bytes(), &items); err != nil {
		t.Fatal(err)
	}
	for _, item := range items {
		if item.TrajectoryEnd {
			t.Fatalf("flag still set after unset: %#v", items)
		}
	}
}

func TestTrajectoryNameCanBeSetAndCleared(t *testing.T) {
	f := setup(t)
	photo, _ := f.store.Media(context.Background(), f.photoID)
	photo.GPS = "50.45,30.52"
	if _, err := f.store.UpsertMedia(context.Background(), photo); err != nil {
		t.Fatal(err)
	}
	user := login(t, f.handler, "alice")

	nameBody, _ := json.Marshal(map[string]any{"folderId": f.folderID, "name": "Morning loop"})
	response := request(f.handler, http.MethodPatch, fmt.Sprintf("/api/v1/media/%d/trajectory-name", f.photoID), user, nameBody)
	if response.Code != http.StatusOK {
		t.Fatalf("set name status = %d: %s", response.Code, response.Body)
	}
	var out struct {
		FolderID int    `json:"folderId"`
		MediaID  int    `json:"mediaId"`
		Name     string `json:"name"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out.FolderID != f.folderID || out.MediaID != f.photoID || out.Name != "Morning loop" {
		t.Fatalf("unexpected response: %#v", out)
	}

	var got []domain.MapMedia
	response = request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/map?library=%d&folder=%d", f.libraryID, f.folderID), user, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("map status = %d", response.Code)
	}
	if err := json.Unmarshal(response.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || !got[0].TrajectoryStart || got[0].TrajectoryName != "Morning loop" {
		t.Fatalf("name not attached to start on map: %#v", got)
	}

	clearBody, _ := json.Marshal(map[string]any{"folderId": f.folderID, "name": ""})
	response = request(f.handler, http.MethodPatch, fmt.Sprintf("/api/v1/media/%d/trajectory-name", f.photoID), user, clearBody)
	if response.Code != http.StatusOK {
		t.Fatalf("clear name status = %d", response.Code)
	}
	got = nil
	response = request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/map?library=%d&folder=%d", f.libraryID, f.folderID), user, nil)
	if err := json.Unmarshal(response.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if len(got) == 1 && got[0].TrajectoryName != "" {
		t.Fatalf("name not cleared: %#v", got)
	}
}

func TestMapShowsOnlyReadableGeotaggedMediaWithLibraryContext(t *testing.T) {
	f := setup(t)
	item, _ := f.store.Media(context.Background(), f.photoID)
	item.GPS = "50.45,30.52"
	if _, err := f.store.UpsertMedia(context.Background(), item); err != nil {
		t.Fatal(err)
	}
	alice := login(t, f.handler, "alice")
	response := request(f.handler, http.MethodGet, "/api/v1/map", alice, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", response.Code, response.Body)
	}
	var items []domain.MapMedia
	if err := json.Unmarshal(response.Body.Bytes(), &items); err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || items[0].ID != f.photoID || items[0].LibraryID != f.libraryID {
		t.Fatalf("unexpected map payload: %#v", items)
	}
	bob := login(t, f.handler, "bob")
	response = request(f.handler, http.MethodGet, "/api/v1/map", bob, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("bob status = %d: %s", response.Code, response.Body)
	}
	if err := json.Unmarshal(response.Body.Bytes(), &items); err != nil {
		t.Fatal(err)
	}
	if len(items) != 0 {
		t.Fatalf("bob should not see unreadable media: %#v", items)
	}
}

func TestMapScopesToLibraryAndFolder(t *testing.T) {
	f := setup(t)
	photo, _ := f.store.Media(context.Background(), f.photoID)
	photo.GPS = "50.45,30.52"
	if _, err := f.store.UpsertMedia(context.Background(), photo); err != nil {
		t.Fatal(err)
	}
	library, err := f.store.Library(context.Background(), f.libraryID)
	if err != nil {
		t.Fatal(err)
	}
	secondFolder, err := f.store.UpsertFolder(context.Background(), domain.MediaFolder{ID: domain.InvalidID, ParentID: library.Roots[0].ID, Path: filepath.Join(f.mediaRoot, "family", "2026"), RelativePath: "2026"})
	if err != nil {
		t.Fatal(err)
	}
	secondPhoto, err := f.store.UpsertMedia(context.Background(), domain.Media{ID: domain.InvalidID, FolderID: secondFolder.ID, Path: filepath.Join(f.mediaRoot, "family", "2026", "trip2.jpg"), RelativePath: "2026/trip2.jpg", Name: "trip2.jpg", Kind: domain.KindImage, MIMEType: "image/jpeg"})
	if err != nil {
		t.Fatal(err)
	}
	secondPhoto.GPS = "50.46,30.53"
	if _, err := f.store.UpsertMedia(context.Background(), secondPhoto); err != nil {
		t.Fatal(err)
	}
	alice := login(t, f.handler, "alice")
	var items []domain.MapMedia
	response := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/map?library=%d", f.libraryID), alice, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("library status = %d: %s", response.Code, response.Body)
	}
	if err := json.Unmarshal(response.Body.Bytes(), &items); err != nil {
		t.Fatal(err)
	}
	if len(items) != 2 {
		t.Fatalf("library-scoped map payload = %d items, want 2: %#v", len(items), items)
	}
	response = request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/map?library=%d&folder=%d", f.libraryID, f.folderID), alice, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("folder status = %d: %s", response.Code, response.Body)
	}
	if err := json.Unmarshal(response.Body.Bytes(), &items); err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || items[0].ID != f.photoID {
		t.Fatalf("folder-scoped map payload = %#v, want only %d", items, f.photoID)
	}
	if got := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/map?folder=%d", f.folderID), alice, nil).Code; got != http.StatusBadRequest {
		t.Fatalf("folder without library status = %d, want 400", got)
	}
	if got := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/map?library=%d&folder=999999", f.libraryID), alice, nil).Code; got != http.StatusNotFound {
		t.Fatalf("missing folder status = %d, want 404", got)
	}
	bob := login(t, f.handler, "bob")
	if got := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/map?library=%d", f.libraryID), bob, nil).Code; got != http.StatusForbidden {
		t.Fatalf("bob library map status = %d, want 403", got)
	}
	if got := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/map?library=%d&folder=%d", f.libraryID, f.folderID), bob, nil).Code; got != http.StatusForbidden {
		t.Fatalf("bob folder map status = %d, want 403", got)
	}
}

func TestMapBBoxFiltersGeotaggedMedia(t *testing.T) {
	f := setup(t)
	item, _ := f.store.Media(context.Background(), f.photoID)
	item.GPS = "50.45,30.52"
	if _, err := f.store.UpsertMedia(context.Background(), item); err != nil {
		t.Fatal(err)
	}
	alice := login(t, f.handler, "alice")
	var items []domain.MapMedia
	response := request(f.handler, http.MethodGet, "/api/v1/map?bbox=30.0,50.0,31.0,51.0", alice, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", response.Code, response.Body)
	}
	if err := json.Unmarshal(response.Body.Bytes(), &items); err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || items[0].ID != f.photoID {
		t.Fatalf("bbox payload = %#v, want only %d", items, f.photoID)
	}
	response = request(f.handler, http.MethodGet, "/api/v1/map?bbox=-50.0,-50.0,-40.0,-40.0", alice, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("empty bbox status = %d: %s", response.Code, response.Body)
	}
	if err := json.Unmarshal(response.Body.Bytes(), &items); err != nil {
		t.Fatal(err)
	}
	if len(items) != 0 {
		t.Fatalf("empty bbox payload = %#v, want none", items)
	}
	for _, query := range []string{
		"/api/v1/map?bbox=30,50,31",
		"/api/v1/map?bbox=a,50,31,51",
		"/api/v1/map?bbox=31,50,30,51",
		"/api/v1/map?bbox=30,51,31,50",
		"/api/v1/map?bbox=30,50,200,51",
	} {
		if got := request(f.handler, http.MethodGet, query, alice, nil).Code; got != http.StatusBadRequest {
			t.Fatalf("%s status = %d, want 400", query, got)
		}
	}
}

func TestMapViewClustersTheViewport(t *testing.T) {
	f := setup(t)
	item, _ := f.store.Media(context.Background(), f.photoID)
	item.GPS = "50.45,30.52"
	if _, err := f.store.UpsertMedia(context.Background(), item); err != nil {
		t.Fatal(err)
	}
	alice := login(t, f.handler, "alice")
	bob := login(t, f.handler, "bob")
	read := func(token, query string) domain.MapView {
		t.Helper()
		response := request(f.handler, http.MethodGet, query, token, nil)
		if response.Code != http.StatusOK {
			t.Fatalf("%s status = %d: %s", query, response.Code, response.Body)
		}
		var view domain.MapView
		if err := json.Unmarshal(response.Body.Bytes(), &view); err != nil {
			t.Fatal(err)
		}
		return view
	}
	view := read(alice, "/api/v1/map/view?cell=0.5")
	if len(view.Clusters) != 1 || view.Clusters[0].Count != 1 || view.Clusters[0].ID != f.photoID || view.Clusters[0].GPS != "50.45,30.52" || view.Extent == nil || view.Extent.North != 50.45 {
		t.Fatalf("world view = %#v", view)
	}
	// The viewport and the extent are independent: an empty box still reports
	// where the scope's media are.
	view = read(alice, "/api/v1/map/view?cell=0.5&bbox=-50,-50,-40,-40")
	if len(view.Clusters) != 0 || view.Extent == nil {
		t.Fatalf("empty viewport = %#v", view)
	}
	if view = read(bob, "/api/v1/map/view?cell=0.5"); len(view.Clusters) != 0 || view.Extent != nil {
		t.Fatalf("bob must not see alice's media: %#v", view)
	}
	for _, query := range []string{"/api/v1/map/view", "/api/v1/map/view?cell=0", "/api/v1/map/view?cell=1&bbox=31,50,30,51"} {
		if got := request(f.handler, http.MethodGet, query, alice, nil).Code; got != http.StatusBadRequest {
			t.Fatalf("%s status = %d, want 400", query, got)
		}
	}
	if got := request(f.handler, http.MethodGet, "/api/v1/map/view?cell=1&favorite=999", alice, nil).Code; got != http.StatusNotFound {
		t.Fatalf("foreign favorite view status = %d, want 404", got)
	}
}

func TestLibraryStatsEndpoint(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	bob := login(t, f.handler, "bob")
	var libraries []domain.Library
	response := request(f.handler, http.MethodGet, "/api/v1/libraries", alice, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", response.Code, response.Body)
	}
	if err := json.Unmarshal(response.Body.Bytes(), &libraries); err != nil {
		t.Fatal(err)
	}
	if len(libraries) != 1 {
		t.Fatalf("alice should see exactly her library: %#v", libraries)
	}
	// Statistics are embedded in the listing and computed server-side.
	if libraries[0].Stats.Images != 1 || libraries[0].Stats.Videos != 0 {
		t.Fatalf("embedded stats = %#v, want 1 image / 0 videos", libraries[0].Stats)
	}
	response = request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/libraries/%d/stats", f.libraryID), alice, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("alice stats status = %d: %s", response.Code, response.Body)
	}
	var stats domain.KindStats
	if err := json.Unmarshal(response.Body.Bytes(), &stats); err != nil {
		t.Fatal(err)
	}
	if stats.Images != 1 || stats.Videos != 0 {
		t.Fatalf("unexpected stats: %#v", stats)
	}
	if got := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/libraries/%d/stats", f.libraryID), bob, nil).Code; got != http.StatusForbidden {
		t.Fatalf("bob stats status = %d, want 403", got)
	}
	if got := request(f.handler, http.MethodGet, "/api/v1/libraries/999999/stats", alice, nil).Code; got != http.StatusForbidden {
		t.Fatalf("missing library stats status = %d, want 403", got)
	}
}

func TestVisibleUserCanEditMediaDetails(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	response := request(f.handler, http.MethodPatch, fmt.Sprintf("/api/v1/media/%d/details", f.photoID), alice, []byte(`{"name":"renamed.jpg","gps":"50.45, 30.52","takenAt":"2020-08-21T12:34"}`))
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", response.Code, response.Body)
	}
	item, _ := f.store.Media(context.Background(), f.photoID)
	if item.Name != "renamed.jpg" || item.GPS != "50.45,30.52" || item.TakenAt != "2020-08-21T12:34:00Z" {
		t.Fatalf("details not persisted: %#v", item)
	}
}

func TestVisibleUserCanReadLibraryTimelineMedia(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	response := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/libraries/%d/media", f.libraryID), alice, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", response.Code, response.Body)
	}
	var items []domain.Media
	if err := json.Unmarshal(response.Body.Bytes(), &items); err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || items[0].ID != f.photoID || items[0].TakenAt != "2025-05-06T07:08:09Z" {
		t.Fatalf("unexpected timeline media: %#v", items)
	}
	bob := login(t, f.handler, "bob")
	forbidden := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/libraries/%d/media", f.libraryID), bob, nil)
	if forbidden.Code != http.StatusForbidden {
		t.Fatalf("forbidden status = %d: %s", forbidden.Code, forbidden.Body)
	}
}

func TestVisibleUserCanReadFolderTimelineMediaRecursively(t *testing.T) {
	f := setup(t)
	library, err := f.store.Library(context.Background(), f.libraryID)
	if err != nil {
		t.Fatal(err)
	}
	tripFolder, err := f.store.UpsertFolder(context.Background(), domain.MediaFolder{ID: domain.InvalidID, ParentID: library.Roots[0].ID, Path: filepath.Join(f.mediaRoot, "family", "2026"), RelativePath: "2026"})
	if err != nil {
		t.Fatal(err)
	}
	subFolder, err := f.store.UpsertFolder(context.Background(), domain.MediaFolder{ID: domain.InvalidID, ParentID: tripFolder.ID, Path: filepath.Join(f.mediaRoot, "family", "2026", "07"), RelativePath: "07"})
	if err != nil {
		t.Fatal(err)
	}
	tripPhoto, err := f.store.UpsertMedia(context.Background(), domain.Media{ID: domain.InvalidID, FolderID: subFolder.ID, Path: filepath.Join(f.mediaRoot, "family", "2026", "07", "trip2.jpg"), RelativePath: "2026/07/trip2.jpg", Name: "trip2.jpg", Kind: domain.KindImage, MIMEType: "image/jpeg", TakenAt: "2026-07-07T07:08:09Z"})
	if err != nil {
		t.Fatal(err)
	}
	alice := login(t, f.handler, "alice")
	var items []domain.Media
	response := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/libraries/%d/folders/%d/media", f.libraryID, tripFolder.ID), alice, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("folder media status = %d: %s", response.Code, response.Body)
	}
	if err := json.Unmarshal(response.Body.Bytes(), &items); err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || items[0].ID != tripPhoto.ID {
		t.Fatalf("folder media = %#v, want only the nested %d (recursive)", items, tripPhoto.ID)
	}
	response = request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/libraries/%d/folders/%d/media", f.libraryID, subFolder.ID), alice, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("subfolder media status = %d: %s", response.Code, response.Body)
	}
	if err := json.Unmarshal(response.Body.Bytes(), &items); err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || items[0].ID != tripPhoto.ID {
		t.Fatalf("subfolder media = %#v, want only %d", items, tripPhoto.ID)
	}
	if got := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/libraries/%d/folders/999999/media", f.libraryID), alice, nil).Code; got != http.StatusNotFound {
		t.Fatalf("missing folder media status = %d, want 404", got)
	}
	bob := login(t, f.handler, "bob")
	if got := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/libraries/%d/folders/%d/media", f.libraryID, tripFolder.ID), bob, nil).Code; got != http.StatusForbidden {
		t.Fatalf("bob folder media status = %d, want 403", got)
	}
}

func TestMediaNeighborsReturnsBoundedWindow(t *testing.T) {
	f := setup(t)
	photo := func(name, takenAt, mime string, gps string) domain.Media {
		item, err := f.store.UpsertMedia(context.Background(), domain.Media{
			ID: domain.InvalidID, FolderID: f.folderID,
			Path: filepath.Join(f.mediaRoot, name), RelativePath: name, Name: name,
			Kind: domain.KindFromMIME(mime), MIMEType: mime,
			TakenAt: takenAt, GPS: gps,
		})
		if err != nil {
			t.Fatal(err)
		}
		return item
	}
	oldPhoto := photo("old.jpg", "2024-05-06T07:08:09Z", "image/jpeg", "")
	aPhoto := photo("a.jpg", "2026-01-01T10:00:00Z", "image/jpeg", "")
	bPhoto := photo("b.jpg", "2026-01-02T10:00:00Z", "image/jpeg", "")
	cPhoto := photo("c.jpg", "2026-01-03T10:00:00Z", "image/jpeg", "50.0,30.0")
	video := photo("clip.mp4", "2026-01-04T10:00:00Z", "video/mp4", "50.0,30.0")

	alice := login(t, f.handler, "alice")
	get := func(query string) domain.MediaNeighbors {
		url := fmt.Sprintf("/api/v1/libraries/%d/media/neighbors?%s", f.libraryID, query)
		response := request(f.handler, http.MethodGet, url, alice, nil)
		if response.Code != http.StatusOK {
			t.Fatalf("neighbors status = %d: %s", response.Code, response.Body)
		}
		var result domain.MediaNeighbors
		if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		return result
	}

	// date (desc, newest first): before = newer, after = older.
	result := get(fmt.Sprintf("anchor=%d&sort=date&before=1&after=1", bPhoto.ID))
	if result.Anchor.ID != bPhoto.ID {
		t.Fatalf("anchor = %d, want %d", result.Anchor.ID, bPhoto.ID)
	}
	if len(result.Before) != 1 || result.Before[0].ID != cPhoto.ID {
		t.Fatalf("desc before = %#v, want only newer %d", ids(result.Before), cPhoto.ID)
	}
	if len(result.After) != 1 || result.After[0].ID != aPhoto.ID {
		t.Fatalf("desc after = %#v, want only older %d", ids(result.After), aPhoto.ID)
	}

	// date-asc (oldest first): before = older, after = newer.
	result = get(fmt.Sprintf("anchor=%d&sort=date-asc&before=1&after=1", bPhoto.ID))
	if len(result.Before) != 1 || result.Before[0].ID != aPhoto.ID {
		t.Fatalf("asc before = %#v, want only older %d", ids(result.Before), aPhoto.ID)
	}
	if len(result.After) != 1 || result.After[0].ID != cPhoto.ID {
		t.Fatalf("asc after = %#v, want only newer %d", ids(result.After), cPhoto.ID)
	}

	// Edge of the list: the oldest photo has no date-asc before, the newest no
	// desc before; both still have neighbors on the other side.
	if got := get(fmt.Sprintf("anchor=%d&sort=date-asc&before=2&after=2", oldPhoto.ID)); len(got.Before) != 0 || len(got.After) == 0 {
		t.Fatalf("oldest asc edges: before=%#v after=%#v, want empty before and a non-empty after", ids(got.Before), ids(got.After))
	}
	if got := get(fmt.Sprintf("anchor=%d&sort=date&before=2&after=2", video.ID)); len(got.Before) != 0 || len(got.After) == 0 {
		t.Fatalf("newest desc edges: before=%#v after=%#v, want empty before and a non-empty after", ids(got.Before), ids(got.After))
	}

	// kind filter excludes the video from date neighbors.
	result = get(fmt.Sprintf("anchor=%d&sort=date-asc&kind=image&before=5&after=5", aPhoto.ID))
	for _, item := range append(append([]domain.Media{}, result.Before...), result.After...) {
		if item.ID == video.ID {
			t.Fatalf("kind=image window leaked video %d", item.ID)
		}
	}

	// A kind list includes every listed kind: image,video keeps the video.
	result = get(fmt.Sprintf("anchor=%d&sort=date-asc&kind=video,image&before=5&after=5", aPhoto.ID))
	sawVideo := false
	for _, item := range append(append([]domain.Media{}, result.Before...), result.After...) {
		sawVideo = sawVideo || item.ID == video.ID
	}
	if !sawVideo {
		t.Fatalf("kind=video,image window misses video %d: before=%#v after=%#v", video.ID, ids(result.Before), ids(result.After))
	}
	if response := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/libraries/%d/media/neighbors?anchor=%d&kind=image,audio", f.libraryID, aPhoto.ID), alice, nil); response.Code != http.StatusBadRequest {
		t.Fatalf("unknown kind in list status = %d, want 400", response.Code)
	}

	// gps=only window excludes non-geotagged media.
	result = get(fmt.Sprintf("anchor=%d&sort=date-asc&gps=gps&before=5&after=5", cPhoto.ID))
	for _, item := range append(append([]domain.Media{}, result.Before...), result.After...) {
		if item.GPS == "" {
			t.Fatalf("gps=gps window leaked non-geotagged %d", item.ID)
		}
	}

	// Whole-library scope (folder omitted) sees the anchor and both neighbors.
	url := fmt.Sprintf("/api/v1/libraries/%d/media/neighbors?anchor=%d&sort=date-asc&before=5&after=5", f.libraryID, bPhoto.ID)
	response := request(f.handler, http.MethodGet, url, alice, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("library scope status = %d: %s", response.Code, response.Body)
	}
	var wide domain.MediaNeighbors
	if err := json.Unmarshal(response.Body.Bytes(), &wide); err != nil {
		t.Fatal(err)
	}
	if len(wide.Before) == 0 || len(wide.After) == 0 {
		t.Fatalf("library scope window = before %#v after %#v, want neighbors on both sides", ids(wide.Before), ids(wide.After))
	}

	if got := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/libraries/%d/media/neighbors?anchor=999999", f.libraryID), alice, nil).Code; got != http.StatusNotFound {
		t.Fatalf("missing anchor status = %d, want 404", got)
	}
	bob := login(t, f.handler, "bob")
	if got := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/libraries/%d/media/neighbors?anchor=%d", f.libraryID, bPhoto.ID), bob, nil).Code; got != http.StatusForbidden {
		t.Fatalf("bob neighbors status = %d, want 403", got)
	}
}

// ids flattens a media slice to its ids for readable test failures.
func ids(items []domain.Media) string {
	out := make([]int, len(items))
	for i, item := range items {
		out[i] = item.ID
	}
	return fmt.Sprint(out)
}

func TestMediaContentServes(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	response := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/media/%d/content", f.photoID), alice, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("content status = %d: %s", response.Code, response.Body)
	}
	if cc := response.Header().Get("Cache-Control"); cc != "private, no-cache" {
		t.Fatalf("Cache-Control = %q, want private revalidation", cc)
	}
}

func TestMediaContentDownloadSetsAttachmentHeader(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	response := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/media/%d/content?download=1", f.photoID), alice, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("content status = %d: %s", response.Code, response.Body)
	}
	disposition := response.Header().Get("Content-Disposition")
	if !strings.HasPrefix(disposition, "attachment;") {
		t.Fatalf("Content-Disposition = %q, want attachment", disposition)
	}
	if !strings.Contains(disposition, "trip.jpg") {
		t.Fatalf("Content-Disposition = %q, want the media filename", disposition)
	}
}

func TestMediaArchiveDownloadsZip(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	body, _ := json.Marshal(map[string]any{"ids": []int{f.photoID, f.photoID, 999999}})
	response := request(f.handler, http.MethodPost, "/api/v1/archive", alice, body)
	if response.Code != http.StatusNotFound {
		t.Fatalf("archive with a missing id status = %d: %s", response.Code, response.Body)
	}
	body, _ = json.Marshal(map[string]any{"ids": []int{f.photoID}})
	response = request(f.handler, http.MethodPost, "/api/v1/archive", alice, body)
	if response.Code != http.StatusOK {
		t.Fatalf("archive status = %d: %s", response.Code, response.Body)
	}
	if got := response.Header().Get("Content-Type"); got != "application/zip" {
		t.Fatalf("Content-Type = %q, want application/zip", got)
	}
	if !strings.HasPrefix(response.Header().Get("Content-Disposition"), "attachment;") {
		t.Fatalf("Content-Disposition = %q, want attachment", response.Header().Get("Content-Disposition"))
	}
	reader, err := zip.NewReader(bytes.NewReader(response.Body.Bytes()), int64(response.Body.Len()))
	if err != nil {
		t.Fatalf("response is not a valid zip: %v", err)
	}
	if len(reader.File) != 1 {
		t.Fatalf("zip entries = %d, want 1", len(reader.File))
	}
	if reader.File[0].Name != "2025/trip.jpg" {
		t.Fatalf("zip entry name = %q, want 2025/trip.jpg", reader.File[0].Name)
	}
	rc, err := reader.File[0].Open()
	if err != nil {
		t.Fatal(err)
	}
	content, err := io.ReadAll(rc)
	rc.Close()
	if err != nil {
		t.Fatal(err)
	}
	if string(content) != "image" {
		t.Fatalf("zip content = %q, want %q", content, "image")
	}
}

func TestMediaArchiveFromFolderKeepsStructure(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	body, _ := json.Marshal(map[string]any{"folders": []int{f.folderID}})
	response := request(f.handler, http.MethodPost, "/api/v1/archive", alice, body)
	if response.Code != http.StatusOK {
		t.Fatalf("folder archive status = %d: %s", response.Code, response.Body)
	}
	reader, err := zip.NewReader(bytes.NewReader(response.Body.Bytes()), int64(response.Body.Len()))
	if err != nil {
		t.Fatalf("response is not a valid zip: %v", err)
	}
	if len(reader.File) != 1 || reader.File[0].Name != "2025/trip.jpg" {
		names := make([]string, 0, len(reader.File))
		for _, entry := range reader.File {
			names = append(names, entry.Name)
		}
		t.Fatalf("zip entries = %v, want [2025/trip.jpg]", names)
	}
}

func TestMediaArchiveRequiresAccessToEveryItem(t *testing.T) {
	f := setup(t)
	bob := login(t, f.handler, "bob")
	body, _ := json.Marshal(map[string]any{"ids": []int{f.photoID}})
	response := request(f.handler, http.MethodPost, "/api/v1/archive", bob, body)
	if response.Code != http.StatusForbidden {
		t.Fatalf("archive status = %d: %s", response.Code, response.Body)
	}
}

func TestMediaArchiveRejectsEmptyOrOversizedRequests(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	if got := request(f.handler, http.MethodPost, "/api/v1/archive", alice, []byte(`{"ids":[]}`)).Code; got != http.StatusBadRequest {
		t.Fatalf("empty ids status = %d", got)
	}
	if got := request(f.handler, http.MethodPost, "/api/v1/archive", alice, []byte(`{}`)).Code; got != http.StatusBadRequest {
		t.Fatalf("missing ids status = %d", got)
	}
	tooMany := make([]int, 1001)
	for index := range tooMany {
		tooMany[index] = f.photoID
	}
	body, _ := json.Marshal(map[string]any{"ids": tooMany})
	if got := request(f.handler, http.MethodPost, "/api/v1/archive", alice, body).Code; got != http.StatusBadRequest {
		t.Fatalf("oversized ids status = %d", got)
	}
}

func TestInvalidCoordinatesRejected(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	response := request(f.handler, http.MethodPatch, fmt.Sprintf("/api/v1/media/%d/gps", f.photoID), alice, []byte(`{"gps":"91,30"}`))
	if response.Code != http.StatusBadRequest {
		t.Fatalf("status = %d", response.Code)
	}
}

func TestThumbnailResponsesRevalidate(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	mediaTarget := filepath.Join(f.thumbnailDir, "media", fmt.Sprintf("%d", f.photoID/1000), fmt.Sprintf("%d_0.jpg", f.photoID))
	folderTarget := filepath.Join(f.thumbnailDir, "folders", fmt.Sprintf("%d", f.folderID/1000), fmt.Sprintf("%d_0.jpg", f.folderID))
	for _, target := range []string{mediaTarget, folderTarget} {
		if err := os.MkdirAll(filepath.Dir(target), 0o770); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(target, []byte("thumbnail"), 0o660); err != nil {
			t.Fatal(err)
		}
	}

	responses := []*httptest.ResponseRecorder{
		request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/media/%d/thumbnail", f.photoID), alice, nil),
		request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/folders/%d/thumbnail", f.folderID), alice, nil),
	}
	for _, response := range responses {
		if response.Code != http.StatusOK {
			t.Fatalf("thumbnail status = %d: %s", response.Code, response.Body)
		}
		if cacheControl := response.Header().Get("Cache-Control"); cacheControl != "private, no-cache" {
			t.Fatalf("thumbnail Cache-Control = %q", cacheControl)
		}
	}
}

func TestVideoThumbnailCountRespectsMaxAndMinimumInterval(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	item, _ := f.store.Media(context.Background(), f.photoID)
	item.Name = "clip.mp4"
	item.Kind = domain.KindVideo
	item.MIMEType = "video/mp4"
	item.Metadata = map[string]any{"ffprobe": map[string]any{"format": map[string]any{"duration": "180"}}}
	if _, err := f.store.UpsertMedia(context.Background(), item); err != nil {
		t.Fatal(err)
	}
	settings, _ := f.store.ServerSettings(context.Background())
	settings.VideoThumbnailFirstSeconds = 5
	settings.VideoThumbnailMaxCount = 10
	settings.VideoThumbnailMinIntervalSeconds = 120
	_ = f.store.SaveServerSettings(context.Background(), settings)
	response := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/media/%d/thumbnails", f.photoID), alice, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", response.Code, response.Body)
	}
	var thumbnails []struct {
		Index       int `json:"index"`
		TimeSeconds int `json:"timeSeconds"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &thumbnails); err != nil {
		t.Fatal(err)
	}
	if len(thumbnails) != 2 || thumbnails[0].TimeSeconds != 5 || thumbnails[1].TimeSeconds != 125 {
		t.Fatalf("unexpected thumbnails: %#v", thumbnails)
	}
}

func TestShortVideoHasNoThumbnailsWhenFirstIntervalExceedsDuration(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	item, _ := f.store.Media(context.Background(), f.photoID)
	item.Name = "clip.mkv"
	item.Kind = domain.KindVideo
	item.MIMEType = "video/x-matroska"
	item.Metadata = map[string]any{"ffprobe": map[string]any{"format": map[string]any{"duration": "3.635000"}}}
	if _, err := f.store.UpsertMedia(context.Background(), item); err != nil {
		t.Fatal(err)
	}
	settings, _ := f.store.ServerSettings(context.Background())
	settings.VideoThumbnailFirstSeconds = 5
	settings.VideoThumbnailMaxCount = 10
	settings.VideoThumbnailMinIntervalSeconds = 120
	_ = f.store.SaveServerSettings(context.Background(), settings)
	response := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/media/%d/thumbnails", f.photoID), alice, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", response.Code, response.Body)
	}
	var thumbnails []struct {
		Index       int `json:"index"`
		TimeSeconds int `json:"timeSeconds"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &thumbnails); err != nil {
		t.Fatal(err)
	}
	if len(thumbnails) != 0 {
		t.Fatalf("expected no thumbnails when the first interval is past the end of the video, got %#v", thumbnails)
	}
}

func TestVideoThumbnailServedWhenFirstIntervalInsideDuration(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	item, _ := f.store.Media(context.Background(), f.photoID)
	item.Name = "clip.mkv"
	item.Kind = domain.KindVideo
	item.MIMEType = "video/x-matroska"
	item.Metadata = map[string]any{"ffprobe": map[string]any{"format": map[string]any{"duration": "30"}}}
	if _, err := f.store.UpsertMedia(context.Background(), item); err != nil {
		t.Fatal(err)
	}
	settings, _ := f.store.ServerSettings(context.Background())
	settings.VideoThumbnailFirstSeconds = 1
	settings.VideoThumbnailMaxCount = 10
	settings.VideoThumbnailMinIntervalSeconds = 120
	_ = f.store.SaveServerSettings(context.Background(), settings)
	thumbDir := filepath.Join(f.thumbnailDir, "media", "0")
	if err := os.MkdirAll(thumbDir, 0o770); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(thumbDir, fmt.Sprintf("%d_0.jpg", f.photoID)), []byte("thumb"), 0o660); err != nil {
		t.Fatal(err)
	}
	if code := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/media/%d/thumbnail", f.photoID), alice, nil).Code; code != http.StatusOK {
		t.Fatalf("valid video thumbnail should be served, got status %d", code)
	}
}

func TestStaleThumbnailNotServedWhenNoThumbnailsConfigured(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	item, _ := f.store.Media(context.Background(), f.photoID)
	item.Name = "clip.mkv"
	item.Kind = domain.KindVideo
	item.MIMEType = "video/x-matroska"
	item.Metadata = map[string]any{"ffprobe": map[string]any{"format": map[string]any{"duration": "3.635000"}}}
	if _, err := f.store.UpsertMedia(context.Background(), item); err != nil {
		t.Fatal(err)
	}
	settings, _ := f.store.ServerSettings(context.Background())
	settings.VideoThumbnailFirstSeconds = 5
	_ = f.store.SaveServerSettings(context.Background(), settings)
	thumbDir := filepath.Join(f.thumbnailDir, "media", "0")
	if err := os.MkdirAll(thumbDir, 0o770); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(thumbDir, fmt.Sprintf("%d_0.jpg", f.photoID))
	if err := os.WriteFile(target, []byte("stale thumb"), 0o660); err != nil {
		t.Fatal(err)
	}
	if code := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/media/%d/thumbnail", f.photoID), alice, nil).Code; code == http.StatusOK {
		t.Fatalf("stale thumbnail file must not be served when no thumbnails are configured, got status %d", code)
	}
}

func TestEmptyThumbnailFileIsTreatedAsMissing(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	thumbDir := filepath.Join(f.thumbnailDir, "media", "0")
	if err := os.MkdirAll(thumbDir, 0o770); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(thumbDir, fmt.Sprintf("%d_0.jpg", f.photoID))
	if err := os.WriteFile(target, nil, 0o660); err != nil {
		t.Fatal(err)
	}
	if code := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/media/%d/thumbnail", f.photoID), alice, nil).Code; code == http.StatusOK {
		t.Fatalf("empty thumbnail file should be treated as missing, got status %d", code)
	}
	if err := os.WriteFile(target, []byte("real thumb"), 0o660); err != nil {
		t.Fatal(err)
	}
	if code := request(f.handler, http.MethodGet, fmt.Sprintf("/api/v1/media/%d/thumbnail", f.photoID), alice, nil).Code; code != http.StatusOK {
		t.Fatalf("non-empty thumbnail file should be served, got status %d", code)
	}
}

func TestThumbnailJobMarksBrokenMediaAndContinues(t *testing.T) {
	f := setup(t)
	admin := login(t, f.handler, "admin")
	item, err := f.store.Media(context.Background(), f.photoID)
	if err != nil {
		t.Fatal(err)
	}
	item.ID = domain.InvalidID
	item.RelativePath = "2025/broken.jpg"
	item.Name = "broken.jpg"
	item.Path = filepath.Join(t.TempDir(), "missing.jpg")
	item.MIMEType = "image/jpeg"
	item.Kind = domain.KindImage
	if item, err = f.store.UpsertMedia(context.Background(), item); err != nil {
		t.Fatal(err)
	}
	if err := f.store.SetMediaActionError(context.Background(), item.ID, "thumbnail", "previous thumbnail failure"); err != nil {
		t.Fatal(err)
	}
	items, err := f.store.MediaForLibrary(context.Background(), 0, f.libraryID)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, media := range items {
		if media.ID == item.ID {
			found = true
		}
	}
	if !found {
		t.Fatalf("broken media is not in library items: %#v", items)
	}
	response := request(f.handler, http.MethodPost, fmt.Sprintf("/api/v1/admin/libraries/%d/thumbnails", f.libraryID), admin, []byte(`{"recreateExisting":true}`))
	if response.Code != http.StatusAccepted {
		t.Fatalf("thumbnail job status = %d: %s", response.Code, response.Body)
	}
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		jobs := request(f.handler, http.MethodGet, "/api/v1/admin/jobs", admin, nil)
		if jobs.Code != http.StatusOK {
			t.Fatalf("jobs status = %d: %s", jobs.Code, jobs.Body)
		}
		var statuses []api.JobStatus
		if err := json.Unmarshal(jobs.Body.Bytes(), &statuses); err != nil {
			t.Fatal(err)
		}
		if len(statuses) != 0 && statuses[0].Status == "done" {
			if statuses[0].Processed != statuses[0].Total || statuses[0].Error == "" {
				t.Fatalf("unexpected completed job: %#v", statuses[0])
			}
			if strings.Contains(statuses[0].Error, "skipped thumbnail because previous error") {
				t.Fatalf("recreate did not retry the failed thumbnail: %#v", statuses[0])
			}
			updated, err := f.store.Media(context.Background(), item.ID)
			if err != nil {
				t.Fatal(err)
			}
			if updated.ThumbnailError == "" {
				allItems, _ := f.store.MediaForLibrary(context.Background(), 0, f.libraryID)
				t.Fatalf("media not marked non-convertible: job=%#v media=%#v all=%#v", statuses[0], updated, allItems)
			}
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("thumbnail job did not finish")
}

// awaitThumbnailJob starts a thumbnail refresh with the given options and
// returns the finished job status.
func awaitThumbnailJob(t *testing.T, f fixture, admin string, body string) api.JobStatus {
	t.Helper()
	response := request(f.handler, http.MethodPost, fmt.Sprintf("/api/v1/admin/libraries/%d/thumbnails", f.libraryID), admin, []byte(body))
	if response.Code != http.StatusAccepted {
		t.Fatalf("thumbnail job status = %d: %s", response.Code, response.Body)
	}
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		jobs := request(f.handler, http.MethodGet, "/api/v1/admin/jobs", admin, nil)
		if jobs.Code != http.StatusOK {
			t.Fatalf("jobs status = %d: %s", jobs.Code, jobs.Body)
		}
		var statuses []api.JobStatus
		if err := json.Unmarshal(jobs.Body.Bytes(), &statuses); err != nil {
			t.Fatal(err)
		}
		if len(statuses) != 0 && statuses[0].Status == "done" {
			return statuses[0]
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("thumbnail job did not finish")
	return api.JobStatus{}
}

// erroredPhoto stores a thumbnail error for the fixture photo and makes sure
// no thumbnail file exists, mirroring media whose generation failed earlier.
func erroredPhoto(t *testing.T, f fixture) domain.Media {
	t.Helper()
	if err := os.RemoveAll(filepath.Join(f.thumbnailDir, "media")); err != nil {
		t.Fatal(err)
	}
	if err := f.store.SetMediaActionError(context.Background(), f.photoID, "thumbnail", "could not create thumbnail: Permission denied"); err != nil {
		t.Fatal(err)
	}
	item, err := f.store.Media(context.Background(), f.photoID)
	if err != nil {
		t.Fatal(err)
	}
	return item
}

func TestMissingThumbnailRefreshRetriesStoredErrors(t *testing.T) {
	f := setup(t)
	admin := login(t, f.handler, "admin")
	erroredPhoto(t, f)

	job := awaitThumbnailJob(t, f, admin, `{"recreateExisting":false}`)

	if strings.Contains(job.Error, "skipped") {
		t.Fatalf("missing-only refresh skipped an errored item without a thumbnail: %#v", job)
	}
	if !strings.Contains(job.Error, "trip.jpg") {
		t.Fatalf("job did not report the errored item: %#v", job)
	}
}

func TestMissingThumbnailRefreshLeavesExistingThumbnailsAloneDespiteStoredError(t *testing.T) {
	f := setup(t)
	admin := login(t, f.handler, "admin")
	if err := f.store.SetMediaActionError(context.Background(), f.photoID, "thumbnail", "could not create thumbnail: Permission denied"); err != nil {
		t.Fatal(err)
	}
	thumbDir := filepath.Join(f.thumbnailDir, "media", "0")
	if err := os.MkdirAll(thumbDir, 0o770); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(thumbDir, fmt.Sprintf("%d_0.jpg", f.photoID))
	if err := os.WriteFile(target, []byte("existing thumb"), 0o660); err != nil {
		t.Fatal(err)
	}

	awaitThumbnailJob(t, f, admin, `{"recreateExisting":false}`)

	if content, err := os.ReadFile(target); err != nil || string(content) != "existing thumb" {
		t.Fatalf("missing-only refresh overwrote an existing thumbnail: %q %v", content, err)
	}
	updated, err := f.store.Media(context.Background(), f.photoID)
	if err != nil {
		t.Fatal(err)
	}
	if updated.ThumbnailError == "" {
		t.Fatalf("missing-only refresh cleared the stored error statistic of an untouched item: %#v", updated)
	}
}

func TestFolderCoversOnlyRefreshKeepsMediaThumbnails(t *testing.T) {
	f := setup(t)
	admin := login(t, f.handler, "admin")
	ctx := context.Background()
	photo, err := f.store.Media(ctx, f.photoID)
	if err != nil {
		t.Fatal(err)
	}
	mediaThumb := filepath.Join(f.thumbnailDir, "media", "0", fmt.Sprintf("%d_0.jpg", f.photoID))
	cover := filepath.Join(f.thumbnailDir, "folders", "0", fmt.Sprintf("%d_0.jpg", photo.FolderID))
	for _, target := range []string{mediaThumb, cover} {
		if err := os.MkdirAll(filepath.Dir(target), 0o770); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(target, []byte("existing thumb"), 0o660); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.store.UpsertThumbnail(ctx, domain.Thumbnail{MediaID: f.photoID, Index: 0, Path: mediaThumb, MIMEType: "image/jpeg"}); err != nil {
		t.Fatal(err)
	}
	folders, err := f.store.FoldersForLibrary(ctx, f.libraryID)
	if err != nil {
		t.Fatal(err)
	}

	job := awaitThumbnailJob(t, f, admin, `{"recreateExisting":true,"foldersOnly":true}`)

	if job.Total != len(folders) || job.Processed != job.Total {
		t.Fatalf("job covered %d/%d items, want only the %d folders", job.Processed, job.Total, len(folders))
	}
	if content, err := os.ReadFile(mediaThumb); err != nil || string(content) != "existing thumb" {
		t.Fatalf("folder-covers refresh touched a media thumbnail: %q %v", content, err)
	}
	if content, err := os.ReadFile(cover); err == nil && string(content) == "existing thumb" {
		t.Fatal("folder-covers refresh kept the old folder cover")
	}
}

func TestMetadataRenewIgnoresStoredError(t *testing.T) {
	f := setup(t)
	admin := login(t, f.handler, "admin")
	if err := f.store.SetMediaActionError(context.Background(), f.photoID, "metadata", "previous metadata failure"); err != nil {
		t.Fatal(err)
	}
	response := request(f.handler, http.MethodPost, fmt.Sprintf("/api/v1/admin/libraries/%d/metadata/renew", f.libraryID), admin, []byte(`{"recreateExisting":false}`))
	if response.Code != http.StatusAccepted {
		t.Fatalf("metadata renew status = %d: %s", response.Code, response.Body)
	}
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		jobs := request(f.handler, http.MethodGet, "/api/v1/admin/jobs", admin, nil)
		var statuses []api.JobStatus
		if err := json.Unmarshal(jobs.Body.Bytes(), &statuses); err != nil {
			t.Fatal(err)
		}
		if len(statuses) != 0 && statuses[0].Status == "done" {
			updated, err := f.store.Media(context.Background(), f.photoID)
			if err != nil {
				t.Fatal(err)
			}
			if updated.MetadataError == "previous metadata failure" {
				t.Fatalf("metadata renew skipped an item because of its stored error: %#v", updated)
			}
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("metadata renew job did not finish")
}

func TestMetadataRenewFallsBackToFileMTimeForDatelessMedia(t *testing.T) {
	f := setup(t)
	admin := login(t, f.handler, "admin")
	videoPath := filepath.Join(f.mediaRoot, "family", "2025", "MOV08446.MPG")
	if err := os.WriteFile(videoPath, []byte("mpeg stream"), 0o644); err != nil {
		t.Fatal(err)
	}
	mtime := time.Date(2017, 9, 11, 11, 35, 53, 0, time.UTC)
	if err := os.Chtimes(videoPath, mtime, mtime); err != nil {
		t.Fatal(err)
	}
	video, err := f.store.UpsertMedia(context.Background(), domain.Media{
		ID: domain.InvalidID, FolderID: f.folderID, Path: videoPath,
		RelativePath: "2025/MOV08446.MPG", Name: "MOV08446.MPG",
		Kind: domain.KindVideo, MIMEType: "video/mpeg", TakenAt: "2024-01-28T09:52:15Z",
	})
	if err != nil {
		t.Fatal(err)
	}
	waitRenew := func(body string) {
		t.Helper()
		response := request(f.handler, http.MethodPost, fmt.Sprintf("/api/v1/admin/libraries/%d/metadata/renew", f.libraryID), admin, []byte(body))
		if response.Code != http.StatusAccepted {
			t.Fatalf("renew status = %d: %s", response.Code, response.Body)
		}
		deadline := time.Now().Add(30 * time.Second)
		for time.Now().Before(deadline) {
			jobs := request(f.handler, http.MethodGet, "/api/v1/admin/jobs", admin, nil)
			if jobs.Code != http.StatusOK {
				t.Fatalf("jobs status = %d: %s", jobs.Code, jobs.Body)
			}
			var statuses []api.JobStatus
			if err := json.Unmarshal(jobs.Body.Bytes(), &statuses); err != nil {
				t.Fatal(err)
			}
			found, running := false, false
			for _, status := range statuses {
				if status.Type == "metadata-renew" {
					found = true
					if status.Status != "done" {
						running = true
					}
				}
			}
			if found && !running {
				return
			}
			time.Sleep(25 * time.Millisecond)
		}
		t.Fatal("metadata renew job did not finish")
	}
	waitRenew(`{"updateTakenAt":true}`)
	updated, err := f.store.Media(context.Background(), video.ID)
	if err != nil {
		t.Fatal(err)
	}
	if updated.TakenAt != "2017-09-11T11:35:53Z" {
		t.Fatalf("taken_at after renew = %q, want file mtime fallback", updated.TakenAt)
	}
	// Without the update flag the restored mtime must not touch an existing taken_at.
	later := time.Date(2019, 3, 4, 5, 6, 7, 0, time.UTC)
	if err := os.Chtimes(videoPath, later, later); err != nil {
		t.Fatal(err)
	}
	waitRenew(`{}`)
	updated, err = f.store.Media(context.Background(), video.ID)
	if err != nil {
		t.Fatal(err)
	}
	if updated.TakenAt != "2017-09-11T11:35:53Z" {
		t.Fatalf("taken_at changed without update flag: %q", updated.TakenAt)
	}
}

func TestLoginCookieIsSecureBehindHTTPSProxy(t *testing.T) {
	f := setup(t)
	body := []byte(`{"login":"alice","password":"password"}`)
	req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", bytes.NewReader(body))
	req.Header.Set("X-Forwarded-Proto", "https")
	response := httptest.NewRecorder()
	f.handler.ServeHTTP(response, req)
	result := response.Result()
	if len(result.Cookies()) != 1 || !result.Cookies()[0].Secure {
		t.Fatalf("expected secure session cookie, got %#v", result.Cookies())
	}
}

func TestLoginCookieMaxAgeComesFromSettings(t *testing.T) {
	f := setup(t)
	settings, err := f.store.ServerSettings(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	settings.SessionMaxAgeHours = 48
	if err := f.store.SaveServerSettings(context.Background(), settings); err != nil {
		t.Fatal(err)
	}
	body := []byte(`{"login":"alice","password":"password"}`)
	response := request(f.handler, http.MethodPost, "/api/v1/auth/login", "", body)
	result := response.Result()
	if len(result.Cookies()) != 1 || result.Cookies()[0].MaxAge != 48*60*60 {
		t.Fatalf("expected 48 hour cookie, got %#v", result.Cookies())
	}
}

func TestChangePasswordRequiresCurrentPassword(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	if got := request(f.handler, http.MethodPut, "/api/v1/me/password", alice, []byte(`{"currentPassword":"wrong","newPassword":"a-brand-new-password"}`)).Code; got != http.StatusForbidden {
		t.Fatalf("wrong current password status = %d", got)
	}
	if got := request(f.handler, http.MethodPut, "/api/v1/me/password", alice, []byte(`{"currentPassword":"password","newPassword":"a-brand-new-password"}`)).Code; got != http.StatusOK {
		t.Fatalf("valid change status = %d", got)
	}
	if _, err := f.store.Authenticate(context.Background(), "alice", "a-brand-new-password"); err != nil {
		t.Fatalf("login with new password failed: %v", err)
	}
	if _, err := f.store.Authenticate(context.Background(), "alice", "password"); err == nil {
		t.Fatal("old password still works")
	}
}

func TestSetEmailAndConflict(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	if got := request(f.handler, http.MethodPut, "/api/v1/me/email", alice, []byte(`{"email":"ALICE@example.com"}`)).Code; got != http.StatusOK {
		t.Fatalf("set email status = %d", got)
	}
	user, err := f.store.User(context.Background(), f.aliceID)
	if err != nil || user.Email != "alice@example.com" {
		t.Fatalf("stored email = %q, err=%v", user.Email, err)
	}
	bob := login(t, f.handler, "bob")
	if got := request(f.handler, http.MethodPut, "/api/v1/me/email", bob, []byte(`{"email":"alice@example.com"}`)).Code; got != http.StatusConflict {
		t.Fatalf("duplicate email status = %d", got)
	}
	if got := request(f.handler, http.MethodPut, "/api/v1/me/email", alice, []byte(`{"email":"not-an-email"}`)).Code; got != http.StatusBadRequest {
		t.Fatalf("invalid email status = %d", got)
	}
}

func TestForgotPasswordWithoutSMTP(t *testing.T) {
	f := setup(t)
	response := request(f.handler, http.MethodPost, "/api/v1/auth/forgot-password", "", []byte(`{"email":"alice@example.com"}`))
	if response.Code != http.StatusOK || !bytes.Contains(response.Body.Bytes(), []byte(`"smtpNotConfigured"`)) {
		t.Fatalf("unexpected response: %d %s", response.Code, response.Body)
	}
}

func TestForgotPasswordWithSMTPDoesNotRevealUnknownEmail(t *testing.T) {
	f := setup(t)
	settings, err := f.store.ServerSettings(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	settings.SMTPHost = "smtp.invalid"
	settings.SMTPFrom = "media@example.com"
	if err := f.store.SaveServerSettings(context.Background(), settings); err != nil {
		t.Fatal(err)
	}
	response := request(f.handler, http.MethodPost, "/api/v1/auth/forgot-password", "", []byte(`{"email":"nobody@example.com"}`))
	if response.Code != http.StatusOK || !bytes.Contains(response.Body.Bytes(), []byte(`"sent":true`)) {
		t.Fatalf("unexpected response: %d %s", response.Code, response.Body)
	}
}

func TestResetPasswordFlow(t *testing.T) {
	f := setup(t)
	if err := f.store.SetUserEmail(context.Background(), f.aliceID, "alice@example.com"); err != nil {
		t.Fatal(err)
	}
	token := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	sum := sha256.Sum256([]byte(token))
	expires := time.Now().UTC().Add(time.Hour)
	if err := f.store.CreatePasswordResetToken(context.Background(), f.aliceID, hex.EncodeToString(sum[:]), expires); err != nil {
		t.Fatal(err)
	}
	response := request(f.handler, http.MethodPost, "/api/v1/auth/reset-password", "", []byte(`{"token":"`+token+`","password":"a-brand-new-password"}`))
	if response.Code != http.StatusOK {
		t.Fatalf("reset status = %d: %s", response.Code, response.Body)
	}
	if _, err := f.store.Authenticate(context.Background(), "alice", "a-brand-new-password"); err != nil {
		t.Fatalf("login with reset password failed: %v", err)
	}
	replay := request(f.handler, http.MethodPost, "/api/v1/auth/reset-password", "", []byte(`{"token":"`+token+`","password":"another-new-password"}`))
	if replay.Code != http.StatusBadRequest {
		t.Fatalf("reused token status = %d", replay.Code)
	}
	if got := request(f.handler, http.MethodPost, "/api/v1/auth/reset-password", "", []byte(`{"token":"deadbeef","password":"a-brand-new-password"}`)).Code; got != http.StatusBadRequest {
		t.Fatalf("invalid token status = %d", got)
	}
}

func TestResetPasswordRejectsExpiredToken(t *testing.T) {
	f := setup(t)
	if err := f.store.SetUserEmail(context.Background(), f.aliceID, "alice@example.com"); err != nil {
		t.Fatal(err)
	}
	token := "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
	sum := sha256.Sum256([]byte(token))
	if err := f.store.CreatePasswordResetToken(context.Background(), f.aliceID, hex.EncodeToString(sum[:]), time.Now().UTC().Add(-time.Minute)); err != nil {
		t.Fatal(err)
	}
	response := request(f.handler, http.MethodPost, "/api/v1/auth/reset-password", "", []byte(`{"token":"`+token+`","password":"a-brand-new-password"}`))
	if response.Code != http.StatusBadRequest {
		t.Fatalf("expired token status = %d: %s", response.Code, response.Body)
	}
}

func TestFirstRunCreatesExactlyOneAdministrator(t *testing.T) {
	repository := openSQLite(t)
	handler := (&api.API{Store: repository, JWTSecret: []byte(secret)}).Handler()

	status := request(handler, http.MethodGet, "/api/v1/setup", "", nil)
	if status.Code != http.StatusOK || !bytes.Contains(status.Body.Bytes(), []byte(`"required":true`)) {
		t.Fatalf("unexpected setup status: %d %s", status.Code, status.Body)
	}

	payload := []byte(`{"login":"owner","password":"a-secure-password"}`)
	created := request(handler, http.MethodPost, "/api/v1/setup", "", payload)
	if created.Code != http.StatusCreated {
		t.Fatalf("setup status = %d: %s", created.Code, created.Body)
	}
	var user domain.User
	_ = json.Unmarshal(created.Body.Bytes(), &user)
	if user.Role != domain.RoleAdmin {
		t.Fatalf("initial user role = %q", user.Role)
	}

	repeated := request(handler, http.MethodPost, "/api/v1/setup", "", payload)
	if repeated.Code != http.StatusConflict {
		t.Fatalf("repeated setup status = %d", repeated.Code)
	}
	loginBody := []byte(`{"login":"owner","password":"a-secure-password"}`)
	if response := request(handler, http.MethodPost, "/api/v1/auth/login", "", loginBody); response.Code != http.StatusOK {
		t.Fatalf("initial administrator login = %d: %s", response.Code, response.Body)
	}
}

func TestCodecIsUserSetting(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	response := request(f.handler, http.MethodPut, "/api/v1/settings", alice, []byte(`{"theme":"dark","codec":"vp9-opus-webm"}`))
	if response.Code != http.StatusOK {
		t.Fatalf("user codec status = %d", response.Code)
	}
	settings, _ := f.store.UserSettings(context.Background(), f.aliceID)
	if settings.Codec != "vp9-opus-webm" {
		t.Fatalf("stored codec = %q", settings.Codec)
	}
	if settings.Zoom != 100 {
		t.Fatalf("missing zoom must default to 100, got %d", settings.Zoom)
	}
	adminSettings, _ := f.store.UserSettings(context.Background(), 1)
	if adminSettings.Codec != "h264-aac-mp4" {
		t.Fatalf("default admin codec = %q", adminSettings.Codec)
	}
	if adminSettings.Zoom != 100 {
		t.Fatalf("default admin zoom = %d", adminSettings.Zoom)
	}
}

func TestDateFormatIsUserSetting(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	response := request(f.handler, http.MethodPut, "/api/v1/settings", alice, []byte(`{"theme":"dark","codec":"h264","dateFormat":"dmy"}`))
	if response.Code != http.StatusOK {
		t.Fatalf("date format status = %d", response.Code)
	}
	settings, _ := f.store.UserSettings(context.Background(), f.aliceID)
	if settings.DateFormat != "dmy" {
		t.Fatalf("stored dateFormat = %q", settings.DateFormat)
	}
	response = request(f.handler, http.MethodPut, "/api/v1/settings", alice, []byte(`{"theme":"dark","codec":"h264","dateFormat":"dmy-ss"}`))
	if response.Code != http.StatusOK {
		t.Fatalf("dmy-ss date format status = %d", response.Code)
	}
	settings, _ = f.store.UserSettings(context.Background(), f.aliceID)
	if settings.DateFormat != "dmy-ss" {
		t.Fatalf("stored dateFormat = %q, want dmy-ss", settings.DateFormat)
	}
	response = request(f.handler, http.MethodPut, "/api/v1/settings", alice, []byte(`{"theme":"dark","codec":"h264","dateFormat":"mdy-ss"}`))
	if response.Code != http.StatusOK {
		t.Fatalf("mdy-ss date format status = %d", response.Code)
	}
	settings, _ = f.store.UserSettings(context.Background(), f.aliceID)
	if settings.DateFormat != "mdy-ss" {
		t.Fatalf("stored dateFormat = %q, want mdy-ss", settings.DateFormat)
	}
	response = request(f.handler, http.MethodPut, "/api/v1/settings", alice, []byte(`{"theme":"dark","codec":"h264","dateFormat":"bogus"}`))
	if response.Code != http.StatusOK {
		t.Fatalf("bogus date format status = %d", response.Code)
	}
	settings, _ = f.store.UserSettings(context.Background(), f.aliceID)
	if settings.DateFormat != "auto" {
		t.Fatalf("bogus dateFormat must normalize to auto, got %q", settings.DateFormat)
	}
	adminSettings, _ := f.store.UserSettings(context.Background(), 1)
	if adminSettings.DateFormat != "auto" {
		t.Fatalf("default admin dateFormat = %q", adminSettings.DateFormat)
	}
}

func TestLegacyCodecSettingIsNormalized(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	response := request(f.handler, http.MethodPut, "/api/v1/settings", alice, []byte(`{"theme":"dark","codec":"vp9"}`))
	if response.Code != http.StatusOK {
		t.Fatalf("legacy codec status = %d", response.Code)
	}
	settings, _ := f.store.UserSettings(context.Background(), f.aliceID)
	if settings.Codec != "vp9-opus-webm" {
		t.Fatalf("legacy codec not normalized, stored = %q", settings.Codec)
	}
}

func TestUserZoomIsStoredPerUser(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	response := request(f.handler, http.MethodPut, "/api/v1/settings", alice, []byte(`{"theme":"dark","codec":"h264","zoom":125}`))
	if response.Code != http.StatusOK {
		t.Fatalf("user zoom status = %d", response.Code)
	}
	settings, _ := f.store.UserSettings(context.Background(), f.aliceID)
	if settings.Zoom != 125 {
		t.Fatalf("stored zoom = %d", settings.Zoom)
	}
	adminSettings, _ := f.store.UserSettings(context.Background(), 1)
	if adminSettings.Zoom != 100 {
		t.Fatalf("zoom must not leak between users, admin = %d", adminSettings.Zoom)
	}
}

func TestSettingsRejectInvalidZoom(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	response := request(f.handler, http.MethodPut, "/api/v1/settings", alice, []byte(`{"theme":"dark","codec":"h264","zoom":200}`))
	if response.Code != http.StatusBadRequest {
		t.Fatalf("invalid zoom status = %d", response.Code)
	}
}

func TestSettingsAcceptSystemTheme(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	response := request(f.handler, http.MethodPut, "/api/v1/settings", alice, []byte(`{"theme":"system","codec":"h264","zoom":100}`))
	if response.Code != http.StatusOK {
		t.Fatalf("system theme status = %d", response.Code)
	}
	settings, _ := f.store.UserSettings(context.Background(), f.aliceID)
	if settings.Theme != "system" {
		t.Fatalf("stored theme = %q", settings.Theme)
	}
}

func TestSettingsRejectCodecOutsideAllowList(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	response := request(f.handler, http.MethodPut, "/api/v1/settings", alice, []byte(`{"theme":"dark","codec":"av1"}`))
	if response.Code != http.StatusBadRequest {
		t.Fatalf("invalid codec status = %d", response.Code)
	}
}

func TestMapTileProviderIsPerUserSetting(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	settingsURL := "/api/v1/settings"

	response := request(f.handler, http.MethodGet, settingsURL, alice, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("get settings status = %d: %s", response.Code, response.Body)
	}
	var fetched domain.UserSettings
	if err := json.Unmarshal(response.Body.Bytes(), &fetched); err != nil {
		t.Fatal(err)
	}
	if fetched.MapTileProviderLight != "osm" || fetched.MapTileProviderDark != "osm" {
		t.Fatalf("default map tile providers = %q/%q, want osm/osm", fetched.MapTileProviderLight, fetched.MapTileProviderDark)
	}
	if fetched.MapMaxZoom != 19 {
		t.Fatalf("default map max zoom = %d, want 19", fetched.MapMaxZoom)
	}

	body, _ := json.Marshal(map[string]any{"theme": "dark", "codec": "h264-aac-mp4", "zoom": 100,
		"dateFormat": "auto", "streamChunkSize": 10000, "defaultThumbImage": "mountains",
		"defaultThumbVideo": "mountains", "defaultThumbFolder": "mountains",
		"mapTileProviderLight": "esri", "mapTileProviderDark": "carto:dark", "mapMaxZoom": 23})
	saved := request(f.handler, http.MethodPut, settingsURL, alice, body)
	if saved.Code != http.StatusOK {
		t.Fatalf("put settings status = %d: %s", saved.Code, saved.Body)
	}
	refetched := request(f.handler, http.MethodGet, settingsURL, alice, nil)
	if refetched.Code != http.StatusOK {
		t.Fatalf("refetch status = %d: %s", refetched.Code, refetched.Body)
	}
	var updated domain.UserSettings
	if err := json.Unmarshal(refetched.Body.Bytes(), &updated); err != nil {
		t.Fatal(err)
	}
	if updated.MapTileProviderLight != "esri" || updated.MapTileProviderDark != "carto:dark" {
		t.Fatalf("saved map tile providers = %q/%q, want esri/carto:dark", updated.MapTileProviderLight, updated.MapTileProviderDark)
	}
	if updated.MapMaxZoom != 23 {
		t.Fatalf("saved map max zoom = %d, want 23", updated.MapMaxZoom)
	}

	// A bare "carto" normalizes to the voyager sub-provider in both modes.
	legacy, _ := json.Marshal(map[string]any{"theme": "light", "codec": "h264-aac-mp4", "zoom": 100,
		"mapTileProviderLight": "carto", "mapTileProviderDark": "carto"})
	if got := request(f.handler, http.MethodPut, settingsURL, alice, legacy).Code; got != http.StatusOK {
		t.Fatalf("legacy carto status = %d, want 200", got)
	}
	legacyFetch := request(f.handler, http.MethodGet, settingsURL, alice, nil)
	var legacySettings domain.UserSettings
	if err := json.Unmarshal(legacyFetch.Body.Bytes(), &legacySettings); err != nil {
		t.Fatal(err)
	}
	if legacySettings.MapTileProviderLight != "carto:voyager" || legacySettings.MapTileProviderDark != "carto:voyager" {
		t.Fatalf("legacy carto = %q/%q, want carto:voyager/carto:voyager", legacySettings.MapTileProviderLight, legacySettings.MapTileProviderDark)
	}
	if legacySettings.MapMaxZoom != 19 {
		t.Fatalf("legacy max zoom (omitted) = %d, want default 19", legacySettings.MapMaxZoom)
	}

	admin, _ := f.store.UserSettings(context.Background(), 1)
	if admin.MapTileProviderLight != "osm" || admin.MapTileProviderDark != "osm" {
		t.Fatalf("map tile providers must not leak between users, admin = %q/%q", admin.MapTileProviderLight, admin.MapTileProviderDark)
	}

	for _, body := range [][]byte{
		[]byte(`{"theme":"dark","codec":"h264","zoom":100,"mapTileProviderLight":"google"}`),
		[]byte(`{"theme":"dark","codec":"h264","zoom":100,"mapTileProviderDark":"carto:dusk"}`),
		[]byte(`{"theme":"dark","codec":"h264","zoom":100,"mapTileProviderLight":"carto:dark"}`),
		[]byte(`{"theme":"dark","codec":"h264","zoom":100,"mapTileProviderDark":"carto:light"}`),
		[]byte(`{"theme":"dark","codec":"h264","zoom":100,"mapTileProviderLight":"osm","mapTileProviderDark":"osm","mapMaxZoom":25}`),
		[]byte(`{"theme":"dark","codec":"h264","zoom":100,"mapTileProviderLight":"osm","mapTileProviderDark":"osm","mapMaxZoom":-3}`),
	} {
		if got := request(f.handler, http.MethodPut, settingsURL, alice, body).Code; got != http.StatusBadRequest {
			t.Fatalf("invalid provider status = %d, want 400 for %s", got, body)
		}
	}
}

func TestUserSettingsExposeMapTileProviders(t *testing.T) {
	f := setup(t)
	settings, err := f.store.ServerSettings(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	settings.MapTileProviders = map[string]map[string]string{"carto": {"apiKey": "carto-key-123"}}
	if err := f.store.SaveServerSettings(context.Background(), settings); err != nil {
		t.Fatal(err)
	}
	admin := login(t, f.handler, "admin")
	adminGet := request(f.handler, http.MethodGet, "/api/v1/admin/settings", admin, nil)
	if adminGet.Code != http.StatusOK {
		t.Fatalf("admin get settings status = %d: %s", adminGet.Code, adminGet.Body)
	}
	var adminPayload map[string]any
	if err := json.Unmarshal(adminGet.Body.Bytes(), &adminPayload); err != nil {
		t.Fatal(err)
	}
	adminProviders := adminPayload["mapTileProviders"].(map[string]any)["carto"].(map[string]any)
	if adminProviders["apiKey"] != "carto-key-123" {
		t.Fatalf("admin settings carto apiKey = %#v", adminProviders["apiKey"])
	}

	alice := login(t, f.handler, "alice")
	aliceGet := request(f.handler, http.MethodGet, "/api/v1/settings", alice, nil)
	if aliceGet.Code != http.StatusOK {
		t.Fatalf("user get settings status = %d: %s", aliceGet.Code, aliceGet.Body)
	}
	var userPayload map[string]any
	if err := json.Unmarshal(aliceGet.Body.Bytes(), &userPayload); err != nil {
		t.Fatal(err)
	}
	userProviders := userPayload["mapTileProviders"].(map[string]any)["carto"].(map[string]any)
	if userProviders["apiKey"] != "carto-key-123" {
		t.Fatalf("user settings carto apiKey = %#v, want carto-key-123", userProviders["apiKey"])
	}

	// Unknown providers and blank options are stripped on save.
	body := `{"httpEnabled":true,"httpsEnabled":false,"mapTileProviders":{"google":{"token":"x"},"carto":{"apiKey":"new-key","  ":"y"},"mapy":{"apiKey":" mapy-key "},"osm":{"custom":"  "}}}`
	if got := request(f.handler, http.MethodPut, "/api/v1/admin/settings", admin, []byte(body)).Code; got != http.StatusOK {
		t.Fatalf("put provider options status = %d", got)
	}
	refetched := request(f.handler, http.MethodGet, "/api/v1/admin/settings", admin, nil)
	var cleaned map[string]any
	if err := json.Unmarshal(refetched.Body.Bytes(), &cleaned); err != nil {
		t.Fatal(err)
	}
	providers := cleaned["mapTileProviders"].(map[string]any)
	if _, exists := providers["google"]; exists {
		t.Fatalf("unknown provider must be dropped, got %#v", providers)
	}
	carto := providers["carto"].(map[string]any)
	if carto["apiKey"] != "new-key" {
		t.Fatalf("carto apiKey = %#v, want new-key", carto["apiKey"])
	}
	if _, hasBlank := carto[""]; hasBlank {
		t.Fatalf("blank option key must be dropped, got %#v", carto)
	}
	if mapy := providers["mapy"].(map[string]any); mapy["apiKey"] != "mapy-key" {
		t.Fatalf("mapy apiKey = %#v, want mapy-key", mapy["apiKey"])
	}
}

func TestSettingsRejectInvalidLogLevel(t *testing.T) {
	f := setup(t)
	admin := login(t, f.handler, "admin")
	response := request(f.handler, http.MethodPut, "/api/v1/admin/settings", admin, []byte(`{"transcodeCodec":"h264","httpEnabled":true,"httpsEnabled":false,"logLevel":"verbose"}`))
	if response.Code != http.StatusBadRequest {
		t.Fatalf("invalid log level status = %d", response.Code)
	}
}

func TestHTTPSNormalizedAwayWithoutGateway(t *testing.T) {
	f := setup(t)
	admin := login(t, f.handler, "admin")
	response := request(f.handler, http.MethodPut, "/api/v1/admin/settings", admin, []byte(`{"httpEnabled":false,"httpsEnabled":true,"publicDns":"media.example.com","acmeEmail":"ops@example.com","logLevel":"I"}`))
	if response.Code != http.StatusOK {
		t.Fatalf("settings status = %d: %s", response.Code, response.Body)
	}
	settings, _ := f.store.ServerSettings(context.Background())
	if !settings.HTTPEnabled || settings.HTTPSEnabled || settings.PublicDNS != "" || settings.ACMEEmail != "" {
		t.Fatalf("HTTPS was not normalized away without a gateway: %+v", settings)
	}
	get := request(f.handler, http.MethodGet, "/api/v1/admin/settings", admin, nil)
	if get.Code != http.StatusOK {
		t.Fatalf("get status = %d: %s", get.Code, get.Body)
	}
	var payload map[string]any
	if err := json.Unmarshal(get.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if enabled, _ := payload["httpsGatewayEnabled"].(bool); enabled {
		t.Fatalf("gateway flag must be false without a gateway: %s", get.Body)
	}
}

func TestHTTPSStoredWhenGatewayEnabled(t *testing.T) {
	repository := openSQLite(t)
	if _, err := repository.CreateInitialAdmin(context.Background(), domain.User{ID: domain.InvalidID, Login: "admin"}, "password"); err != nil {
		t.Fatal(err)
	}
	handler := (&api.API{
		Store: repository, JWTSecret: []byte(secret),
		GatewayConfigPath: filepath.Join(t.TempDir(), "Caddyfile"),
		GatewayEnabled:    true,
	}).Handler()
	admin := login(t, handler, "admin")
	response := request(handler, http.MethodPut, "/api/v1/admin/settings", admin, []byte(`{"httpEnabled":false,"httpsEnabled":true,"publicDns":"media.example.com","acmeEmail":"ops@example.com","logLevel":"I"}`))
	if response.Code != http.StatusOK {
		t.Fatalf("settings status = %d: %s", response.Code, response.Body)
	}
	settings, _ := repository.ServerSettings(context.Background())
	if !settings.HTTPSEnabled || settings.HTTPEnabled || settings.PublicDNS != "media.example.com" || settings.ACMEEmail != "ops@example.com" {
		t.Fatalf("HTTPS settings not stored with a gateway: %+v", settings)
	}
}

func TestAdminCanReadRecentLogs(t *testing.T) {
	repository := openSQLite(t)
	if _, err := repository.CreateInitialAdmin(context.Background(), domain.User{ID: domain.InvalidID, Login: "admin"}, "password"); err != nil {
		t.Fatal(err)
	}
	logFile := filepath.Join(t.TempDir(), "app.log")
	if err := os.WriteFile(logFile, []byte("D hidden detail\nI server started\nE thumbnail failed\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	handler := (&api.API{
		Store: repository, Scanner: scanner.Scanner{Store: repository},
		JWTSecret: []byte(secret), ThumbnailDir: t.TempDir(), LogFile: logFile,
	}).Handler()
	admin := login(t, handler, "admin")
	response := request(handler, http.MethodGet, "/api/v1/admin/logs?limit=2", admin, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", response.Code, response.Body)
	}
	var payload struct {
		Path  string   `json:"path"`
		Lines []string `json:"lines"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Path != logFile || len(payload.Lines) != 2 || payload.Lines[0] != "I server started" || payload.Lines[1] != "E thumbnail failed" {
		t.Fatalf("unexpected logs payload: %#v", payload)
	}
}

func TestAdminCanClearLogs(t *testing.T) {
	repository := openSQLite(t)
	if _, err := repository.CreateInitialAdmin(context.Background(), domain.User{ID: domain.InvalidID, Login: "admin"}, "password"); err != nil {
		t.Fatal(err)
	}
	logFile := filepath.Join(t.TempDir(), "app.log")
	if err := os.WriteFile(logFile, []byte("I server started\nE thumbnail failed\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	handler := (&api.API{
		Store: repository, Scanner: scanner.Scanner{Store: repository},
		JWTSecret: []byte(secret), ThumbnailDir: t.TempDir(), LogFile: logFile,
	}).Handler()
	admin := login(t, handler, "admin")
	response := request(handler, http.MethodDelete, "/api/v1/admin/logs", admin, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", response.Code, response.Body)
	}
	content, err := os.ReadFile(logFile)
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(string(content)) != "" {
		t.Fatalf("log file not cleared: %q", content)
	}
}

func TestAdminCanDownloadLogs(t *testing.T) {
	repository := openSQLite(t)
	if _, err := repository.CreateInitialAdmin(context.Background(), domain.User{ID: domain.InvalidID, Login: "admin"}, "password"); err != nil {
		t.Fatal(err)
	}
	logFile := filepath.Join(t.TempDir(), "app.log")
	want := "I server started\nE thumbnail failed\n"
	if err := os.WriteFile(logFile, []byte(want), 0o600); err != nil {
		t.Fatal(err)
	}
	handler := (&api.API{
		Store: repository, Scanner: scanner.Scanner{Store: repository},
		JWTSecret: []byte(secret), ThumbnailDir: t.TempDir(), LogFile: logFile,
	}).Handler()
	admin := login(t, handler, "admin")
	response := request(handler, http.MethodGet, "/api/v1/admin/logs/download", admin, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", response.Code, response.Body)
	}
	if disposition := response.Header().Get("Content-Disposition"); !strings.Contains(disposition, `filename="app.log"`) {
		t.Fatalf("unexpected Content-Disposition: %q", disposition)
	}
	if got := response.Body.String(); got != want {
		t.Fatalf("downloaded content = %q, want %q", got, want)
	}
}

func TestAdminCanVacuumDatabaseFromPanel(t *testing.T) {
	f := setup(t)
	admin := login(t, f.handler, "admin")
	response := request(f.handler, http.MethodPost, "/api/v1/admin/db/vacuum", admin, nil)
	if response.Code != http.StatusAccepted {
		t.Fatalf("vacuum status = %d: %s", response.Code, response.Body)
	}
	var job api.JobStatus
	if err := json.Unmarshal(response.Body.Bytes(), &job); err != nil {
		t.Fatalf("decode job: %v", err)
	}
	if job.Category != "vacuum" || job.Status != "running" || job.Cancelable {
		t.Fatalf("unexpected vacuum job: %#v", job)
	}
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		statuses := request(f.handler, http.MethodGet, "/api/v1/admin/jobs", admin, nil)
		if statuses.Code != http.StatusOK {
			t.Fatalf("jobs status = %d: %s", statuses.Code, statuses.Body)
		}
		var all []api.JobStatus
		if err := json.Unmarshal(statuses.Body.Bytes(), &all); err != nil {
			t.Fatal(err)
		}
		for _, candidate := range all {
			if candidate.ID == job.ID && candidate.Status == "done" {
				return
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("vacuum job did not finish")
}

func TestAboutExposesBuildAndRuntimeVersions(t *testing.T) {
	f := setup(t)
	unauthorized := request(f.handler, http.MethodGet, "/api/v1/about", "", nil)
	if unauthorized.Code != http.StatusUnauthorized {
		t.Fatalf("about without auth status = %d, want 401", unauthorized.Code)
	}
	session := login(t, f.handler, "alice")
	response := request(f.handler, http.MethodGet, "/api/v1/about", session, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("about status = %d: %s", response.Code, response.Body)
	}
	var info struct {
		Product        string `json:"product"`
		Version        string `json:"version"`
		Revision       string `json:"revision"`
		BuildDate      string `json:"buildDate"`
		GoVersion      string `json:"goVersion"`
		GatewayEnabled bool   `json:"gatewayEnabled"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &info); err != nil {
		t.Fatal(err)
	}
	if info.Product != "Media Library" {
		t.Errorf("product = %q, want Media Library", info.Product)
	}
	if info.Version != "0.1.0-test" || info.Revision != "abc123" || info.BuildDate != "2026-01-02T03:04:05Z" {
		t.Errorf("unexpected build info: %+v", info)
	}
	if !strings.HasPrefix(info.GoVersion, "go") {
		t.Errorf("goVersion = %q, want a go1.x version", info.GoVersion)
	}
	if info.GatewayEnabled {
		t.Errorf("gatewayEnabled = true, want false in the test fixture (gateway not enabled)")
	}
}

func TestMediaAdjustDefaultsPersistAndClamp(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "admin")

	// GET defaults
	base := fmt.Sprintf("/api/v1/media/%d/adjust", f.photoID)
	resp := request(f.handler, http.MethodGet, base, alice, nil)
	if resp.Code != http.StatusOK {
		t.Fatalf("get defaults status = %d: %s", resp.Code, resp.Body)
	}
	var defaults domain.MediaAdjust
	if err := json.Unmarshal(resp.Body.Bytes(), &defaults); err != nil {
		t.Fatal(err)
	}
	if defaults.Brightness != 1 || defaults.Saturation != 1 || defaults.Gamma != 1 || defaults.Contrast != 1 || defaults.Hue != 0 || defaults.Rotation != 0 {
		t.Fatalf("unexpected defaults: %+v", defaults)
	}

	// PUT custom
	body, _ := json.Marshal(domain.MediaAdjust{Brightness: 1.5, Hue: -30, Saturation: 0.8, Gamma: 1.2, Contrast: 1.3, Rotation: 90, FlipV: true})
	saved := request(f.handler, http.MethodPut, base, alice, body)
	if saved.Code != http.StatusOK {
		t.Fatalf("put status = %d: %s", saved.Code, saved.Body)
	}
	fetched := request(f.handler, http.MethodGet, base, alice, nil)
	var got domain.MediaAdjust
	if err := json.Unmarshal(fetched.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Brightness != 1.5 || got.Hue != -30 || got.Saturation != 0.8 || got.Gamma != 1.2 || got.Contrast != 1.3 || got.Rotation != 90 || got.FlipH || !got.FlipV {
		t.Fatalf("saved mismatch: %+v", got)
	}

	// Clamp: values beyond range are stored at limits
	clamp, _ := json.Marshal(domain.MediaAdjust{Brightness: 10, Hue: -500, Saturation: -5, Gamma: 0.01, Contrast: 10, Rotation: 45})
	clamped := request(f.handler, http.MethodPut, base, alice, clamp)
	if clamped.Code != http.StatusOK {
		t.Fatalf("clamp put status = %d: %s", clamped.Code, clamped.Body)
	}
	clampResult := request(f.handler, http.MethodGet, base, alice, nil)
	var clampGot domain.MediaAdjust
	if err := json.Unmarshal(clampResult.Body.Bytes(), &clampGot); err != nil {
		t.Fatal(err)
	}
	if clampGot.Brightness != 3.0 || clampGot.Hue != -360 || clampGot.Saturation != 0 || clampGot.Gamma != 0.2 || clampGot.Contrast != 3.0 || clampGot.Rotation != 0 {
		t.Fatalf("clamped mismatch: %+v", clampGot)
	}

	// 404 on missing media
	if got := request(f.handler, http.MethodGet, "/api/v1/media/99999/adjust", alice, nil).Code; got != http.StatusNotFound {
		t.Fatalf("missing media status = %d, want 404", got)
	}
}

func TestBulkMediaUpdateRequiresReadAccess(t *testing.T) {
	f := setup(t)
	bob := login(t, f.handler, "bob")
	byID, _ := json.Marshal(map[string]any{"selectedIds": []int{f.photoID}, "gps": "1,2"})
	if got := request(f.handler, http.MethodPatch, "/api/v1/media/bulk", bob, byID).Code; got != http.StatusForbidden {
		t.Fatalf("bulk by id status = %d, want 403", got)
	}
	byFolder, _ := json.Marshal(map[string]any{"selectedFolders": []int{f.folderID}, "gps": "1,2"})
	if got := request(f.handler, http.MethodPatch, "/api/v1/media/bulk", bob, byFolder).Code; got != http.StatusForbidden {
		t.Fatalf("bulk by folder status = %d, want 403", got)
	}
	photo, err := f.store.Media(context.Background(), f.photoID)
	if err != nil {
		t.Fatal(err)
	}
	if photo.GPS != "" {
		t.Fatalf("unauthorized bulk update changed gps to %q", photo.GPS)
	}
	alice := login(t, f.handler, "alice")
	if got := request(f.handler, http.MethodPatch, "/api/v1/media/bulk", alice, byID).Code; got != http.StatusOK {
		t.Fatalf("reader bulk status = %d, want 200", got)
	}
}

func TestBulkMediaUpdateAppliesGPSShiftAndNotesTogether(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	if _, err := f.store.BulkUpdateMediaSetTime(ctx, []int{f.photoID}, nil, "2020-01-01T12:00:00Z"); err != nil {
		t.Fatal(err)
	}
	alice := login(t, f.handler, "alice")
	body, _ := json.Marshal(map[string]any{"selectedIds": []int{f.photoID}, "gps": "50.45,30.52", "shiftMinutes": 90, "notes": "  zoo trip  "})
	res := request(f.handler, http.MethodPatch, "/api/v1/media/bulk", alice, body)
	if res.Code != http.StatusOK {
		t.Fatalf("combined bulk status = %d: %s", res.Code, res.Body)
	}
	var results []domain.BulkMediaResult
	if err := json.Unmarshal(res.Body.Bytes(), &results); err != nil {
		t.Fatal(err)
	}
	if len(results) != 1 || results[0].GPS == "" || results[0].TakenAt != "2020-01-01T13:30:00Z" || results[0].Notes == nil || *results[0].Notes != "zoo trip" {
		t.Fatalf("merged results = %+v", results)
	}
	photo, err := f.store.Media(ctx, f.photoID)
	if err != nil {
		t.Fatal(err)
	}
	if photo.GPS == "" || photo.TakenAt != "2020-01-01T13:30:00Z" || photo.Notes != "zoo trip" {
		t.Fatalf("stored = gps %q takenAt %q notes %q", photo.GPS, photo.TakenAt, photo.Notes)
	}
	bad, _ := json.Marshal(map[string]any{"selectedIds": []int{f.photoID}, "gps": "999,1", "notes": "x"})
	if got := request(f.handler, http.MethodPatch, "/api/v1/media/bulk", alice, bad).Code; got != http.StatusBadRequest {
		t.Fatalf("invalid gps status = %d, want 400", got)
	}
	if after, _ := f.store.Media(ctx, f.photoID); after.Notes != "zoo trip" {
		t.Fatalf("rejected request still wrote notes %q", after.Notes)
	}
}

func TestMediaNeighborsRejectsScopeOutsideLibrary(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	otherRoot := filepath.Join(f.mediaRoot, "archive")
	other, err := f.store.CreateLibrary(ctx, domain.Library{ID: domain.InvalidID, Name: "Other",
		Roots: []domain.LibraryRoot{{ID: domain.InvalidID, Path: otherRoot}}})
	if err != nil {
		t.Fatal(err)
	}
	secretPhoto, err := f.store.UpsertMedia(ctx, domain.Media{ID: domain.InvalidID, FolderID: other.Roots[0].ID,
		Path: filepath.Join(otherRoot, "secret.jpg"), RelativePath: "secret.jpg", Name: "secret.jpg",
		Kind: domain.KindImage, MIMEType: "image/jpeg"})
	if err != nil {
		t.Fatal(err)
	}
	alice := login(t, f.handler, "alice")
	anchor := fmt.Sprintf("/api/v1/libraries/%d/media/neighbors?anchor=%d", f.libraryID, secretPhoto.ID)
	if got := request(f.handler, http.MethodGet, anchor, alice, nil).Code; got != http.StatusForbidden {
		t.Fatalf("foreign anchor status = %d, want 403", got)
	}
	scope := fmt.Sprintf("/api/v1/libraries/%d/media/neighbors?anchor=%d&folder=%d", f.libraryID, f.photoID, other.Roots[0].ID)
	if got := request(f.handler, http.MethodGet, scope, alice, nil).Code; got != http.StatusNotFound {
		t.Fatalf("foreign folder scope status = %d, want 404", got)
	}
}

func TestFavoriteFolderRequiresReadAccess(t *testing.T) {
	f := setup(t)
	view, err := f.store.CreateFavoriteView(context.Background(), 3, "Mine")
	if err != nil {
		t.Fatal(err)
	}
	bob := login(t, f.handler, "bob")
	path := fmt.Sprintf("/api/v1/favorite-views/%d/folders/%d", view.ID, f.folderID)
	if got := request(f.handler, http.MethodPut, path, bob, nil).Code; got != http.StatusForbidden {
		t.Fatalf("favorite foreign folder status = %d, want 403", got)
	}
}

func TestSessionRoleFollowsStoredRole(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	manager, err := f.store.CreateUser(ctx, domain.User{Login: "manager", Role: domain.RoleAdmin}, "password")
	if err != nil {
		t.Fatal(err)
	}
	session := login(t, f.handler, "manager")
	if got := request(f.handler, http.MethodGet, "/api/v1/admin/users", session, nil).Code; got != http.StatusOK {
		t.Fatalf("admin status = %d, want 200", got)
	}
	if _, err := f.store.UpdateUser(ctx, domain.User{ID: manager.ID, Login: "manager", Role: domain.RoleRegular}, ""); err != nil {
		t.Fatal(err)
	}
	if got := request(f.handler, http.MethodGet, "/api/v1/admin/users", session, nil).Code; got != http.StatusForbidden {
		t.Fatalf("demoted admin status = %d, want 403", got)
	}
}

func TestSetupRejectsEmptyPassword(t *testing.T) {
	repository := openSQLite(t)
	handler := (&api.API{Store: repository, JWTSecret: []byte(secret)}).Handler()
	body, _ := json.Marshal(map[string]string{"login": "admin", "password": ""})
	if got := request(handler, http.MethodPost, "/api/v1/setup", "", body).Code; got != http.StatusBadRequest {
		t.Fatalf("empty password setup status = %d, want 400", got)
	}
}

func TestUserSettingsHidePOISecrets(t *testing.T) {
	f := setup(t)
	settings := domain.DefaultServerSettings()
	settings.POIProviders = map[string]map[string]string{"geoapify": {"apiKey": "server-secret"}, "mapbox": {"token": "server-token"}}
	if err := f.store.SaveServerSettings(context.Background(), settings); err != nil {
		t.Fatal(err)
	}
	alice := login(t, f.handler, "alice")
	response := request(f.handler, http.MethodGet, "/api/v1/settings", alice, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("settings status = %d", response.Code)
	}
	if body := response.Body.String(); strings.Contains(body, "server-secret") || strings.Contains(body, "server-token") {
		t.Fatalf("user settings leak POI credentials: %s", body)
	}
}

func TestUserSettingsPlayCache(t *testing.T) {
	f := setup(t)
	alice := login(t, f.handler, "alice")
	settingsURL := "/api/v1/settings"
	fetch := func() domain.UserSettings {
		t.Helper()
		var settings domain.UserSettings
		if err := json.Unmarshal(request(f.handler, http.MethodGet, settingsURL, alice, nil).Body.Bytes(), &settings); err != nil {
			t.Fatal(err)
		}
		return settings
	}
	put := func(extra map[string]any) int {
		t.Helper()
		payload := map[string]any{"theme": "light", "codec": "h264-aac-mp4", "zoom": 100, "dateFormat": "auto",
			"streamChunkSize": 10000, "defaultThumbImage": "mountains", "defaultThumbVideo": "mountains", "defaultThumbFolder": "mountains"}
		for key, value := range extra {
			payload[key] = value
		}
		body, _ := json.Marshal(payload)
		return request(f.handler, http.MethodPut, settingsURL, alice, body).Code
	}

	if got := fetch(); got.PlayCacheForward != 3 || got.PlayCacheBackward != 1 || got.PlayCacheKeep != 0 {
		t.Fatalf("default play cache = %d/%d keep %d, want 3/1 keep 0", got.PlayCacheForward, got.PlayCacheBackward, got.PlayCacheKeep)
	}
	cases := []struct {
		name              string
		forward, backward int
	}{
		{"no caching either way", 0, 0},
		{"forward only", 5, 0},
		{"backward only", 0, 4},
		{"typed values", 17, 9},
		{"large typed value", 123456, 98765},
		{"unlimited both", domain.PlayCacheUnlimited, domain.PlayCacheUnlimited},
		{"unlimited forward, bounded backward", domain.PlayCacheUnlimited, 2},
		{"bounded forward, unlimited backward", 6, domain.PlayCacheUnlimited},
	}
	for _, tc := range cases {
		if code := put(map[string]any{"playCacheForward": tc.forward, "playCacheBackward": tc.backward}); code != http.StatusOK {
			t.Fatalf("%s: put status = %d", tc.name, code)
		}
		if got := fetch(); got.PlayCacheForward != tc.forward || got.PlayCacheBackward != tc.backward {
			t.Fatalf("%s: saved play cache = %d/%d, want %d/%d", tc.name, got.PlayCacheForward, got.PlayCacheBackward, tc.forward, tc.backward)
		}
	}
	for _, keep := range []int{0, 1, 25, 123456, domain.PlayCacheUnlimited} {
		if code := put(map[string]any{"playCacheKeep": keep}); code != http.StatusOK {
			t.Fatalf("keep %d: put status = %d", keep, code)
		}
		if got := fetch(); got.PlayCacheKeep != keep {
			t.Fatalf("saved play cache keep = %d, want %d", got.PlayCacheKeep, keep)
		}
	}
	// Older clients that do not send the fields get the defaults back.
	if code := put(nil); code != http.StatusOK {
		t.Fatalf("put without play cache status = %d", code)
	}
	if got := fetch(); got.PlayCacheForward != 3 || got.PlayCacheBackward != 1 || got.PlayCacheKeep != 0 {
		t.Fatalf("absent play cache = %d/%d keep %d, want defaults 3/1 keep 0", got.PlayCacheForward, got.PlayCacheBackward, got.PlayCacheKeep)
	}
	if got := fetch(); !got.ShowTranscodeReason {
		t.Fatal("direct play badge should default to shown")
	}
	if code := put(map[string]any{"showTranscodeReason": false}); code != http.StatusOK {
		t.Fatalf("put direct play badge status = %d", code)
	}
	if got := fetch(); got.ShowTranscodeReason {
		t.Fatal("direct play badge stayed shown after turning it off")
	}
	for _, bad := range []map[string]any{{"playCacheForward": -2}, {"playCacheBackward": -5}, {"playCacheKeep": -3}} {
		if code := put(bad); code != http.StatusBadRequest {
			t.Fatalf("put %v status = %d, want 400", bad, code)
		}
	}
}
