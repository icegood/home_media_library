import { createContext, FormEvent, Fragment, memo, MouseEvent, PointerEvent as ReactPointerEvent, ReactNode, SyntheticEvent, WheelEvent, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Capacitor } from "@capacitor/core";
import { applyLanguageSetting, installDomTranslation, LANGUAGES, translateMessage, useLanguage } from "./i18n";
import type { LanguageSetting } from "./api";
import { NotesEditor, NotesMarkdown } from "./notes-markdown";
import { Link, Navigate, Route, Routes, useLocation, useNavigate, useNavigationType, useParams, useSearchParams } from "react-router-dom";
import L from "leaflet";
import { Circle, CircleMarker, MapContainer, Marker, Polyline, Popup, ScaleControl, TileLayer, useMap, useMapEvents } from "react-leaflet";
import { api, MAX_VIDEO_THUMBNAILS, type MediaAdjust, type MapTileSource, type POISource, type UserSettings as UserSettingsPayload } from "./api";
import { appVersion, appRevision, appBuildDate, appStack } from "./generated-version";
import { medianTakenDate, nearestWaybackRelease, type WaybackRelease, waybackTileUrl } from "./wayback";
import { bearingDegrees, compassPoint, distanceMeters, formatDistance, loadWalkRadius, type MyPosition, parseWalkRadius, saveWalkRadius, useMyPosition } from "./walking";
import type { About, EmbyImportResult, Entry, FavoriteView, FavoriteViewMembership, FilesystemListing, FolderEntries, GeocodeResult, HiddenFolder, ID, JobStatus, Library, LibraryPathMoveResult, LibraryUserAccess, LogTail, MapCluster, MapMedia, Media, MediaFolder, POI, POICategory, Role, ScheduledTask, User, VideoThumbnail } from "./types";

export const TopMenuCtx = createContext<{open:boolean; toggle:()=>void}>({open:false, toggle:()=>{}});
export const StreamChunkSizeCtx = createContext(10000);
export const DEFAULT_STREAM_CHUNK_SIZE = 10000;
export const THUMB_MIN_DEFAULT = 90;
export const THUMB_MAX_DEFAULT = 0;
export const THUMB_SIZE_DEFAULT = 190;
export const ThumbCtx = createContext<{min:number; max:number; size:number; setSize:(size:number)=>void}>({min:THUMB_MIN_DEFAULT, max:THUMB_MAX_DEFAULT, size:THUMB_SIZE_DEFAULT, setSize:()=>{}});

// ---------------------------------------------------------------- native chrome
// The Android build runs edge-to-edge (media keeps the whole screen, including
// under the system bars). MainActivity exposes the real status/navigation bar
// sizes through the MLSafeInsets JS interface; the SPA shifts its own chrome
// (top menu, viewer buttons, video controls) away from the bars using the
// --ml-safe-* CSS variables. A plain browser never instantiates the interface,
// so those variables stay 0 and the layout is untouched.
declare global {
  interface Window {
    MLSafeInsets?: {
      getTop(): number;
      getBottom(): number;
      getLeft(): number;
      getRight(): number;
      setDarkSystemIcons(dark:boolean): void;
      // Hides/restores the system bars for in-app fullscreen (the Capacitor
      // WebView cancels DOM requestFullscreen, so the native viewer mode asks
      // the activity to go immersive instead).
      setImmersive?(immersive:boolean): void;
      // Hands a document URL to the native side, which downloads it with the
      // WebView's auth cookie and opens it in an external viewer (the Android
      // system WebView has no built-in PDF renderer).
      openDocument?(url:string): void;
      // Downloads the original with the WebView's auth cookie and opens the
      // system share sheet for it (app 0.1.19+).
      shareMedia?(url:string, name:string, mimeType:string): void;
    };
  }
  interface WindowEventMap {
    "ml-insets": Event;
  }
}

function syncNativeChrome() {
  const insets = window.MLSafeInsets;
  if (!insets) return;
  const style = document.documentElement.style;
  style.setProperty("--ml-safe-top", `${insets.getTop()}px`);
  style.setProperty("--ml-safe-bottom", `${insets.getBottom()}px`);
  style.setProperty("--ml-safe-left", `${insets.getLeft()}px`);
  style.setProperty("--ml-safe-right", `${insets.getRight()}px`);
  // The page background sits behind the transparent system bars, so invert the
  // bar icons to match the active theme.
  insets.setDarkSystemIcons(document.documentElement.dataset.theme !== "dark");
}

// ModalBackdrop: reusable backdrop that installs a capture-phase pointerdown handler
// when mounted to prevent clicks from reaching elements underneath the modal. It
// also exposes the same onClick backdrop-close behavior used across the app.
function ModalBackdrop({children, ariaLabel, onClick, nested}:{children:React.ReactNode; ariaLabel:string; onClick?: (e: React.MouseEvent<HTMLDivElement>)=>void; nested?: boolean}) {
  const rootRef = useRef<HTMLDivElement|null>(null);
  useEffect(() => {
    function capture(e: Event) {
      if (!(e.target instanceof Node)) return;
      // If the pointer event originated inside this modal, allow it.
      if (rootRef.current && rootRef.current.contains(e.target)) return;
      // Selection lists are portaled into document.body so they are not DOM
      // children of the modal; let their events through instead of blocking them.
      const target = e.target as Element;
      if (target instanceof Element && (target.closest?.(".bar-listbox, .select-listbox"))) return;
      // Otherwise prevent the event from reaching underlying layers.
      e.stopImmediatePropagation();
    }
    document.addEventListener("pointerdown", capture, true);
    return () => document.removeEventListener("pointerdown", capture, true);
  }, []);
  return <div className={`modal-backdrop${nested ? ' nested' : ''}`} role="dialog" aria-modal="true" aria-label={ariaLabel} ref={rootRef} onClick={onClick}>
    {children}
  </div>;
}

type LibraryDialogValue = { dialogLibrary: Library | null; setDialogLibrary: (lib: Library | null) => void; canManage: boolean };
const LibraryDialogContext = createContext<LibraryDialogValue>({ dialogLibrary: null, setDialogLibrary: () => {}, canManage: false });
function useLibraryDialog() { return useContext(LibraryDialogContext); }

export function App() {
  const [user, setUser] = useState<User|null>(null);
  const [setupRequired, setSetupRequired] = useState(false);
  const [ready, setReady] = useState(false);
  const [theme, setTheme] = useState<"light"|"dark"|"forest"|"system">("light");
  const [systemDark, setSystemDark] = useState(() => window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false);
  const [zoom, setZoom] = useState(100);
  const [streamChunkSize, setStreamChunkSize] = useState(DEFAULT_STREAM_CHUNK_SIZE);
  const [playCache, setPlayCache] = useState(DEFAULT_PLAY_CACHE);
  const [thumb, setThumb] = useState<{min:number; max:number}>({min:THUMB_MIN_DEFAULT, max:THUMB_MAX_DEFAULT});
  const [thumbSize, setThumbSize] = useState(THUMB_SIZE_DEFAULT);
  const [mapTileSettings, setMapTileSettings] = useState<{providerLight:MapTileSource; providerDark:MapTileSource; mapProviders:Record<string, Record<string, string>>; maxZoom:number}>({providerLight:"osm", providerDark:"osm", mapProviders:{carto:{apiKey:""}}, maxZoom:19});
  const [userSettingsOpen, setUserSettingsOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [settingsWarn, setSettingsWarn] = useState(false);
  const newBuild = useNewBuildAvailable();
  const [dialogLibrary, setDialogLibrary] = useState<Library|null>(null);
  const shellRef = useRef<HTMLDivElement|null>(null);
  // Subscribes App to language switches: the shell below is keyed by the
  // resolved language, so switching remounts it and every string is
  // re-rendered from its canonical English source before the DOM translator
  // rewrites it (the translator mutates text destructively and cannot map a
  // translated string back to another language).
  const lang = useLanguage();
  // Android/iOS builds start from bundled assets and must first aim the
  // WebView at the self-hosted server (see useNativeServerGate).
  const serverGate = useNativeServerGate();
  useEffect(() => {
    // On the bundled Capacitor origin the relative /api/v1/setup would resolve
    // to https://localhost and fetch HTML, not JSON; the native server gate
    // probes the real server by absolute URL instead, and the app only boots
    // here once it is same-origin with the API.
    if (isNativeApp() && isBundledOrigin()) return;
    api.setupStatus()
      .then(async status => {
        setSetupRequired(status.required);
        if (!status.required) setUser(await api.me().catch(() => null));
      })
      .finally(() => setReady(true));
  }, []);
  useEffect(() => {
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!media) return;
    const onChange = (event:MediaQueryListEvent) => setSystemDark(event.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);
  const resolvedTheme = theme === "system" ? (systemDark ? "dark" : "light") : theme;
  useEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme;
    syncNativeChrome();
  }, [resolvedTheme]);
  useEffect(() => {
    syncNativeChrome();
    window.addEventListener("resize", syncNativeChrome);
    window.addEventListener("orientationchange", syncNativeChrome);
    // MainActivity fires this after the system bars hide/show or the inset
    // values change, so the chrome shifts track immersive transitions.
    window.addEventListener("ml-insets", syncNativeChrome);
    return () => {
      window.removeEventListener("resize", syncNativeChrome);
      window.removeEventListener("orientationchange", syncNativeChrome);
      window.removeEventListener("ml-insets", syncNativeChrome);
    };
  }, []);
  useEffect(() => {
    document.documentElement.style.fontSize = `${zoom}%`;
  }, [zoom]);
  const overlayLocation = useLocation();
  useEffect(() => {
    const shell = shellRef.current;
    const header = shell?.querySelector<HTMLElement>(":scope > header");
    if (!shell || !header) return;
    const sync = () => shell.style.setProperty("--top-overlay-h", `${Math.max(64, Math.round(header.getBoundingClientRect().height))}px`);
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(header);
    return () => ro.disconnect();
  }, [ready, setupRequired, user?.id]);
  useEffect(() => {
    shellRef.current?.style.setProperty("--filters-h", "0px");
  }, [overlayLocation.pathname]);
  useEffect(() => {
    if (!user) return;
    api.userSettings().then(settings => { setTheme(settings.theme); setZoom(settings.zoom); setStreamChunkSize(normalizeStreamChunkSize(settings.streamChunkSize)); syncUserDefaultThumbs(settings); applyUserLanguage(settings.language); setMapTileSettings({providerLight: normalizeMapTileSource(settings.mapTileProviderLight), providerDark: normalizeMapTileSource(settings.mapTileProviderDark), mapProviders: settings.mapTileProviders ?? {carto:{apiKey:""}}, maxZoom: settings.mapMaxZoom || 19}); setThumb(normalizeThumb(settings.thumbMin, settings.thumbMax)); setPlayCache({forward: normalizePlayCache(settings.playCacheForward, DEFAULT_PLAY_CACHE.forward), backward: normalizePlayCache(settings.playCacheBackward, DEFAULT_PLAY_CACHE.backward), keep: normalizePlayCache(settings.playCacheKeep, DEFAULT_PLAY_CACHE.keep)}); setSettingsWarn(false); }).catch(() => setSettingsWarn(true));
  }, [user?.id]);
  useEffect(() => {
    setThumbSize(current => {
      const effMax = thumb.max > 0 ? thumb.max : 640;
      const clamped = Math.max(thumb.min, Math.min(effMax, current));
      return clamped !== current ? clamped : current;
    });
  }, [thumb.min, thumb.max]);
  useEffect(() => {
    function closeTopMenus(event:PointerEvent) {
      const target = event.target instanceof Node ? event.target : null;
      shellRef.current?.querySelectorAll<HTMLDetailsElement>("header details[open]").forEach(details => {
        if (!target || !details.contains(target)) details.removeAttribute("open");
      });
    }
    document.addEventListener("pointerdown", closeTopMenus);
    return () => document.removeEventListener("pointerdown", closeTopMenus);
  }, []);
  const crumbs = useBreadcrumb();
  const location = useLocation();
  const viewerMode = /^\/library\/[^/]+\/view\/[^/]+$/.test(location.pathname) || /^\/favorites\/view\/[^/]+$/.test(location.pathname);
  const [topMenuOpen, setTopMenuOpen] = useState(false);
  const prevViewerPathRef = useRef(location.pathname);
  useEffect(() => {
    const wasViewer = /^\/library\/[^/]+\/view\/[^/]+$/.test(prevViewerPathRef.current) || /^\/favorites\/view\/[^/]+$/.test(prevViewerPathRef.current);
    prevViewerPathRef.current = location.pathname;
    // Keep the top menu open while paging between items inside the viewer
    // (play mode), which changes the pathname to the next media's /view URL.
    if (viewerMode && wasViewer) return;
    setTopMenuOpen(false);
  }, [viewerMode, location.pathname]);
  // Toggling the top menu (or any other shell-only state) must not re-render
  // the page under it: a folder grid re-renders every tile, which stalls the
  // toggle on phones. The routed page and the context values only change with
  // their own inputs.
  const topMenuValue = useMemo(() => ({open:topMenuOpen, toggle:() => setTopMenuOpen(v => !v)}), [topMenuOpen]);
  const thumbValue = useMemo(() => ({min:thumb.min, max:thumb.max, size:thumbSize, setSize:setThumbSize}), [thumb.min, thumb.max, thumbSize]);
  const libraryDialogValue = useMemo(() => ({dialogLibrary, setDialogLibrary, canManage: user?.role === "admin"}), [dialogLibrary, user?.role]);
  const routes = useMemo(() => <Routes>
      <Route path="/" element={<Libraries/>}/>
      <Route path="/library/:id" element={<Browser/>}/>
      <Route path="/library/:id/folder/:folderId" element={<Browser/>}/>
      <Route path="/library/:id/timeline" element={<LibraryTimeline/>}/>
      <Route path="/library/:id/timeline/:folderId" element={<LibraryTimeline/>}/>
      <Route path="/library/:id/view/:folderId" element={<MediaViewerPage/>}/>
      <Route path="/favorites" element={<Favorites/>}/>
      <Route path="/favorites/:viewId" element={<FavoriteViewPage/>}/>
      <Route path="/favorites/view/:mediaId" element={<FavoriteMediaViewerPage/>}/>
      <Route path="/map" element={<GeoMap theme={resolvedTheme} tileSettings={mapTileSettings}/>}/>
      <Route path="/reset" element={<ResetPassword/>}/>
      <Route path="/admin" element={user?.role === "admin" ? <AdminPanel/> : <Navigate to="/"/>}/>
      <Route path="/admin/settings" element={<Navigate to="/admin"/>}/>
      <Route path="*" element={<NotFound/>}/>
    </Routes>, [resolvedTheme, mapTileSettings, user?.role]);
  if (serverGate) return serverGate;
  if (!ready) return <main className="center">Loading…</main>;
  if (setupRequired) return <FirstSetup onComplete={user => { setSetupRequired(false); setUser(user); }}/>;
  if (!user) return location.pathname.startsWith("/reset") ? <ResetPassword/> : <Login onLogin={setUser}/>;
  async function handleLogout() {
    await api.logout().catch(() => undefined);
    setUser(null);
  }
  function closeOtherTopMenus(event:SyntheticEvent<HTMLDetailsElement>) {
    const opened = event.currentTarget;
    if (!opened.open) return;
    shellRef.current?.querySelectorAll<HTMLDetailsElement>("header details[open]").forEach(details => {
      if (details !== opened) details.removeAttribute("open");
    });
  }
  return <TopMenuCtx.Provider value={topMenuValue}><PlayCacheCtx.Provider value={playCache}><StreamChunkSizeCtx.Provider value={streamChunkSize}><ThumbCtx.Provider value={thumbValue}><LibraryDialogContext.Provider value={libraryDialogValue}><div key={lang} className={`shell ${viewerMode ? "viewer-shell" : ""} ${topMenuOpen ? "top-menu-open" : ""}`} ref={shellRef}>
    <button type="button" className="top-menu-handle" aria-label={topMenuOpen ? "Hide main menu" : "Show main menu"} onClick={() => setTopMenuOpen(value => !value)}>{topMenuOpen ? "^^" : "vv"}</button>
    {newBuild && <div className="shell-warning" role="alert">A new version of the app was deployed. Reload so saves don't use the old page. <button type="button" onClick={() => window.location.reload()}>Reload</button></div>}
    {settingsWarn && <div className="shell-warning" role="alert">Couldn't load your account preferences (theme, zoom, …) — showing defaults. <button type="button" className="secondary" onClick={() => setSettingsWarn(false)}>Dismiss</button></div>}
    {/* Crumbs are keyed by position: links repeat (the timeline library crumb
        and its root folder share a URL), and duplicate keys left orphaned
        crumbs behind whenever the title switched to a different first crumb. */}
    <header>{crumbs ? <div className="brand header-crumbs" aria-label="Breadcrumb">{crumbs.map((crumb, index) => <span className="crumb" key={index}>{index > 0 && <span className="crumb-sep" aria-hidden="true"> / </span>}{crumb.current || !crumb.to ? <span className="crumb-current">{crumb.label}</span> : <Link to={crumb.to} state={crumb.returnToFolderId != null || crumb.returnToMediaId != null ? {returnToFolderId: crumb.returnToFolderId, returnToMediaId: crumb.returnToMediaId} : undefined}>{crumb.label}</Link>}</span>)}</div> : <Link to="/" className="brand">Media Library</Link>}<nav><Link to="/">Library</Link><Link to="/favorites">Favorites</Link>
      {user.role === "admin" && <details className="nav-menu" onPointerDown={closeOtherTopMenus} onToggle={closeOtherTopMenus}>
        <summary className="menu-trigger" aria-label="Admin panel menu">Admin panel</summary>
        <div className="nav-submenu" role="menu" onClick={closeParentDetails}>
          {settingsGroups.map(group => <div className="nav-submenu-group" key={group.label}>
            <span className="submenu-group-label">{group.label}</span>
            {group.items.map(item => <Link key={item.id} role="menuitem" to={`/admin${item.id === "libraries" ? "" : `?section=${item.id}`}`}>{item.label}</Link>)}
          </div>)}
        </div>
      </details>}</nav><details className="user-menu" onPointerDown={closeOtherTopMenus} onToggle={closeOtherTopMenus}>
        <summary className="menu-trigger" aria-label="User menu">{user.login}</summary>
        <div className="user-submenu" role="menu" onClick={closeParentDetails}>
          <button type="button" className="submenu-button" role="menuitem" onClick={() => setUserSettingsOpen(true)}>User settings</button>
          <button type="button" className="submenu-button" role="menuitem" onClick={() => setAboutOpen(true)}>About</button>
          <button type="button" className="logout-button" role="menuitem" onClick={handleLogout}>Logout</button>
        </div>
      </details></header>
    <LanguageWatcher/>
    {userSettingsOpen && <UserSettingsModal user={user} theme={theme} zoom={zoom} streamChunkSize={streamChunkSize} resolvedTheme={resolvedTheme} onThemeChange={setTheme} onZoomChange={setZoom} onStreamChunkSizeChange={setStreamChunkSize} mapTileSettings={mapTileSettings} onMapTileChange={setMapTileSettings} thumb={thumb} onThumbChange={setThumb} onPlayCacheChange={setPlayCache} onUserChanged={setUser} onClose={() => setUserSettingsOpen(false)}/>}
    {aboutOpen && <AboutModal onClose={() => setAboutOpen(false)}/>}
    {routes}
    {dialogLibrary && <LibraryDialog library={dialogLibrary} onClose={() => setDialogLibrary(null)}/>}
  </div></LibraryDialogContext.Provider></ThumbCtx.Provider></StreamChunkSizeCtx.Provider></PlayCacheCtx.Provider></TopMenuCtx.Provider>;
}

// Applies DOM translations for the active language and re-installs them when
// the user switches language.
function LanguageWatcher() {
  const lang = useLanguage();
  useEffect(() => { installDomTranslation(); }, [lang]);
  return null;
}

function NotFound() {
  const location = useLocation();
  return <main className="center not-found" role="main">
    <div className="card settings">
      <p className="eyebrow">404</p>
      <h1>Page not found</h1>
      <p className="muted">No page exists for <code>{location.pathname}</code>.</p>
      <div className="action-row">
        <Link className="button-like active" to="/">Open libraries</Link>
      </div>
    </div>
  </main>;
}

interface Crumb { label:string; to:string|null; current?:boolean; returnToFolderId?:ID; returnToMediaId?:ID }

function folderCrumbName(folder:MediaFolder) {
  if (folder.name) return folder.name;
  const parts = folder.relativePath.split("/").filter(Boolean);
  return parts[parts.length - 1] || folder.relativePath || `Folder ${folder.id}`;
}

// Names of the items the viewer showed, published for the header title.
const VIEWER_ITEM_EVENT = "ml-viewer-item";
const VIEWER_ITEM_NAMES_LIMIT = 200;
const viewerItemNames = new Map<ID, string>();

// The item the viewer showed last. Going Back (a history pop) from the viewer
// to a grid carries no navigation state, so the grid focuses this one instead.
let lastViewerItemId:ID|null = null;
// The folder the folder grid showed last (null for a library's top level).
// Going Back from a subfolder to its parent carries no navigation state, so
// the parent focuses this subfolder instead.
let lastBrowsedFolderId:ID|null = null;
// The folder map shown last and its first geotagged item (oldest first), so
// going up to an ancestor's map (Back or breadcrumb) centres on that item.
let lastFolderMap:{folderId:ID; firstId:ID|null}|null = null;
export function firstGeotaggedItem(items:readonly MapMedia[]):ID|null {
  let best:MapMedia|null = null;
  for (const item of items) {
    if (!parseGPS(item.gps)) continue;
    if (!best || (item.takenAt || "") < (best.takenAt || "") || ((item.takenAt || "") === (best.takenAt || "") && item.relativePath < best.relativePath)) best = item;
  }
  return best ? best.id : null;
}
// The media of the folder timeline shown last. Going up from a subfolder's
// timeline to an ancestor's (Back or a breadcrumb) focuses the first of them
// in the ancestor's order, since a timeline has no folder card to focus.
let lastTimelineItems:{folderId:ID|null; ids:Set<ID>}|null = null;

// The media lists of the last few timelines (library/folder key), so going
// back to one shows it at once instead of waiting seconds for a big list.
const TIMELINE_MEDIA_CACHE_SIZE = 2;
const timelineMediaCache = new Map<string, {media:Media[]; json:string}>();
function rememberTimelineMedia(key:string, media:Media[], json:string) {
  timelineMediaCache.delete(key);
  timelineMediaCache.set(key, {media, json});
  while (timelineMediaCache.size > TIMELINE_MEDIA_CACHE_SIZE) timelineMediaCache.delete(timelineMediaCache.keys().next().value!);
}
export function resetTimelineMediaCacheForTests() { timelineMediaCache.clear(); }

// The subfolder timeline this timeline was left for, fixed per location (read
// before this timeline records its own media as the last shown).
function useReturnTimelineItems(folderId:ID|null) {
  const location = useLocation();
  const navigationType = useNavigationType();
  const ref = useRef<{key:string; ids:Set<ID>|null}|null>(null);
  if (ref.current?.key !== location.key) {
    const handed = (location.state as {returnToFolderId?:ID} | null)?.returnToFolderId != null;
    const last = lastTimelineItems;
    ref.current = {key:location.key, ids:(handed || navigationType === "POP") && last && last.folderId !== folderId ? last.ids : null};
  }
  return ref.current.ids;
}

// The subfolder a folder grid should focus on arrival: the one handed over by
// a breadcrumb link, else on Back the folder shown last. Fixed per location,
// read before this grid records itself as the folder shown last.
function useReturnFolderId():ID|null {
  const location = useLocation();
  const navigationType = useNavigationType();
  const ref = useRef<{key:string; id:ID|null}|null>(null);
  if (ref.current?.key !== location.key) {
    const handed = (location.state as {returnToFolderId?:ID} | null)?.returnToFolderId;
    ref.current = {key:location.key, id:handed ?? (navigationType === "POP" ? lastBrowsedFolderId : null)};
  }
  return ref.current.id;
}

function publishViewerItem(id:ID, name:string) {
  lastViewerItemId = id;
  viewerItemNames.delete(id);
  viewerItemNames.set(id, name);
  while (viewerItemNames.size > VIEWER_ITEM_NAMES_LIMIT) viewerItemNames.delete(viewerItemNames.keys().next().value!);
  window.dispatchEvent(new CustomEvent(VIEWER_ITEM_EVENT, {detail:{id, name}}));
}

// The media a grid should focus on arrival: the one handed over by a breadcrumb
// link, else on Back the item the viewer showed last.
function useReturnMediaId():ID|null {
  const location = useLocation();
  const navigationType = useNavigationType();
  const handed = (location.state as {returnToMediaId?:ID} | null)?.returnToMediaId;
  if (handed != null) return handed;
  return navigationType === "POP" ? lastViewerItemId : null;
}

function consumeReturnMediaId(id:ID) {
  if (lastViewerItemId === id) lastViewerItemId = null;
}

const FOLDER_ENTRIES_TTL_MS = 5000;
type CachedEntries = {promise: Promise<FolderEntries>; expires: number};
const folderEntriesCache = new Map<string, CachedEntries>();

export function resetFolderEntriesCache() {
  folderEntriesCache.clear();
}

function cachedFolderEntries(key: string): Promise<FolderEntries> | undefined {
  const entry = folderEntriesCache.get(key);
  if (!entry) return undefined;
  if (entry.expires > Date.now()) return entry.promise;
  folderEntriesCache.delete(key);
  return undefined;
}

function useFolderEntries(libraryId:number, folderId:number|null, chainOnly = false): FolderEntries | null {
  const key = `${libraryId}/${folderId ?? ""}${chainOnly ? "/chain" : ""}`;
  const [data, setData] = useState<FolderEntries|null>(null);
  useEffect(() => {
    if (!Number.isFinite(libraryId)) return;
    let cancelled = false;
    setData(null);
    let promise = cachedFolderEntries(key);
    if (!promise) {
      const range = chainOnly ? {offset:0, limit:1} : undefined;
      promise = folderId == null
        ? api.entries(libraryId, range).then(entries => ({entries, chain: []}))
        : api.folderEntries(libraryId, folderId, range);
      folderEntriesCache.set(key, {promise, expires: Date.now() + FOLDER_ENTRIES_TTL_MS});
    }
    promise.then(result => { if (!cancelled) setData(result); })
      .catch(() => {
        folderEntriesCache.delete(key);
        if (!cancelled) setData(null);
      });
    return () => { cancelled = true; };
  }, [key]);
  return data;
}

function useBreadcrumb(): Crumb[] | null {
  const location = useLocation();
  const pathname = location.pathname;
  const searchParams = new URLSearchParams(location.search);
  const favoritesMatch = pathname.match(/^\/favorites\/view\/[^/]+$/);
  const favoriteViewMatch = pathname.match(/^\/favorites\/(\d+)$/);
  const rootMatch = pathname.match(/^\/library\/([^/]+)$/);
  const folderMatch = pathname.match(/^\/library\/([^/]+)\/folder\/([^/]+)$/);
  const viewerMatch = pathname.match(/^\/library\/([^/]+)\/view\/([^/]+)$/);
  const timelineMatch = pathname.match(/^\/library\/([^/]+)\/timeline$/);
  const timelineFolderMatch = pathname.match(/^\/library\/([^/]+)\/timeline\/([^/]+)$/);
  const isMap = pathname === "/map";
  // "Open on map" from play mode: /map?item=… plus the context the item was
  // played in (inLibrary+inFolder, or inFavorite), so the title shows its path.
  const mapItemId = isMap && searchParams.get("item") != null ? Number(searchParams.get("item")) : NaN;
  const mapInLibrary = isMap && searchParams.get("inLibrary") ? Number(searchParams.get("inLibrary")) : NaN;
  const mapInFolder = isMap && searchParams.get("inFolder") ? Number(searchParams.get("inFolder")) : null;
  const mapInFavorite = isMap ? searchParams.get("inFavorite") : null;
  const libraryID = Number.isFinite(mapInLibrary) ? mapInLibrary : rootMatch ? Number(rootMatch[1]) : folderMatch ? Number(folderMatch[1]) : viewerMatch ? Number(viewerMatch[1]) : timelineMatch ? Number(timelineMatch[1]) : timelineFolderMatch ? Number(timelineFolderMatch[1]) : isMap && searchParams.get("library") ? Number(searchParams.get("library")) : NaN;
  const folderID = mapInFolder != null ? mapInFolder : folderMatch ? Number(folderMatch[2]) : viewerMatch ? Number(viewerMatch[2]) : timelineFolderMatch ? Number(timelineFolderMatch[2]) : isMap && searchParams.get("folder") ? Number(searchParams.get("folder")) : null;
  const folderData = useFolderEntries(folderID != null ? libraryID : NaN, folderID, true);
  const [libraries, setLibraries] = useState<Library[]|null>(null);
  const [favViewName, setFavViewName] = useState<string|null>(null);
  const [viewerItemName, setViewerItemName] = useState<string|null>(null);
  const favoriteViewerMatch = pathname.match(/^\/favorites\/view\/([^/]+)$/);
  const viewerItemId = favoriteViewerMatch ? Number(favoriteViewerMatch[1]) : viewerMatch && searchParams.get("item") != null ? Number(searchParams.get("item")) : mapItemId;
  // Paging in the viewer changes the URL on every step; the library list and
  // the favorite view name only depend on which library/view is open, so they
  // are not cleared and refetched per item (the title would blank out while
  // the request queued behind image downloads).
  useEffect(() => {
    let cancelled = false;
    if (!Number.isFinite(libraryID)) return;
    api.libraries().then(items => { if (!cancelled) setLibraries(items); }).catch(() => { if (!cancelled) setLibraries(null); });
    return () => { cancelled = true; };
  }, [libraryID]);
  const favViewParam = favoriteViewMatch ? favoriteViewMatch[1] : favoritesMatch ? searchParams.get("viewId") : isMap ? mapInFavorite ?? searchParams.get("favorite") : searchParams.get("fav");
  useEffect(() => {
    let cancelled = false;
    setFavViewName(null);
    const viewParam = favViewParam;
    if (!viewParam) return;
    api.favoriteViews().then(views => {
      if (cancelled) return;
      const v = views.find(x => x.id === Number(viewParam));
      if (v) setFavViewName(v.name);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [favViewParam]);
  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams(location.search);
    const scopedViewer = viewerMatch != null && (params.get("root") != null || ["w","s","e","n"].every(key => params.get(key) != null));
    const favViewer = viewerMatch != null && params.get("fav") != null;
    const mapItem = isMap && Number.isFinite(mapItemId);
    if (!favoriteViewerMatch && !scopedViewer && !favViewer && !mapItem) { setViewerItemName(null); return; }
    if (!Number.isFinite(viewerItemId) || viewerItemId <= 0) { setViewerItemName(null); return; }
    // The viewer publishes the item it shows, so paging updates the title at
    // once; /media/:id is only asked for once the item settled and nobody
    // published it.
    const known = viewerItemNames.get(viewerItemId);
    if (known != null) setViewerItemName(known);
    function onViewerItem(event:Event) {
      const detail = (event as CustomEvent<{id:ID; name:string}>).detail;
      if (detail.id === viewerItemId) setViewerItemName(detail.name);
    }
    window.addEventListener(VIEWER_ITEM_EVENT, onViewerItem);
    const settle = known != null ? undefined : window.setTimeout(() => {
      api.media(viewerItemId).then(media => { if (!cancelled) setViewerItemName(media.name); }).catch(() => undefined);
    }, VIEWER_SETTLE_MS);
    return () => { cancelled = true; window.clearTimeout(settle); window.removeEventListener(VIEWER_ITEM_EVENT, onViewerItem); };
  }, [pathname, location.search]);
  return useMemo(() => {
    if (favoritesMatch) {
      const crumbs: Crumb[] = [{label:"Libraries", to:"/"}, {label:"Favorites", to:"/favorites"}];
      if (favViewName && searchParams.get("viewId")) crumbs.push({label:favViewName, to:`/favorites/${searchParams.get("viewId")}`, returnToMediaId: viewerItemId});
      if (viewerItemName) crumbs.push({label:viewerItemName, to:null, current:true});
      return crumbs;
    }
    if (favoriteViewMatch) {
      if (!favViewName) return null;
      return [{label:"Libraries", to:"/"}, {label:"Favorites", to:"/favorites"}, {label:favViewName, to:null, current:true}];
    }
    if (isMap && mapInFavorite) {
      // Favorite context: Libraries / Favorites / <view> / <file>, as in play mode.
      const crumbs: Crumb[] = [{label:"Libraries", to:"/"}, {label:"Favorites", to:"/favorites"}, {label:favViewName ?? "Favorite view", to:`/map?favorite=${encodeURIComponent(mapInFavorite)}`}];
      if (viewerItemName) crumbs.push({label:viewerItemName, to:null, current:true});
      else crumbs[crumbs.length - 1] = {...crumbs[crumbs.length - 1], current:true};
      return crumbs;
    }
    if (isMap && !Number.isFinite(libraryID) && searchParams.get("favorite")) {
      return [{label:"Libraries", to:"/"}, {label:"Favorites", to:"/favorites"}, {label:favViewName ?? "Favorite view", to:null, current:true}];
    }
    if (isMap) {
      if (!Number.isFinite(libraryID) || !libraries) return null;
      const library = libraries.find(item => item.id === libraryID);
      if (!library) return null;
      const base: Crumb[] = [{label:`Map of ${library.name}`, to:`/map?library=${libraryID}`}];
      if (folderID != null && Number.isFinite(folderID) && folderData?.chain) {
        base.push(...folderData.chain.map((folder, index) => {
          const child = folderData.chain![index + 1];
          const back = Number.isFinite(mapItemId) ? `&focus=${mapItemId}` : child ? `&from=${child.id}` : "";
          return {label:folderCrumbName(folder), to:`/map?library=${libraryID}&folder=${folder.id}${back}`, ...(Number.isFinite(mapItemId) ? {returnToMediaId: mapItemId} : child ? {returnToFolderId: child.id} : {})};
        }));
      }
      if (Number.isFinite(mapItemId) && viewerItemName) {
        base.push({label:viewerItemName, to:null, current:true});
        return base;
      }
      base[base.length - 1] = {...base[base.length - 1], current:true};
      return base;
    }
    if (viewerMatch) {
      const rootParam = searchParams.get("root");
      const bw = searchParams.get("w"), bs = searchParams.get("s"), be = searchParams.get("e"), bn = searchParams.get("n");
      const hasBounds = [bw,bs,be,bn].every(v => v != null);
      if ((rootParam != null || hasBounds) && Number.isFinite(libraryID) && libraries && viewerItemName) {
        const library = libraries.find(item => item.id === libraryID);
        if (!library) return null;
        const fromTimeline = rootParam != null;
        const favParam = searchParams.get("fav");
        const favSuffix = favParam ? `?fav=${encodeURIComponent(favParam)}` : "";
        const origin = fromTimeline
          ? `/library/${libraryID}/timeline${rootParam !== "all" ? `/${rootParam}` : ""}${favSuffix}`
          : `/map?library=${libraryID}&w=${bw}&s=${bs}&e=${be}&n=${bn}`;
        const base: Crumb[] = [{label: fromTimeline ? "Timeline of Libraries" : `Map of ${library.name}`, to: fromTimeline ? "/" : origin}];
        if (favParam) base.push({label:"Favorites", to:"/favorites"}, {label:favViewName ?? "Favorite view", to:`/favorites/${favParam}`});
        if (fromTimeline) base.push({label:library.name, to:origin});
        if (folderID != null && Number.isFinite(folderID) && folderData?.chain) {
          base.push(...folderData.chain.map(folder => ({label:folderCrumbName(folder), to: fromTimeline ? `/library/${libraryID}/timeline/${folder.id}${favSuffix}` : `/map?library=${libraryID}&folder=${folder.id}${Number.isFinite(viewerItemId) ? `&focus=${viewerItemId}` : ""}`, ...(!fromTimeline ? {returnToMediaId: viewerItemId} : {})})));
        }
        // Coming back from the timeline viewer must land on the item that was
        // open: every timeline crumb (the library and each folder of the chain)
        // lists it, so each carries it in the navigation state.
        if (fromTimeline) {
          for (const [index, crumb] of base.entries()) {
            if (crumb.to?.startsWith(`/library/${libraryID}/timeline`)) base[index] = {...crumb, returnToMediaId: viewerItemId};
          }
        }
        base.push({label:viewerItemName, to:null, current:true});
        return base;
      }
    }
    if (!Number.isFinite(libraryID) || !libraries) return null;
    const library = libraries.find(item => item.id === libraryID);
    const timeline = timelineMatch || timelineFolderMatch;
    const favParam = searchParams.get("fav");
    const favSuffix = favParam ? `?fav=${encodeURIComponent(favParam)}` : "";
    const base: Crumb[] = [{label: timeline ? "Timeline of Libraries" : "Libraries", to:"/"}];
    if (favParam) base.push({label:"Favorites", to:"/favorites"}, {label:favViewName ?? "Favorite view", to:`/favorites/${favParam}`});
    if (library) base.push({label:library.name, to:(timeline ? `/library/${libraryID}/timeline` : `/library/${libraryID}`) + favSuffix, ...(folderID != null && folderData?.chain?.length ? {returnToFolderId: folderData.chain[0].id} : {})});
    if (folderID != null && Number.isFinite(folderID) && folderData?.chain) {
      const chain = folderData.chain;
      base.push(...chain.map((folder, index) => ({label:folderCrumbName(folder), to:(timeline ? `/library/${libraryID}/timeline/${folder.id}` : `/library/${libraryID}/folder/${folder.id}`) + favSuffix, ...(chain[index + 1] ? {returnToFolderId: chain[index + 1].id} : {})})));
    }
    // The viewer keeps the item it is showing in the navigation state, so a
    // breadcrumb click back into the folder list focuses that same item
    // instead of dropping the user at the top of an unpositioned grid.
    if (viewerMatch && Number.isFinite(viewerItemId) && viewerItemId > 0 && base.length > 0 && base[base.length - 1].to) {
      base[base.length - 1] = {...base[base.length - 1], returnToMediaId: viewerItemId};
    }
    if (viewerMatch && favParam && viewerItemName) {
      base.push({label:viewerItemName, to:null, current:true});
      return base;
    }
    if ((rootMatch || folderMatch || timeline) && base.length > 0) base[base.length - 1] = {...base[base.length - 1], current:true};
    return base;
  }, [libraries, favViewName, viewerItemName, folderData, location]);
}

function closeParentDetails(event:MouseEvent<HTMLElement>) {
  event.currentTarget.closest("details")?.removeAttribute("open");
}

// Where the last mouse press started. Selecting text in a dialog field and
// releasing the button outside the panel fires `click` on the backdrop (the
// common ancestor), which must not close the dialog: only a press that both
// starts and ends on the backdrop does.
let lastPressTarget:EventTarget|null = null;
if (typeof document !== "undefined") document.addEventListener("mousedown", event => { lastPressTarget = event.target; }, true);

function closeOnBackdropClick(event:MouseEvent<HTMLElement>, close:()=>void) {
  const pressed = lastPressTarget;
  lastPressTarget = null;
  if (event.target !== event.currentTarget) return;
  if (pressed && pressed !== event.currentTarget) return;
  close();
}

export const POPUP_TIMEOUT_MS = 10_000;

function popupStack():HTMLElement {
  let stack = document.getElementById("popup-stack");
  if (!stack) {
    stack = document.createElement("div");
    stack.id = "popup-stack";
    stack.className = "popup-stack";
    document.body.appendChild(stack);
  }
  return stack;
}

// Common transient error message for forms and dialogs: a popup in a fixed stack
// at the bottom of the screen (it never pushes or covers the form's controls) that
// closes itself after POPUP_TIMEOUT_MS or on its × button. Closing calls onClose so
// the owner clears its error state, and the same error shows again when repeated.
export function ErrorPopup({message, onClose}:{message:string; onClose?:()=>void}) {
  const [hidden, setHidden] = useState(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    setHidden(false);
    if (!message) return;
    const timer = window.setTimeout(() => { setHidden(true); closeRef.current?.(); }, POPUP_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [message]);
  if (!message || hidden) return null;
  return createPortal(<div className="error-popup" role="alert">
    <span className="error-popup-text">{message}</span>
    <button type="button" className="error-popup-close" aria-label="Dismiss" onClick={() => { setHidden(true); onClose?.(); }}>×</button>
  </div>, popupStack());
}

type SettingsSection = "network" | "mail" | "thumbnails" | "libraries" | "hidden" | "users" | "jobs" | "logs" | "database" | "map";

const settingsSections: Record<SettingsSection, {label:string; description:string}> = {
  libraries: {label:"Libraries", description:"Add, rename, delete, scan, and refresh thumbnails"},
  hidden: {label:"Hidden folders", description:"Folders left out of their parent, timelines and maps"},
  users: {label:"Users", description:"Create users, manage roles, and login timeout"},
  thumbnails: {label:"Thumbnails", description:"Image and video thumbnail settings"},
  mail: {label:"Mail", description:"Outbound email for password resets"},
  network: {label:"Network", description:"HTTP, HTTPS, DNS, and certificates"},
  jobs: {label:"Jobs", description:"Background jobs, scheduler, and retention"},
  logs: {label:"Logs", description:"Configure and view application logs"},
  database: {label:"Database", description:"Maintenance, shrink, and Emby import"},
  map: {label:"Map settings", description:"Map tiles and POI provider keys"},
};

const settingsGroups: Array<{label:string; items:Array<{id:SettingsSection; label:string; description:string}>}> = [
  {label:"Media", items:(["libraries", "hidden", "thumbnails"] as SettingsSection[]).map(settingsItem)},
  {label:"Access", items:(["users"] as SettingsSection[]).map(settingsItem)},
  {label:"System", items:(["network", "map", "mail", "logs"] as SettingsSection[]).map(settingsItem)},
  {label:"Jobs", items:(["jobs"] as SettingsSection[]).map(settingsItem)},
  {label:"Database", items:(["database"] as SettingsSection[]).map(settingsItem)},
];

function settingsItem(id:SettingsSection) {
  return {id, ...settingsSections[id]};
}

function AdminPanel() {
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedSection = searchParams.get("section");
  const initialSection: SettingsSection = isSettingsSection(requestedSection) ? requestedSection : "libraries";
  const [section, setSection] = useState<SettingsSection>(initialSection);
  useEffect(() => {
    if (isSettingsSection(requestedSection)) {
      setSection(requestedSection);
    }
  }, [requestedSection]);
  function selectSection(next: SettingsSection) {
    setSection(next);
    setSearchParams(next === "libraries" ? {} : {section: next});
  }
  return <main><h1>Admin panel</h1><div className="settings-layout">
    <aside className="settings-menu" aria-label="Admin panel sections">
      <div className="settings-menu-header">
        <h2>Sections</h2>
        <p>Grouped by media, system, and import tasks</p>
      </div>
      {settingsGroups.map(group => <div className="settings-menu-group" key={group.label}>
        <h3>{group.label}</h3>
        {group.items.map(item => <button key={item.id} className={section === item.id ? "active" : ""} aria-label={item.label} onClick={() => selectSection(item.id)}>
          <span>{item.label}</span>
          <small>{item.description}</small>
        </button>)}
      </div>)}
    </aside>
    <section className="settings-content">
      <StopServerButton/>
      {section === "database" ? <DatabaseMaintenanceSection/>
        : section === "hidden" ? <HiddenFoldersSection/>
        : section === "network" || section === "map" || section === "mail" || section === "thumbnails" || section === "jobs"
          ? <><AdminSettings section={section}/>{section === "thumbnails" && <ThumbnailCleanupAction/>}</>
          : <LibraryManagement activeSection={section}/>}
    </section>
  </div></main>;
}

function StopServerButton() {
  const [stopping, setStopping] = useState<""|"docker"|"signal">("");
  const [error, setError] = useState("");
  async function stop(mode:"docker"|"signal") {
    const message = mode === "docker"
      ? "Stop the Docker container now? Restart it later with sh deploy/start.sh local-build or docker compose -f deploy/compose.yaml up -d api."
      : "Stop only the server process now? In Docker with restart policy, this can start again automatically.";
    if (!window.confirm(translateMessage(message))) return;
    setStopping(mode); setError("");
    try { await api.shutdown(mode); } catch (cause) { setError((cause as Error).message); setStopping(""); }
  }
  return <div className="settings-top-actions">
    <div>
      <strong>Server lifecycle</strong>
      <small>Docker stop is for Compose deployment. Process stop is for container-less deployment or restart testing.</small>
      <ErrorPopup message={error} onClose={() => setError("")}/>
    </div>
    <div className="settings-stop-buttons">
      <button type="button" className="danger" disabled={stopping !== ""} onClick={() => void stop("docker")}>{stopping === "docker" ? "Stopping container…" : "Stop Docker container"}</button>
      <button type="button" className="secondary" disabled={stopping !== ""} onClick={() => void stop("signal")}>{stopping === "signal" ? "Stopping process…" : "Stop server process"}</button>
    </div>
  </div>;
}

function DatabaseVacuumAction() {
  const [busy, setBusy] = useState(false);
  const [started, setStarted] = useState(false);
  const [error, setError] = useState("");
  async function run() {
    const message = "Compact the database file now? It runs in the background and briefly locks the database while the compacted file is written.";
    if (!window.confirm(translateMessage(message))) return;
    setBusy(true); setStarted(false); setError("");
    try {
      await api.vacuumDatabase();
      setStarted(true);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return <div className="settings-top-actions">
    <div>
      <strong>Database maintenance</strong>
      <small>Reclaims space freed by deleted libraries, users, media, and finished job history.</small>
      {started && <p className="success">Vacuum started in the background. Track it in the job list below.</p>}
      <ErrorPopup message={error} onClose={() => setError("")}/>
    </div>
    <div className="settings-stop-buttons">
      <button type="button" className="secondary" disabled={busy} onClick={() => void run()}>{busy ? "Compacting…" : "Compact database now"}</button>
    </div>
  </div>;
}

function ThumbnailCleanupAction() {
  const [busy, setBusy] = useState(false);
  const [started, setStarted] = useState(false);
  const [error, setError] = useState("");
  async function run() {
    setBusy(true); setStarted(false); setError("");
    try {
      await api.cleanupOrphanThumbnails();
      setStarted(true);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return <div className="settings-top-actions">
    <div>
      <strong>Thumbnail cleanup</strong>
      <small>Deletes leftover thumbnail files of media and folders that are no longer in the library. Thumbnails in use are kept.</small>
      {started && <p className="success">Thumbnail cleanup started in the background. Track it in the Jobs section.</p>}
      <ErrorPopup message={error} onClose={() => setError("")}/>
    </div>
    <div className="settings-stop-buttons">
      <button type="button" className="secondary" disabled={busy} onClick={() => void run()}>Clean up thumbnails now</button>
    </div>
  </div>;
}

function isSettingsSection(value:string|null): value is SettingsSection {
  return value === "network" || value === "mail" || value === "thumbnails" || value === "libraries" || value === "hidden" || value === "users" || value === "jobs" || value === "logs" || value === "database" || value === "map";
}

function LoginTimeoutField() {
  const [hours, setHours] = useState(720);
  const [allSettings, setAllSettings] = useState<import("./api").AdminSettings|null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => { api.settings().then(value => { setHours(value.sessionMaxAgeHours); setAllSettings(value); }).catch(() => {}); }, []);
  useEffect(() => {
    if (!allSettings) return;
    let cancelled = false;
    setSaving(true);
    const timeout = window.setTimeout(() => {
      api.updateSettings({...allSettings, sessionMaxAgeHours: hours}).then(() => { if (!cancelled) setSaving(false); }).catch(() => { if (!cancelled) setSaving(false); });
    }, 600);
    return () => { cancelled = true; window.clearTimeout(timeout); };
  }, [allSettings, hours]);
  return <div className="card settings"><h2>Login timeout</h2>
    <label>Remember login, hours<input type="number" min="1" max="8760" value={hours} onChange={event => setHours(Number(event.target.value))} required/></label>
    <small><span>Controls the HttpOnly login cookie and JWT expiration. Default is 720 hours, about 30 days.</span> {saving && <span>Saving…</span>}</small>
  </div>;
}

function LibraryManagement({activeSection}:{activeSection:SettingsSection}) {
  const { dialogLibrary, setDialogLibrary } = useLibraryDialog();
  const navigate = useNavigate();
  const [libraries, setLibraries] = useState<Library[]>([]);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [roots, setRoots] = useState([{path:""}]);
  const [watch, setWatch] = useState(false);
  const [scanNow, setScanNow] = useState(true);
  const [pickingRoot, setPickingRoot] = useState<number|null>(null);
  const [filesystem, setFilesystem] = useState<FilesystemListing|null>(null);
  const [filesystemError, setFilesystemError] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [deleting, setDeleting] = useState<Library|null>(null);
  const [moving, setMoving] = useState<Library|null>(null);
  // Reload whenever the library dialog opens, saves or closes, so the rows (and
  // the library handed to the next Edit) never lag behind a saved root list.
  useEffect(() => { loadLibraries(); }, [dialogLibrary]);
  async function loadLibraries() {
    const items = await api.libraries();
    setLibraries(items);
  }
  function startAdd() {
    setAdding(true); setName(""); setRoots([{path:""}]); setWatch(false); setError(""); setNotice(""); setScanNow(true);
  }
  function closeModal() {
    setAdding(false); setError(""); setNotice(""); closePicker();
  }
  function startDelete(library:Library) {
    setDeleting(library); setError(""); setNotice("");
  }
  function startMove(library:Library) {
    setMoving(library); setError(""); setNotice("");
  }
  function updateRoot(index:number, value:string) {
    setRoots(current => current.map((root, i) => i === index ? {...root, path:value} : root));
  }
  function addRoot() {
    setRoots(current => [...current, {path:""}]);
  }
  function removeRoot(index:number) {
    setRoots(current => current.filter((_, i) => i !== index));
  }
  async function openPicker(index:number, path = roots[index]?.path ?? "") {
    setPickingRoot(index); setFilesystemError("");
    try {
      setFilesystem(await api.filesystem(path));
    } catch (cause) {
      setFilesystem(null); setFilesystemError((cause as Error).message);
    }
  }
  function closePicker() {
    setPickingRoot(null); setFilesystem(null); setFilesystemError("");
  }
  function selectPickerPath(path:string) {
    if (pickingRoot == null) return;
    updateRoot(pickingRoot, path);
    closePicker();
  }
  function selectPickerPaths(paths:string[]) {
    if (pickingRoot == null) return;
    setRoots(current => fillRoots(current, pickingRoot, paths));
    closePicker();
  }
  async function confirmDelete() {
    if (!deleting) return;
    setBusy(true); setError("");
    try {
      await api.deleteLibrary(deleting.id);
      setNotice(`Library "${deleting.name}" deleted. Unshared items were removed from the database.`);
      setDeleting(null);
      await loadLibraries();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError("");
    const cleanedRoots = roots.map(root => ({path:root.path.trim()})).filter(root => root.path);
    try {
      const library = await api.createLibrary({name:name.trim(), watch, roots:cleanedRoots});
      if (scanNow) void api.scanLibrary(library.id).catch(cause => setError((cause as Error).message));
      await loadLibraries();
      closeModal();
      setNotice(scanNow ? "Library saved. Scan started in background; thumbnails will start after scan." : "Library added.");
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return <div className="card library-page">
    {activeSection === "libraries" && <>
      <div className="panel-title"><div><h2>Libraries</h2><p>Review your collections and open a library directly.</p></div><button onClick={startAdd}>Add</button></div>
      {notice && <p className="success">{notice}</p>}
      <div className="library-table">{libraries.map(library =>
        <div className="library-row admin-library" key={library.id}>
          <button className="library-glyph" aria-label={`Open library ${library.name}`} onClick={() => navigate(`/library/${library.id}`)}><span className="folder">▰</span></button>
          <button type="button" className="library-name-button" onClick={() => navigate(`/library/${library.id}`)}>
            <strong>{library.name}</strong>
            <small>{libraryRootName(library)}{library.watch ? " · Auto-refresh on" : ""}</small>
          </button>
          <CardMenu ariaLabel={`Edit library ${library.name}`} onOpen={() => setDialogLibrary(library)}/>
          <button type="button" className="secondary row-action" onClick={() => startMove(library)}>Move</button>
          <button type="button" className="danger row-action" disabled={busy} onClick={() => startDelete(library)}>Delete</button>
        </div>)}
        {libraries.length === 0 && <div className="empty-state"><h2>No libraries yet</h2><p>Use the Add button above to create the first library.</p></div>}
      </div>
    </>}
    {activeSection === "users" && <><LoginTimeoutField/><UserManagement/></>}
    {activeSection === "logs" && <><AdminSettings section="logs"/><LogViewer/></>} 
    {moving && <MoveRootModal library={moving} onMoved={(_updated, result) => { loadLibraries(); setNotice(`Updated ${result.folders} folder paths and ${result.media} media paths. No scan was started.`); }} onClose={() => setMoving(null)}/>}
    {deleting && <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={`Delete library ${deleting.name}`}>
      <div className="card settings modal">
        <div className="panel-title"><h2>Delete library</h2><button type="button" className="secondary" onClick={() => setDeleting(null)}>Close</button></div>
        <p>Delete <strong>{deleting.name}</strong>?</p>
        <p className="muted">Items and folders that are not reachable from other libraries will be removed from the database. Files on disk are not deleted.</p>
        <ErrorPopup message={error} onClose={() => setError("")}/>
        <div className="action-row">
          <button type="button" className="danger" disabled={busy} onClick={confirmDelete}>Delete library</button>
          <button type="button" className="secondary" disabled={busy} onClick={() => setDeleting(null)}>Cancel</button>
        </div>
      </div>
    </div>}
    {adding && <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Add library" onClick={event => closeOnBackdropClick(event, closeModal)}>
      <form className="card settings modal" onSubmit={submit}>
        <div className="panel-title"><h2>Add library</h2><button type="button" className="secondary" onClick={closeModal}>Close</button></div>
        <div className="form-row">
          <label>Library name<input value={name} onChange={event => setName(event.target.value)} placeholder="Family photos" required/></label>
          <label className="check"><input type="checkbox" checked={scanNow} onChange={event => setScanNow(event.target.checked)}/> Scan after saving</label>
          <label className="check"><input type="checkbox" checked={watch} onChange={event => setWatch(event.target.checked)}/> Watch for changes</label>
        </div>
        <p className="muted">Watching watches every root of this library for file changes.</p>
        <div className="root-list">{roots.map((root, index) =>
          <div className="root-row" key={index}>
            <label>Root path<input value={root.path} onChange={event => updateRoot(index, event.target.value)} placeholder="family/photos" required/></label>
            <div className="root-row-actions">
              <button type="button" className="secondary" onClick={() => openPicker(index)}>Browse</button>
              <button type="button" className="secondary" disabled={roots.length <= 1} onClick={() => removeRoot(index)}>Remove</button>
            </div>
          </div>)}</div>
        <button type="button" className="secondary" onClick={addRoot}>Add root folder</button>
        <ErrorPopup message={error} onClose={() => setError("")}/>
        <button disabled={busy}>{busy ? "Saving…" : "Create library"}</button>
      </form>
      {pickingRoot != null && <DirectoryPickerModal title="Choose root folder" filesystem={filesystem} error={filesystemError} onOpen={path => openPicker(pickingRoot, path)} onSelect={selectPickerPath} onSelectMany={selectPickerPaths} onClose={closePicker}/>}
    </div>}
  </div>;
}

// Checked picker folders: the first fills the row the picker was opened from,
// the rest become new rows after it; paths already listed are skipped.
export function fillRoots<T extends {path:string}>(roots:T[], index:number, paths:string[]):(T|{path:string})[] {
  const taken = new Set(roots.filter((_, i) => i !== index).map(root => root.path.trim()));
  const fresh = paths.filter((path, i) => !taken.has(path) && paths.indexOf(path) === i);
  if (fresh.length === 0) return roots;
  return [...roots.slice(0, index), {...roots[index], path:fresh[0]}, ...fresh.slice(1).map(path => ({path})), ...roots.slice(index + 1)];
}

// The admin row leads with the library name and shows the root folder it points
// at underneath, since that root path is what a Move action relocates.
function libraryRootName(library:Library) {
  const paths = (library.roots ?? []).map(root => root.path).filter((path): path is string => Boolean(path));
  if (paths.length === 0) return "No root folder";
  return paths.length === 1 ? paths[0] : `${paths[0]} +${paths.length - 1} more`;
}

// Library actions dialog: every per-library action lives here behind the
// library's Edit button. Statistics sit in the footer so they stay visible
// while switching tabs; Delete stays in the admin row menu.
function LibraryDialog({library, onClose}:{library:Library; onClose:()=>void}) {
  const { setDialogLibrary, canManage } = useLibraryDialog();
  const [tab, setTab] = useState(0);
  const [name, setName] = useState(library.name);
  const [watch, setWatch] = useState(Boolean(library.watch));
  const [roots, setRoots] = useState<{id?:ID; path:string}[]>(() => (library.roots ?? []).map(root => ({id:root.id, path:root.path ?? ""})));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pickingRoot, setPickingRoot] = useState<number|null>(null);
  const [filesystem, setFilesystem] = useState<FilesystemListing|null>(null);
  const [filesystemError, setFilesystemError] = useState("");
  const [movingRoot, setMovingRoot] = useState<string|null>(null);
  const [refreshing, setRefreshing] = useState<"" | "thumbs" | "metadata">("");
  const edited = useRef(false);
  // The library handed in may come from a list loaded earlier; saving that stale
  // root list would drop roots added since. Start from the stored library instead.
  useEffect(() => {
    let alive = true;
    api.libraries().then(items => {
      const fresh = items.find(item => item.id === library.id);
      if (!alive || !fresh || edited.current) return;
      setName(fresh.name);
      setWatch(Boolean(fresh.watch));
      setRoots((fresh.roots ?? []).map(root => ({id:root.id, path:root.path ?? ""})));
    }).catch(() => { /* keep what was handed in */ });
    return () => { alive = false; };
  }, [library.id]);
  function openTab(next:number) { setError(""); setNotice(""); setTab(next); }
  function updateRootPath(index:number, value:string) {
    edited.current = true;
    setRoots(current => current.map((root, i) => i === index ? {...root, path:value} : root));
  }
  function addRoot() {
    edited.current = true;
    setRoots(current => [...current, {path:""}]);
  }
  function removeRoot(index:number) {
    edited.current = true;
    setRoots(current => current.filter((_, i) => i !== index));
  }
  async function openPicker(index:number, path = roots[index]?.path ?? "") {
    setPickingRoot(index); setFilesystemError("");
    try {
      setFilesystem(await api.filesystem(path));
    } catch (cause) {
      setFilesystem(null); setFilesystemError((cause as Error).message);
    }
  }
  function closePicker() {
    setPickingRoot(null); setFilesystem(null); setFilesystemError("");
  }
  function selectPickerPath(path:string) {
    if (pickingRoot == null) return;
    updateRootPath(pickingRoot, path);
    closePicker();
  }
  function selectPickerPaths(paths:string[]) {
    if (pickingRoot == null) return;
    edited.current = true;
    setRoots(current => fillRoots(current, pickingRoot, paths));
    closePicker();
  }
  function applyLibrary(saved:Library) {
    setDialogLibrary(saved);
    setName(saved.name);
    setWatch(Boolean(saved.watch));
    setRoots((saved.roots ?? []).map(root => ({id:root.id, path:root.path ?? ""})));
  }
  async function save() {
    setBusy(true); setError(""); setNotice("");
    const cleanedRoots = roots.map(root => ({path:root.path.trim()})).filter(root => root.path);
    const added = roots.some(root => root.id == null && root.path.trim());
    try {
      const saved = await api.updateLibrary(library.id, {name:name.trim(), watch, roots:cleanedRoots});
      edited.current = false;
      applyLibrary(saved);
      if (added) {
        await api.scanLibrary(library.id);
        setNotice("Library saved. Scan started in background; thumbnails will start after scan.");
      } else {
        setNotice("Library saved.");
      }
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function startMoveRoot(oldPath:string) {
    setMovingRoot(oldPath);
  }
  async function refreshContent() {
    setBusy(true); setError(""); setNotice("");
    try {
      await api.scanLibrary(library.id);
      setNotice("Scan started in background. Thumbnails will start after scan.");
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function refreshThumbs(recreateExisting:boolean, foldersOnly?:boolean) {
    setBusy(true); setError("");
    try {
      await api.createThumbnails(library.id, {recreateExisting, foldersOnly});
      setRefreshing("");
      setNotice(recreateExisting ? "Thumbnail recreation started in background." : "Thumbnail creation for missing thumbnails started in background.");
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function refreshMetadata(recreateExisting:boolean, updateGps:boolean, updateTakenAt:boolean) {
    setBusy(true); setError("");
    try {
      await api.metadataRenew(library.id, {recreateExisting, updateGps, updateTakenAt});
      setRefreshing("");
      setNotice("Metadata renewal started in background.");
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={`Library actions ${library.name}`} onClick={event => closeOnBackdropClick(event, onClose)}>
    <div className="card settings modal library-dialog" onClick={event => event.stopPropagation()}>
      <div className="panel-title"><h2>{library.name}</h2><button type="button" className="secondary" onClick={onClose}>Close</button></div>
      {canManage && <div className="dialog-tabs" role="tablist" aria-label="Library actions">
        <button type="button" role="tab" aria-selected={tab===0} className={tab===0?"active":""} onClick={() => openTab(0)}>Root folders</button>
        <button type="button" role="tab" aria-selected={tab===1} className={tab===1?"active":""} onClick={() => openTab(1)}>Rights per users</button>
        <button type="button" role="tab" aria-selected={tab===2} className={tab===2?"active":""} onClick={() => openTab(2)}>Refresh actions</button>
      </div>}
      {canManage && tab===0 && <div className="dialog-tab-content" role="tabpanel">
        <div className="form-row">
          <label>Library name<input value={name} onChange={event => { edited.current = true; setName(event.target.value); }} required/></label>
          <label className="check"><input type="checkbox" checked={watch} onChange={event => { edited.current = true; setWatch(event.target.checked); }}/> Watch for changes</label>
        </div>
        <p className="muted">Watching is a library setting: when on, every root below is watched for file changes.</p>
        <div className="root-list">{roots.map((root, index) =>
          <div className="root-row" key={index}>
            <label>Root path<input value={root.path} readOnly={root.id != null} onChange={event => updateRootPath(index, event.target.value)} placeholder="/media/path" required/></label>
            <div className="root-row-actions">
              {root.id == null && <button type="button" className="secondary" onClick={() => openPicker(index)}>Browse</button>}
              <button type="button" className="secondary" onClick={() => startMoveRoot(root.path)}>Move path…</button>
              <button type="button" className="secondary" disabled={roots.length <= 1} onClick={() => removeRoot(index)}>Remove</button>
            </div>
            {root.id != null && <small className="muted">An existing root keeps its stored folder and media paths. Use Move path… to relocate it; typing a new path here would only add a second, empty root.</small>}
          </div>)}</div>
        <button type="button" className="secondary" onClick={addRoot}>Add root folder</button>
        <div className="action-row">
          <button type="button" disabled={busy} onClick={() => void save()}>{busy ? "Saving…" : "Save changes"}</button>
        </div>
      </div>}
      {canManage && tab===1 && <div className="dialog-tab-content" role="tabpanel"><LibraryAccessEditor library={library}/></div>}
      {canManage && tab===2 && <div className="dialog-tab-content" role="tabpanel">
        <div className="action-row">
          <button type="button" disabled={busy} onClick={() => void refreshContent()}>Refresh content</button>
          <button type="button" disabled={busy} onClick={() => setRefreshing("thumbs")}>Refresh thumbnails…</button>
          <button type="button" disabled={busy} onClick={() => setRefreshing("metadata")}>Refresh metadata…</button>
        </div>
      </div>}
      <ErrorPopup message={error} onClose={() => setError("")}/>
      {notice && <p className="success">{notice}</p>}
      <div className="dialog-footer">
        <InlineStatsLine key={`${library.id}-${library.name}`} load={() => api.libraryStats(library.id)}/>
      </div>
    </div>
    {pickingRoot != null && <DirectoryPickerModal title="Choose root folder" filesystem={filesystem} error={filesystemError} onOpen={path => openPicker(pickingRoot, path)} onSelect={selectPickerPath} onSelectMany={selectPickerPaths} onClose={closePicker}/>}
    {movingRoot && <MoveRootModal library={library} oldPath={movingRoot} onMoved={(updated, result) => { applyLibrary(updated); setNotice(`Updated ${result.folders} folder paths and ${result.media} media paths. No scan was started.`); }} onClose={() => setMovingRoot(null)}/>}
    {refreshing === "thumbs" && <ThumbnailRefreshModal title={library.name} busy={busy} error={error} onClose={() => setRefreshing("")} onRefresh={(recreateExisting, foldersOnly) => void refreshThumbs(recreateExisting, foldersOnly)}/>}
    {refreshing === "metadata" && <MetadataRefreshModal title={library.name} busy={busy} error={error} onClose={() => setRefreshing("")} onRefresh={(recreateExisting, updateGps, updateTakenAt) => void refreshMetadata(recreateExisting, updateGps, updateTakenAt)}/>}
  </div>;
}

// Relocating a root is inherently per-root, so this modal lives outside the
// library dialog: the admin row's Move button and the dialog's per-root
// "Move path…" both open it. `oldPath` pre-selects the root when the caller
// already knows which one to move; otherwise the modal asks.
function MoveRootModal({library, oldPath, onMoved, onClose}:{library:Library; oldPath?:string; onMoved:(updated:Library, result:LibraryPathMoveResult)=>void; onClose:()=>void}) {
  const rootPaths = (library.roots ?? []).map(root => root.path).filter((path): path is string => Boolean(path));
  const [selected, setSelected] = useState(oldPath ?? rootPaths[0] ?? "");
  const [newPath, setNewPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  function choose(path:string) {
    setSelected(path); setNewPath(""); setError("");
  }
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || !newPath.trim()) return;
    setBusy(true); setError("");
    try {
      const result = await api.moveLibraryPath(library.id, {oldPath:selected, newPath:newPath.trim()});
      onMoved({...library, roots:(library.roots ?? []).map(root => root.path === selected ? {...root, path:newPath.trim()} : root)}, result);
      onClose();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return <div className="modal-backdrop nested" role="dialog" aria-modal="true" aria-label={`Move root path ${selected}`} onClick={event => closeOnBackdropClick(event, onClose)}>
    <form className="card settings modal" onSubmit={submit}>
      <div className="panel-title"><h2>Move root path</h2><button type="button" className="secondary" onClick={onClose}>Close</button></div>
      <p>Update <strong>{library.name}</strong> after the files behind this root have already been moved.</p>
      {rootPaths.length === 0 && <p className="muted">This library has no stored root path to move.</p>}
      {rootPaths.length > 1 && <label>Root to move<select value={selected} onChange={event => choose(event.target.value)}>
        {rootPaths.map(path => <option key={path} value={path}>{path}</option>)}
      </select></label>}
      <label>Old base path<input value={selected} readOnly/></label>
      <label>New base path<input value={newPath} onChange={event => setNewPath(event.target.value)} placeholder="/media/new-root-path" required/></label>
      <p className="muted">This rewrites stored folder and media paths only. It does not move files or start a scan.</p>
      <ErrorPopup message={error} onClose={() => setError("")}/>
      <button disabled={busy || !selected || !newPath.trim()}>{busy ? "Updating paths…" : "Update database paths"}</button>
    </form>
  </div>;
}

// Folder picker. The path box takes a pasted path (Enter or Open jumps there);
// with onSelectMany, subfolders get checkboxes that persist while browsing so
// several roots can be added at once.
function DirectoryPickerModal({title,filesystem,error,onOpen,onSelect,onSelectMany,onClose}:{title:string; filesystem:FilesystemListing|null; error:string; onOpen:(path:string)=>void; onSelect:(path:string)=>void; onSelectMany?:(paths:string[])=>void; onClose:()=>void}) {
  const [typed, setTyped] = useState(filesystem?.path ?? "");
  const [checked, setChecked] = useState<string[]>([]);
  // Follow the listed folder unless the user is typing or pasting a path.
  const typing = useRef(false);
  useEffect(() => { if (filesystem && !typing.current) setTyped(filesystem.path); }, [filesystem?.path]);
  function go(event?:FormEvent) {
    event?.preventDefault();
    const path = typed.trim();
    typing.current = false;
    if (path) onOpen(path);
  }
  function toggle(path:string) {
    setChecked(current => current.includes(path) ? current.filter(item => item !== path) : [...current, path]);
  }
  return <div className="modal-backdrop nested" role="dialog" aria-modal="true" aria-label={title} onClick={event => closeOnBackdropClick(event, onClose)}>
    <div className="card settings modal file-picker">
      <div className="panel-title"><div><h2>{title}</h2><p>Folders visible to the api process user</p></div><button type="button" onClick={onClose}>Close</button></div>
      <ErrorPopup message={error}/>
      <form className="picker-go" onSubmit={go}>
        <input aria-label="Folder path" value={typed} onChange={event => { typing.current = true; setTyped(event.target.value); }} placeholder="/media/…" spellCheck={false}/>
        <button type="submit" className="secondary">Open</button>
      </form>
      {filesystem && <>
        <div className="picker-path"><span>{filesystem.path}</span><button type="button" onClick={() => onSelect(filesystem.path)}>Select this folder</button></div>
        {onSelectMany && checked.length > 0 && <div className="picker-checked">
          <span>{`${checked.length} folders checked`}</span>
          <button type="button" className="secondary" onClick={() => setChecked([])}>Clear</button>
          <button type="button" onClick={() => onSelectMany(checked)}>Add checked</button>
        </div>}
        <div className="file-list">
          {filesystem.parent && <button type="button" className="file-row" onClick={() => onOpen(filesystem.parent)}>../</button>}
          {filesystem.directories.map(directory =>
            <div className={`file-row${onSelectMany ? " checkable" : ""}`} key={directory.path}>
              {onSelectMany && <input type="checkbox" aria-label={`Check ${directory.name}`} checked={checked.includes(directory.path)} onChange={() => toggle(directory.path)}/>}
              <button type="button" className="file-main" onClick={() => onOpen(directory.path)}>▰ {directory.name}</button>
              <button type="button" className="secondary" onClick={() => onSelect(directory.path)}>Select</button>
            </div>)}
          {filesystem.directories.length === 0 && <p className="muted">No subfolders here.</p>}
        </div>
      </>}
    </div>
  </div>;
}

function UserManagement() {
  const [users, setUsers] = useState<User[]>([]);
  const [login, setLogin] = useState("");
  const [role, setRole] = useState<Role>("regular");
  const [password, setPassword] = useState("");
  const [editing, setEditing] = useState<User|null>(null);
  const [editLogin, setEditLogin] = useState("");
  const [editRole, setEditRole] = useState<Role>("regular");
  const [editPassword, setEditPassword] = useState("");
  const [accessUser, setAccessUser] = useState<User|null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  function load() {
    api.users().then(setUsers).catch(cause => setError((cause as Error).message));
  }
  useEffect(load, []);
  function startEdit(user:User) {
    setEditing(user); setEditLogin(user.login); setEditRole(user.role); setEditPassword(""); setError("");
  }
  async function create(event:FormEvent) {
    event.preventDefault();
    setBusy(true); setError("");
    try {
      await api.createUser({login, role, password});
      setLogin(""); setPassword(""); setRole("regular");
      load();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function saveEdit(event:FormEvent) {
    event.preventDefault();
    if (!editing) return;
    setBusy(true); setError("");
    try {
      await api.updateUser(editing.id, {login: editLogin, role: editRole, password: editPassword || undefined});
      setEditing(null);
      load();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return <div className="user-admin">
    <div className="panel-title"><div><h2>Users</h2><p>Create users and assign admin or regular role. Library read access is edited inside each library.</p></div></div>
    <form className="card settings inline-user-form" onSubmit={create}>
      <label>Login<input value={login} onChange={event => setLogin(event.target.value)} minLength={3} required/></label>
      <label>Role<Combobox value={role} ariaLabel="Role" options={[{value:"regular", label:"Regular"}, {value:"admin", label:"Admin"}]} onSelect={setRole}/></label>
      <label>Password<input type="password" value={password} onChange={event => setPassword(event.target.value)} required/></label>
      <button disabled={busy}>Add user</button>
    </form>
    <ErrorPopup message={error} onClose={() => setError("")}/>
    <div className="library-table">{users.map(user => <div className="library-row user-row" key={user.id}>
      <div className="library-main"><span className="folder">👤</span><span><strong>{user.login}</strong><small>{user.role}{user.role === "admin" ? " · reads every library" : ""}</small></span></div>
      <button type="button" className="secondary" disabled={busy || user.role === "admin"} onClick={() => setAccessUser(user)}>Manage access</button>
      <button type="button" className="secondary" disabled={busy} onClick={() => startEdit(user)}>Edit</button>
    </div>)}</div>
    {accessUser && <UserAccessEditor user={accessUser} onClose={() => setAccessUser(null)}/>}
    {editing && <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={`Edit user ${editing.login}`} onClick={event => closeOnBackdropClick(event, () => setEditing(null))}>
      <form className="card settings modal" onSubmit={saveEdit}>
        <div className="panel-title"><h2>Edit user</h2><button type="button" className="secondary" onClick={() => setEditing(null)}>Close</button></div>
        <label>Login<input value={editLogin} onChange={event => setEditLogin(event.target.value)} minLength={3} required/></label>
        <label>Role<Combobox value={editRole} ariaLabel="Role" options={[{value:"regular", label:"Regular"}, {value:"admin", label:"Admin"}]} onSelect={setEditRole}/></label>
        <label>New password<input type="password" value={editPassword} onChange={event => setEditPassword(event.target.value)} placeholder="Leave empty to keep current password"/></label>
        <button disabled={busy}>{busy ? "Saving…" : "Save user"}</button>
      </form>
    </div>}
  </div>;
}

function UserAccessEditor({user,onClose}:{user:User; onClose:()=>void}) {
  const [libraries, setLibraries] = useState<Library[]>([]);
  const [access, setAccess] = useState<Record<ID,boolean>>({});
  const [busyLibrary, setBusyLibrary] = useState<ID|null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    api.libraries().then(setLibraries).catch(cause => setError((cause as Error).message));
  }, []);
  useEffect(() => {
    if (libraries.length === 0) return;
    let cancelled = false;
    Promise.all(libraries.map(library => api.libraryAccess(library.id).then(rows => ({id:library.id, allowed: rows.find(row => row.user.id === user.id)?.allowed ?? false}))))
      .then(results => { if (!cancelled) setAccess(Object.fromEntries(results.map(result => [result.id, result.allowed]))); })
      .catch(cause => { if (!cancelled) setError((cause as Error).message); });
    return () => { cancelled = true; };
  }, [libraries, user.id]);
  async function toggle(libraryId:ID, allowed:boolean) {
    setBusyLibrary(libraryId); setError("");
    setAccess(current => ({...current, [libraryId]:allowed}));
    try {
      await api.setLibraryAccess(libraryId, user.id, allowed);
    } catch (cause) {
      setError((cause as Error).message);
      setAccess(current => ({...current, [libraryId]:!allowed}));
    } finally {
      setBusyLibrary(null);
    }
  }
  return <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={`Manage access for ${user.login}`} onClick={event => closeOnBackdropClick(event, onClose)}>
    <div className="card settings modal">
      <div className="panel-title"><h2>Library access</h2><button type="button" onClick={onClose}>Close</button></div>
      <p>Grant <strong>{user.login}</strong> read access to libraries.</p>
      <ErrorPopup message={error} onClose={() => setError("")}/>
      {libraries.length === 0 ? <p className="muted">No libraries yet.</p> :
        <fieldset className="library-access"><legend>Read access</legend>
          {libraries.map(library => <label className="check" key={library.id}>
            <input type="checkbox" checked={access[library.id] ?? false} disabled={busyLibrary === library.id} onChange={event => void toggle(library.id, event.target.checked)}/>
            {library.name}
          </label>)}
        </fieldset>}
    </div>
  </div>;
}

function LibraryAccessEditor({library}:{library:Library}) {
  const [access, setAccess] = useState<LibraryUserAccess[]>([]);
  const [error, setError] = useState("");
  const [busyUser, setBusyUser] = useState<ID|null>(null);
  function load() {
    api.libraryAccess(library.id).then(setAccess).catch(cause => setError((cause as Error).message));
  }
  useEffect(load, [library.id]);
  async function toggle(item:LibraryUserAccess, allowed:boolean) {
    if (item.user.role === "admin") return;
    setBusyUser(item.user.id); setError("");
    setAccess(current => current.map(row => row.user.id === item.user.id ? {...row, allowed} : row));
    try {
      await api.setLibraryAccess(library.id, item.user.id, allowed);
    } catch (cause) {
      setError((cause as Error).message);
      load();
    } finally {
      setBusyUser(null);
    }
  }
  return <fieldset className="library-access"><legend>Read access</legend>
    <small>Admins always read every library. Enable regular users that should see this library.</small>
    <ErrorPopup message={error} onClose={() => setError("")}/>
    {access.length === 0 ? <p className="muted">No users yet.</p> : access.map(item => <label className="check" key={item.user.id}>
      <input type="checkbox" checked={item.allowed} disabled={item.user.role === "admin" || busyUser === item.user.id} onChange={event => void toggle(item, event.target.checked)}/>
      {item.user.login} <span className="muted">({item.user.role}{item.user.role === "admin" ? ", always allowed" : ""})</span>
    </label>)}
  </fieldset>;
}

function JobMonitor() {
  const [jobs, setJobs] = useState<JobStatus[]>([]);
  const [error, setError] = useState("");
  async function control(id:string, action:"pause"|"resume"|"cancel") {
    try {
      const updated = action === "pause" ? await api.pauseJob(id) : action === "resume" ? await api.resumeJob(id) : await api.cancelJob(id);
      setJobs(current => current.map(job => job.id === id ? updated : job));
    } catch (cause) {
      setError((cause as Error).message);
    }
  }
  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const items = await api.jobs();
        if (!cancelled) {
          setJobs(items);
          setError("");
        }
      } catch (cause) {
        if (!cancelled) setError((cause as Error).message);
      }
    }
    void load();
    const interval = window.setInterval(load, 1500);
    return () => { cancelled = true; window.clearInterval(interval); };
  }, []);
  const activeJobs = jobs.filter(isActiveJob);
  const completedJobs = jobs.filter(job => !isActiveJob(job)).slice(0, 10);
  return <section className="jobs-panel">
    <div className="panel-title"><h2>Job instances</h2><small>{`${activeJobs.length} active instances`}</small></div>
    <ErrorPopup message={error} onClose={() => setError("")}/>
    {jobs.length === 0 && <p className="muted">No jobs yet.</p>}
    {activeJobs.length === 0 && jobs.length > 0 && <p className="muted">No active jobs. Completed jobs are shown below for a short time.</p>}
    {activeJobs.length > 0 && <div className="jobs-list">{activeJobs.map(job => <JobInstanceRow job={job} key={job.id} onControl={control}/>)}</div>}
    {completedJobs.length > 0 && <details className="completed-jobs">
      <summary>{`Recent completed jobs (${completedJobs.length})`}</summary>
      <div className="jobs-list">{completedJobs.map(job => <JobInstanceRow job={job} key={job.id} onControl={control}/>)}</div>
    </details>}
  </section>;
}

function isActiveJob(job:JobStatus) {
  return job.status === "running" || job.status === "paused" || job.status === "cancelling";
}

function JobInstanceRow({job,onControl}:{job:JobStatus; onControl:(id:string, action:"pause"|"resume"|"cancel")=>void}) {
  const percent = job.total > 0 ? Math.min(100, Math.round(job.processed * 100 / job.total)) : 0;
  // Scoped jobs carry the full folder path in the title already, so the detail
  // line only repeats the current item; library-wide jobs fall back to their
  // root path there.
  const detailPath = job.currentPath || (job.scopeFolderName ? "" : job.rootPath);
  return <article className="job-row">
    <div className="job-header"><span className="job-category-badge">{categoryLabel(jobCategory(job))}</span><strong>{job.scopeFolderName || job.libraryName}</strong><small>{job.status}</small><small className="job-instance-id">{job.id.slice(0, 8)}</small></div>
    <div className="job-progress"><span style={{width:`${percent}%`}}/></div>
    <small>{job.total > 0 ? `${job.processed}/${job.total}` : `${job.processed} paths`}{detailPath ? ` · ${detailPath}` : ""}</small>
    {job.cancelable && <div className="job-controls">
      {job.paused || job.status === "paused"
        ? <button type="button" className="secondary" onClick={() => onControl(job.id, "resume")}>Resume</button>
        : <button type="button" className="secondary" onClick={() => onControl(job.id, "pause")}>Pause</button>}
      <button type="button" className="secondary danger" onClick={() => onControl(job.id, "cancel")}>Cancel</button>
    </div>}
    {job.error && <p className="error">{job.error}</p>}
  </article>;
}

function jobCategory(job:JobStatus) {
  return job.category ?? job.type ?? "unknown";
}

function categoryLabel(category:string) {
  if (category === "thumbnail-create") return "Thumbnail create";
  if (category === "scan") return "Scan";
  if (category === "vacuum") return "Vacuum";
  if (category === "orphan-thumbnail-cleanup") return "Thumbnail cleanup";
  if (category === "metadata-renew") return "Metadata";
  return category;
}

function ScheduledTaskManager() {
  const [tasks, setTasks] = useState<ScheduledTask[]>([]);
  const [libraries, setLibraries] = useState<Library[]>([]);
  const [editing, setEditing] = useState<ScheduledTask|null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [taskType, setTaskType] = useState<"scan"|"thumbnail-create"|"vacuum">("scan");
  const [libraryId, setLibraryId] = useState<ID>(0);
  const [cron, setCron] = useState("0 3 * * *");
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  function load() {
    api.scheduledTasks().then(setTasks).catch(cause => setError((cause as Error).message));
  }
  useEffect(() => {
    load();
    api.libraries().then(setLibraries).catch(() => undefined);
  }, []);
  function startAdd() {
    setAdding(true); setEditing(null); setName(""); setTaskType("scan"); setLibraryId(libraries[0]?.id ?? 0); setCron("0 3 * * *"); setEnabled(true); setError(""); setNotice("");
  }
  function startEdit(task:ScheduledTask) {
    setEditing(task); setAdding(false); setName(task.name); setTaskType(task.taskType); setLibraryId(task.libraryId); setCron(task.cron); setEnabled(task.enabled); setError(""); setNotice("");
  }
  function closeModal() {
    setAdding(false); setEditing(null); setError(""); setNotice("");
  }
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (taskType !== "vacuum" && libraryId === 0) { setError("Choose a library for this task."); return; }
    setBusy(true); setError(""); setNotice("");
    try {
      const input = {name:name.trim(), taskType, libraryId: taskType === "vacuum" ? 0 : libraryId, cron:cron.trim(), enabled};
      if (editing) {
        await api.updateScheduledTask(editing.id, input);
      } else {
        await api.createScheduledTask(input);
      }
      closeModal();
      load();
      setNotice(editing ? "Scheduled task updated." : "Scheduled task created.");
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function remove(task:ScheduledTask) {
    if (!window.confirm(translateMessage(`Delete scheduled task "${task.name}"?`))) return;
    setBusy(true); setError("");
    try {
      await api.deleteScheduledTask(task.id);
      load();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function toggleEnabled(task:ScheduledTask) {
    setBusy(true); setError("");
    try {
      await api.updateScheduledTask(task.id, {name:task.name, taskType:task.taskType, libraryId:task.libraryId, cron:task.cron, enabled:!task.enabled});
      load();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const libraryName = (id:ID) => libraries.find(library => library.id === id)?.name ?? `Library ${id}`;
  return <div className="card settings scheduled-tasks">
    <div className="panel-title"><div><h2>Scheduled tasks</h2><p>Automate library scans, thumbnail creation, and database maintenance.</p></div><button onClick={startAdd}>Add</button></div>
    {notice && <p className="success">{notice}</p>}
    <ErrorPopup message={error} onClose={() => setError("")}/>
    {tasks.length === 0 ? <div className="empty-state"><p>No scheduled tasks yet. Use the Add button to create one.</p></div> :
      <div className="library-table">{tasks.map(task =>
        <div className="library-row" key={task.id}>
          <div className="library-main"><span className="folder">⏰</span><span><strong>{task.name}</strong><small>{task.taskType}{task.taskType !== "vacuum" ? ` · ${libraryName(task.libraryId)}` : ""} · {task.cron} · {`next ${task.nextRunAt ? new Date(task.nextRunAt).toLocaleString() : "—"}`}</small></span></div>
          <label className="check"><input type="checkbox" checked={task.enabled} disabled={busy} onChange={() => void toggleEnabled(task)}/> Enabled</label>
          <button type="button" className="secondary" disabled={busy} onClick={() => startEdit(task)}>Edit</button>
          <button type="button" className="secondary danger" disabled={busy} onClick={() => void remove(task)}>Delete</button>
        </div>)}</div>}
    {(adding || editing) && <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={editing ? "Edit scheduled task" : "Add scheduled task"} onClick={event => closeOnBackdropClick(event, closeModal)}>
      <form className="card settings modal" onSubmit={submit}>
        <div className="panel-title"><h2>{editing ? "Edit scheduled task" : "Add scheduled task"}</h2><button type="button" className="secondary" onClick={closeModal}>Close</button></div>
        <label>Name<input value={name} onChange={event => setName(event.target.value)} placeholder="Nightly scan" required/></label>
        <label>Task type<Combobox value={taskType} ariaLabel="Task type" options={[{value:"scan", label:"Scan / refresh content"}, {value:"thumbnail-create", label:"Create thumbnails"}, {value:"vacuum", label:"Vacuum database"}]} onSelect={value => { setTaskType(value); if (value === "vacuum") setLibraryId(0); }}/></label>
        {taskType !== "vacuum" && <label>Library<Combobox value={libraryId === 0 ? "" : String(libraryId)} ariaLabel="Library" options={libraries.map(library => ({value:String(library.id), label:library.name}))} onSelect={value => setLibraryId(Number(value))}/></label>}
        <label>Cron expression<input value={cron} onChange={event => setCron(event.target.value)} placeholder="0 3 * * *" required/></label>
        <small>Format: minute hour day-of-month month day-of-week. Example: <code>0 3 * * *</code> runs daily at 03:00.</small>
        <label className="check"><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)}/> Enabled</label>
        <ErrorPopup message={error} onClose={() => setError("")}/>
        <button disabled={busy}>{busy ? "Saving…" : editing ? "Save task" : "Create task"}</button>
      </form>
    </div>}
  </div>;
}

function LogViewer() {
  const [tail, setTail] = useState<LogTail>({path:"", lines:[]});
  const [limit, setLimit] = useState(300);
  const [loading, setLoading] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  async function load() {
    setLoading(true); setError("");
    try {
      setTail(await api.logs(limit));
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setLoading(false);
    }
  }
  async   function clear() {
    if (!window.confirm(translateMessage("Clear the application log file? This cannot be undone."))) return;
    setClearing(true); setError(""); setMessage("");
    try {
      const result = await api.clearLogs();
      setTail({path:result.path, lines:[]});
      setMessage("Logs cleared.");
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setClearing(false);
    }
  }
  function download() {
    const anchor = document.createElement("a");
    anchor.href = api.logsDownloadUrl();
    anchor.download = "app.log";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  }
  useEffect(() => { void load(); }, []);
  return <section className="logs-panel">
    <div className="panel-title">
      <div><h2>Logs</h2><p>Recent application log lines from the API container.</p></div>
      <button type="button" className="secondary" disabled={loading} onClick={load}>{loading ? "Refreshing…" : "Refresh"}</button>
      <button type="button" className="secondary" disabled={tail.lines.length === 0 && !tail.path} onClick={download}>Download logs</button>
      <button type="button" className="danger secondary" disabled={clearing} onClick={clear}>{clearing ? "Clearing…" : "Clear logs"}</button>
    </div>
    <div className="logs-toolbar">
      <label>Lines<input type="number" min="1" max="2000" value={limit} onChange={event => setLimit(Number(event.target.value))}/></label>
      {tail.path && <small>File: <code>{tail.path}</code></small>}
    </div>
    <ErrorPopup message={error} onClose={() => setError("")}/>
    {message && <p className="success">{message}</p>}
    {tail.lines.length === 0 && !error && <p className="muted">No log lines yet.</p>}
    {tail.lines.length > 0 && <pre className="log-output" aria-label="Application logs">{tail.lines.join("\n")}</pre>}
  </section>;
}

function EmbyImportPanel({onImported}:{onImported:()=>Promise<void>}) {
  const [configRoot, setConfigRoot] = useState("");
  const [pathMappings, setPathMappings] = useState([{from:"", to:""}]);
  const [picking, setPicking] = useState<"configRoot"|{mappingIndex:number}|null>(null);
  const [filesystem, setFilesystem] = useState<FilesystemListing|null>(null);
  const [filesystemError, setFilesystemError] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<EmbyImportResult|null>(null);
  function updateMapping(index:number, key:"from"|"to", value:string) {
    setPathMappings(current => current.map((mapping, i) => i === index ? {...mapping, [key]:value} : mapping));
  }
  async function openPicker(target:"configRoot"|{mappingIndex:number}, path = "") {
    setPicking(target); setFilesystemError("");
    const currentPath = path || (target === "configRoot" ? configRoot : pathMappings[target.mappingIndex]?.to) || "";
    try {
      setFilesystem(await api.filesystem(currentPath));
    } catch (cause) {
      setFilesystem(null); setFilesystemError((cause as Error).message);
    }
  }
  function closePicker() {
    setPicking(null); setFilesystem(null); setFilesystemError("");
  }
  function selectPickerPath(path:string) {
    if (!picking) return;
    if (picking === "configRoot") setConfigRoot(path);
    else updateMapping(picking.mappingIndex, "to", path);
    closePicker();
  }
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError(""); setResult(null);
    try {
      const imported = await api.importEmby({
        configRoot: configRoot.trim(),
        pathMappings: pathMappings.filter(mapping => mapping.from.trim() && mapping.to.trim()).map(mapping => ({from:mapping.from.trim(), to:mapping.to.trim()}))
      });
      setResult(imported);
      await onImported();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return <form className="card settings emby-import" onSubmit={submit}>
    <h2>Emby import</h2>
    <p className="muted">Imports Emby libraries, users, passwords, and library-user read links. Mount the Emby config root into the API container and enter that one root folder. The importer reads <code>data/library.db</code>, <code>data/users.db</code>, and <code>config/users</code> below it. Legacy Emby SHA1 passwords are upgraded to bcrypt after each user’s first successful login.</p>
    <div className="root-row">
      <label>Emby config root inside API container<input value={configRoot} readOnly placeholder="/path/in/container/emby_config" required/></label>
      <button type="button" className="secondary" onClick={() => openPicker("configRoot")}>Browse</button>
    </div>
    <fieldset><legend>Path mappings</legend>
      {pathMappings.map((mapping, index) => <div className="root-row" key={index}>
        <label>Emby path<input value={mapping.from} onChange={event => updateMapping(index, "from", event.target.value)} placeholder="Path stored in Emby"/></label>
        <label>Docker path<input value={mapping.to} readOnly placeholder="Same folder path inside this API container"/></label>
        <button type="button" className="secondary" onClick={() => openPicker({mappingIndex:index})}>Browse</button>
      </div>)}
      <button type="button" className="secondary" onClick={() => setPathMappings(current => [...current, {from:"", to:""}])}>Add mapping</button>
    </fieldset>
    <ErrorPopup message={error} onClose={() => setError("")}/>
    {result && <div className="import-result">
      <p className="success">{`Imported ${result.libraries.length} libraries, ${result.users.length} users, ${result.access.length} access links.`}</p>
      {result.users.some(user => user.temporaryPassword) && <details open><summary>Temporary passwords for users without importable Emby passwords</summary>
        <ul>{result.users.filter(user => user.temporaryPassword).map(user =>
          <li key={user.user.id}><code>{user.user.login}</code>: <code>{user.temporaryPassword}</code></li>)}</ul>
      </details>}
    </div>}
    <button disabled={busy}>{busy ? "Importing…" : "Import from Emby"}</button>
    {picking && <DirectoryPickerModal title={picking === "configRoot" ? "Choose Emby config root" : "Choose Docker target folder"} filesystem={filesystem} error={filesystemError} onOpen={path => openPicker(picking, path)} onSelect={selectPickerPath} onClose={closePicker}/>}
  </form>;
}

// A folder link (…/folder/ID, …/timeline/ID, map ?folder=ID) or a bare id.
export function parseFolderReference(value:string):ID|null {
  const text = value.trim();
  const match = /^\d+$/.test(text) ? text : (text.match(/\/(?:folder|timeline)\/(\d+)/)?.[1] ?? text.match(/[?&]folder=(\d+)/)?.[1]);
  const id = Number(match);
  return match && Number.isInteger(id) && id > 0 ? id : null;
}

// Folders hidden from their parent ("show as child" off): left out of the
// parent's folder list, timelines, maps and stats, and admin-only. This list
// is the only place that links to them.
function HiddenFoldersSection() {
  const [items, setItems] = useState<HiddenFolder[]|null>(null);
  const [reference, setReference] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function load() {
    try { setItems(await api.hiddenFolders()); } catch (cause) { setError((cause as Error).message); setItems([]); }
  }
  useEffect(() => { void load(); }, []);
  async function setShown(folderId:ID, show:boolean) {
    setBusy(true); setError("");
    try { await api.setFolderShowAsChild(folderId, show); await load(); return true; }
    catch (cause) { setError((cause as Error).message); return false; }
    finally { setBusy(false); }
  }
  async function hide(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const folderId = parseFolderReference(reference);
    if (folderId == null) { setError("Enter a folder link or id"); return; }
    if (await setShown(folderId, false)) setReference("");
  }
  return <div className="card settings hidden-folders">
    <div className="panel-title"><div><h2>Hidden folders</h2><p>A hidden folder and everything inside it is left out of its parent folder, timelines, maps and counts, and only admins can open it from here. Scans keep it hidden.</p></div></div>
    <form className="hidden-folders-add" onSubmit={event => void hide(event)}>
      <input aria-label="Folder link or id" placeholder="/library/3/folder/2397" value={reference} onChange={event => setReference(event.target.value)}/>
      <button type="submit" disabled={busy || reference.trim() === ""}>Hide folder</button>
    </form>
    <ErrorPopup message={error} onClose={() => setError("")}/>
    {items == null ? <p className="muted">Loading…</p>
      : items.length === 0 ? <p className="muted">No hidden folders.</p>
      : <ul className="hidden-folders-list">{items.map(item => <li key={item.id}>
          <div><strong>{item.libraryName}</strong><span>{item.relativePath}</span></div>
          <span className="hidden-folders-actions">
            <Link to={`/library/${item.libraryId}/folder/${item.id}`}>Open</Link>
            <Link to={`/library/${item.libraryId}/timeline/${item.id}`}>Timeline</Link>
            <Link to={`/map?library=${item.libraryId}&folder=${item.id}`}>Map</Link>
            <button type="button" className="secondary" disabled={busy} onClick={() => void setShown(item.id, true)}>Show in parent</button>
          </span>
        </li>)}</ul>}
  </div>;
}

function DatabaseMaintenanceSection() {
  const loadLibraries = async () => {};
  return <div className="card settings">
    <h2>Database</h2>
    <DatabaseVacuumAction/>
    <EmbyImportPanel onImported={loadLibraries}/>
  </div>;
}

function AdminSettings({section}:{section:"network"|"map"|"mail"|"thumbnails"|"jobs"|"logs"}) {
  const [httpEnabled, setHTTPEnabled] = useState(true);
  const [httpsEnabled, setHTTPSEnabled] = useState(false);
  const [publicDns, setPublicDns] = useState("");
  const [acmeEmail, setAcmeEmail] = useState("");
  const [httpsCertificateExpiresAt, setHTTPSCertificateExpiresAt] = useState("");
  const [thumbnailWidth, setThumbnailWidth] = useState(480);
  const [thumbnailHeight, setThumbnailHeight] = useState(360);
  const [videoThumbnailFirstSeconds, setVideoThumbnailFirstSeconds] = useState(5);
  const [videoThumbnailMaxCount, setVideoThumbnailMaxCount] = useState(MAX_VIDEO_THUMBNAILS);
  const [videoThumbnailMinIntervalSeconds, setVideoThumbnailMinIntervalSeconds] = useState(120);
  const [workerPoolSize, setWorkerPoolSize] = useState(4);
  const [sessionMaxAgeHours, setSessionMaxAgeHours] = useState(720);
  const [finishedJobRetentionMinutes, setFinishedJobRetentionMinutes] = useState(10);
  const [logLevel, setLogLevel] = useState<"D"|"I"|"W"|"E">("I");
  const [logRotateMaxSizeMB, setLogRotateMaxSizeMB] = useState(10);
  const [logRotateMaxBackups, setLogRotateMaxBackups] = useState(5);
  const [logRotateMaxAgeDays, setLogRotateMaxAgeDays] = useState(30);
  const [smtpHost, setSMTPHost] = useState("");
  const [smtpPort, setSMTPPort] = useState(587);
  const [smtpUsername, setSMTPUsername] = useState("");
  const [smtpPassword, setSMTPPassword] = useState("");
  const [smtpFrom, setSMTPFrom] = useState("");
  const [mapTileProviders, setMapTileProviders] = useState<Record<string, Record<string, string>>>({carto:{apiKey:""}});
  const [poiProviders, setPOIProviders] = useState<Record<string, Record<string, string>>>({overpass:{endpoint:""},geoapify:{apiKey:""},mapbox:{token:""}});
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  const [httpsGatewayEnabled, setHTTPSGatewayEnabled] = useState(false);
  useEffect(() => { api.settings().then(value => {
    setHTTPEnabled(value.httpEnabled); setHTTPSEnabled(value.httpsEnabled);
    setPublicDns(value.publicDns); setAcmeEmail(value.acmeEmail);
    setHTTPSCertificateExpiresAt(value.httpsCertificateExpiresAt);
    setHTTPSGatewayEnabled(value.httpsGatewayEnabled);
    setThumbnailWidth(value.thumbnailWidth); setThumbnailHeight(value.thumbnailHeight);
    setVideoThumbnailFirstSeconds(value.videoThumbnailFirstSeconds);
    setVideoThumbnailMaxCount(value.videoThumbnailMaxCount);
    setVideoThumbnailMinIntervalSeconds(value.videoThumbnailMinIntervalSeconds);
    setWorkerPoolSize(value.workerPoolSize);
    setSessionMaxAgeHours(value.sessionMaxAgeHours);
    setFinishedJobRetentionMinutes(value.finishedJobRetentionMinutes);
    setLogLevel(value.logLevel);
    setLogRotateMaxSizeMB(value.logRotateMaxSizeMB);
    setLogRotateMaxBackups(value.logRotateMaxBackups);
    setLogRotateMaxAgeDays(value.logRotateMaxAgeDays);
    setSMTPHost(value.smtpHost); setSMTPPort(value.smtpPort);
    setSMTPUsername(value.smtpUsername); setSMTPFrom(value.smtpFrom);
    setMapTileProviders({...mapTileProviders, ...value.mapTileProviders});
    setPOIProviders({...poiProviders, ...value.poiProviders});
    setLoaded(true);
  }).catch(cause => setError((cause as Error).message)); }, []);
  useEffect(() => {
    if (!loaded) return;
    let cancelled = false;
    setSaving(true); setSaved(false); setError("");
    const timeout = window.setTimeout(() => {
      api.updateSettings({httpEnabled,httpsEnabled,publicDns,acmeEmail,httpsGatewayEnabled,httpsCertificateExpiresAt,thumbnailWidth,thumbnailHeight,videoThumbnailFirstSeconds,videoThumbnailMaxCount,videoThumbnailMinIntervalSeconds,workerPoolSize,sessionMaxAgeHours,finishedJobRetentionMinutes,logLevel,logRotateMaxSizeMB,logRotateMaxBackups,logRotateMaxAgeDays,smtpHost,smtpPort,smtpUsername,smtpFrom,smtpPassword:smtpPassword || undefined,mapTileProviders:mapTileProviders,poiProviders:poiProviders})
        .then(value => { if (!cancelled) { setHTTPSCertificateExpiresAt(value.httpsCertificateExpiresAt); setSaved(true); } })
        .catch(cause => { if (!cancelled) setError((cause as Error).message); })
        .finally(() => { if (!cancelled) setSaving(false); });
    }, 600);
    return () => { cancelled = true; window.clearTimeout(timeout); };
  }, [loaded,httpEnabled,httpsEnabled,publicDns,acmeEmail,thumbnailWidth,thumbnailHeight,videoThumbnailFirstSeconds,videoThumbnailMaxCount,videoThumbnailMinIntervalSeconds,workerPoolSize,sessionMaxAgeHours,finishedJobRetentionMinutes,logLevel,logRotateMaxSizeMB,logRotateMaxBackups,logRotateMaxAgeDays,smtpHost,smtpPort,smtpUsername,smtpPassword,smtpFrom,mapTileProviders,poiProviders]);
  return <div className="card settings">
    <h2>{settingsSectionTitle(section)}</h2>
    {!loaded ? <p className="muted">Loading settings…</p> : <>
    {section === "network" && <fieldset><legend>Network</legend>
      <label className="check"><input type="checkbox" checked={httpEnabled} onChange={event => setHTTPEnabled(event.target.checked)}/> Enable HTTP</label>
      {httpsGatewayEnabled ? <>
        <label className="check"><input type="checkbox" checked={httpsEnabled} onChange={event => setHTTPSEnabled(event.target.checked)}/> Enable HTTPS with Let’s Encrypt</label>
        {httpsEnabled && <>
          <label>Public DNS name<input value={publicDns} onChange={event => setPublicDns(event.target.value)} placeholder="media.example.com" required/></label>
          <label>Let’s Encrypt email<input type="email" value={acmeEmail} onChange={event => setAcmeEmail(event.target.value)} required/></label>
          <label>Certificate expires<input value={httpsCertificateExpiresAt || "Not installed yet"} readOnly aria-readonly="true"/></label>
          <details className="help-box"><summary>How to prepare your domain for Let’s Encrypt</summary>
            <p>Let’s Encrypt must be able to reach your host on public ports 80 and 443 at the name you enter, or no certificate is issued. Choose the way that fits your setup:</p>
            <ul>
              <li><strong>Public domain (recommended):</strong> point the domain’s A/AAAA record at your public IP and forward TCP 80 and 443 to this host.</li>
              <li><strong>Tailscale:</strong> a <code>*.ts.net</code> name can never get a Let’s Encrypt certificate. Keep HTTP enabled, leave HTTPS off, and expose the app with <code>tailscale serve</code> or <code>tailscale funnel</code> — Tailscale provides the certificate itself.</li>
              <li><strong>Tunnel / CDN:</strong> put Cloudflare Tunnel (or similar) in front of HTTP mode; the tunnel terminates TLS, so no ports need to be opened.</li>
              <li><strong>Own reverse proxy:</strong> if you already run a public proxy or VPS, serve HTTPS there and keep the app in HTTP mode.</li>
            </ul>
            <small>Full guide with step-by-step commands: <code>docs/https-domain-setup.md</code> in the repository.</small>
          </details>
        </>}
        <small>At least one protocol must remain enabled. HTTPS changes are applied automatically.</small>
      </> : <small>The optional gateway container is not enabled in this deployment, so the app serves plain HTTP only. To make HTTPS available, set <code>COMPOSE_PROFILES=https</code> in <code>deploy/.env</code> and restart the stack.</small>}
    </fieldset>}
    {section === "map" && <><fieldset><legend>Map tiles</legend>
      <label>CARTO Basemaps API key<input value={mapTileProviders["carto"]?.apiKey ?? ""} onChange={event => { setMapTileProviders({...mapTileProviders, carto:{...(mapTileProviders["carto"] ?? {}), apiKey:event.target.value}}); setSaved(false); }} autoComplete="off" spellCheck={false} placeholder="abc123-example-key"/></label>
      <label>Mapy.com API key<input value={mapTileProviders["mapy"]?.apiKey ?? ""} onChange={event => { setMapTileProviders({...mapTileProviders, mapy:{...(mapTileProviders["mapy"] ?? {}), apiKey:event.target.value}}); setSaved(false); }} autoComplete="off" spellCheck={false} placeholder="mapy-example-key"/></label>
      <small>Each user picks a tile source per theme in their own user settings: <strong>OpenStreetMap</strong>, <strong>Esri</strong> (Streets and Satellite), <strong>CARTO</strong> (Voyager in both themes, Light in the light theme, Native dark in the dark theme), or <strong>Mapy.com</strong> (Basic, Outdoor, Winter, Aerial with labels). Per-provider options are configured here — CARTO and Mapy.com each need an API key, which the browser uses to build tile URLs (so it is public by nature). Users who pick CARTO without a key see the tiles with an "API key required" watermark; Mapy.com tiles do not load without one. Get a CARTO key at <a href="https://carto.com/basemaps/apikey" target="_blank" rel="noopener noreferrer">carto.com/basemaps/apikey</a> and a Mapy.com key at <a href="https://developer.mapy.com/" target="_blank" rel="noopener noreferrer">developer.mapy.com</a> (free tier: 250,000 tiles a month).</small>
    </fieldset>
    <fieldset><legend>POI providers</legend>
      <label>Overpass endpoint<input value={poiProviders["overpass"]?.endpoint ?? ""} onChange={event => { setPOIProviders({...poiProviders, overpass:{...(poiProviders["overpass"] ?? {}), endpoint:event.target.value}}); setSaved(false); }} autoComplete="off" spellCheck={false} placeholder="https://overpass-api.de/api/interpreter"/></label>
      <small>Overrides the built-in public mirrors when the server cannot reach them. Leave empty to use <strong>overpass-api.de</strong> then <strong>overpass.kumi.systems</strong> automatically.</small>
      <label>Geoapify API key<input value={poiProviders["geoapify"]?.apiKey ?? ""} onChange={event => { setPOIProviders({...poiProviders, geoapify:{...(poiProviders["geoapify"] ?? {}), apiKey:event.target.value}}); setSaved(false); }} autoComplete="off" spellCheck={false} placeholder="abc123-example-key"/></label>
      <small>Required to use Geoapify as a POI provider. Get a free key at <a href="https://myprojects.geoapify.com" target="_blank" rel="noopener noreferrer">myprojects.geoapify.com</a>.</small>
      <label>Mapbox token<input value={poiProviders["mapbox"]?.token ?? ""} onChange={event => { setPOIProviders({...poiProviders, mapbox:{...(poiProviders["mapbox"] ?? {}), token:event.target.value}}); setSaved(false); }} autoComplete="off" spellCheck={false} placeholder="pk.abc123"/></label>
      <small>Required to use Mapbox as a POI provider. Get a token at <a href="https://account.mapbox.com" target="_blank" rel="noopener noreferrer">account.mapbox.com</a>.</small>
      <small>The map page lets each user pick a POI source per theme in their own user settings: <strong>Overpass</strong>, <strong>Geoapify</strong>, or <strong>Mapbox</strong>. Provider credentials are configured here server-side.</small>
    </fieldset></>}
    {section === "mail" && <fieldset><legend>Outbound email</legend>
      <label>SMTP host<input value={smtpHost} onChange={event => setSMTPHost(event.target.value)} placeholder="smtp.example.com"/></label>
      <label>SMTP port<input type="number" min="1" max="65535" value={smtpPort} onChange={event => setSMTPPort(Number(event.target.value))} required/></label>
      <label>SMTP username<input value={smtpUsername} onChange={event => setSMTPUsername(event.target.value)} autoComplete="off"/></label>
      <label>SMTP password<input type="password" value={smtpPassword} onChange={event => setSMTPPassword(event.target.value)} autoComplete="new-password" placeholder={smtpPassword ? "" : "Unchanged"} onFocus={event => { if (!smtpPassword) event.currentTarget.value = ""; }}/></label>
      <label>From address<input type="email" value={smtpFrom} onChange={event => setSMTPFrom(event.target.value)} placeholder="media@example.com"/></label>
      <small>Used to send password reset links. Leave the host empty to disable outbound email. Port 465 uses implicit TLS; other ports use STARTTLS.</small>
    </fieldset>}
    {section === "thumbnails" && <><fieldset><legend>Image thumbnails</legend>
      <label>Width<input type="number" min="64" max="4096" value={thumbnailWidth} onChange={event => setThumbnailWidth(Number(event.target.value))} required/></label>
      <label>Height<input type="number" min="64" max="4096" value={thumbnailHeight} onChange={event => setThumbnailHeight(Number(event.target.value))} required/></label>
      <small>Global thumbnail tile size. Existing thumbnail files are regenerated after cleanup or refresh.</small>
    </fieldset>
    <fieldset><legend>Video thumbnails</legend>
      <label>First thumbnail, seconds<input type="number" min="0" value={videoThumbnailFirstSeconds} onChange={event => setVideoThumbnailFirstSeconds(Number(event.target.value))} required/></label>
      <label>Max thumbnails<input type="number" min="1" max={MAX_VIDEO_THUMBNAILS} value={videoThumbnailMaxCount} onChange={event => setVideoThumbnailMaxCount(Number(event.target.value))} required/></label>
      <label>Minimum interval, seconds<input type="number" min="1" value={videoThumbnailMinIntervalSeconds} onChange={event => setVideoThumbnailMinIntervalSeconds(Number(event.target.value))} required/></label>
      <small>Thumbnails are capped by max count and never closer than the minimum interval.</small>
    </fieldset></>}
    {section === "jobs" && <><fieldset><legend>Background job timeout</legend>
      <label>Remove inactive jobs after, minutes<input type="number" min="1" max="10080" value={finishedJobRetentionMinutes} onChange={event => setFinishedJobRetentionMinutes(Number(event.target.value))} required/></label>
      <small>Done, failed, and cancelled jobs are removed from the admin job list after this time. Active and paused jobs are kept.</small>
    </fieldset><fieldset><legend>Job worker pool</legend>
      <label>Worker pool size<input type="number" min="1" max="64" value={workerPoolSize} onChange={event => setWorkerPoolSize(Number(event.target.value))} required/></label>
      <small>Shared parallel worker count for scan/import and thumbnail creation jobs.</small>
    </fieldset><JobMonitor/><ScheduledTaskManager/></>}
    {section === "logs" && <fieldset><legend>Logs</legend>
      <label>Logging level<Combobox value={logLevel} ariaLabel="Logging level" options={[{value:"D", label:"D — debug"}, {value:"I", label:"I — info"}, {value:"W", label:"W — warning"}, {value:"E", label:"E — error only"}]} onSelect={setLogLevel}/></label>
      <label>Rotate after, MB<input type="number" min="1" max="1024" value={logRotateMaxSizeMB} onChange={event => setLogRotateMaxSizeMB(Number(event.target.value))} required/></label>
      <label>Keep rotated files<input type="number" min="1" max="100" value={logRotateMaxBackups} onChange={event => setLogRotateMaxBackups(Number(event.target.value))} required/></label>
      <label>Keep logs, days<input type="number" min="1" max="3650" value={logRotateMaxAgeDays} onChange={event => setLogRotateMaxAgeDays(Number(event.target.value))} required/></label>
      <small>Application logs use Android-style prefixes D/I/W/E. Level is applied immediately; rotate rules are saved for the configured log sink.</small>
    </fieldset>}
    </>}
    <ErrorPopup message={error} onClose={() => setError("")}/>{saving && <p className="muted">Saving…</p>}{saved && !saving && <p className="success">Settings saved.</p>}
  </div>;
}

function settingsSectionTitle(section:"network"|"map"|"mail"|"thumbnails"|"jobs"|"logs") {
  if (section === "network") return "Network";
  if (section === "map") return "Map settings";
  if (section === "mail") return "Mail";
  if (section === "thumbnails") return "Thumbnails";
  if (section === "jobs") return "Jobs";
  return "Log settings";
}

function FirstSetup({onComplete}:{onComplete:(user:User)=>void}) {
  const [error, setError] = useState("");
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const login = String(data.get("login"));
    const password = String(data.get("password"));
    if (password !== String(data.get("confirmPassword"))) {
      setError("Passwords do not match");
      return;
    }
    try {
      await api.setup(login, password);
      onComplete(await api.login(login, password));
    } catch (cause) {
      setError(loginErrorMessage(cause));
    }
  }
  return <main className="center"><form className="card login" onSubmit={submit}>
    <h1>Create administrator</h1>
    <p>This is the first startup. Create the account that will manage users, libraries, and access.</p>
    <label><span>Login</span><input name="login" autoComplete="username" minLength={3} maxLength={64} pattern="[A-Za-z0-9._-]+" required/></label>
    <label><span>Password</span><input name="password" type="password" autoComplete="new-password" required/></label>
    <label><span>Confirm password</span><input name="confirmPassword" type="password" autoComplete="new-password" required/></label>
    <ErrorPopup message={error} onClose={() => setError("")}/><button type="submit">Create administrator</button>
  </form></main>;
}

function Login({onLogin}:{onLogin:(user:User)=>void}) {
  const [error, setError] = useState("");
  const [forgot, setForgot] = useState(false);
  const [forgotEmail, setForgotEmail] = useState("");
  const [forgotMessage, setForgotMessage] = useState("");
  const [forgotBusy, setForgotBusy] = useState(false);
  const [servers, setServers] = useState<SavedServer[]>([]);
  useEffect(() => {
    // On the native app this page can be the login of any remembered server,
    // so offer the saved-server list right here (the state is read from native
    // storage, which is shared across all origins the WebView visits).
    if (isNativeApp()) setServers(loadServerList());
  }, []);
  useEffect(() => {
    // The form is only mounted after the api.me() probe resolves, so the
    // platform autofill framework likely already scanned the page when no
    // inputs existed. Tell Android to rescan so password managers offer their
    // overlay for the freshly rendered username/password fields.
    (window as unknown as {MLAutofill?:{rescanAutofill?:()=>void}}).MLAutofill?.rescanAutofill?.();
  }, []);
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault(); const data = new FormData(event.currentTarget);
    const login = String(data.get("login"));
    try {
      console.log(`ML login: attempting login as ${login}`);
      const user = await api.login(login, String(data.get("password")));
      console.log(`ML login: success (${user.login}, id ${user.id})`);
      onLogin(user);
    }
    catch (e) { console.error(`ML login: failed — ${loginErrorMessage(e)}`, e); setError(loginErrorMessage(e)); }
  }
  async function requestReset(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setForgotBusy(true); setForgotMessage(""); setError("");
    try {
      const result = await api.forgotPassword(forgotEmail);
      if (result.sent) setForgotMessage("If an account exists for this email, a reset link has been sent.");
      else if (result.reason === "smtpNotConfigured") setForgotMessage("Password reset is not available because outbound email is not configured. Contact an administrator.");
      else setForgotMessage("If an account exists for this email, a reset link has been sent.");
      setForgot(false);
    } catch (cause) {
      setError(loginErrorMessage(cause));
    } finally {
      setForgotBusy(false);
    }
  }
  return <main className="center"><form className="card login" autoComplete="on" onSubmit={submit}><h1>Media Library</h1>
    <label><span>Login</span><input name="login" id="login" type="text" autoComplete="username" autoCorrect="off" autoCapitalize="none" spellCheck={false} required/></label>
    <label><span>Password</span><input name="password" id="password" type="password" autoComplete="current-password" required/></label>
    <ErrorPopup message={error} onClose={() => setError("")}/><button type="submit">Sign in</button>
    {isNativeApp() && servers.length > 0 && <>
      <p className="muted">Or switch to a saved library:</p>
      <SavedServers servers={servers} onServersChanged={setServers} onPick={server => { window.location.replace(server.url); }}/>
    </>}
    {isNativeApp() && <p className="muted"><a href={bundledGateURL()} onClick={event => {
      event.preventDefault();
      // Back to the bundled origin's gate, which lists every remembered server.
      window.location.replace(bundledGateURL());
    }}>Connect to a different server</a></p>}
    <p className="muted"><button type="button" className="link-button" onClick={() => { setForgot(value => !value); setError(""); }}>Forgot password?</button></p>
    {forgot && <fieldset><legend>Password reset</legend>
      <label><span>Email</span><input type="email" value={forgotEmail} onChange={event => setForgotEmail(event.target.value)} autoComplete="email" required/></label>
      <button type="button" className="secondary" disabled={forgotBusy} onClick={event => void requestReset(event as unknown as FormEvent<HTMLFormElement>)}>Send reset link</button>
    </fieldset>}
    {forgotMessage && <p className="success">{forgotMessage}</p>}
  </form></main>;
}

function ResetPassword() {
  const [searchParams] = useSearchParams();
  const token = searchParams.get("token") ?? "";
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(""); setMessage("");
    if (password !== confirm) { setError("Passwords do not match"); return; }
    setBusy(true);
    try {
      await api.resetPassword(token, password);
      setMessage("Your password has been reset. You can now sign in.");
    } catch (cause) {
      setError(loginErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  return <main className="center"><form className="card login" onSubmit={submit}><h1>Reset password</h1>
    {!token ? <p className="error">This reset link is missing its token.</p> : <>
      <label>New password<input type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="new-password" required/></label>
      <label>Confirm password<input type="password" value={confirm} onChange={event => setConfirm(event.target.value)} autoComplete="new-password" required/></label>
      <ErrorPopup message={error} onClose={() => setError("")}/>
      <button type="submit" disabled={busy}>Reset password</button>
    </>}
    {message && <p className="success">{message}</p>}
    {message && <p className="muted"><Link to="/">Sign in</Link></p>}
  </form></main>;
}

type UserSettingsTab = "appearance"|"browsing"|"playback"|"map"|"account";
const USER_SETTINGS_TABS:{id:UserSettingsTab; label:string}[] = [
  {id:"appearance", label:"Appearance"}, {id:"browsing", label:"Browsing"}, {id:"playback", label:"Playback"}, {id:"map", label:"Map"}, {id:"account", label:"Account"},
];

function UserSettingsModal({user, theme, zoom, streamChunkSize, resolvedTheme, onThemeChange, onZoomChange, onStreamChunkSizeChange, mapTileSettings, onMapTileChange, thumb, onThumbChange, onPlayCacheChange, onUserChanged, onClose}:{
  user:User; theme:"light"|"dark"|"forest"|"system"; zoom:number; streamChunkSize:number; resolvedTheme:"light"|"dark"|"forest";
  onThemeChange:(theme:"light"|"dark"|"forest"|"system")=>void;
  onZoomChange:(zoom:number)=>void;
  onStreamChunkSizeChange:(size:number)=>void;
  mapTileSettings:{providerLight:MapTileSource; providerDark:MapTileSource; mapProviders:Record<string, Record<string, string>>; maxZoom:number};
  onMapTileChange:(settings:{providerLight:MapTileSource; providerDark:MapTileSource; mapProviders:Record<string, Record<string, string>>; maxZoom:number})=>void;
  thumb:{min:number; max:number};
  onThumbChange:(thumb:{min:number; max:number})=>void;
  onPlayCacheChange?:(cache:{forward:number; backward:number; keep:number})=>void;
  onUserChanged:(user:User)=>void; onClose:()=>void;
}) {
  const [draftTheme, setDraftTheme] = useState<"light"|"dark"|"forest"|"system">(theme);
  const [draftLanguage, setDraftLanguage] = useState<LanguageSetting>("auto");
  const [draftZoom, setDraftZoom] = useState(zoom);
  const [draftStreamChunkSize, setDraftStreamChunkSize] = useState(streamChunkSize);
  const [codec, setCodec] = useState<UserSettingsPayload["codec"]>("h264-aac-mp4");
  const [codecOpen, setCodecOpen] = useState(false);
  const [thumbPickerOpen, setThumbPickerOpen] = useState<"image"|"video"|"folder"|null>(null);
  const [dateFormat, setDateFormat] = useState<DateFormat>("auto");
  const [defaultThumbImage, setDefaultThumbImage] = useState("mountains");
  const [defaultThumbVideo, setDefaultThumbVideo] = useState("mountains");
  const [defaultThumbFolder, setDefaultThumbFolder] = useState("mountains");
  const [mapTileProviderLight, setMapTileProviderLight] = useState<MapTileSource>("osm");
  const [mapTileProviderDark, setMapTileProviderDark] = useState<MapTileSource>("osm");
  const [mapMaxZoom, setMapMaxZoom] = useState(19);
  const [draftThumbMin, setDraftThumbMin] = useState(thumb.min);
  const [draftThumbMax, setDraftThumbMax] = useState(thumb.max);
  const [playCacheForward, setPlayCacheForward] = useState(DEFAULT_PLAY_CACHE.forward);
  const [playCacheBackward, setPlayCacheBackward] = useState(DEFAULT_PLAY_CACHE.backward);
  const [playCacheKeep, setPlayCacheKeep] = useState(DEFAULT_PLAY_CACHE.keep);
  const [showTranscodeReason, setShowTranscodeReason] = useState(true);
  const [tab, setTab] = useState<UserSettingsTab>("appearance");
  const [poiProviderLight, setPoiProviderLight] = useState<POISource>("overpass");
  const [poiProviderDark, setPoiProviderDark] = useState<POISource>("overpass");
  const [poiProviders, setPoiProviders] = useState<Record<string, Record<string, string>>>({overpass:{}});
  const [loadError, setLoadError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  const [email, setEmail] = useState(user.email ?? "");
  const [emailError, setEmailError] = useState("");
  const [emailSaved, setEmailSaved] = useState(false);
  const [passwordModalOpen, setPasswordModalOpen] = useState(false);
  useEffect(() => {
    api.userSettings().then(settings => {
      setCodec(normalizeSchemaId(settings.codec));
      setDefaultThumbImage(settings.defaultThumbImage || "mountains");
      setDefaultThumbVideo(settings.defaultThumbVideo || "mountains");
      setDefaultThumbFolder(settings.defaultThumbFolder || "mountains");
      setDateFormat(normalizeDateFormat(settings.dateFormat));
      setDraftStreamChunkSize(normalizeStreamChunkSize(settings.streamChunkSize));
      setDraftLanguage((settings as UserSettingsPayload).language ?? "auto");
      setMapTileProviderLight(normalizeMapTileSource(settings.mapTileProviderLight));
      setMapTileProviderDark(normalizeMapTileSource(settings.mapTileProviderDark));
      setMapMaxZoom(settings.mapMaxZoom || 19);
      setPoiProviderLight(normalizePOISource(settings.poiProviderLight));
      setPoiProviderDark(normalizePOISource(settings.poiProviderDark));
      setPoiProviders(settings.poiProviders ?? {overpass:{}});
      const thumbPrefs = normalizeThumb(settings.thumbMin, settings.thumbMax);
      setDraftThumbMin(thumbPrefs.min);
      setDraftThumbMax(thumbPrefs.max);
      setPlayCacheForward(normalizePlayCache(settings.playCacheForward, DEFAULT_PLAY_CACHE.forward));
      setPlayCacheBackward(normalizePlayCache(settings.playCacheBackward, DEFAULT_PLAY_CACHE.backward));
      setPlayCacheKeep(normalizePlayCache(settings.playCacheKeep, DEFAULT_PLAY_CACHE.keep));
      setShowTranscodeReason(settings.showTranscodeReason !== false);
      setLoaded(true);
    }).catch((cause: unknown) => setLoadError((cause as Error).message));
  }, [user.id]);
  useEffect(() => {
    document.documentElement.style.fontSize = `${draftZoom}%`;
  }, [draftZoom]);
  useEffect(() => {
    if (!codecOpen && !thumbPickerOpen) return;
    function closeDropdowns(event:Event) {
      if (!(event.target as HTMLElement).closest(".select-wrap")) { setCodecOpen(false); setThumbPickerOpen(null); }
    }
    function closeOnEscape(event:KeyboardEvent) { if (event.key === "Escape") { setCodecOpen(false); setThumbPickerOpen(null); } }
    document.addEventListener("click", closeDropdowns);
    document.addEventListener("keydown", closeOnEscape);
    return () => { document.removeEventListener("click", closeDropdowns); document.removeEventListener("keydown", closeOnEscape); };
  }, [codecOpen, thumbPickerOpen]);
  function close() {
    document.documentElement.dataset.theme = resolvedTheme;
    document.documentElement.style.fontSize = `${zoom}%`;
    onClose();
  }
  function notify(cause:unknown) { return (cause as Error).message; }
  async function saveSettings() {
    setSaving(true); setError(""); setSaved(false);
    try {
      const thumbPrefs = normalizeThumb(draftThumbMin, draftThumbMax);
      const payload = {theme: draftTheme, codec, zoom: draftZoom, dateFormat, streamChunkSize: normalizeStreamChunkSize(draftStreamChunkSize), defaultThumbImage, defaultThumbVideo, defaultThumbFolder, language: draftLanguage, mapTileProviderLight, mapTileProviderDark, mapMaxZoom, poiProviderLight, poiProviderDark, poiProviders, thumbMin: thumbPrefs.min, thumbMax: thumbPrefs.max, playCacheForward, playCacheBackward, playCacheKeep, showTranscodeReason};
      await api.updateUserSettings(payload);
      applyUserLanguage(draftLanguage);
      syncUserDefaultThumbs(payload);
      onThemeChange(draftTheme);
      onZoomChange(draftZoom);
      onStreamChunkSizeChange(normalizeStreamChunkSize(draftStreamChunkSize));
      onMapTileChange({providerLight: mapTileProviderLight, providerDark: mapTileProviderDark, mapProviders: mapTileSettings.mapProviders, maxZoom: mapMaxZoom});
      onThumbChange(thumbPrefs);
      onPlayCacheChange?.({forward: playCacheForward, backward: playCacheBackward, keep: playCacheKeep});
      setSaved(true);
    } catch (cause) { setError(notify(cause)); } finally { setSaving(false); }
  }
  async function saveEmail() {
    const trimmed = email.trim();
    if (trimmed === (user.email ?? "").trim()) return;
    setEmailError(""); setEmailSaved(false);
    try {
      await api.updateEmail(trimmed);
      onUserChanged({...user, email: trimmed});
      setEmailSaved(true);
    } catch (cause) { setEmailError(notify(cause)); }
  }
  return <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="User settings" onClick={event => closeOnBackdropClick(event, close)}>
    <div className="card settings modal user-settings-modal">
      <div className="panel-title"><h2>User settings</h2>
        <button type="button" className="secondary" onClick={close}>Close</button>
      </div>
      <p className="muted">{`Preferences for ${user.login}. These apply only to your account.`}</p>
      {loadError && <p className="error" role="alert">{`Couldn't load your settings: ${loadError}. Saving is disabled until they load.`}</p>}
      <div className="dialog-tabs" role="tablist" aria-label="Settings sections">
        {USER_SETTINGS_TABS.map(entry => <button type="button" role="tab" key={entry.id} id={`user-settings-tab-${entry.id}`} aria-selected={tab === entry.id} aria-controls="user-settings-panel" className={tab === entry.id ? "active" : ""} onClick={() => setTab(entry.id)}>{entry.label}</button>)}
      </div>
      <div className="settings-tab-panel" role="tabpanel" id="user-settings-panel" aria-labelledby={`user-settings-tab-${tab}`}>
        {tab === "appearance" && <>
          <fieldset><legend>Appearance</legend>
            <label>Language<Combobox value={draftLanguage} ariaLabel="Language" options={[{value:"auto", label:"Auto"}, ...LANGUAGES.map(entry => ({value:entry.id, label:entry.label}))]} onSelect={value => setDraftLanguage(value as LanguageSetting)}/></label>
            <label>Theme<Combobox value={draftTheme} ariaLabel="Theme" options={[{value:"light", label:"Light"}, {value:"dark", label:"Dark"}, {value:"forest", label:"Forest"}, {value:"system", label:"System — match device"}]} onSelect={value => { setDraftTheme(value as "light"|"dark"|"forest"|"system"); setSaved(false); }}/></label>
            <small>System follows your browser or operating system setting.</small>
            <label>Date format<Combobox value={dateFormat} ariaLabel="Date format" options={[{value:"auto", label:"Browser locale (recommended)"}, {value:"iso", label:"2026-08-16 14:30"}, {value:"dmy", label:"16.08.2026 14:30"}, {value:"dmy-ss", label:"16.08.2026 14:30:15"}, {value:"mdy", label:"08/16/2026 2:30 PM"}, {value:"mdy-ss", label:"08/16/2026 2:30:15 PM"}]} onSelect={value => { setDateFormat(value as DateFormat); setSaved(false); }}/></label>
            <small>Controls how dates look and are pasted back in the viewer.</small>
            {dateFormat === "auto" && !systemLocaleAvailable() && <small className="muted">Your browser did not report a system locale — choose one of the fixed formats above instead.</small>}
            <label>Zoom<Combobox value={String(draftZoom)} ariaLabel="Zoom" options={[80, 90, 100, 110, 120, 130, 140].map(step => ({value:String(step), label:`${step}%`}))} onSelect={value => { setDraftZoom(Number(value)); setSaved(false); }}/></label>
            <small>Scales the whole interface, including folder and file names.</small>
          </fieldset>
        </>}
        {tab === "browsing" && <>
          <fieldset><legend>Media loading</legend>
            <label>Items per request<input type="number" min={1} max={10000} value={draftStreamChunkSize}
              onChange={event => { const next = Number(event.target.value); if (Number.isFinite(next)) { setDraftStreamChunkSize(next); setSaved(false); } }}/></label>
            <small>Folder items are fetched in chunks of this size. A value above your largest folder (for example 10000) loads every folder with a single request. Lower values (about 10) show the first pictures sooner on slow connections; thumbnails always appear independently as they load.</small>
          </fieldset>
          <fieldset><legend>Thumbnails</legend>
            <label>Minimum size, px<input type="number" min={40} max={640} value={draftThumbMin}
              onChange={event => { const next = Number(event.target.value); if (Number.isFinite(next)) { setDraftThumbMin(next); setSaved(false); } }}/></label>
            <label>Maximum size, px<input type="number" min={0} max={640} value={draftThumbMax}
              onChange={event => { const next = Number(event.target.value); if (Number.isFinite(next)) { setDraftThumbMax(next); setSaved(false); } }}/></label>
            <small>These bounds drive the size bar shown on the timeline and folder views, and the growable tiles of the map's Selected area and No GPS panels. Equal values keep the tiles fixed; max 0 lets map tiles fill the panel and caps the size bar at 640.</small>
          </fieldset>
          <fieldset><legend>Default pictures</legend>
            <small>Shown while a thumbnail has not been generated yet, so you can see which items are not covered. You can pick a different picture for images, videos, and folders.</small>
            {(["image","video","folder"] as const).map(kind => {
              const value = kind === "image" ? defaultThumbImage : kind === "video" ? defaultThumbVideo : defaultThumbFolder;
              const onChange = kind === "image" ? setDefaultThumbImage : kind === "video" ? setDefaultThumbVideo : setDefaultThumbFolder;
              const open = thumbPickerOpen === kind;
              const current = defaultThumbPicture(kind);
              return <div className="thumb-picker" key={kind}>
                <span className="thumb-picker-label">{kind === "image" ? "Images" : kind === "video" ? "Videos" : "Folders"}</span>
                <div className="select-wrap">
                  <button type="button" className="select-button thumb-picker-button" aria-haspopup="listbox" aria-expanded={open} onClick={() => { setThumbPickerOpen(open ? null : kind); setCodecOpen(false); }}>
                    <span className="thumb-picker-current">
                      <span className="thumb-default-picture" style={{backgroundImage:`url("${svgDataUri(current.svg)}")`}}/>
                      {kind !== "image" && <span className={`thumb-kind-badge thumb-kind-badge-sm ${kind === "folder" ? "thumb-kind-folder" : "thumb-kind-video"}`}>{kind === "video" ? "▶" : "▰"}</span>}
                      <span>{current.name}</span>
                    </span>
                    <span className="select-caret" aria-hidden="true">▾</span>
                  </button>
                  {open && <ul className="select-listbox" role="listbox" aria-label={`Default picture for ${kind === "image" ? "images" : kind === "video" ? "videos" : "folders"}`}>
                    {DEFAULT_THUMB_PICTURES.map(picture => (
                      <li key={picture.id} role="option" aria-selected={value === picture.id} className={`thumb-picker-option-row${value === picture.id ? " selected" : ""}`}
                        onClick={() => { onChange(picture.id); setThumbPickerOpen(null); setSaved(false); }}>
                        <span className="thumb-picker-option-picture">
                          <span className="thumb-default-picture" style={{backgroundImage:`url("${svgDataUri(picture.svg)}")`}}/>
                          {kind !== "image" && <span className={`thumb-kind-badge thumb-kind-badge-sm ${kind === "folder" ? "thumb-kind-folder" : "thumb-kind-video"}`}>{kind === "video" ? "▶" : "▰"}</span>}
                        </span>
                        <span>{picture.name}</span>
                      </li>
                    ))}
                  </ul>}
                </div>
              </div>;
            })}
          </fieldset>
        </>}
        {tab === "playback" && <>
          <fieldset><legend>Video fallback profile</legend>
            <span className="settings-label">Transcode schema</span>
            <div className="select-wrap">
              <button type="button" className="select-button" disabled={!loaded} aria-label="Transcode schema" aria-haspopup="listbox" aria-expanded={codecOpen} onClick={() => { setCodecOpen(value => !value); setThumbPickerOpen(null); }}>
                <span>{transcodeShortLabel(codec)}</span><span className="select-caret" aria-hidden="true">▾</span>
              </button>
              {codecOpen && <ul className="select-listbox" role="listbox" aria-label="Transcode schema">
                {(Object.keys(TRANSCODE_SCHEMAS) as UserSettingsPayload["codec"][]).map(id => {
                  const schema = TRANSCODE_SCHEMAS[id];
                  return <li key={id} role="option" aria-selected={codec === id} onClick={() => { setCodec(id); setCodecOpen(false); setSaved(false); }}>
                    <strong>{schema.videoLabel} + {schema.audioLabel} → {schema.containerLabel}</strong>
                    <small>{`${schema.compressionLabel} compression — browser: ${schema.supportLabel}`}</small>
                  </li>;
                })}
              </ul>}
            </div>
            <small>Used when your browser cannot play the original video. Choose the profile your devices support best.</small>
            <small>{`Your browser plays directly without transcoding: ${supportedVideoFormats().join(", ") || "none"}.`}</small>
            <label className="check"><input type="checkbox" checked={showTranscodeReason} onChange={event => { setShowTranscodeReason(event.target.checked); setSaved(false); }}/> Show transcoded reason</label>
            <small>Shows a badge on videos in play mode: orange "Transcoded" with the reasons the original cannot play in your browser, or green "Direct play" when the original file plays as is.</small>
          </fieldset>
          <fieldset><legend>Play mode cache</legend>
            <PlayCacheField label="Items ahead" value={playCacheForward} onChange={value => { setPlayCacheForward(value); setSaved(false); }}/>
            <PlayCacheField label="Items behind" value={playCacheBackward} onChange={value => { setPlayCacheBackward(value); setSaved(false); }}/>
            <small>How many items after and before the one on screen play mode keeps downloaded, so paging that way shows them at once. Any whole number from 0 (no caching that way); Unlimited keeps the whole folder or favorite view. Larger windows use more data and memory — every cached photo is its full original.</small>
            <PlayCacheField label="Keep loaded within" value={playCacheKeep} onChange={value => { setPlayCacheKeep(value); setSaved(false); }}/>
            <small>Items already downloaded stay in memory while they are within this many items of the one on screen, even after paging moves them out of the range above, so going back to them needs no new download. Beyond it their memory is released. 0 releases them as soon as they leave the range; Unlimited keeps everything loaded until you leave play mode.</small>
          </fieldset>
        </>}
        {tab === "map" && <>
          <fieldset><legend>Map tiles</legend>
            <label>Tile source in light mode<Combobox value={mapTileProviderLight} ariaLabel="Tile source in light mode" options={LIGHT_MAP_TILE_OPTIONS} onSelect={value => { setMapTileProviderLight(value as MapTileSource); setSaved(false); }}/></label>
            <label>Tile source in dark/forest mode<Combobox value={mapTileProviderDark} ariaLabel="Tile source in dark/forest mode" options={DARK_MAP_TILE_OPTIONS} onSelect={value => { setMapTileProviderDark(value as MapTileSource); setSaved(false); }}/></label>
            <small>Dark or forest themes use a native dark source when available (CARTO Voyager dark, CARTO Native dark); other sources get a dark filter, except satellite and aerial imagery. OSM and Esri need no key; every CARTO and Mapy.com source needs one, configured by the admin in the Admin panel → Map tiles. Without a configured key, CARTO tiles show an "API key required" watermark and Mapy.com tiles do not load.</small>
            <label>Maximum zoom<input type="number" min={1} max={24} value={mapMaxZoom}
              onChange={event => { const next = Number(event.target.value); if (Number.isFinite(next)) { setMapMaxZoom(next); setSaved(false); } }}/></label>
            <small>Deepest zoom level the map may reach (1–24). Recommended: 19 for OpenStreetMap, 20 for CARTO, Esri and Mapy.com (Mapy.com stops at 20; its aerial imagery reaches 19–20 only in parts of Central Europe and 13 elsewhere). Higher values are allowed and just upscale the provider's best tiles, so expect blurry imagery past the recommended level.</small>
          </fieldset>
          <fieldset><legend>Map points of interest</legend>
            <label>POI provider in light mode<Combobox value={poiProviderLight} ariaLabel="POI provider in light mode" options={POI_SOURCE_OPTIONS} onSelect={value => { setPoiProviderLight(value as POISource); setSaved(false); }}/></label>
            <label>POI provider in dark/forest mode<Combobox value={poiProviderDark} ariaLabel="POI provider in dark/forest mode" options={POI_SOURCE_OPTIONS} onSelect={value => { setPoiProviderDark(value as POISource); setSaved(false); }}/></label>
            <small>Show restaurants, fuel stations, hotels and similar places inside the map. Geoapify and Mapbox need an API key configured by the admin in the Admin panel → Maps. Overpass is free and requires no key.</small>
          </fieldset>
        </>}
        {tab === "account" && <>
          <fieldset><legend>Email</legend>
            <label>Email address<input type="email" value={email} onChange={event => setEmail(event.target.value)} onBlur={() => void saveEmail()} autoComplete="email" placeholder="you@example.com"/></label>
            <small>Required to receive password reset links when you forget your password. Saved automatically when you leave the field.</small>
            <ErrorPopup message={emailError} onClose={() => setEmailError("")}/>
            {emailSaved && <p className="success">Email saved.</p>}
          </fieldset>
          <fieldset><legend>Security</legend>
            <button type="button" className="secondary" onClick={() => setPasswordModalOpen(true)}>Change password…</button>
            <small>Requires your current password. Use a separate strong password.</small>
          </fieldset>
        </>}
      </div>
      <ErrorPopup message={error} onClose={() => setError("")}/>
      {saved && <p className="success">Settings saved.</p>}
      <button type="button" className="settings-save" onClick={() => void saveSettings()} disabled={saving || !loaded}>{saving ? "Saving…" : "Save settings"}</button>
    </div>
    {passwordModalOpen && <ChangePasswordModal onClose={() => setPasswordModalOpen(false)}/>}
  </div>;
}

function AboutModal({onClose}:{onClose:()=>void}) {
  const [info, setInfo] = useState<About|null>(null);
  const [error, setError] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  useEffect(() => {
    api.about().then(setInfo).catch((cause:unknown) => setError((cause as Error).message));
  }, []);
  const version = info && info.version !== "dev" ? info.version : appVersion;
  const revision = info?.revision || appRevision;
  const buildDate = info?.buildDate || appBuildDate;
  async function copyAbout() {
    const lines = [
      `${info ? info.product : "Media Library"} ${version}`,
      `Git revision: ${revision}`,
      `Build date: ${buildDate}`,
      `Backend: ${info ? `${info.goVersion} · v${info.version}` : ""}`.trim(),
      `Frontend: React ${appStack.react} · TypeScript ${appStack.typescript} · Vite ${appStack.vite}`,
    ];
    if (info?.gatewayEnabled) lines.push(`Gateway: Caddy ${appStack.caddy}`);
    try {
      await copyText(lines.join("\n"));
      setCopyStatus("Copied.");
    } catch {
      setCopyStatus("Could not copy automatically.");
    }
  }
  return <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="About" onClick={event => closeOnBackdropClick(event, onClose)}>
    <div className="card settings modal about-modal">
      <div className="panel-title"><h2>About</h2>
        <button type="button" className="secondary" onClick={copyAbout} disabled={!info}>Copy</button>
        <button type="button" onClick={onClose}>Close</button>
      </div>
      <p className="muted">Media Library — self-hosted, multi-user photo and video library.</p>
      {copyStatus && <p className={copyStatus === "Copied." ? "success" : "error"}>{copyStatus}</p>}
      <dl className="about-table">
        <div><dt>Version</dt><dd>{version}</dd></div>
        <div><dt>Git revision</dt><dd>{revision}</dd></div>
        <div><dt>Build date</dt><dd>{buildDate}</dd></div>
        <div><dt>Backend</dt><dd>{info ? info.goVersion : "…"}{info ? ` · v${info.version}` : ""}</dd></div>
        <div><dt>Frontend</dt><dd>{`React ${appStack.react} · TypeScript ${appStack.typescript} · Vite ${appStack.vite}`}</dd></div>
        {info?.gatewayEnabled && <div><dt>Gateway</dt><dd>{`Caddy ${appStack.caddy}`}</dd></div>}
      </dl>
      {error && <p className="error">{`Could not read backend version: ${error}`}</p>}
    </div>
  </div>;
}

function ChangePasswordModal({onClose}:{onClose:()=>void}) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(""); setSaved(false);
    if (newPassword !== confirmPassword) { setError("Passwords do not match"); return; }
    setBusy(true);
    try {
      await api.changePassword(currentPassword, newPassword);
      setSaved(true);
      setCurrentPassword(""); setNewPassword(""); setConfirmPassword("");
    } catch (cause) { setError((cause as Error).message); } finally { setBusy(false); }
  }
  return <div className="modal-backdrop nested" role="dialog" aria-modal="true" aria-label="Change password" onClick={event => closeOnBackdropClick(event, onClose)}>
    <div className="card settings modal">
      <div className="panel-title"><h2>Change password</h2><button type="button" onClick={onClose}>Close</button></div>
      <form onSubmit={submit}>
        <label>Current password<input type="password" value={currentPassword} onChange={event => setCurrentPassword(event.target.value)} autoComplete="current-password" required/></label>
        <label>New password<input type="password" value={newPassword} onChange={event => setNewPassword(event.target.value)} autoComplete="new-password" required/></label>
        <label>Confirm new password<input type="password" value={confirmPassword} onChange={event => setConfirmPassword(event.target.value)} autoComplete="new-password" required/></label>
        <ErrorPopup message={error} onClose={() => setError("")}/>
        {saved && <p className="success">Password updated.</p>}
        <button type="submit" disabled={busy}>{busy ? "Saving…" : "Update password"}</button>
      </form>
    </div>
  </div>;
}

function Libraries() {
  const [items, setItems] = useState<Library[]>([]);
  useEffect(() => { api.libraries().then(setItems); }, []);
  return <main className="browser-page"><h1>Your libraries</h1><div className="grid">{items.map(item =>
    <LibraryTile key={item.id} item={item}/>
  )}</div></main>;
}

// Statistics line inside a popup menu, computed by a backend recursive query.
// Menus mount their content only while open, so every open recalculates.
function InlineStatsLine({load}:{load:()=>Promise<{images:number; videos:number; documents:number}>}) {
  const [counts, setCounts] = useState<{images:number; videos:number; documents:number}|null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    load().then(result => { if (!cancelled) setCounts(result); })
      .catch(cause => { if (!cancelled) setError((cause as Error).message); });
    return () => { cancelled = true; };
  }, []);
  if (error) return <span className="error">{error}</span>;
  if (!counts) return <span className="muted">Loading statistics…</span>;
  return <span className="folder-stats-inline">{`Images: ${counts.images} · Videos: ${counts.videos} · Documents: ${counts.documents}`}</span>;
}

// Shared ⋮ dropdown used by library tiles, folder entries, admin library rows
// and favorite-view rows: one trigger style, one portal popup, all themes.
// Shared ⋮ affordance used by library tiles, folder entries, admin library rows
// and favorite-view rows: one trigger style, one portal popup, all themes.
// Passing `onOpen` (and no children) turns it into a plain trigger that opens a
// dialog instead of a dropdown, so the dots never carry menu actions.
function CardMenu({ariaLabel, children, onOpen}:{ariaLabel:string; children?:ReactNode; onOpen?:()=>void}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{top:number; left:number; maxHeight?:number}|null>(null);
  const menuRef = useRef<HTMLButtonElement>(null);
  const menuPopupRef = useRef<HTMLDivElement|null>(null);
  // The menu is placed from its measured size: below the ⋮ button when it
  // fits, otherwise above it (cards at the bottom of the screen), otherwise
  // pinned inside the viewport with its own scroll. It is re-placed when its
  // size changes (the statistics line arrives) and on resize/scroll.
  useLayoutEffect(() => {
    if (!menuOpen) { setMenuPos(null); return; }
    const place = () => {
      const btn = menuRef.current;
      const popup = menuPopupRef.current;
      if (!btn || !popup) return;
      setMenuPos(placeCardMenu(btn.getBoundingClientRect(), popup.scrollWidth, popup.scrollHeight, window.innerWidth, window.innerHeight));
    };
    place();
    const observer = typeof ResizeObserver !== "undefined" && menuPopupRef.current ? new ResizeObserver(place) : null;
    if (observer && menuPopupRef.current) observer.observe(menuPopupRef.current);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => { observer?.disconnect(); window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [menuOpen]);
  useEffect(() => {
    if (!menuOpen) return;
    function handle(e:Event) {
      if (menuPopupRef.current && !menuPopupRef.current.contains(e.target as Node) && menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    }
    document.addEventListener("mousedown", handle);
    return () => document.removeEventListener("mousedown", handle);
  }, [menuOpen]);
  return <div className="item-menu folder-menu">
    <button type="button" className="menu-summary" aria-label={ariaLabel} ref={menuRef} aria-haspopup={onOpen ? undefined : "menu"} aria-expanded={onOpen ? undefined : menuOpen} onClick={() => onOpen ? onOpen() : setMenuOpen(open => !open)}><span className="menu-dots"/></button>
    {menuOpen && createPortal(<div className="item-submenu portal-fixed" role="menu" ref={menuPopupRef}
      style={menuPos ? {top:menuPos.top, left:menuPos.left, maxHeight:menuPos.maxHeight} : {top:0, left:0, visibility:"hidden"}}
      onClick={event => { if ((event.target as HTMLElement).closest('button[role="menuitem"]')) setMenuOpen(false); }}>
      {children}
    </div>, document.body)}
  </div>;
}

// Where a card's dropdown goes, from the ⋮ button's rect and the menu's
// measured size: below if it fits, else above, else pinned to the viewport
// edge with a max height (the menu scrolls); horizontally kept on screen.
export function placeCardMenu(anchor:{top:number; bottom:number; left:number; right:number}, width:number, height:number, viewportWidth:number, viewportHeight:number, gap = 4, margin = 8) {
  const left = Math.max(margin, Math.min(anchor.left, viewportWidth - width - margin));
  if (anchor.bottom + gap + height <= viewportHeight - margin) return {top:anchor.bottom + gap, left};
  if (anchor.top - gap - height >= margin) return {top:anchor.top - gap - height, left};
  const maxHeight = viewportHeight - 2 * margin;
  return {top:Math.max(margin, viewportHeight - margin - Math.min(height, maxHeight)), left, maxHeight};
}

function LibraryTile({item}:{item:Library}) {
  const navigate = useNavigate();
  const {setDialogLibrary} = useLibraryDialog();
  return <div className="card library library-tile">
    <Link className="folder-thumb-button" aria-label={`Open library ${item.name}`} to={`/library/${item.id}`}><span className="folder">▰</span></Link>
    <button type="button" className="folder-title-button" onClick={() => navigate(`/library/${item.id}`)}><h2>{item.name}</h2></button>
    <CardMenu ariaLabel={`Edit library ${item.name}`} onOpen={() => setDialogLibrary(item)}/>
  </div>;
}

function ThumbnailRefreshModal({title,busy,error,onClose,onRefresh}:{title:string; busy:boolean; error:string; onClose:()=>void; onRefresh:(recreateExisting:boolean, foldersOnly?:boolean)=>void}) {
  return <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={`Refresh thumbnails ${title}`} onClick={event => closeOnBackdropClick(event, onClose)}>
    <div className="card settings modal">
      <div className="panel-title"><h2>{`Refresh thumbnails: ${title}`}</h2><button type="button" onClick={onClose}>Close</button></div>
      <p className="muted">Choose whether existing thumbnails should be kept or regenerated.</p>
      <ErrorPopup message={error}/>
      <div className="action-row">
        <button type="button" disabled={busy} onClick={() => onRefresh(false)}>Missing only</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => onRefresh(true)}>Recreate existing</button>
        <button type="button" className="secondary" disabled={busy} title="Rebuild folder covers and keep photo and video thumbnails" onClick={() => onRefresh(true, true)}>Recreate folder covers only</button>
      </div>
    </div>
  </div>;
}

function MetadataRefreshModal({title,busy,error,onClose,onRefresh}:{title:string; busy:boolean; error:string; onClose:()=>void; onRefresh:(recreateExisting:boolean, updateGps:boolean, updateTakenAt:boolean)=>void}) {
  const [recreateExisting, setRecreateExisting] = useState(false);
  const [updateGps, setUpdateGps] = useState(false);
  const [updateTakenAt, setUpdateTakenAt] = useState(false);
  return <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={`Refresh metadata ${title}`} onClick={event => closeOnBackdropClick(event, onClose)}>
    <div className="card settings modal">
      <div className="panel-title"><h2>{`Re-extract metadata: ${title}`}</h2><button type="button" onClick={onClose}>Close</button></div>
      <ErrorPopup message={error}/>
      <p className="muted">Every file is re-extracted; a checked option also overwrites values files already have, an unchecked one only fills what is still missing. This does not recreate thumbnail files; use Refresh thumbnails separately.</p>
      <label className="check"><input type="checkbox" checked={recreateExisting} onChange={event => setRecreateExisting(event.target.checked)}/> Re-extract metadata JSON for all files</label>
      <label className="check"><input type="checkbox" checked={updateGps} onChange={event => setUpdateGps(event.target.checked)}/> Update GPS coordinates</label>
      <label className="check"><input type="checkbox" checked={updateTakenAt} onChange={event => setUpdateTakenAt(event.target.checked)}/> Update date/time</label>
      <div className="action-row">
        <button type="button" disabled={busy} onClick={() => onRefresh(recreateExisting, updateGps, updateTakenAt)}>Refresh</button>
      </div>
    </div>
  </div>;
}

// Media-kind filter shared by Folders, Timeline and Favorites: any subset of
// the kinds can be checked. The selection travels to the viewer as the `kind`
// URL parameter: "all" (omitted) or a comma list in MEDIA_KINDS order.
const MEDIA_KINDS = ["image", "video", "document"] as const;
type MediaKind = typeof MEDIA_KINDS[number];
const ALL_MEDIA_KINDS:MediaKind[] = [...MEDIA_KINDS];
const MEDIA_KIND_LABELS:Record<MediaKind, string> = {image:"Images", video:"Videos", document:"Documents"};

function parseKinds(raw:string|null|undefined):MediaKind[] {
  const parts = (raw ?? "").split(",").map(part => part.trim());
  const kinds = MEDIA_KINDS.filter(kind => parts.includes(kind));
  return kinds.length > 0 ? kinds : ALL_MEDIA_KINDS;
}

function kindsParam(kinds:readonly MediaKind[]):string {
  const ordered = MEDIA_KINDS.filter(kind => kinds.includes(kind));
  return ordered.length === 0 || ordered.length === MEDIA_KINDS.length ? "all" : ordered.join(",");
}

// Checkbox dropdown of the kinds; the button reads "All" when every kind is
// checked. At least one kind always stays checked, so unchecking the last one
// is ignored.
function KindFilter({value, onChange}:{value:MediaKind[]; onChange:(next:MediaKind[])=>void}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{top:number; left:number; minWidth:number}>({top:0, left:0, minWidth:0});
  const buttonRef = useRef<HTMLButtonElement|null>(null);
  const panelRef = useRef<HTMLDivElement|null>(null);
  useEffect(() => {
    if (!open) return;
    const btn = buttonRef.current;
    if (btn) {
      const r = btn.getBoundingClientRect();
      setPos({top: r.bottom + 6, left: r.left, minWidth: Math.max(r.width, 140)});
    }
    function onDocClick(event:Event) {
      if (buttonRef.current && !buttonRef.current.contains(event.target as Node)
          && panelRef.current && !panelRef.current.contains(event.target as Node)) setOpen(false);
    }
    function onKey(event:KeyboardEvent) { if (event.key === "Escape") setOpen(false); }
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDocClick); document.removeEventListener("keydown", onKey); };
  }, [open]);
  const all = kindsParam(value) === "all";
  const label = all ? "All" : MEDIA_KINDS.filter(kind => value.includes(kind)).map(kind => MEDIA_KIND_LABELS[kind]).join(", ");
  function toggle(kind:MediaKind, checked:boolean) {
    const next = checked ? [...value, kind] : value.filter(item => item !== kind);
    if (next.length > 0) onChange(MEDIA_KINDS.filter(item => next.includes(item)));
  }
  return <div className={`select-wrap bar-select-wrap${open ? " open" : ""}`}>
    <button type="button" className="bar-select bar-select-button kind-filter-button" ref={buttonRef} aria-label="Media kinds" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(v => !v)}>
      <span>{label}</span><span className="select-caret" aria-hidden="true">▾</span>
    </button>
    {open && createPortal(<div className="bar-listbox portal-fixed kind-filter-panel" role="dialog" aria-label="Media kinds" ref={panelRef}
      style={{top: pos.top, left: pos.left, minWidth: pos.minWidth}}>
      {MEDIA_KINDS.map(kind => (
        <label key={kind} className="check"><input type="checkbox" checked={value.includes(kind)} onChange={event => toggle(kind, event.target.checked)}/> {MEDIA_KIND_LABELS[kind]}</label>
      ))}
    </div>, document.body)}
  </div>;
}

function BarSelect<T extends string>({value, options, onChange, ariaLabel, className, style}:{value:T; options:{value:T; label:string}[]; onChange:(value:T)=>void; ariaLabel?:string; className?:string; style?:CSSProperties}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{top:number; left:number; minWidth:number}>({top:0, left:0, minWidth:0});
  const buttonRef = useRef<HTMLButtonElement|null>(null);
  const listboxRef = useRef<HTMLUListElement|null>(null);
  useEffect(() => {
    if (!open) return;
    const btn = buttonRef.current;
    if (btn) {
      const r = btn.getBoundingClientRect();
      setPos({top: r.bottom + 6, left: r.left, minWidth: Math.max(r.width, 120)});
    }
    function onDocClick(event:Event) {
      if (buttonRef.current && !buttonRef.current.contains(event.target as Node)
          && listboxRef.current && !listboxRef.current.contains(event.target as Node)) setOpen(false);
    }
    function onKey(event:KeyboardEvent) { if (event.key === "Escape") setOpen(false); }
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDocClick); document.removeEventListener("keydown", onKey); };
  }, [open]);
  const current = options.find(option => option.value === value) ?? options[0];
  const label = ariaLabel ?? current?.label;
  return <div className={`select-wrap bar-select-wrap${open ? " open" : ""}`}>
    <button type="button" role="combobox" className={`bar-select bar-select-button${className ? " " + className : ""}`} ref={buttonRef} aria-label={label} aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen(v => !v)} style={style}>
      <span>{current?.label ?? value}</span><span className="select-caret" aria-hidden="true">▾</span>
    </button>
    {open && createPortal(<ul className="bar-listbox portal-fixed" role="listbox" aria-label={ariaLabel} ref={listboxRef}
      style={{top: pos.top, left: pos.left, minWidth: pos.minWidth}}
      onClick={() => setOpen(false)}>
      {options.map(option => (
        <li key={option.value} role="option" aria-selected={option.value === value} onClick={() => onChange(option.value)}>
          <span>{option.label}</span>
        </li>
      ))}
    </ul>, document.body)}
  </div>;
}

// Combobox renders like a native select (open a list) but always drops the
// selection list exactly below the trigger, inside a portal, so clipping
// ancestors can never shift it.
function Combobox<T extends string>({value, options, onSelect, ariaLabel, className, disabled, style}:{value:T; options:{value:T; label:string}[]; onSelect:(value:T)=>void; ariaLabel:string; className?:string; disabled?:boolean; style?:CSSProperties}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{top:number; left:number; minWidth:number}>({top:0, left:0, minWidth:0});
  const triggerRef = useRef<HTMLButtonElement|null>(null);
  const listboxRef = useRef<HTMLUListElement|null>(null);
  useEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    if (trigger) {
      const r = trigger.getBoundingClientRect();
      setPos({top: r.bottom + 6, left: r.left, minWidth: Math.max(r.width, 120)});
    }
    function onDocClick(event:Event) {
      if (triggerRef.current && !triggerRef.current.contains(event.target as Node)
          && listboxRef.current && !listboxRef.current.contains(event.target as Node)) setOpen(false);
    }
    function onScroll() { setOpen(false); }
    function onKey(event:KeyboardEvent) { if (event.key === "Escape") setOpen(false); }
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);
  const current = options.find(option => option.value === value);
  return <div className={`combobox-wrap${open ? " open" : ""}`}>
    <button type="button" role="combobox" aria-haspopup="listbox" aria-expanded={open} aria-label={ariaLabel}
      ref={triggerRef} disabled={disabled} className={`combobox-trigger${className ? " " + className : ""}`}
      onClick={() => !disabled && setOpen(value => !value)} style={style}>
      <span>{current?.label ?? value}</span><span className="select-caret" aria-hidden="true">▾</span>
    </button>
    {open && createPortal(<ul className="bar-listbox portal-fixed combobox-listbox" role="listbox" aria-label={ariaLabel} ref={listboxRef}
      style={{top: pos.top, left: pos.left, minWidth: pos.minWidth}}
      onClick={() => setOpen(false)}>
      {options.map(option => (
        <li key={option.value} role="option" aria-selected={option.value === value} onClick={() => onSelect(option.value)}>
          <span>{option.label}</span>
        </li>
      ))}
    </ul>, document.body)}
  </div>;
}

function Browser() {
  const {id="", folderId} = useParams(); const navigate = useNavigate(); const location = useLocation();
  const libraryId = Number(id);
  const currentFolderId = folderId == null ? null : Number(folderId);
  const favParam = new URLSearchParams(location.search).get("fav");
  const [view, setView] = useState<"tile"|"list">("tile");
  const [kinds, setKinds] = useState<MediaKind[]>(ALL_MEDIA_KINDS);
  const kind = kindsParam(kinds);
  const streamChunkSize = useContext(StreamChunkSizeCtx);
  useSyncBrowserBarMetrics();
  const {entries, setEntries, done:entriesDone, loading:entriesLoading, loadMore} = useBufferedFolderEntries(libraryId, currentFolderId, kind !== "all", streamChunkSize);
  const [selected, setSelected] = useState<ID[]>([]);
  const [selectedFolders, setSelectedFolders] = useState<ID[]>([]);
  const mediaItems = entries.flatMap(entry => entry.type === "media" && entry.media ? [entry.media] : []);
  const visibleEntries = useMemo(
    () => kind === "all" ? entries : entries.filter(entry => entry.type === "media" && entry.media != null && kinds.includes(entry.media.kind as MediaKind)),
    [entries, kind, kinds]
  );
  const gridRef = useRef<HTMLDivElement|null>(null);
  const [favItem, setFavItem] = useState<Media|null>(null);
  const [favFolder, setFavFolder] = useState<{id:ID; name:string}|null>(null);
  const kb = useGridKeyboard({
    enabled: favItem == null && favFolder == null,
    containerRef: gridRef,
    onToggle: id => {
      const entryId = Number(id.slice(1));
      if (id.startsWith("f")) toggleSelected(setSelectedFolders)(entryId);
      else toggleSelected(setSelected)(entryId);
    },
    onFavorite: id => {
      const entry = entries.find(e => (id.startsWith("f") ? `f${e.id}` : e.type === "media" && e.media ? `m${e.media.id}` : "") === id);
      if (!entry) return;
      if (entry.type === "folder") setFavFolder({id: entry.id, name: entry.name});
      else setFavItem(entry.media ?? null);
    }
  });
  const filterFocus = useFilterFocus(kb, gridRef, entries, visibleEntries, entryCardId);
  // A breadcrumb link back to an ancestor folder carries the folder it was
  // opened from in the navigation state: highlight it and scroll it into view
  // so the user sees where they came back from without scrolling themselves.
  // Leaving the viewer does the same for the media item that was open, so the
  // grid comes back positioned on it rather than at the top.
  // Browser Back from a subfolder focuses it here too (useReturnFolderId).
  // A target beyond the loaded pages of a big folder pulls more pages until
  // it arrives or the folder is exhausted.
  const returnToFolderId = useReturnFolderId();
  const returnToMediaId = useReturnMediaId();
  useEffect(() => { lastBrowsedFolderId = currentFolderId; }, [currentFolderId, location.key]);
  const consumedReturnKey = useRef<string|null>(null);
  useEffect(() => {
    if (consumedReturnKey.current === location.key) return;
    if (returnToFolderId != null && returnToFolderId !== currentFolderId && entries.some(entry => entry.type === "folder" && entry.id === returnToFolderId)) {
      consumedReturnKey.current = location.key;
      kb.focus(`f${returnToFolderId}`, true);
      return;
    }
    if (returnToMediaId != null && entries.some(entry => entry.type === "media" && entry.media?.id === returnToMediaId)) {
      consumedReturnKey.current = location.key;
      consumeReturnMediaId(returnToMediaId);
      kb.focus(`m${returnToMediaId}`, true);
      return;
    }
    // Only a target a breadcrumb handed over is worth paging for; a Back guess
    // (the last folder or item shown) may belong elsewhere.
    const handed = location.state as {returnToFolderId?:ID; returnToMediaId?:ID} | null;
    const waiting = (handed?.returnToFolderId != null && handed.returnToFolderId !== currentFolderId) || handed?.returnToMediaId != null;
    if (!waiting) return;
    if (!entriesDone && !entriesLoading) void loadMore();
  }, [entries, entriesDone, entriesLoading, loadMore, currentFolderId, returnToFolderId, returnToMediaId, location.key, location.state, kb.focus]);
  // Folders → Timeline focuses where the user is: the focused card (or on a
  // scrolled page the first visible one); a folder card hands over its path,
  // so the timeline focuses that folder's first item in its own order.
  function openTimelineAt(target:string) {
    const container = gridRef.current;
    const focused = kb.focusId ? container?.querySelector(`[data-kb-id="${kb.focusId}"]`) : null;
    const card = focused && cardOnScreen(focused) ? focused : window.scrollY > 0 ? firstCardOnScreen(container, "[data-kb-card]") : null;
    const cardId = card?.getAttribute("data-kb-id") ?? "";
    const entry = entries.find(item => entryCardId(item) === cardId);
    if (!entry) { navigate(target); return; }
    navigate(target, {state: entry.type === "folder" ? {returnToFolderPath: entry.relativePath} : {returnToMediaId: entry.media?.id}});
  }
  function applyBulkPatch(patches:BulkPatch[]) {
    setEntries(currentEntries => currentEntries.map(entry => {
      if (entry.type !== "media" || !entry.media) return entry;
      const p = patches.find(patch => patch.id === entry.media?.id);
      if (!p) return entry;
      return {...entry, media:mergeBulkPatch(entry.media, p)};
    }));
    setSelected([]);
  }
  return <main className="browser-page" ref={gridRef}><div className="browser-bar"><div className="browser-bar-inner">
    <BarSelect value={currentFolderId == null ? `/library/${id}` : `/library/${id}/folder/${currentFolderId}`}
      options={[
        {value:`/library/${id}${currentFolderId != null ? `/folder/${currentFolderId}` : ""}`, label:"Folders"},
        {value:`/library/${id}/timeline${currentFolderId != null ? `/${currentFolderId}` : ""}`, label:"Timeline"},
        {value:`/map?library=${id}${currentFolderId != null ? `&folder=${currentFolderId}` : ""}`, label:"Map"},
      ]}
      onChange={v => { if (v.startsWith(`/library/${id}/timeline`)) openTimelineAt(v); else navigate(v); }}/>
    <span className="bar-sep"/>
    <BarSelect value={view} options={[{value:"tile", label:"Tile"}, {value:"list", label:"List"}]} onChange={v => setView(v as "tile"|"list")}/>
    <span className="bar-sep"/>
    <KindFilter value={kinds} onChange={value => { filterFocus.capture(); setKinds(value); }}/>
    <span className="bar-sep"/>
    <ThumbSizeBar/>
    <span className="bar-sep"/>
    <BulkGPSBar items={mediaItems} selectedIds={selected} selectedFolders={selectedFolders} onSelectedIds={setSelected} onUpdated={applyBulkPatch}/></div></div>
    <VirtualEntries entries={visibleEntries} view={view} libraryId={libraryId} itemNav={favParam ? {fav:favParam, ...(kind !== "all" ? {kind} : {})} : kind !== "all" ? {kind} : undefined} selectedIds={selected} selectedFolderIds={selectedFolders} onToggleSelected={toggleSelected(setSelected)} onToggleFolderSelected={toggleSelected(setSelectedFolders)} onOpenFolder={entry => navigate(`/library/${libraryId}/folder/${entry.id}${favParam ? `?fav=${encodeURIComponent(favParam)}` : ""}`)} onFolderHidden={id => setEntries(current => current.filter(entry => entry.type !== "folder" || entry.id !== id))} onLoadMore={() => void loadMore()} moreLoading={entriesLoading} moreDone={entriesDone} kbFocusId={kb.focusId} kbBand={kb.bandIds} kbFocus={kb.focus}/>
    {favItem && createPortal(<FavoriteViewChooser item={favItem} onChange={() => setFavItem(null)} onClose={() => setFavItem(null)}/>, document.body)}
    {favFolder && createPortal(<FolderFavoriteViewChooser folderId={favFolder.id} folderName={favFolder.name} onChange={() => setFavFolder(null)} onClose={() => setFavFolder(null)}/>, document.body)}
  </main>;
}

function LibraryTimeline() {
  const {id="", folderId} = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const libraryId = Number(id);
  const currentFolderId = folderId == null ? null : Number(folderId);
  const favParam = new URLSearchParams(location.search).get("fav");
  useSyncBrowserBarMetrics();
  const [items, setItems] = useState<Media[]>([]);
  const [loading, setLoading] = useState(true);
  // Which folder `items` belong to: moving between folder timelines keeps
  // this component, so for a moment `items` still hold the previous folder's.
  const [loadedFor, setLoadedFor] = useState<string|null>(null);
  const itemsCurrent = loadedFor === `${libraryId}/${currentFolderId}`;
  const [kinds, setKinds] = useState<MediaKind[]>(ALL_MEDIA_KINDS);
  const kind = kindsParam(kinds);
  const [sort, setSort] = useState<"desc"|"asc">("asc");
  const [gpsFilter, setGpsFilter] = useState<"all"|"gps"|"nogps">("all");
  const {size:thumbSize} = useContext(ThumbCtx);
  useEffect(() => {
    if (!Number.isFinite(libraryId)) return;
    let cancelled = false;
    const key = `${libraryId}/${currentFolderId}`;
    // A timeline seen a moment ago (e.g. Back from a subfolder's timeline)
    // shows its cached media at once; the fresh list replaces it only if it
    // differs, so the focus and drawn groups survive the refresh.
    const cached = timelineMediaCache.get(key);
    const show = (media:Media[]) => {
      lastTimelineItems = {folderId:currentFolderId, ids:new Set(media.map(item => item.id))};
      setItems(media); setLoadedFor(key); setLoading(false);
    };
    if (cached) show(cached.media);
    else { setLoading(true); setItems([]); }
    const request = currentFolderId == null ? api.libraryMedia(libraryId) : api.folderMedia(libraryId, currentFolderId);
    request.then(media => {
      if (cancelled) return;
      const json = JSON.stringify(media);
      rememberTimelineMedia(key, media, json);
      if (!cached || cached.json !== json) show(media);
    })
      .catch(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [libraryId, currentFolderId]);
  const allSorted = useMemo(() => sortMedia(items, sort), [items, sort]);
  const sorted = useMemo(() => allSorted.filter(item =>
    kinds.includes(item.kind as MediaKind) &&
    (gpsFilter === "all" ? true : gpsFilter === "nogps" ? item.gps === "" : item.gps !== "")
  ), [allSorted, kinds, gpsFilter]);
  // A whole-library timeline can mount tens of thousands of cards at once.
  // Render the date groups in batches so the first paint stays responsive and
  // scrolling never has to lay out every tile up front; offscreen groups are
  // additionally skipped by the compositor via content-visibility.
  const groups = useMemo(() => groupByDate(sorted), [sorted]);
  // Coming back from the viewer, the date group holding the item that was
  // open is drawn in the first frame instead of after every group above it.
  const viewerTarget = useReturnTarget();
  // Coming up from a subfolder's timeline, the first of its media here.
  const subfolderItems = useReturnTimelineItems(currentFolderId);
  // Coming from Folders with a folder card focused, that folder's first item.
  const folderPath = (location.state as {returnToFolderPath?:string} | null)?.returnToFolderPath;
  const returnTarget = useMemo(() => {
    if (viewerTarget != null && sorted.some(item => item.id === viewerTarget)) return viewerTarget;
    if (folderPath) return sorted.find(item => item.relativePath.startsWith(`${folderPath}/`))?.id ?? viewerTarget;
    return subfolderItems ? sorted.find(item => subfolderItems.has(item.id))?.id ?? viewerTarget : viewerTarget;
  }, [viewerTarget, subfolderItems, folderPath, sorted]);
  const [selected, setSelected] = useState<ID[]>([]);
  const gridRef = useRef<HTMLDivElement|null>(null);
  const [favItem, setFavItem] = useState<Media|null>(null);
  const kb = useGridKeyboard({
    enabled: favItem == null && !loading,
    containerRef: gridRef,
    onToggle: id => { if (id.startsWith("m")) toggleSelected(setSelected)(Number(id.slice(1))); },
    onFavorite: id => { if (id.startsWith("m")) { const found = items.find(m => `m${m.id}` === id); if (found) setFavItem(found); } }
  });
  const filterFocus = useFilterFocus(kb, gridRef, allSorted, sorted, mediaCardId);
  const returnGroup = useMemo(() => groupIndexOf(groups, returnTarget), [groups, returnTarget]);
  // After a filter change the kept item's date group is the one drawn first.
  const anchorGroup = useMemo(() => filterFocus.target == null ? returnGroup : groupIndexOf(groups, Number(filterFocus.target.slice(1))), [groups, filterFocus.target, returnGroup]);
  const live = useLiveGroups(groups, anchorGroup, gridRef, thumbSize);
  const onToggleSelected = useMemo(() => toggleSelected(setSelected), []);
  const cardNav = useMemo<ItemNav>(() => ({root: currentFolderId != null ? String(currentFolderId) : "all", kind, ...(gpsFilter !== "all" ? {gps:gpsFilter} : {}), ...(favParam ? {fav:favParam} : {})}), [currentFolderId, kind, gpsFilter, favParam]);
  // Timeline → Folders focuses where the first focused item lives: the
  // subfolder of this folder that holds it, or the item itself when it sits
  // directly here (the folder list pages in until the card arrives).
  async function openFoldersAt(target:string) {
    const anchorId = firstFocusedTimelineItem(gridRef.current, kb.focusId);
    const anchor = anchorId == null ? undefined : items.find(item => item.id === anchorId);
    if (!anchor) { navigate(target); return; }
    const childId = await childFolderToward(libraryId, anchor.folderId, currentFolderId);
    navigate(target, {state: childId == null ? {returnToMediaId: anchor.id} : {returnToFolderId: childId}});
  }
  // Leaving the viewer (breadcrumb or Back) hands back the item that was open,
  // so the timeline reopens focused on it — as soon as its date group is drawn.
  const consumedReturnKey = useRef<string|null>(null);
  useEffect(() => {
    if (returnTarget == null || consumedReturnKey.current === location.key) return;
    if (loading || !itemsCurrent || returnGroup < 0 || !live.isLive(returnGroup)) return;
    consumedReturnKey.current = location.key;
    consumeReturnMediaId(returnTarget);
    kb.focus(`m${returnTarget}`, true);
  }, [loading, itemsCurrent, live, returnGroup, returnTarget, location.key, kb.focus]);
  function applyBulkPatch(patches:BulkPatch[]) {
    setItems(current => current.map(item => {
      const p = patches.find(patch => patch.id === item.id);
      return p ? mergeBulkPatch(item, p) : item;
    }));
    setSelected([]);
  }
  return <main className="browser-page" ref={gridRef}>
    <div className="browser-bar"><div className="browser-bar-inner">
      <BarSelect value={`/library/${id}/timeline${currentFolderId != null ? `/${currentFolderId}` : ""}`}
        options={[
          {value:`/library/${id}${currentFolderId != null ? `/folder/${currentFolderId}` : ""}`, label:"Folders"},
          {value:`/library/${id}/timeline${currentFolderId != null ? `/${currentFolderId}` : ""}`, label:"Timeline"},
          {value:`/map?library=${id}${currentFolderId != null ? `&folder=${currentFolderId}` : ""}`, label:"Map"},
        ]}
        onChange={v => {
          if (!v) return;
          if (v.startsWith(`/library/${id}/timeline`) || v.startsWith("/map")) { navigate(v); return; }
          void openFoldersAt(v);
        }}/>
      <span className="bar-sep"/>
      <KindFilter value={kinds} onChange={value => { filterFocus.capture(); setKinds(value); }}/>
      <BarSelect value={sort} options={[{value:"desc", label:"Newest first"}, {value:"asc", label:"Oldest first"}]} onChange={v => { filterFocus.capture(); setSort(v as "desc"|"asc"); }}/>
      <BarSelect ariaLabel="GPS" value={gpsFilter} options={[{value:"all", label:"All"}, {value:"gps", label:"Geotagged"}, {value:"nogps", label:"No GPS"}]} onChange={v => { filterFocus.capture(); setGpsFilter(v as "all"|"gps"|"nogps"); }}/>
      <span className="bar-sep"/>
      <ThumbSizeBar/>
      <span className="bar-sep"/>
    <BulkGPSBar items={sorted} selectedIds={selected} onSelectedIds={setSelected} onUpdated={applyBulkPatch}/></div></div>
    {loading ? <div className="empty-state">
      <p>Loading this folder’s timeline…</p>
      <button type="button" className="button-like active" onClick={() => navigate(-1)}>Cancel and go back</button>
    </div> :
    sorted.length === 0 ? <div className="empty-state"><p>No dated items here yet.</p></div> :
      <div className="timeline-grid" style={{"--thumb-tile": `${thumbSize}px`} as CSSProperties}>{groups.map((group, index) =>
        <TimelineGroupView key={group.label} group={group} index={index} live={live.isLive(index)} placeholderHeight={live.placeholderHeight(group.items.length)} libraryId={libraryId} trajectoryFolderId={currentFolderId ?? undefined} sort={sort === "asc" ? "date-asc" : "date"} nav={cardNav}
          selected={selected} onToggleSelected={onToggleSelected} focusId={kb.focusId} bandIds={kb.bandIds} focus={kb.focus}/>
      )}</div>}
    {!loading && sorted.length > 0 && <TimelineDateRail containerRef={gridRef}/>}
    {favItem && createPortal(<FavoriteViewChooser item={favItem} onChange={() => setFavItem(null)} onClose={() => setFavItem(null)}/>, document.body)}
  </main>;
}

// A slim vertical scrollbar on the left edge of the timeline page. Its track
// carries one tick per date group, so hovering anywhere on it reveals which
// date that scroll position belongs to; clicking jumps there, dragging the
// thumb scrubs the page.

// Whether any part of a card shows below the browser bar.
function cardOnScreen(card:Element) {
  const barBottom = document.querySelector(".browser-bar")?.getBoundingClientRect().bottom ?? 0;
  const rect = card.getBoundingClientRect();
  return rect.bottom > barBottom && rect.top < window.innerHeight;
}
// The first matching card visible below the browser bar, else the first one.
function firstCardOnScreen(container:HTMLElement|null, selector:string):Element|null {
  const cards = Array.from(container?.querySelectorAll(selector) ?? []);
  return cards.find(cardOnScreen) ?? cards[0] ?? null;
}

// The timeline item the user is on: the keyboard-focused card while it is on
// screen, otherwise the first card visible below the browser bar.
function firstFocusedTimelineItem(container:HTMLElement|null, focusId:string|null):ID|null {
  if (!container) return null;
  if (focusId?.startsWith("m")) {
    const card = container.querySelector(`[data-kb-id="${focusId}"]`);
    if (card && cardOnScreen(card)) return Number(focusId.slice(1));
  }
  const first = firstCardOnScreen(container, '[data-kb-id^="m"]');
  return first ? Number(first.getAttribute("data-kb-id")!.slice(1)) : null;
}

// Parents of folders already looked up, so walking up again costs nothing.
const folderParents = new Map<string, ID>();

// The folder card a Folders view of `scopeId` (null: the library's top level)
// shows for media of `folderId`: its ancestor directly below the scope. Null
// when the media sits right in the scope or the walk fails.
async function childFolderToward(libraryId:ID, folderId:ID, scopeId:ID|null):Promise<ID|null> {
  let current = folderId;
  let below:ID|null = null;
  if (current === scopeId) return null;
  for (let depth = 0; depth < 64; depth++) {
    const key = `${libraryId}/${current}`;
    let parent = folderParents.get(key);
    if (parent === undefined) {
      // A folder outside the library (above its root) is not readable: the
      // folder walked up from is then the library's top-level card.
      try { parent = (await api.folder(libraryId, current)).parentId; } catch { return scopeId == null ? below : null; }
      folderParents.set(key, parent);
    }
    if (parent === scopeId) return current;
    if (parent == null || parent <= 0) return scopeId == null ? current : null;
    below = current;
    current = parent;
  }
  return null;
}

function TimelineDateRail({containerRef}:{containerRef:React.RefObject<HTMLDivElement|null>}) {
  const railRef = useRef<HTMLDivElement|null>(null);
  const [layout, setLayout] = useState<{docH:number; viewH:number; scrollH:number; ticks:{absTop:number; label:string}[]}|null>(null);
  const [scrollY, setScrollY] = useState(0);
  const [hover, setHover] = useState<{pct:number; label:string}|null>(null);
  const dragging = useRef(false);
  useEffect(() => {
    const page = containerRef.current;
    if (!page) return;
    let raf = 0;
    let scrolled = false;
    function measure() {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const docH = Math.max(1, document.documentElement.scrollHeight);
        const viewH = Math.max(1, window.innerHeight);
        const scrollH = Math.max(1, docH - viewH);
        const ticks = Array.from((page as HTMLElement).querySelectorAll<HTMLElement>(".timeline-group")).map(el => {
          const absTop = el.getBoundingClientRect().top + window.scrollY;
          const caption = el.querySelector(".timeline-group-caption");
          return {absTop, label: caption?.textContent?.trim() ?? ""};
        });
        setLayout({docH, viewH, scrollH, ticks});
        setScrollY(window.scrollY);
      });
    }
    function onScroll() {
      if (scrolled) return;
      scrolled = true;
      requestAnimationFrame(() => { scrolled = false; setScrollY(window.scrollY); });
    }
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", onScroll, {passive:true});
    let observer: ResizeObserver|null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(measure);
      observer.observe(page);
    }
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", onScroll);
      observer?.disconnect();
    };
  }, [containerRef]);
  if (!layout || layout.docH <= layout.viewH) return null;
  const {docH, viewH, scrollH, ticks} = layout;
  const frac = Math.max(0, Math.min(1, scrollY / scrollH));
  const thumbPct = Math.max((viewH / docH) * 100, 6);
  const thumbTopPct = frac * (100 - thumbPct);
  const targetFracAt = (pointerY:number, trackH:number) => {
    const thumbH = (thumbPct / 100) * trackH;
    return Math.max(0, Math.min(1, (pointerY - thumbH / 2) / Math.max(1, trackH - thumbH)));
  };
  const nearestLabel = (pos:number) => {
    let best = ticks[0], bestDist = Infinity;
    for (const tick of ticks) {
      const dist = Math.abs(tick.absTop - pos);
      if (dist < bestDist) { bestDist = dist; best = tick; }
    }
    return best.label;
  };
  function scrub(pointerY:number, trackH:number) {
    const target = targetFracAt(pointerY, trackH) * scrollH;
    window.scrollTo(0, target);
    setHover({pct: (targetFracAt(pointerY, trackH)) * 100, label: nearestLabel(target)});
  }
  return <div ref={railRef} className="timeline-rail"
    onMouseMove={event => {
      const rail = railRef.current;
      if (!rail || dragging.current) return;
      const rect = rail.getBoundingClientRect();
      const pointer = event.clientY - rect.top;
      const target = targetFracAt(pointer, rect.height) * scrollH;
      setHover({pct: (targetFracAt(pointer, rect.height)) * 100, label: nearestLabel(target)});
    }}
    onMouseLeave={() => { if (!dragging.current) setHover(null); }}
    onPointerDown={event => {
      const rail = railRef.current;
      if (!rail) return;
      dragging.current = true;
      scrub(event.clientY - rail.getBoundingClientRect().top, rail.getBoundingClientRect().height);
      rail.setPointerCapture?.(event.pointerId);
      event.preventDefault();
    }}
    onPointerMove={event => {
      if (!dragging.current) return;
      const rail = railRef.current;
      if (!rail) return;
      const rect = rail.getBoundingClientRect();
      scrub(event.clientY - rect.top, rect.height);
    }}
    onPointerUp={event => {
      dragging.current = false;
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }}
    onPointerCancel={() => { dragging.current = false; }}
  >
    {ticks.map((tick, index) => <span key={`${tick.label}-${index}`} className="timeline-rail-tick" style={{top: `${Math.max(0, Math.min(100, tick.absTop / scrollH * 100))}%`}}/>)}
    <div className="timeline-rail-thumb" style={{top: `${thumbTopPct}%`, height: `${thumbPct}%`}}/>
    {hover && <div className="timeline-rail-pop" style={{top: `${hover.pct}%`}}>{hover.label}</div>}
  </div>;
}

function Favorites() {
  const [views, setViews] = useState<FavoriteView[]>([]);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  function load() {
    api.favoriteViews().then(setViews).catch(cause => setError((cause as Error).message));
  }
  useEffect(load, []);
  async function create(event:FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    try {
      const created = await api.createFavoriteView(trimmed);
      setViews(current => [...current, created].sort((left, right) => left.name.localeCompare(right.name)));
      setName("");
    } catch (cause) {
      setError((cause as Error).message);
    }
  }
  return <main className="browser-page">
    <h1>Favorite views</h1>
    <form className="inline-create" onSubmit={create}>
      <label>New view<input value={name} onChange={event => setName(event.target.value)} placeholder="Best photos"/></label>
      <button type="submit">Create</button>
    </form>
    <ErrorPopup message={error} onClose={() => setError("")}/>
    {views.length === 0 ? <div className="empty-state"><p>No favorite views yet. Create one, then add media into it.</p></div> :
      <div className="library-table">{views.map(view => <FavoriteViewRow key={view.id} view={view} onChange={load}/>)}</div>}
  </main>;
}

function FavoriteViewRow({view,onChange}:{view:FavoriteView; onChange:()=>void}) {
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(view.name);
  const [busy, setBusy] = useState(false);
  useEffect(() => setName(view.name), [view.name]);
  async function saveRename(event:FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      await api.updateFavoriteView(view.id, name);
      setRenaming(false);
      onChange();
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    if (!window.confirm(translateMessage(`Delete favorite view "${view.name}"?`))) return;
    setBusy(true);
    try {
      await api.deleteFavoriteView(view.id);
      onChange();
    } finally {
      setBusy(false);
    }
  }
  return <div className="library-row">
    {renaming ? <form className="library-main inline-edit" onSubmit={saveRename}><label>View name<input value={name} onChange={event => setName(event.target.value)} required/></label><button disabled={busy}>Save</button><button type="button" className="secondary" onClick={() => setRenaming(false)}>Cancel</button></form> :
      <Link className="library-main" to={`/favorites/${view.id}`}><span className="folder">★</span><span><strong>{view.name}</strong><small>{`${view.count} items`}</small></span></Link>}
    <CardMenu ariaLabel={`Favorite view menu ${view.name}`}>
      <InlineStatsLine load={() => api.favoriteViewStats(view.id)}/>
      <button type="button" role="menuitem" disabled={busy} onClick={() => setRenaming(true)}>Rename</button>
      <button type="button" role="menuitem" className="danger" disabled={busy} onClick={remove}>Delete</button>
    </CardMenu>
  </div>;
}

type FavoriteItem = {id:ID; name:string; mimeType?:string; isFolder?:boolean};

// Checkbox labels on entry cards own the click so the card does not navigate
// or toggle twice, then move keyboard focus onto the card itself (the checkbox
// input is blurred so keyboard grid navigation keeps working after a check).
function selectLabelClick(event:React.MouseEvent, kbFocus?:()=>void) {
  event.stopPropagation();
  kbFocus?.();
  (document.activeElement as HTMLElement)?.blur?.();
}

function FavoriteFolderCard({id, name, view, favoriteViewId, onRemove, selected, onToggleSelected, kbFocused=false, kbRange=false, kbFocus}:{id:ID; name:string; view:"tile"|"list"; favoriteViewId?:ID; onRemove?:(id:ID)=>void; selected?:boolean; onToggleSelected?:(id:ID)=>void; kbFocused?:boolean; kbRange?:boolean; kbFocus?:()=>void}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function remove(event:MouseEvent<HTMLButtonElement>) {
    event.stopPropagation();
    if (!favoriteViewId) return;
    setBusy(true);
    try { await api.unfavoriteFolder(favoriteViewId, id); onRemove?.(id); } finally { setBusy(false); }
  }
  const navigate = useNavigate();
  async function resolveLibrary(): Promise<ID|null> {
    const libs = await api.libraries();
    for (const lib of libs) {
      try {
        await api.folder(lib.id, id);
        return lib.id;
      } catch (_) {
        // not in this library, try next
      }
    }
    return null;
  }
  async function openFolder(event?:MouseEvent) {
    event?.stopPropagation();
    setBusy(true);
    try {
      const libId = await resolveLibrary();
      if (libId == null) { setError("Could not open folder: library not found or access denied."); return; }
      navigate(favoriteViewId != null ? `/library/${libId}/folder/${id}?fav=${favoriteViewId}` : `/library/${libId}/folder/${id}`);
    } finally {
      setBusy(false);
    }
  }
  async function openFolderNewTab(event:MouseEvent) {
    if (!(event.button === 1 || event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    event.stopPropagation();
    setBusy(true);
    try {
      const libId = await resolveLibrary();
      if (libId == null) return;
      window.open(favoriteViewId != null ? `/library/${libId}/folder/${id}?fav=${favoriteViewId}` : `/library/${libId}/folder/${id}`, "_blank");
    } finally {
      setBusy(false);
    }
  }
  return <article className={`card media folder-card ${view}${kbRange ? " kb-range" : ""}${kbFocused ? " kb-focus" : ""}`} data-kb-card="true" data-kb-id={`f${id}`} onClick={event => { if ((event.target as HTMLElement).closest("button, a, input, label, select, textarea")) return; if (event.button === 1 || event.ctrlKey || event.metaKey) void openFolderNewTab(event); else void openFolder(); }} onAuxClick={openFolderNewTab}>
    {onToggleSelected && <label className="select-media" aria-label={`Select ${name}`} onClick={event => selectLabelClick(event, kbFocus)}>
      <input type="checkbox" checked={Boolean(selected)} onChange={() => onToggleSelected(id)}/>
    </label>}
    {view === "tile" && <div className="thumb-wrap"><FolderCover folderId={id}/></div>}
    <div className="media-text"><strong>{name}</strong></div>
    {favoriteViewId != null && <button type="button" className="favorite-button active" aria-label={`Remove ${name} from this favorite view`} disabled={busy} onClick={remove}>★</button>}
    <ErrorPopup message={error} onClose={() => setError("")}/>
  </article>;
}

function FavoriteViewPage() {
  const {viewId=""} = useParams();
  const location = useLocation();
  const favoriteViewId = Number(viewId);
  const [items, setItems] = useState<FavoriteItem[]>([]);
  const [mediaItems, setMediaItems] = useState<Media[]>([]);
  const [mediaLoaded, setMediaLoaded] = useState(false);
  const mediaLoadingRef = useRef(false);
  const mediaReqRef = useRef(0);
  const [view, setView] = useState<"tile"|"list">("tile");
  const [displayMode, setDisplayMode] = useState<"folders"|"timeline"|"map">("folders");
  const [kinds, setKinds] = useState<MediaKind[]>(ALL_MEDIA_KINDS);
  const kind = kindsParam(kinds);
  const [sort, setSort] = useState<"desc"|"asc">("desc");
  const {size:thumbSize} = useContext(ThumbCtx);
  const [selected, setSelected] = useState<ID[]>([]);
  const [selectedFolders, setSelectedFolders] = useState<ID[]>([]);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  useSyncBrowserBarMetrics();
  const gridRef = useRef<HTMLDivElement|null>(null);
  const kb = useGridKeyboard({
    enabled: true,
    containerRef: gridRef,
    onToggle: id => { const num = Number(id.slice(1)); if (id.startsWith("f")) toggleSelected(setSelectedFolders)(num); else toggleSelected(setSelected)(num); },
    onFavorite: id => void keyboardFavorite(id)
  });
  const returnTarget = useReturnTarget();
  async function keyboardFavorite(raw:string) {
    if (!Number.isFinite(favoriteViewId)) return;
    const num = Number(raw.slice(1));
    if (raw.startsWith("f")) {
      try { await api.unfavoriteFolder(favoriteViewId, num); } catch (cause) { setError((cause as Error).message); return; }
      setItems(current => current.filter(i => i.id !== num || !i.isFolder));
      setSelectedFolders(current => current.filter(i => i !== num));
    } else {
      try { await api.unfavoriteMedia(favoriteViewId, num); } catch (cause) { setError((cause as Error).message); return; }
      setMediaItems(current => current.filter(m => m.id !== num));
      setItems(current => current.filter(i => i.id !== num || i.isFolder));
      setSelected(current => current.filter(i => i !== num));
    }
  }
  useEffect(() => {
    if (!Number.isFinite(favoriteViewId)) return;
    const req = ++mediaReqRef.current;
    setLoaded(false);
    setMediaItems([]);
    setMediaLoaded(false);
    mediaLoadingRef.current = false;
    setError("");
    api.favoriteViewMedia(favoriteViewId)
      .then(itemsData => { if (req === mediaReqRef.current) { setItems(itemsData); setLoaded(true); } })
      .catch(cause => { if (req === mediaReqRef.current) setError((cause as Error).message); });
  }, [favoriteViewId]);
  useEffect(() => {
    function ensureMedia() {
      if (!Number.isFinite(favoriteViewId) || mediaLoadingRef.current) return;
      if (mediaLoaded || (displayMode !== "timeline" && selected.length === 0 && selectedFolders.length === 0)) return;
      const req = ++mediaReqRef.current;
      mediaLoadingRef.current = true;
      api.favoriteViewMediaFull(favoriteViewId, true)
        .then(mediaData => { if (req === mediaReqRef.current) { setMediaItems(mediaData); setMediaLoaded(true); } })
        .catch(cause => { if (req === mediaReqRef.current) setError((cause as Error).message); })
        .finally(() => { if (req === mediaReqRef.current) mediaLoadingRef.current = false; });
    }
    ensureMedia();
  }, [favoriteViewId, displayMode, mediaLoaded, selected, selectedFolders]);
  const allItems = useMemo(() => [...items].sort((a, b) =>
    Number(Boolean(b.isFolder)) - Number(Boolean(a.isFolder)) || a.name.localeCompare(b.name, undefined, {sensitivity:"base"}) || a.id - b.id
  ), [items]);
  const orderedItems = useMemo(
    () => kind === "all" ? allItems : allItems.filter(i => i.isFolder || (i.mimeType != null && kinds.includes(i.mimeType.startsWith("image/") ? "image" : i.mimeType.startsWith("video/") ? "video" : "document"))),
    [allItems, kind, kinds]
  );
  const allMedia = useMemo(() => sortMedia(mediaItems, sort), [mediaItems, sort]);
  const sortedMedia = useMemo(() => kind === "all" ? allMedia : allMedia.filter(m => kinds.includes(m.kind as MediaKind)), [allMedia, kind, kinds]);
  const itemFocus = useFilterFocus(kb, gridRef, allItems, orderedItems, favoriteCardId);
  const mediaFocus = useFilterFocus(kb, gridRef, allMedia, sortedMedia, mediaCardId);
  const filterFocus = displayMode === "timeline" ? mediaFocus : itemFocus;
  const mediaGroups = useMemo(() => groupByDate(sortedMedia), [sortedMedia]);
  const returnMediaGroup = useMemo(() => groupIndexOf(mediaGroups, returnTarget), [mediaGroups, returnTarget]);
  const timelineRef = useRef<HTMLDivElement|null>(null);
  const anchorMediaGroup = useMemo(() => mediaFocus.target == null ? returnMediaGroup : groupIndexOf(mediaGroups, Number(mediaFocus.target.slice(1))), [mediaGroups, mediaFocus.target, returnMediaGroup]);
  const liveMedia = useLiveGroups(mediaGroups, anchorMediaGroup, timelineRef, thumbSize);
  const onToggleMediaSelected = useMemo(() => toggleSelected(setSelected), []);
  // Returning from the viewer focuses the item that was open in this view. It
  // lives in `items` in folders mode and in `mediaItems` in timeline mode.
  // In timeline mode it waits until the item's date group is drawn (that group
  // is drawn first, see useLiveGroups).
  const consumedReturnKey = useRef<string|null>(null);
  useEffect(() => {
    if (returnTarget == null || consumedReturnKey.current === location.key) return;
    const present = (returnMediaGroup >= 0 && liveMedia.isLive(returnMediaGroup)) || items.some(item => !item.isFolder && item.id === returnTarget);
    if (!present) return;
    consumedReturnKey.current = location.key;
    consumeReturnMediaId(returnTarget);
    kb.focus(`m${returnTarget}`, true);
  }, [items, liveMedia, returnMediaGroup, returnTarget, location.key, kb.focus]);
  function applyBulkPatch(patches:BulkPatch[]) {
    setMediaItems(current => current.map(item => {
      const p = patches.find(patch => patch.id === item.id);
      return p ? mergeBulkPatch(item, p) : item;
    }));
    setSelected([]);
    setSelectedFolders([]);
  }
  return <main className="browser-page" ref={gridRef}>
    <div className="browser-bar"><div className="browser-bar-inner">
      <BarSelect ariaLabel="Display mode" value={displayMode} options={[{value:"folders", label:"Folders"}, {value:"timeline", label:"Timeline"}, {value:"map", label:"Map"}]} onChange={v => { if (v === "map") { window.location.href = `/map?favorite=${favoriteViewId}`; } else setDisplayMode(v as "folders"|"timeline"); }}/>
      <span className="bar-sep"/>
      <BarSelect value={view} options={[{value:"tile", label:"Tile"}, {value:"list", label:"List"}]} onChange={v => setView(v as "tile"|"list")}/>
      <span className="bar-sep"/>
      <KindFilter value={kinds} onChange={value => { filterFocus.capture(); setKinds(value); }}/>
      {displayMode === "timeline" && <>
        <span className="bar-sep"/>
        <BarSelect value={sort} options={[{value:"desc", label:"Newest first"}, {value:"asc", label:"Oldest first"}]} onChange={v => { filterFocus.capture(); setSort(v as "desc"|"asc"); }}/>
      </>}
      <span className="bar-sep"/>
      <ThumbSizeBar/>
      <span className="bar-sep"/>
      <BulkGPSBar items={mediaItems} selectedIds={selected} selectedFolders={selectedFolders} onSelectedIds={setSelected} onUpdated={applyBulkPatch}/>
    </div></div>
    <ErrorPopup message={error} onClose={() => setError("")}/>
    {!loaded && <div className="empty-state"><p>Loading…</p></div>}
    {loaded && displayMode === "folders" && <>
      {orderedItems.length === 0 ? <div className="empty-state"><p>No favorites yet.</p></div> :
        <div className={view === "tile" ? "grid" : "list-view"} style={view === "tile" ? {["--thumb-tile" as string]: `${thumbSize}px`} : undefined}>{orderedItems.map(item =>
          item.isFolder
            ? <FavoriteFolderCard key={`f-${item.id}`} id={item.id} name={item.name} view={view} favoriteViewId={favoriteViewId} onRemove={removedId => setItems(current => current.filter(i => i.id !== removedId || !i.isFolder))} selected={selectedFolders.includes(item.id)} onToggleSelected={toggleSelected(setSelectedFolders)} kbFocused={kb.focusId === `f${item.id}`} kbRange={kb.bandIds.includes(`f${item.id}`)} kbFocus={() => kb.focus(`f${item.id}`)}/>
            : <MediaCard key={item.id} item={{id:item.id, name:item.name, mimeType:item.mimeType??"", favorite:true} as Media} view={view} favoriteViewId={favoriteViewId} selected={selected.includes(item.id)} onToggleSelected={toggleSelected(setSelected)} onFavoriteChange={updated => setItems(current => current.filter(i => i.id !== updated.id || i.isFolder))} kbFocused={kb.focusId === `m${item.id}`} kbRange={kb.bandIds.includes(`m${item.id}`)} kbFocus={() => kb.focus(`m${item.id}`)}/>
        )}</div>}
    </>}
    {loaded && displayMode === "timeline" && <>
      {!mediaLoaded ? <div className="empty-state"><p>Loading…</p></div> :
        sortedMedia.length === 0 ? <div className="empty-state"><p>No dated items here yet.</p></div> :
        <div ref={timelineRef} className="timeline-grid" style={{"--thumb-tile": `${thumbSize}px`} as CSSProperties}>{mediaGroups.map((group, index) =>
          <TimelineGroupView key={group.label} group={group} index={index} live={liveMedia.isLive(index)} placeholderHeight={liveMedia.placeholderHeight(group.items.length)} favoriteViewId={favoriteViewId} sort={sort === "asc" ? "asc" : "desc"} keyByIndex
            selected={selected} onToggleSelected={onToggleMediaSelected} focusId={kb.focusId} bandIds={kb.bandIds} focus={kb.focus}/>
        )}</div>}
    </>}
  </main>;
}

function FavoriteMediaViewerPage() {
  const {mediaId=""} = useParams();
  const [query] = useSearchParams();
  const navigate = useNavigate();
  const viewId = query.get("viewId") ?? "";
  const favoriteViewId = Number(viewId);
  const currentMediaId = Number(mediaId);
  const sortParam = query.get("sort") ?? "date";
  const [items, setItems] = useState<Media[]>([]);
  const [fallbackItem, setFallbackItem] = useState<Media|null>(null);
  const [infoOpen, setInfoOpen] = useState(false);
  const [mediaOverrides, setMediaOverrides] = useState<Record<number, Media>>({});
  function onMediaUpdated(updated:Media) {
    setMediaOverrides(current => ({...current, [updated.id]: updated}));
  }
  const orderedItems = useMemo(() => {
    const resolved = items.map(media => mediaOverrides[media.id] ?? media);
    return sortParam === "name" ? resolved : sortMedia(resolved, sortParam === "date-asc" ? "asc" : "desc");
  }, [items, sortParam, mediaOverrides]);
  const index = orderedItems.findIndex(media => media.id === currentMediaId);
  const item = index >= 0 ? orderedItems[index] : mediaOverrides[currentMediaId] ?? fallbackItem;
  const previous = index > 0 ? orderedItems[index - 1] : null;
  const next = index >= 0 && index < orderedItems.length - 1 ? orderedItems[index + 1] : null;
  usePlayPrefetch(orderedItems, index, item ?? null);
  useEffect(() => {
    if (!Number.isFinite(favoriteViewId)) return;
    let cancelled = false;
    // full=true&expand=true returns complete Media rows (metadata included) for
    // every direct mention and folder member in one request — no per-item fetches.
    api.favoriteViewMediaFull(favoriteViewId, true)
      .then(raw => { if (!cancelled) setItems(raw ?? []); })
      .catch(() => { if (!cancelled) setItems([]); });
    return () => { cancelled = true; };
  }, [favoriteViewId]);
  useEffect(() => { if (Number.isFinite(currentMediaId)) api.media(currentMediaId).then(setFallbackItem).catch(() => setFallbackItem(null)); }, [currentMediaId]);
  function go(media:Media|null) {
    if (media) navigate(`/favorites/view/${media.id}?viewId=${encodeURIComponent(viewId)}&sort=${encodeURIComponent(sortParam)}`, {replace:true});
  }
  useEffect(() => {
    function onKeyDown(event:KeyboardEvent) {
      if (isEditableTarget(event.target) || isRangeInput(event.target)) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === "ArrowLeft" && previous) {
        event.preventDefault();
        go(previous);
      } else if (event.key === "ArrowRight" && next) {
        event.preventDefault();
        go(next);
      } else if (event.key === "ArrowUp" && previous) {
        event.preventDefault();
        go(previous);
      } else if (event.key === "ArrowDown" && next) {
        event.preventDefault();
        go(next);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previous,next,navigate]);
  if (!item) return <main className="viewer-page"><p>Loading media…</p></main>;
  return <main className="viewer-page">
    <Viewer item={item} favoriteViewId={favoriteViewId} mapContext={`inFavorite=${encodeURIComponent(viewId)}`} infoOpen={infoOpen} previous={previous} next={next} onGo={go} onToggleInfo={() => setInfoOpen(value => !value)} onUpdated={onMediaUpdated}/>
  </main>;
}

type BulkPatch = {id:ID; takenAt?:string; gps?:string; notes?:string};
function mergeBulkPatch<T extends Media>(item:T, patch:BulkPatch):T {
  return {...item,
    ...(patch.takenAt != null ? {takenAt:patch.takenAt} : {}),
    ...(patch.gps != null ? {gps:patch.gps} : {}),
    ...(patch.notes != null ? {notes:patch.notes} : {})};
}

// One form, one Apply: every filled field (GPS, time shift, notes) goes to
// the selection in a single request; empty fields are left untouched. Notes
// replace the notes of every selected item with the same text.
function BulkGPSBar({items,selectedIds,selectedFolders=[],onSelectedIds,onUpdated}:{items:Media[]; selectedIds:ID[]; selectedFolders?:ID[]; onSelectedIds:(ids:ID[])=>void; onUpdated:(patches:BulkPatch[])=>void}) {
  const [gps, setGPS] = useState("");
  const [shiftHours, setShiftHours] = useState("");
  const [shiftMinutes, setShiftMinutes] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [downloadBusy, setDownloadBusy] = useState(false);
  const [error, setError] = useState("");
  const selected = items.filter(item => selectedIds.includes(item.id));
  const hasSelection = selectedIds.length > 0 || selectedFolders.length > 0;
  async function save(event:FormEvent) {
    event.preventDefault();
    if (!hasSelection) { setError("Select at least one item"); return; }
    const trimmedGPS = gps.trim();
    const total = (parseFloat(shiftHours) || 0) * 60 + (parseFloat(shiftMinutes) || 0);
    const trimmedNotes = notes.trim();
    if (!trimmedGPS && total === 0 && !trimmedNotes) { setError("Fill in GPS, time shift or notes"); return; }
    setBusy(true); setError("");
    try {
      const payload:{selectedIds?:ID[]; selectedFolders?:ID[]; gps?:string; shiftMinutes?:number; notes?:string} = {};
      if (selectedIds.length > 0) payload.selectedIds = selectedIds;
      if (selectedFolders.length > 0) payload.selectedFolders = selectedFolders;
      if (trimmedGPS) payload.gps = trimmedGPS;
      if (total !== 0) payload.shiftMinutes = total;
      if (trimmedNotes) payload.notes = trimmedNotes;
      const result = await api.bulkUpdateMedia(payload);
      onUpdated(result);
      setGPS(""); setShiftHours(""); setShiftMinutes(""); setNotes("");
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function download() {
    if (selectedIds.length === 0 && selectedFolders.length === 0) { setError("Select items to download"); return; }
    setDownloadBusy(true); setError("");
    try {
      await api.downloadArchive(selectedIds, selectedFolders);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setDownloadBusy(false);
    }
  }
  return <form className="bulk-toolbar" aria-label="Bulk edit selected media" onSubmit={save}>
      <div className="gps-group"><span className="gps-label">GPS</span>
        <input className="bulk-gps-input" aria-label="GPS" value={gps} onChange={event => setGPS(event.target.value)} placeholder="50.45,30.52"/>
      </div>
      <div className="shift-group"><span className="shift-label">Time shift</span>
        <input className="shift-input" aria-label="Shift hours" value={shiftHours} onChange={event => setShiftHours(event.target.value)} placeholder="h" type="number" step="any"/>
        <input className="shift-input" aria-label="Shift minutes" value={shiftMinutes} onChange={event => setShiftMinutes(event.target.value)} placeholder="m" type="number" step="any" max="59"/>
      </div>
      <div className="notes-group"><span className="shift-label">Notes</span>
        {/* Multi-line: Enter adds a line, Ctrl/⌘+Enter applies; grows up to 6 lines, then scrolls. */}
        <textarea className="bulk-notes-input" aria-label="Notes for all selected" value={notes} rows={Math.min(6, Math.max(1, notes.split("\n").length))}
          onChange={event => setNotes(event.target.value)} placeholder="Same notes for all selected"
          onKeyDown={event => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }}/>
      </div>
      <button type="submit" disabled={busy || !hasSelection}>{busy ? "Saving…" : "Apply"}</button>
      <span className="bar-sep"/>
      <button type="button" className="secondary" disabled={downloadBusy || (selectedIds.length === 0 && selectedFolders.length === 0)} onClick={download}>{downloadBusy ? "Zipping…" : "Download"}</button>
      <span className="bar-sep"/>
      <div className="bulk-check"><label className="check"><input type="checkbox" checked={selected.length > 0 && selected.length === items.length} onChange={event => onSelectedIds(event.target.checked ? items.map(item => item.id) : [])}/> Select all</label><span>{`selected: ${selectedIds.length}${selectedFolders.length ? ` (${selectedFolders.length} folders)` : ""}`}</span></div>
    <ErrorPopup message={error} onClose={() => setError("")}/>
  </form>;
}

function toggleSelected(setSelected:(update:(current:ID[])=>ID[])=>void) {
  return (id:ID) => setSelected(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id]);
}

// useGridKeyboard implements focus-without-click navigation for the media grids.
// Arrow keys move a keyboard focus; Shift+Arrow grows a highlighted band between
// the last anchor and the current focus; Space commits the whole band (or the
// focused item alone) into the existing selection, preserving earlier checks;
// Ctrl+Space opens the favorite flow for the focused item. Cards are registered
// with data-kb-card / data-kb-id (ids are prefixed "m" for media, "f" for
// folders) and get the kb-focus / kb-range classes.
function useGridKeyboard(options:{enabled:boolean; containerRef:React.RefObject<HTMLElement|null>; onToggle:(id:string)=>void; onFavorite:(id:string)=>void}) {
  const [focusId, setFocusId] = useState<string|null>(null);
  const [anchorId, setAnchorId] = useState<string|null>(null);
  const [bandIds, setBandIds] = useState<string[]>([]);
  const cancelReveal = useRef<(()=>void)|null>(null);
  useEffect(() => () => cancelReveal.current?.(), []);
  // focus(id, true) also reveals the card: returning from the viewer lands on
  // a grid that is still growing (progressive groups, thumbnails resizing
  // rows), so a single scroll can come too early or be pushed off screen. It
  // keeps re-centring the card each frame until it stays visible for a while,
  // and gives up as soon as the user scrolls or presses a key.
  const focus = useCallback((nextId:string, reveal = false) => {
    const findCard = () => {
      const el = options.containerRef.current;
      return el ? Array.from(el.querySelectorAll<HTMLElement>("[data-kb-card]")).find(card => card.dataset.kbId === nextId) : undefined;
    };
    setAnchorId(nextId);
    setFocusId(nextId);
    setBandIds([]);
    cancelReveal.current?.();
    if (!reveal) {
      findCard()?.scrollIntoView?.({block:"nearest", inline:"nearest"});
      return;
    }
    const started = performance.now();
    let steady = 0;
    let frame = 0;
    let centred = false;
    const userEvents = ["wheel", "touchstart", "keydown", "mousedown"] as const;
    const stop = () => {
      cancelAnimationFrame(frame);
      userEvents.forEach(type => window.removeEventListener(type, stop));
      cancelReveal.current = null;
    };
    const tick = () => {
      const card = findCard();
      if (card) {
        const rect = card.getBoundingClientRect();
        if (!centred || rect.top < 0 || rect.bottom > window.innerHeight) { card.scrollIntoView?.({block:"center", inline:"nearest"}); centred = true; steady = 0; }
        else steady++;
      }
      if (steady >= 15 || performance.now() - started > 3000) { stop(); return; }
      frame = requestAnimationFrame(tick);
    };
    userEvents.forEach(type => window.addEventListener(type, stop, {passive:true}));
    cancelReveal.current = stop;
    tick();
  }, [options.containerRef]);
  const stateRef = useRef({focusId, anchorId, onToggle:options.onToggle, onFavorite:options.onFavorite, enabled:options.enabled});
  useEffect(() => {
    stateRef.current.focusId = focusId;
    stateRef.current.anchorId = anchorId;
    stateRef.current.onToggle = options.onToggle;
    stateRef.current.onFavorite = options.onFavorite;
    stateRef.current.enabled = options.enabled;
  });
  useEffect(() => {
    function cards() {
      const el = options.containerRef.current;
      return el ? Array.from(el.querySelectorAll<HTMLElement>("[data-kb-card]")) : [];
    }
    function moveChooser(el:HTMLElement, dir:"left"|"right"|"up"|"down", index:number, els:HTMLElement[]) {
      if (dir === "left" || dir === "right") {
        const sibling = dir === "right" ? index + 1 : index - 1;
        return sibling >= 0 && sibling < els.length ? els[sibling] : null;
      }
      const r = el.getBoundingClientRect();
      let best:HTMLElement|null = null;
      let bestScore = Infinity;
      for (let i = 0; i < els.length; i++) {
        const cand = els[i];
        if (cand === el) continue;
        if (cand.getBoundingClientRect().width <= 0) continue;
        const b = cand.getBoundingClientRect();
        let score = Infinity;
        if (dir === "down" && b.top > r.top) score = (b.top - r.bottom) + Math.min(Math.abs(b.left - r.left), 60);
        else if (dir === "up" && b.top < r.top) score = (r.top - b.bottom) + Math.min(Math.abs(b.left - r.left), 60);
        if (score < bestScore) { bestScore = score; best = cand; }
      }
      if (best) return best;
      const sibling = dir === "down" ? index + 1 : index - 1;
      return sibling >= 0 && sibling < els.length ? els[sibling] : null;
    }
    function applyMove(next:HTMLElement|null, shift:boolean, els:HTMLElement[]) {
      if (!next) return;
      const s = stateRef.current;
      const ids = els.map(card => card.dataset.kbId ?? "");
      const nextId = next.dataset.kbId ?? "";
      if (!nextId) return;
      if (shift) {
        const anchor = s.anchorId ?? s.focusId ?? nextId;
        setAnchorId(anchor);
        setFocusId(nextId);
        const aIdx = ids.indexOf(anchor);
        const fIdx = ids.indexOf(nextId);
        setBandIds(aIdx >= 0 && fIdx >= 0 ? ids.slice(Math.min(aIdx, fIdx), Math.max(aIdx, fIdx) + 1) : []);
      } else {
        setAnchorId(nextId);
        setFocusId(nextId);
        setBandIds([]);
      }
      next.scrollIntoView?.({block:"nearest", inline:"nearest"});
    }
    function onKeyDown(event:KeyboardEvent) {
      // Attached for the component's whole lifetime; the enabled flag is read
      // live so no event can slip through an attach/detach gap (kb-flake fix).
      if (!stateRef.current.enabled) return;
      if (isEditableTarget(event.target)) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target && target.closest("input, button, select, textarea, a, label")) return;
      const key = event.key;
      const dir = key === "ArrowRight" ? "right" : key === "ArrowLeft" ? "left" : key === "ArrowDown" ? "down" : key === "ArrowUp" ? "up" : null;
      const isSpace = key === " " || key === "Spacebar";
      const s = stateRef.current;
      const els = cards();
      if (event.ctrlKey || event.metaKey) {
        if (isSpace && s.focusId) {
          event.preventDefault();
          s.onFavorite(s.focusId);
        }
        return;
      }
      if (key === "Enter" && s.focusId) {
        event.preventDefault();
        els.find(el => el.dataset.kbId === s.focusId)?.click();
        return;
      }
      if (dir) {
        if (els.length === 0) return;
        event.preventDefault();
        if (s.focusId == null) { applyMove(dir === "left" || dir === "up" ? els[els.length - 1] : els[0], event.shiftKey, els); return; }
        const index = els.findIndex(card => card.dataset.kbId === s.focusId);
        if (index < 0) { applyMove(els[0], event.shiftKey, els); return; }
        applyMove(moveChooser(els[index], dir, index, els), event.shiftKey, els);
        return;
      }
      if (isSpace) {
        if (els.length === 0 || !s.focusId) return;
        event.preventDefault();
        const ids = els.map(card => card.dataset.kbId ?? "");
        const focus = s.focusId;
        const anchor = s.anchorId;
        if (anchor && anchor !== focus) {
          const aIdx = ids.indexOf(anchor);
          const fIdx = ids.indexOf(focus);
          if (aIdx >= 0 && fIdx >= 0) {
            ids.slice(Math.min(aIdx, fIdx), Math.max(aIdx, fIdx) + 1).forEach(s.onToggle);
          }
        } else {
          s.onToggle(focus);
        }
        setAnchorId(focus);
        setBandIds([]);
        return;
      }
      if ((event.key === "Home" || event.key === "End") && els.length > 0) {
        event.preventDefault();
        applyMove(event.key === "Home" ? els[0] : els[els.length - 1], event.shiftKey, els);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setFocusId(null); setAnchorId(null); setBandIds([]);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [options.containerRef]);
  return {focusId, bandIds, focus};
}

// The item to focus once a filter changed: the first of `ids` still listed in
// `all` (the unfiltered order) if the filter shows it, else the nearest shown
// item before it, else the nearest after it.
export function nearestShown(all:readonly string[], shown:ReadonlySet<string>, ids:readonly (string|null)[]):string|null {
  const id = ids.find(candidate => candidate != null && all.includes(candidate));
  if (id == null) return null;
  const from = all.indexOf(id);
  for (let index = from; index >= 0; index--) if (shown.has(all[index])) return all[index];
  for (let index = from + 1; index < all.length; index++) if (shown.has(all[index])) return all[index];
  return null;
}

// Keeps the user's place in a grid when a filter or the sort order changes.
// Call `capture` right before the change, while the old cards are still drawn:
// it notes the focused card, or on a scrolled page without one the first
// visible card. `target` is the card to land on; it is focused and revealed
// once, as soon as it is drawn (a timeline draws its date group first).
function useFilterFocus<T>(kb:{focusId:string|null; focus:(id:string, reveal?:boolean)=>void}, containerRef:React.RefObject<HTMLElement|null>, all:readonly T[], shown:readonly T[], idOf:(item:T)=>string) {
  const location = useLocation();
  const [captured, setCaptured] = useState<{key:string; ids:(string|null)[]}|null>(null);
  const active = captured?.key === location.key ? captured : null;
  const target = useMemo(
    () => active ? nearestShown(all.map(idOf), new Set(shown.map(idOf)), active.ids) : null,
    [active, all, shown, idOf]
  );
  const done = useRef<typeof captured>(null);
  useEffect(() => {
    if (!active || target == null || done.current === active) return;
    if (!containerRef.current?.querySelector(`[data-kb-id="${target}"]`)) return;
    done.current = active;
    kb.focus(target, true);
  });
  function capture() {
    const firstVisible = window.scrollY > 0 ? firstCardOnScreen(containerRef.current, "[data-kb-card]") : null;
    const ids = [kb.focusId, firstVisible?.getAttribute("data-kb-id") ?? null];
    setCaptured(ids.some(id => id != null) ? {key:location.key, ids} : null);
  }
  return {target, capture};
}
const mediaCardId = (item:{id:ID}) => `m${item.id}`;
const entryCardId = (entry:Entry) => entry.type === "folder" ? `f${entry.id}` : `m${entry.media?.id}`;
const favoriteCardId = (item:FavoriteItem) => `${item.isFolder ? "f" : "m"}${item.id}`;

function sortMedia<T extends Media>(items:readonly T[], sort:"desc"|"asc") {
  return [...items].sort((left, right) => {
    const leftTime = mediaTime(left);
    const rightTime = mediaTime(right);
    if (leftTime !== rightTime) return sort === "desc" ? rightTime - leftTime : leftTime - rightTime;
    return left.name.localeCompare(right.name);
  });
}

function mediaTime(item:Media) {
  const value = item.takenAt ? Date.parse(item.takenAt) : Number.NaN;
  return Number.isFinite(value) ? value : 0;
}

function formatShortDate(value:string) {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return "Unknown date";
  return date.toLocaleDateString(undefined, {year:"numeric", month:"short", day:"numeric"});
}

type DateFormat = "auto" | "iso" | "dmy" | "dmy-ss" | "mdy" | "mdy-ss";

function systemLocaleAvailable() {
  try {
    return typeof navigator !== "undefined" && Boolean(navigator.language) &&
      typeof Intl !== "undefined" && typeof Intl.DateTimeFormat === "function";
  } catch {
    return false;
  }
}

function pad2(value:number) { return String(value).padStart(2, "0"); }

function formatDateTime(value:string, format:DateFormat = userDateFormat) {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return "";
  if (format === "iso") return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (format === "dmy") return `${pad2(date.getDate())}.${pad2(date.getMonth() + 1)}.${date.getFullYear()} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (format === "dmy-ss") return `${pad2(date.getDate())}.${pad2(date.getMonth() + 1)}.${date.getFullYear()} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  if (format === "mdy") {
    const hours = date.getHours();
    const hour12 = hours % 12 || 12;
    return `${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}/${date.getFullYear()} ${hour12}:${pad2(date.getMinutes())} ${hours < 12 ? "AM" : "PM"}`;
  }
  if (format === "mdy-ss") {
    const hours = date.getHours();
    const hour12 = hours % 12 || 12;
    return `${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}/${date.getFullYear()} ${hour12}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())} ${hours < 12 ? "AM" : "PM"}`;
  }
  try {
    return new Intl.DateTimeFormat(undefined, {dateStyle:"medium", timeStyle:"short"}).format(date);
  } catch {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  }
}

function parseDateTimeText(text:string, format:DateFormat = userDateFormat): Date|null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const value = (index:number) => { const raw = match?.[index]; return raw == null ? 0 : Number(raw); };
  let match:RegExpMatchArray|null = null;
  let year = 0, month = 0, day = 0, hours = 0, minutes = 0, seconds = 0;
  if (format === "dmy" || format === "dmy-ss") {
    match = trimmed.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
    if (match) { day = value(1); month = value(2); year = value(3); hours = value(4); minutes = value(5); seconds = value(6); }
  } else if (format === "mdy" || format === "mdy-ss") {
    match = trimmed.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$/i);
    if (match) { month = value(1); day = value(2); year = value(3); hours = value(4); minutes = value(5); seconds = value(6); }
  } else {
    match = trimmed.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
    if (match) { year = value(1); month = value(2); day = value(3); hours = value(4); minutes = value(5); seconds = value(6); }
  }
  if (match) {
    if (format === "mdy" && match[7]) {
      const pm = /pm/i.test(match[7]);
      hours = (hours % 12) + (pm ? 12 : 0);
    }
    const date = new Date(year, month - 1, day, hours, minutes, seconds || 0);
    if (!Number.isNaN(date.getTime())) return date;
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : new Date(parsed);
}

function dateToUTCString(date:Date) {
  return date.toISOString();
}

function groupByDate<T extends {takenAt:string}>(items:readonly T[]): {label:string; items:T[]}[] {
  const groups: {label:string; items:T[]}[] = [];
  for (const item of items) {
    const label = formatShortDate(item.takenAt);
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.items.push(item);
    else groups.push({label, items:[item]});
  }
  return groups;
}

export function normalizeStreamChunkSize(value:number) {
  return Number.isFinite(value) && value >= 1 ? Math.min(Math.round(value), 10000) : DEFAULT_STREAM_CHUNK_SIZE;
}

export function normalizeThumb(min:number|undefined, max:number|undefined) {
  const okMin = typeof min === "number" && Number.isFinite(min) && min > 0;
  const clampedMin = Math.max(40, Math.min(640, Math.round(okMin ? min as number : THUMB_MIN_DEFAULT)));
  const okMax = typeof max === "number" && Number.isFinite(max) && max > 0;
  const clampedMax = okMax ? Math.max(40, Math.min(640, Math.round(max as number))) : THUMB_MAX_DEFAULT;
  const boundedMax = clampedMax > 0 && clampedMax < clampedMin ? clampedMin : clampedMax;
  return {min: clampedMin, max: boundedMax};
}

// One play cache count: a whole number typed in, or Unlimited.
function PlayCacheField({label, value, onChange}:{label:string; value:number; onChange:(value:number)=>void}) {
  const unlimited = value === PLAY_CACHE_UNLIMITED;
  // While typing, the raw text is shown (so clearing the box to type a new
  // number does not snap back); otherwise the field always shows the setting.
  const [draft, setDraft] = useState<string|null>(null);
  const lastBounded = useRef(unlimited ? DEFAULT_PLAY_CACHE.forward : value);
  if (!unlimited) lastBounded.current = value;
  return <div className="play-cache-field">
    <label>{label}<input type="number" inputMode="numeric" min={0} step={1} disabled={unlimited} aria-label={label}
      value={unlimited ? "" : draft ?? String(value)} placeholder={unlimited ? "∞" : undefined}
      onChange={event => {
        const raw = event.target.value;
        setDraft(raw);
        const next = Number(raw);
        if (raw.trim() !== "" && Number.isInteger(next) && next >= 0) onChange(next);
      }}
      onBlur={() => setDraft(null)}/></label>
    <label className="check"><input type="checkbox" checked={unlimited} aria-label={`${label}: unlimited`}
      onChange={event => { setDraft(null); onChange(event.target.checked ? PLAY_CACHE_UNLIMITED : lastBounded.current); }}/>Unlimited</label>
  </div>;
}

// The on-screen thumbnail size bar: a range input bounded by the user's
// configured min/max, rendered directly on the timeline and folder views.
function ThumbSizeBar() {
  const {min, max, size, setSize} = useContext(ThumbCtx);
  const effMax = max > 0 ? max : 640;
  return <label className="thumb-size-bar" aria-label="Thumbnail size">Size<input type="range" min={min} max={Math.max(min, effMax)} step={10} value={size} onClick={event => event.stopPropagation()} onChange={event => { const next = Number(event.target.value); if (Number.isFinite(next)) setSize(next); }}/><span className="thumb-size-value">{size}px</span></label>;
}

// Normalizes a persisted map tile source so the value always matches one of the
// options offered in the user-settings select (legacy bare "carto" → voyager).
export function normalizePOISource(value:string|undefined): POISource {
  return ["overpass","geoapify","mapbox"].includes(value ?? "") ? value as POISource : "overpass";
}

export function normalizeMapTileSource(value:MapTileSource | undefined): MapTileSource {
  if (value === undefined) return "osm";
  return value === "carto" ? "carto:voyager" : value;
}

const LIGHT_MAP_TILE_OPTIONS: {value:MapTileSource; label:string}[] = [
  {value:"osm", label:"OpenStreetMap"},
  {value:"esri", label:"Esri — Streets"},
  {value:"esri:satellite", label:"Esri — Satellite"},
  {value:"carto:voyager", label:"CARTO — Voyager"},
  {value:"carto:light", label:"CARTO — Light"},
  {value:"mapy:basic", label:"Mapy.com — Basic"},
  {value:"mapy:outdoor", label:"Mapy.com — Outdoor"},
  {value:"mapy:winter", label:"Mapy.com — Winter"},
  {value:"mapy:aerial", label:"Mapy.com — Aerial"},
];

const POI_SOURCE_OPTIONS: {value:POISource; label:string}[] = [
  {value:"overpass", label:"Overpass (free, no key)"},
  {value:"geoapify", label:"Geoapify"},
  {value:"mapbox", label:"Mapbox"},
];

const DARK_MAP_TILE_OPTIONS: {value:MapTileSource; label:string}[] = [
  {value:"osm", label:"OpenStreetMap"},
  {value:"esri", label:"Esri — Streets"},
  {value:"esri:satellite", label:"Esri — Satellite"},
  {value:"carto:voyager", label:"CARTO — Voyager (native dark)"},
  {value:"carto:dark", label:"CARTO — Native dark tiles"},
  {value:"mapy:basic", label:"Mapy.com — Basic"},
  {value:"mapy:outdoor", label:"Mapy.com — Outdoor"},
  {value:"mapy:winter", label:"Mapy.com — Winter"},
  {value:"mapy:aerial", label:"Mapy.com — Aerial"},
];


// Keeps the fixed filters bar and the main-menu handle stacked below the header:
// publishes the natural bar height as --filters-h on the shell element.
export function useSyncBrowserBarMetrics() {
  useEffect(() => {
    const shell = document.querySelector<HTMLElement>(".shell");
    const inner = shell?.querySelector<HTMLElement>(".browser-bar-inner");
    if (!shell) return;
    if (!inner) { shell.style.setProperty("--filters-h", "0px"); return; }
    shell.style.setProperty("--filters-h", `${Math.round(inner.getBoundingClientRect().height)}px`);
  });
}

export function useBufferedFolderEntries(libraryId:number, folderId:number|null, exhaustive:boolean, chunkSizeRaw:number) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [done, setDone] = useState(false);
  const [loading, setLoading] = useState(false);
  const loadingRef = useRef(false);
  const doneRef = useRef(false);
  const offsetRef = useRef(0);
  const chunkSize = normalizeStreamChunkSize(chunkSizeRaw);
  const loadMore = useCallback(async () => {
    if (loadingRef.current || doneRef.current || !Number.isFinite(libraryId)) return;
    loadingRef.current = true;
    setLoading(true);
    try {
      const batch = folderId == null
        ? await api.entries(libraryId, {offset:offsetRef.current, limit:chunkSize})
        : (await api.folderEntries(libraryId, folderId, {offset:offsetRef.current, limit:chunkSize})).entries;
      if (batch.length > 0) setEntries(prev => {
        const keyOf = (entry:Entry) => entry.type === "folder" ? `f${entry.id}` : `m${entry.media?.id}`;
        const known = new Set(prev.map(keyOf));
        return [...prev, ...batch.filter(entry => !known.has(keyOf(entry)))];
      });
      offsetRef.current += batch.length;
      if (batch.length < chunkSize) { doneRef.current = true; setDone(true); }
    } catch {
      doneRef.current = true;
      setDone(true);
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  }, [libraryId, folderId, chunkSize]);
  useEffect(() => {
    if (!Number.isFinite(libraryId)) return;
    setEntries([]); setDone(false); setLoading(false);
    loadingRef.current = false; doneRef.current = false; offsetRef.current = 0;
    void loadMore();
  }, [libraryId, folderId, loadMore]);
  useEffect(() => {
    if (!exhaustive || doneRef.current) return;
    void loadMore();
  }, [exhaustive, entries.length, loadMore]);
  return {entries, setEntries, done, loading, loadMore};
}

function VirtualEntries({entries,view,libraryId,itemNav,selectedIds,selectedFolderIds,onToggleSelected,onToggleFolderSelected,onOpenFolder,onFolderHidden,onLoadMore,moreLoading,moreDone,kbFocusId=null,kbBand=[],kbFocus}:{entries:Entry[]; view:"tile"|"list"; libraryId:ID; itemNav?:ItemNav; selectedIds:ID[]; selectedFolderIds?:ID[]; onToggleSelected:(id:ID)=>void; onToggleFolderSelected?:(id:ID)=>void; onOpenFolder:(entry:Entry)=>void; onFolderHidden?:(id:ID)=>void; onLoadMore?:()=>void; moreLoading?:boolean; moreDone?:boolean; kbFocusId?:string|null; kbBand?:string[]; kbFocus?:(id:string)=>void}) {
  const sentinelRef = useRef<HTMLDivElement|null>(null);
  const {size:thumbSize} = useContext(ThumbCtx);
  useEffect(() => {
    if (moreDone || !onLoadMore) return;
    const el = sentinelRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    let active = true;
    const io = new IntersectionObserver(observed => {
      if (active && observed.some(item => item.isIntersecting)) onLoadMore();
    }, {rootMargin:"800px 0px"});
    io.observe(el);
    return () => { active = false; io.disconnect(); };
  }, [moreDone, onLoadMore, entries.length]);
  if (entries.length === 0 && (moreDone ?? true)) return <div className="empty-state"><p>No items here.</p></div>;
  return <div className={`cv-browser ${view === "tile" ? "virtual-tile" : "virtual-list"}`}>
    <div className={view === "tile" ? "grid" : "list-view"} style={view === "tile" ? {["--thumb-tile" as string]: `${thumbSize}px`} : undefined}>
      {entries.map(entry => entry.type === "folder" ?
        <FolderEntry key={`folder-${entry.id}`} entry={entry} view={view} libraryId={libraryId} onOpenFolder={onOpenFolder} onHidden={onFolderHidden} selectedFolderIds={selectedFolderIds} onToggleFolderSelected={onToggleFolderSelected} kbFocused={kbFocusId === `f${entry.id}`} kbRange={kbBand.includes(`f${entry.id}`)} kbFocus={kbFocus ? () => kbFocus(`f${entry.id}`) : undefined}/> :
        <MediaCard key={`media-${entry.media!.id}`} item={entry.media!} view={view} libraryId={libraryId} nav={itemNav} selected={selectedIds.includes(entry.media!.id)} onToggleSelected={onToggleSelected} caption="name-date" kbFocused={kbFocusId === `m${entry.media!.id}`} kbRange={kbBand.includes(`m${entry.media!.id}`)} kbFocus={kbFocus ? () => kbFocus(`m${entry.media!.id}`) : undefined}/>
      )}
    </div>
    {!moreDone && <div ref={sentinelRef} className="load-more">{moreLoading ? <span>Loading…</span> : null}</div>}
  </div>;
}

function FolderEntry({entry, view, libraryId, priority, onOpenFolder, selectedFolderIds, onToggleFolderSelected, onHidden, kbFocused=false, kbRange=false, kbFocus}:{entry:Entry; view:"tile"|"list"; libraryId:ID; priority?:boolean; onOpenFolder:(entry:Entry)=>void; selectedFolderIds?:ID[]; onToggleFolderSelected?:(id:ID)=>void; onHidden?:(id:ID)=>void; kbFocused?:boolean; kbRange?:boolean; kbFocus?:()=>void}) {
  const location = useLocation();
  const {canManage} = useContext(LibraryDialogContext);
  // Admins hide a folder from its parent right here (Admin → Hidden folders
  // lists it afterwards and can show it again).
  async function hideFromParent() {
    if (!window.confirm(translateMessage(`Hide folder "${entry.name}" from its parent? It and everything inside will be left out of folders, timelines and maps; only admins can open it, from Admin → Hidden folders.`))) return;
    try {
      await api.setFolderShowAsChild(entry.id, false);
      onHidden?.(entry.id);
    } catch (cause) {
      setActionError((cause as Error).message);
    }
  }
  const favParam = new URLSearchParams(location.search).get("fav");
  const [refreshing, setRefreshing] = useState(false);
  const [thumbnailOptionsOpen, setThumbnailOptionsOpen] = useState(false);
  const [thumbnailError, setThumbnailError] = useState("");
  const [metadataOptionsOpen, setMetadataOptionsOpen] = useState(false);
  const [metadataError, setMetadataError] = useState("");
  const [actionError, setActionError] = useState("");
  const [favoriteChooserOpen, setFavoriteChooserOpen] = useState(false);
  const folderSelected = selectedFolderIds?.includes(entry.id) ?? false;
  async function refreshFolder() {
    setRefreshing(true);
    try {
      await api.scanLibrary(libraryId, {rootId:entry.id});
    } catch (cause) {
      setActionError((cause as Error).message);
    } finally {
      setRefreshing(false);
    }
  }
  async function refreshFolderThumbnails(recreateExisting:boolean, foldersOnly?:boolean) {
    setRefreshing(true); setThumbnailError("");
    try {
      await api.createThumbnails(libraryId, {recreateExisting, foldersOnly, rootId:entry.id});
      setThumbnailOptionsOpen(false);
    } catch (cause) {
      setThumbnailError((cause as Error).message);
    } finally {
      setRefreshing(false);
    }
  }
  async function refreshMetadata(recreateExisting:boolean, updateGps:boolean, updateTakenAt:boolean) {
    setRefreshing(true); setMetadataError("");
    try {
      await api.metadataRenew(libraryId, {recreateExisting, updateGps, updateTakenAt, rootId:entry.id});
      setMetadataOptionsOpen(false);
    } catch (cause) {
      setMetadataError((cause as Error).message);
    } finally {
      setRefreshing(false);
    }
  }
  const folderUrl = `/library/${libraryId}/folder/${entry.id}${favParam ? `?fav=${encodeURIComponent(favParam)}` : ""}`;
  function handleOpen(event:React.MouseEvent) {
    if (event.button === 1 || event.ctrlKey || event.metaKey) { window.open(folderUrl, "_blank"); event.preventDefault(); return; }
    onOpenFolder(entry);
  }
  function handleCardClick(event:React.MouseEvent) {
    if ((event.target as HTMLElement).closest("button, a, input, label, select, textarea, [role=menuitem]")) return;
    handleOpen(event);
  }
  return <div className={`card library folder-entry ${view === "list" ? "folder-entry-list" : ""}${kbRange ? " kb-range" : ""}${kbFocused ? " kb-focus" : ""}`} data-kb-card="true" data-kb-id={`f${entry.id}`} onClick={handleCardClick}>
    {onToggleFolderSelected && <label className="select-media" aria-label={`Select ${entry.name}`} onClick={event => selectLabelClick(event, kbFocus)}>
      <input type="checkbox" checked={folderSelected} onChange={() => onToggleFolderSelected(entry.id)}/>
    </label>}
    <button type="button" className="folder-thumb-button" aria-label={`Open folder ${entry.name}`} onClick={handleOpen}>
      {view === "tile" && <FolderCover folderId={entry.folderThumbnail} priority={priority}/>}
      {view === "list" && <span className="folder">▰</span>}
    </button>
    <button type="button" className="folder-title-button" onClick={handleOpen} onAuxClick={event => { if (event.button === 1) { window.open(folderUrl, "_blank"); event.preventDefault(); } }}><h2>{entry.name}</h2></button>
    <CardMenu ariaLabel={`Folder menu ${entry.name}`}>
      <button type="button" role="menuitem" disabled={refreshing} onClick={() => refreshFolder()}>{refreshing ? "Refreshing…" : "Refresh items"}</button>
      <button type="button" role="menuitem" disabled={refreshing} onClick={() => setThumbnailOptionsOpen(true)}>Refresh thumbnails…</button>
      <button type="button" role="menuitem" disabled={refreshing} onClick={() => setMetadataOptionsOpen(true)}>Refresh metadata…</button>
      <button type="button" role="menuitem" onClick={() => setFavoriteChooserOpen(true)}>Add to favorites…</button>
      <button type="button" role="menuitem" onClick={() => { void api.downloadArchive([], [entry.id]).catch(cause => setActionError(`ZIP download failed: ${(cause as Error).message}`)); }}>Download as ZIP</button>
      {canManage && <button type="button" role="menuitem" onClick={() => void hideFromParent()}>Hide from parent…</button>}
      <InlineStatsLine load={() => api.folderStats(libraryId, entry.id)}/>
    </CardMenu>
    {favoriteChooserOpen && createPortal(<FolderFavoriteViewChooser folderId={entry.id} folderName={entry.name} onChange={() => {}} onClose={() => setFavoriteChooserOpen(false)}/>, document.body)}
    {thumbnailOptionsOpen && createPortal(<ThumbnailRefreshModal title={entry.name} busy={refreshing} error={thumbnailError} onClose={() => setThumbnailOptionsOpen(false)} onRefresh={refreshFolderThumbnails}/>, document.body)}
    {metadataOptionsOpen && createPortal(<MetadataRefreshModal title={entry.name} busy={refreshing} error={metadataError} onClose={() => setMetadataOptionsOpen(false)} onRefresh={refreshMetadata}/>, document.body)}
    <ErrorPopup message={actionError} onClose={() => setActionError("")}/>
  </div>;
}

const THUMB_RETRY_MS = 8000;

const DEFAULT_THUMB_PICTURES = [
  {id:"mountains", name:"Mountains", svg:`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 150" preserveAspectRatio="xMidYMid slice"><rect width="200" height="150" fill="#55779b"/><circle cx="152" cy="40" r="17" fill="#f3d27a"/><path d="M0 112 L48 66 L92 98 L128 72 L164 106 L200 88 L200 150 L0 150 Z" fill="#3f5d43"/><path d="M0 132 L60 100 L110 126 L152 104 L200 122 L200 150 L0 150 Z" fill="#2f4634"/></svg>`},
  {id:"sunset", name:"Sunset", svg:`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 150" preserveAspectRatio="xMidYMid slice"><rect width="200" height="150" fill="#d98c5f"/><rect y="18" width="200" height="46" fill="#e8b068"/><circle cx="100" cy="68" r="20" fill="#f7e08a"/><path d="M0 105 L30 88 L65 100 L100 84 L140 102 L180 90 L200 98 L200 150 L0 150 Z" fill="#5d3a45"/><path d="M0 128 L50 108 L95 126 L150 106 L200 120 L200 150 L0 150 Z" fill="#4a2d38"/></svg>`},
  {id:"forest", name:"Forest", svg:`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 150" preserveAspectRatio="xMidYMid slice"><rect width="200" height="150" fill="#7d98a1"/><rect y="100" width="200" height="50" fill="#37523f"/><path d="M0 110 L200 110 L200 150 L0 150 Z" fill="#2c4434"/><path d="M30 112 L48 72 L66 112 Z" fill="#24402f"/><path d="M84 112 L104 64 L124 112 Z" fill="#24402f"/><path d="M140 112 L158 76 L176 112 Z" fill="#24402f"/></svg>`},
  {id:"ocean", name:"Ocean", svg:`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 150" preserveAspectRatio="xMidYMid slice"><rect width="200" height="150" fill="#4f8dab"/><rect y="16" width="200" height="42" fill="#6ba3bd"/><circle cx="150" cy="58" r="16" fill="#f3d27a"/><path d="M0 96 Q25 88 50 96 T100 96 T150 96 T200 96 L200 150 L0 150 Z" fill="#3a7d99"/><path d="M0 118 Q25 110 50 118 T100 118 T150 118 T200 118 L200 150 L0 150 Z" fill="#2f6884"/></svg>`},
  {id:"city", name:"City", svg:`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 150" preserveAspectRatio="xMidYMid slice"><rect width="200" height="150" fill="#b8c0cc"/><rect y="96" width="200" height="54" fill="#7d8794"/><path d="M12 70 L34 70 L34 96 L12 96 Z M42 48 L68 48 L68 96 L42 96 Z M76 64 L96 64 L96 96 L76 96 Z M104 40 L134 40 L134 96 L104 96 Z M142 58 L166 58 L166 96 L142 96 Z M174 76 L192 76 L192 96 L174 96 Z" fill="#626c79"/><path d="M48 54 L54 54 L54 60 L48 60 Z M60 54 L66 54 L66 60 L60 60 Z M48 66 L54 66 L54 72 L48 72 Z M110 46 L116 46 L116 52 L110 52 Z M122 46 L128 46 L128 52 L122 52 Z M110 58 L116 58 L116 64 L110 64 Z M122 58 L128 58 L128 64 L122 64 Z M148 64 L154 64 L154 70 L148 70 Z M160 64 L166 64 L166 70 L160 70 Z" fill="#a9b2bd"/></svg>`}
] as const;

function svgDataUri(svg:string) { return `data:image/svg+xml,${encodeURIComponent(svg)}`; }

const userDefaultThumbs = {image:"mountains", video:"mountains", folder:"mountains"};
let userShowTranscodeReason = true;
let userDateFormat: DateFormat = "auto";
const dateFormatListeners = new Set<() => void>();
function normalizeDateFormat(value:unknown): DateFormat {
  return value === "iso" || value === "dmy" || value === "dmy-ss" || value === "mdy" || value === "mdy-ss" ? value : "auto";
}
function setUserDateFormat(value:DateFormat) {
  if (value === userDateFormat) return;
  userDateFormat = value;
  dateFormatListeners.forEach(listener => listener());
}
function useUserDateFormat(): DateFormat {
  const [format, setFormat] = useState(userDateFormat);
  useEffect(() => {
    setFormat(userDateFormat);
    const listener = () => setFormat(userDateFormat);
    dateFormatListeners.add(listener);
    return () => { dateFormatListeners.delete(listener); };
  }, []);
  return format;
}
function applyUserLanguage(value:unknown) {
  if (applyLanguageSetting(typeof value === "string" ? value as LanguageSetting : "auto")) installDomTranslation();
}

function syncUserDefaultThumbs(settings:UserSettingsPayload) {
  userDefaultThumbs.image = settings.defaultThumbImage || "mountains";
  userDefaultThumbs.video = settings.defaultThumbVideo || "mountains";
  userDefaultThumbs.folder = settings.defaultThumbFolder || "mountains";
  userShowTranscodeReason = settings.showTranscodeReason !== false;
  setUserDateFormat(normalizeDateFormat(settings.dateFormat));
}
function defaultThumbPicture(kind?:string) {
  const id = kind === "folder" ? userDefaultThumbs.folder : kind === "video" ? userDefaultThumbs.video : userDefaultThumbs.image;
  return DEFAULT_THUMB_PICTURES.find(picture => picture.id === id) ?? DEFAULT_THUMB_PICTURES[0];
}

function ThumbImage({src, priority, kind}:{src:string; priority?:boolean; kind?:string}) {
  const [state, setState] = useState<"loading"|"missing"|"loaded">("loading");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (state !== "missing" || document.hidden || attempt >= 2) return;
    const interval = window.setInterval(() => setAttempt(value => value + 1), THUMB_RETRY_MS);
    return () => window.clearInterval(interval);
  }, [state, attempt]);
  const url = attempt === 0 ? src : `${src}${src.includes("?") ? "&" : "?"}ts=${attempt}`;
  return <div className="thumb-frame">
    {state !== "loaded" && <span className="thumb-placeholder" aria-hidden="true">
      <span className="thumb-default-picture" style={{backgroundImage:`url("${svgDataUri(defaultThumbPicture(kind).svg)}")`}}/>
      {kind !== "image" && <span className={`thumb-kind-badge ${kind === "folder" ? "thumb-kind-folder" : "thumb-kind-video"}`}>{kind === "video" ? "▶" : "▰"}</span>}
    </span>}
    <img loading="lazy" fetchPriority={priority ? "high" : "auto"} src={url} alt=""
      onLoad={() => setState("loaded")}
      onError={() => setState("missing")}/>
  </div>;
}

function FolderCover({folderId, priority}:{folderId?:ID; priority?:boolean}) {
  if (folderId == null) return <span className="folder">▰</span>;
  return <div className="folder-cover"><ThumbImage src={api.folderThumbnailUrl(folderId)} priority={priority} kind="folder"/></div>;
}

function MediaCard({item,view,libraryId,favoriteViewId,trajectoryFolderId,selected=false,priority,onToggleSelected,onFavoriteChange,caption,sort,nav,kbId,kbFocused=false,kbRange=false,kbFocus}:{item:Media; view:"tile"|"list"; libraryId?:ID; favoriteViewId?:ID; trajectoryFolderId?:ID; selected?:boolean; priority?:boolean; onToggleSelected?:(id:ID)=>void; onFavoriteChange?:(item:Media)=>void; caption?: "name-date"|"date-name"; sort?:string; nav?:ItemNav; kbId?:string; kbFocused?:boolean; kbRange?:boolean; kbFocus?:()=>void}) {
  const navigate = useNavigate();
  const favoriteSort = sort === "asc" ? "date-asc" : sort === "desc" ? "date" : null;
  const url = favoriteViewId != null || libraryId == null
    ? `/favorites/view/${item.id}?viewId=${encodeURIComponent(String(favoriteViewId ?? ""))}${favoriteSort ? `&sort=${favoriteSort}` : ""}`
    : libraryItemURL(libraryId, item, sort, nav);
  function handleClick(event:React.MouseEvent) {
    if (event.button === 1 || event.ctrlKey || event.metaKey) { window.open(url, "_blank"); event.preventDefault(); return; }
    navigate(url);
  }
  return <article className={`card media ${view}${kbRange ? " kb-range" : ""}${kbFocused ? " kb-focus" : ""}`} data-kb-card="true" data-kb-id={kbId ?? `m${item.id}`} onClick={handleClick} role="button" tabIndex={0}
    onKeyDown={event => { if (event.key === "Enter") navigate(url); }}>
    {onToggleSelected && <label className="select-media" aria-label={`Select ${item.name}`} onClick={event => selectLabelClick(event, kbFocus)}>
      <input type="checkbox" checked={selected} onChange={() => onToggleSelected(item.id)}/>
    </label>}
    {view === "tile" && <div className="thumb-wrap">
      <ThumbImage src={api.thumbnailUrl(item.id)} priority={priority} kind={item.kind}/>
      {item.kind === "video" && <span className="play-badge" aria-hidden="true">▶</span>}
    </div>}
    <div className="media-text">
      {caption === "date-name"
        ? <><strong>{formatDateTime(item.takenAt)}</strong><small><span>{item.name}</span> ({item.kind}: {formatBytes(item.size)})</small></>
        : caption === "name-date"
        ? <><strong><span>{item.name}</span> ({item.kind}: {formatBytes(item.size)})</strong><small>{formatDateTime(item.takenAt)}</small></>
        : <><strong>{item.name}</strong><small>{item.kind} · {formatBytes(item.size)}</small></>}
    </div>
    <FavoriteButton item={item} viewId={favoriteViewId} onChange={onFavoriteChange}/>
    <TrajectoryControls item={item} folderId={trajectoryFolderId ?? item.folderId}/>
    {item.notes?.trim() && <NotesButton className="card-notes-button" title={item.name} entries={[{id:item.id, name:item.name, notes:item.notes.trim()}]}/>}
    {item.gps?.trim() && <Link to={`/map?item=${item.id}&${favoriteViewId != null ? `inFavorite=${encodeURIComponent(String(favoriteViewId))}` : libraryId != null ? mapContextOf(libraryId, item, null) : ""}`}
      className={`card-gps-button${item.notes?.trim() ? " below-notes" : ""}`} aria-label="Open on map" title="Open on map"
      onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>📍</Link>}
  </article>;
}

type NotesEntry = {id:ID; name:string; takenAt?:string; notes:string};

// A media's notes on demand: the button shows only when there is text, and
// opens a popover beside itself (portal, so card overflow never clips it)
// that closes on an outside click, Escape or the × button. Several entries
// (a map cluster's items) list each item's name above its notes.
function NotesButton({entries, title, className, label}:{entries:NotesEntry[]; title:string; className?:string; label?:string}) {
  const [anchor, setAnchor] = useState<DOMRect|null>(null);
  const buttonRef = useRef<HTMLButtonElement|null>(null);
  function toggle(event:React.MouseEvent) {
    event.preventDefault();
    event.stopPropagation();
    setAnchor(current => current ? null : buttonRef.current?.getBoundingClientRect() ?? null);
  }
  return <>
    <button ref={buttonRef} type="button" className={className} aria-label="Show notes" title="Show notes" aria-expanded={anchor != null}
      onClick={toggle} onKeyDown={event => event.stopPropagation()}>{label ?? "📝"}</button>
    {anchor && <NotesPopover anchor={anchor} title={title} entries={entries} onClose={() => setAnchor(null)}/>}
  </>;
}

function NotesPopover({anchor, title, entries, onClose}:{anchor:DOMRect; title:string; entries:NotesEntry[]; onClose:()=>void}) {
  const ref = useRef<HTMLDivElement|null>(null);
  const closeRef = useRef(onClose); closeRef.current = onClose;
  useEffect(() => {
    const onPointer = (event:PointerEvent) => { if (!ref.current?.contains(event.target as Node)) closeRef.current(); };
    const onKey = (event:KeyboardEvent) => { if (event.key === "Escape") closeRef.current(); };
    // Registered after the opening click finished, so it does not close at once.
    const timer = window.setTimeout(() => document.addEventListener("pointerdown", onPointer, true), 0);
    document.addEventListener("keydown", onKey);
    return () => { window.clearTimeout(timer); document.removeEventListener("pointerdown", onPointer, true); document.removeEventListener("keydown", onKey); };
  }, []);
  const width = Math.min(360, window.innerWidth - 24);
  const left = Math.max(12, Math.min(anchor.left, window.innerWidth - width - 12));
  const below = anchor.bottom + 6;
  const style:CSSProperties = below < window.innerHeight * 0.6
    ? {left, top: below, width}
    : {left, bottom: window.innerHeight - anchor.top + 6, width};
  const single = entries.length === 1 && entries[0].name === title;
  return createPortal(<div ref={ref} className="notes-popover" role="dialog" aria-label={`Notes: ${title}`} style={style}
    onClick={event => event.stopPropagation()}>
    <div className="notes-popover-head"><strong>{title}</strong><button type="button" className="notes-popover-close" aria-label="Close" onClick={onClose}>×</button></div>
    <div className="notes-popover-body">{single
      ? <NotesMarkdown text={entries[0].notes}/>
      : entries.map(entry => <section key={entry.id} className="notes-entry">
          <small>{entry.name}{entry.takenAt ? ` · ${formatDateTime(entry.takenAt)}` : ""}</small>
          <NotesMarkdown text={entry.notes}/>
        </section>)}</div>
  </div>, document.body);
}

// Trajectory markers belong to the folder they are set in: the folder being
// viewed (a folder timeline spans its subfolders), not necessarily the media's
// own folder, so that folder's timeline and map show the same trajectory.
function TrajectoryControls({item, folderId}:{item:Media; folderId:ID}) {
  const [start, setStart] = useState(Boolean(item.trajectoryStart));
  const [startName, setStartName] = useState(item.trajectoryName ?? "");
  const [end, setEnd] = useState(Boolean(item.trajectoryEnd));
  const [busy, setBusy] = useState(false);
  const [startOpen, setStartOpen] = useState(false);
  useEffect(() => {
    setStart(Boolean(item.trajectoryStart));
    setStartName(item.trajectoryName ?? "");
    setEnd(Boolean(item.trajectoryEnd));
  }, [item.id, item.trajectoryStart, item.trajectoryName, item.trajectoryEnd]);
  if (!Number.isFinite(folderId)) return null;
  function setFlag(kind:"start"|"end", value:boolean) {
    if (kind === "start") {
      // One button: it always opens the name form. When the start is already
      // set the form is pre-filled with the current name and offers both Save
      // and Remove; there is no separate confirmation step.
      setStartOpen(true);
      return;
    }
    setBusy(true);
    const done = () => setBusy(false);
    if (!value) {
      api.setTrajectoryEnd(item.id, folderId, false).then(r => setEnd(r.trajectoryEnd)).catch(() => undefined).finally(done);
      return;
    }
    api.setTrajectoryEnd(item.id, folderId, value).then(r => setEnd(r.trajectoryEnd)).catch(() => undefined).finally(done);
  }
  return <>
    <span className="trajectory-controls" role="group" aria-label={`Trajectory markers for ${item.name}`}>
      <button type="button" className={`trajectory-start ${start ? "active" : ""}`} disabled={busy} onClick={event => { event.stopPropagation(); setFlag("start", !start); }} aria-pressed={start} aria-label={start ? "Edit trajectory start" : "Set trajectory start"} title={start ? "Edit trajectory start" : "Set trajectory start"}>⛳</button>
      <button type="button" className={`trajectory-end ${end ? "active" : ""}`} disabled={busy} onClick={event => { event.stopPropagation(); setFlag("end", !end); }} aria-pressed={end} aria-label={end ? "Unset trajectory end" : "Set trajectory end"} title={end ? "Unset trajectory end" : "Set trajectory end"}>🏁</button>
    </span>
    {startOpen && createPortal(
      <TrajectoryNameDialog item={item} initialName={start ? startName : ""} rename={start} onClose={() => setStartOpen(false)} onSave={async (newName) => {
        if (!start) {
          const r = await api.setTrajectoryStart(item.id, folderId, true);
          setStart(r.trajectoryStart);
        }
        await api.setTrajectoryName(item.id, folderId, newName);
        setStartName(newName);
      }} onRemove={start ? async () => {
        const r = await api.setTrajectoryStart(item.id, folderId, false);
        setStart(r.trajectoryStart);
        setStartName("");
      } : undefined}/>,
      document.body
    )}
  </>;
}

function FavoriteButton({item,viewId,onChange}:{item:Media; viewId?:ID; onChange?:(item:Media)=>void}) {
  const [favorite, setFavorite] = useState(Boolean(item.favorite));
  const [busy, setBusy] = useState(false);
  const [choosing, setChoosing] = useState(false);
  useEffect(() => setFavorite(Boolean(item.favorite)), [item.id,item.favorite]);
  async function toggle(event:MouseEvent<HTMLButtonElement>) {
    event.stopPropagation();
    if (!(favorite && viewId != null)) {
      setChoosing(true);
      return;
    }
    setBusy(true);
    try {
      const updated = await api.unfavoriteMedia(viewId, item.id);
      setFavorite(Boolean(updated.favorite));
      onChange?.(updated);
    } finally {
      setBusy(false);
    }
  }
  const label = favorite && viewId != null ? `Remove ${item.name} from this favorite view` : `Manage favorite views for ${item.name}`;
  return <>
    <button type="button" className={`favorite-button ${favorite ? "active" : ""}`} aria-label={label} disabled={busy} onClick={toggle}>{favorite ? "★" : "☆"}</button>
    {choosing && createPortal(<FavoriteViewChooser item={item} onChange={updated => { setFavorite(Boolean(updated.favorite)); onChange?.(updated); }} onClose={() => setChoosing(false)}/>, document.body)} 
  </>;
}

function FavoriteViewChooser({item,onChange,onClose}:{item:Media; onChange:(item:Media)=>void; onClose:()=>void}) {
  const [views, setViews] = useState<FavoriteViewMembership[]>([]);
  const [newName, setNewName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.mediaFavoriteViews(item.id)
      .then(setViews)
      .catch(cause => setError((cause as Error).message));
  }, [item.id]);
  async function toggle(view:FavoriteViewMembership) {
    setBusy(true);
    setError("");
    try {
      const updated = view.contains ? await api.unfavoriteMedia(view.id, item.id) : await api.favoriteMedia(view.id, item.id);
      setViews(current => current.map(currentView => currentView.id === view.id ? {...currentView, contains: !view.contains} : currentView));
      onChange(updated);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function createAndAdd(event:FormEvent) {
    event.preventDefault();
    const name = newName.trim();
    if (!name) return;
    setBusy(true);
    setError("");
    try {
      const created = await api.createFavoriteView(name);
      const updated = await api.favoriteMedia(created.id, item.id);
      setViews(current => [...current, {...created, contains:true}].sort((left, right) => left.name.localeCompare(right.name)));
      setNewName("");
      onChange(updated);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return <ModalBackdrop ariaLabel={`Favorite views for ${item.name}`} onClick={event => closeOnBackdropClick(event as any, onClose)}>
    <div className="card settings modal favorite-picker" onMouseDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
      <div className="panel-title"><h2>{`Favorites: ${item.name}`}</h2><button type="button" onClick={onClose}>Close</button></div>
      <ErrorPopup message={error} onClose={() => setError("")}/>
      {views.length === 0 ? <p className="muted">No favorite views yet. Create one below.</p> :
        <div className="favorite-picker-list">
          {views.map(view => (
            <label key={view.id} className="favorite-picker-item" onClick={e => e.stopPropagation()} onPointerDown={e => e.stopPropagation()}>
              <input type="checkbox" checked={view.contains} disabled={busy} onClick={e => e.stopPropagation()} onPointerDown={e => e.stopPropagation()} onChange={() => toggle(view)}/>
              <div className="favorite-picker-main"><span>{view.name}</span><small>{`${view.count} items`}</small></div>
            </label>
          ))}
        </div>}
      <form className="favorite-picker-form" onSubmit={createAndAdd}>
        <label>New favorite view<input value={newName} onChange={event => setNewName(event.target.value)} placeholder="Best photos"/></label>
        <button type="submit" disabled={busy || !newName.trim()}>Create and add</button>
      </form>
    </div>
  </ModalBackdrop>;
}

function FolderFavoriteViewChooser({folderId, folderName, onChange, onClose}:{folderId:ID; folderName:string; onChange:(favorited:boolean)=>void; onClose:()=>void}) {
  const [views, setViews] = useState<FavoriteViewMembership[]>([]);
  const [newName, setNewName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.folderFavoriteViews(folderId)
      .then(setViews)
      .catch(cause => setError((cause as Error).message));
  }, [folderId]);
  async function toggle(view:FavoriteViewMembership) {
    setBusy(true);
    setError("");
    try {
      if (view.contains) {
        await api.unfavoriteFolder(view.id, folderId);
        setViews(current => current.map(v => v.id === view.id ? {...v, contains: false} : v));
        onChange(false);
      } else {
        await api.favoriteFolder(view.id, folderId);
        setViews(current => current.map(v => v.id === view.id ? {...v, contains: true} : v));
        onChange(true);
      }
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function createAndAdd(event:FormEvent) {
    event.preventDefault();
    const name = newName.trim();
    if (!name) return;
    setBusy(true);
    setError("");
    try {
      const created = await api.createFavoriteView(name);
      await api.favoriteFolder(created.id, folderId);
      setViews(current => [...current, {...created, contains:true, count:1}].sort((left, right) => left.name.localeCompare(right.name)));
      setNewName("");
      onChange(true);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return <ModalBackdrop ariaLabel={`Favorite views for ${folderName}`} onClick={event => closeOnBackdropClick(event as any, onClose)}>
    <div className="card settings modal favorite-picker" onMouseDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
      <div className="panel-title"><h2>{`Add to favorites: ${folderName}`}</h2><button type="button" onClick={onClose}>Close</button></div>
      <ErrorPopup message={error} onClose={() => setError("")}/>
      {views.length > 0 && <div className="favorite-picker-list">
        {views.map(view => (
          <label key={view.id} className="favorite-picker-item" onClick={e => e.stopPropagation()} onPointerDown={e => e.stopPropagation()}>
            <input type="checkbox" checked={view.contains} disabled={busy} onClick={e => e.stopPropagation()} onPointerDown={e => e.stopPropagation()} onChange={() => toggle(view)}/>
            <div className="favorite-picker-main"><span>{view.name}</span><small>{`${view.count} items`}</small></div>
          </label>
        ))}
      </div>}
      <form className="favorite-picker-form" onSubmit={createAndAdd}>
        <label>New favorite view<input value={newName} onChange={event => setNewName(event.target.value)} placeholder="Best photos"/></label>
        <button type="submit" disabled={busy || !newName.trim()}>Create and add</button>
      </form>
    </div>
  </ModalBackdrop>;
}

function MediaViewerPage() {
  const playCache = useContext(PlayCacheCtx);
  const {id="", folderId=""} = useParams();
  const libraryId = Number(id);
  const routeFolderId = Number(folderId);
  const [query] = useSearchParams();
  const navigate = useNavigate();
  const itemQuery = query.get("item");
  const hasItemQuery = itemQuery != null;
  const currentMediaId = Number(itemQuery ?? -1);
  const folderData = useFolderEntries(libraryId, routeFolderId);
  const items = (folderData?.entries ?? []).map(entry => entry.media).filter((media): media is Media => media != null);
  const [fallbackItem, setFallbackItem] = useState<Media|null>(null);
  const [fallback, setFallback] = useState<{loading:boolean; failed:boolean}>({loading:false, failed:false});
  // While root-mode prev/next navigation is in flight the neighbors fetch has
  // not resolved yet, so the anchor item is unknown. Remember the media being
  // navigated to so the viewer component (and its zoom state) never unmounts.
  const [transitionItem, setTransitionItem] = useState<Media|null>(null);
  const [infoOpen, setInfoOpen] = useState(false);
  const sortParam = query.get("sort") ?? "name";
  const rootParam = query.get("root");
  const kindParam = query.get("kind");
  const gpsRaw = query.get("gps");
  const gpsParam: "gps"|"nogps"|null = gpsRaw === "gps" || gpsRaw === "nogps" ? gpsRaw : null;
  const w = query.get("w"), s = query.get("s"), e = query.get("e"), n = query.get("n");
  const bounds = w != null && s != null && e != null && n != null
    ? {west:Number(w), south:Number(s), east:Number(e), north:Number(n)}
    : null;
  const [scopedMedia, setScopedMedia] = useState<Media[]|null>(null);
  const listParam = query.get("list");
  const listIds = listParam ? listParam.split(",").map(Number).filter(Number.isFinite) : [];
  const [mediaOverrides, setMediaOverrides] = useState<Record<number, Media>>({});
  function onMediaUpdated(updated:Media) {
    setMediaOverrides(current => ({...current, [updated.id]: updated}));
  }
  useEffect(() => {
    let cancelled = false;
    if (listParam) {
      // The `list` param carries a comma-separated selection of media ids so the
      // temporary filtered view stays reproducible across reloads/new tabs. The
      // full objects (names/thumbs, possibly spanning folders) are cached in
      // sessionStorage under the same id-list key when available.
      try {
        const stored = sessionStorage.getItem(listParam);
        const cached = stored ? JSON.parse(stored) as Media[] : null;
        if (cached && cached.length > 0 && cached.length === listIds.length) {
          setScopedMedia(cached);
        } else {
          setScopedMedia(null);
          // No cache (a new tab opened by Ctrl/⌘-click or middle click gets
          // an empty sessionStorage): the listed media can span several
          // folders, so read each one by id instead of keeping only those in
          // this folder. Ids the user may not read are skipped.
          fetchListedMedia(listIds).then(found => {
            if (cancelled || found.length === 0) return;
            setScopedMedia(found);
            try { sessionStorage.setItem(listParam, JSON.stringify(found)); } catch { /* quota: refetch next time */ }
          });
        }
      } catch {
        setScopedMedia(null);
      }
    } else if (bounds && Number.isFinite(bounds.west)) {
      api.map(libraryId, undefined, bounds).then(items => {
        if (!cancelled) setScopedMedia(items.filter(m => m.libraryId === libraryId));
      }).catch(() => { if (!cancelled) setScopedMedia(null); });
    } else if (rootParam != null) {
      // The root= (subtree) viewer no longer loads the whole set: navigation
      // walks the scope one anchor at a time via MediaNeighbors below, so the
      // title renders from a handful of rows instead of an entire subtree.
      setScopedMedia(null);
    } else {
      setScopedMedia(null);
    }
    return () => { cancelled = true; };
  }, [libraryId, rootParam, kindParam, gpsParam, listParam, w, s, e, n]);
  const rootMode = rootParam != null;
  // The last neighbors walk, kept across steps: paging to an item it already
  // lists needs no round trip (the refresh for the new anchor only extends
  // it). The scope key drops a walk made for another folder/sort/filter.
  const neighborsScope = `${libraryId}|${rootParam}|${routeFolderId}|${sortParam}|${kindParam}|${gpsParam}`;
  const [neighbors, setNeighbors] = useState<{scope:string; anchor:Media; before:Media[]; after:Media[]}|null>(null);
  const walk = useMemo(() => neighbors && neighbors.scope === neighborsScope
    ? [...neighbors.before.slice().reverse(), neighbors.anchor, ...neighbors.after].map(media => mediaOverrides[media.id] ?? media)
    : [], [neighbors, neighborsScope, mediaOverrides]);
  const walkIndex = walk.findIndex(media => media.id === currentMediaId);
  const walkIndexRef = useRef(walkIndex);
  walkIndexRef.current = walkIndex;
  useEffect(() => {
    if (!Number.isFinite(currentMediaId)) {
      setNeighbors(null);
      return;
    }
    let cancelled = false;
    const kind = kindParam != null && kindsParam(parseKinds(kindParam)) !== "all" ? kindsParam(parseKinds(kindParam)) : undefined;
    const gps = gpsParam ?? undefined;
    // Folder mode scopes prev/next to the folder (like the index-based list);
    // root/timeline mode scopes to the requested subtree (rootParam).
    const folder = rootMode ? (rootParam === "all" ? "all" as const : Number(rootParam)) : routeFolderId;
    // Root mode only knows the items the neighbors walk returns, so it asks
    // for the play cache window (capped by the API at 50 each way).
    const span = (count:number) => rootMode ? Math.min(MEDIA_NEIGHBORS_MAX, count < 0 ? MEDIA_NEIGHBORS_MAX : Math.max(1, count)) : 1;
    api.mediaNeighbors(libraryId, folder, currentMediaId, {sort: sortParam, kind, gps, before:span(playCache.backward), after:span(playCache.forward)})
      .then(result => { if (!cancelled) setNeighbors({...result, scope:neighborsScope}); })
      .catch(() => { if (!cancelled) setNeighbors(current => current && current.scope === neighborsScope && current.anchor.id === currentMediaId ? null : current); });
    return () => { cancelled = true; };
  }, [rootMode, rootParam, routeFolderId, libraryId, currentMediaId, sortParam, kindParam, gpsParam, playCache.forward, playCache.backward]);
  useEffect(() => {
    // Once the known walk holds the currently shown root-mode item, the
    // transition placeholder is no longer needed.
    if (rootMode && walkIndex >= 0) setTransitionItem(null);
  }, [rootMode, walkIndex]);
  const folderMedia = useMemo(() => {
    const scoped = scopedMedia
      ?? (listIds.length > 0
        ? items.filter(media => Number.isFinite(media.id) && listIds.includes(media.id))
        : null);
    const kindFilter = parseKinds(kindParam);
    const kindScoped = kindsParam(kindFilter) !== "all";
    const baseSource = scoped == null && kindScoped
      ? items.filter(media => media.folderId === routeFolderId && kindFilter.includes(media.kind as MediaKind))
      : scoped ?? items.filter(media => media.folderId === routeFolderId);
    const base = baseSource.map(media => mediaOverrides[media.id] ?? media);
    if (sortParam === "name") return base;
    return sortMedia(base, sortParam === "date-asc" ? "asc" : "desc");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopedMedia, items, routeFolderId, sortParam, mediaOverrides, listIds.length, listParam]);
  const index = rootMode ? -1 : folderMedia.findIndex(media => media.id === currentMediaId);
  // In root mode, and for an item outside the folder list, the current item
  // and its previous/next come from the known walk.
  const fromWalk = (rootMode || index < 0) && walkIndex >= 0;
  const anchorItem = rootMode && fromWalk ? walk[walkIndex] : null;
  const item = anchorItem
    ?? (index >= 0 ? folderMedia[index] : mediaOverrides[currentMediaId] ?? transitionItem ?? fallbackItem);
  const previous = fromWalk
    ? walk[walkIndex - 1] ?? null
    : !rootMode && index > 0 ? folderMedia[index - 1] : null;
  const next = fromWalk
    ? walk[walkIndex + 1] ?? null
    : !rootMode && index >= 0 && index < folderMedia.length - 1 ? folderMedia[index + 1] : null;
  // The play cache walks the ordered folder list when the item is in it;
  // otherwise (root/timeline mode, or an item outside the list) the known
  // neighbors walk is the list.
  usePlayPrefetch(fromWalk ? walk : folderMedia, fromWalk ? walkIndex : index, item ?? null);
  // A selection opened from the map holds lean map rows without camera
  // metadata: the shown item's full row is fetched once and kept as an override.
  const leanItemId = scopedMedia != null && item && !mediaOverrides[item.id] && Object.keys(item.metadata ?? {}).length === 0 ? item.id : null;
  useEffect(() => {
    if (leanItemId == null) return;
    let cancelled = false;
    api.media(leanItemId).then(media => { if (!cancelled) setMediaOverrides(current => ({...current, [media.id]: media})); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [leanItemId]);
  useEffect(() => {
    if (index >= 0 || !Number.isFinite(currentMediaId)) {
      setFallback({loading:false, failed:false});
      return;
    }
    let cancelled = false;
    setFallbackItem(null);
    setFallback({loading:true, failed:false});
    // In root mode the neighbors walk already delivers the item; the direct
    // lookup only runs if it has not arrived once the item settled, so fast
    // paging does not queue one /media/:id per step.
    const lookup = () => {
      if (walkIndexRef.current >= 0) {
        setFallback({loading:false, failed:false});
        return;
      }
      api.media(currentMediaId).then(media => {
        if (cancelled) return;
        setFallbackItem(media);
        setFallback({loading:false, failed:false});
      }).catch(() => {
        if (!cancelled) setFallback({loading:false, failed:true});
      });
    };
    const settle = rootMode ? window.setTimeout(lookup, VIEWER_SETTLE_MS) : undefined;
    if (!rootMode) lookup();
    return () => { cancelled = true; window.clearTimeout(settle); };
  }, [currentMediaId, index]);
  const nav:ItemNav = useMemo(() => {
    const fav = query.get("fav") ?? undefined;
    if (listParam) return {list:listParam, fav};
    if (bounds && Number.isFinite(bounds.west)) return {bounds, fav};
    const kindNav = kindsParam(parseKinds(kindParam));
    if (rootParam != null) return {root:rootParam, kind: kindNav, gps: gpsParam ?? undefined, fav};
    return fav ? {kind: kindNav, fav} : kindNav !== "all" ? {kind: kindNav} : {};
  }, [bounds, rootParam, kindParam, gpsParam, listParam, location.search]);
  function go(media:Media|null) {
    if (media) {
      // Root mode: the neighbors fetch lags behind the navigation, so hand the
      // navigated-to media to the viewer immediately instead of unmounting it
      // while the new anchor loads (which would drop the image zoom state).
      if (rootMode) setTransitionItem(media);
      // Paging replaces the history entry, so one Back leaves the viewer and
      // lands on the grid focused on the item shown last.
      navigate(libraryItemURL(libraryId, media, sortParam, nav), {replace:true});
    }
  }
  useEffect(() => {
    function onKeyDown(event:KeyboardEvent) {
      if (isEditableTarget(event.target) || isRangeInput(event.target)) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === "ArrowLeft" && previous) {
        event.preventDefault();
        go(previous);
      } else if (event.key === "ArrowRight" && next) {
        event.preventDefault();
        go(next);
      } else if (event.key === "ArrowUp" && previous) {
        event.preventDefault();
        go(previous);
      } else if (event.key === "ArrowDown" && next) {
        event.preventDefault();
        go(next);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previous,next,libraryId,navigate]);
  if (!hasItemQuery) return <Navigate to={`/library/${libraryId}`} replace/>;
  if (!item && fallback.failed) return <main className="center not-found" role="main">
    <div className="card settings">
      <p className="eyebrow">404</p>
      <h1>Media not found</h1>
      <p className="muted">This media is no longer available in the library. It may have been moved or removed from disk, or this link is stale after a rescan.</p>
      <div className="action-row">
        <button type="button" className="button-like active" onClick={() => navigate(Number.isFinite(routeFolderId) && routeFolderId >= 1 ? `/library/${libraryId}/folder/${routeFolderId}` : `/library/${libraryId}`)}>Open folder</button>
        <Link className="button-like active" to="/">All libraries</Link>
      </div>
    </div>
  </main>;
  if (!item) return <main className="viewer-page"><p>Loading media…</p></main>;
  return <main className="viewer-page">
    <Viewer item={item} mapContext={mapContextOf(libraryId, item, query.get("fav"))} infoOpen={infoOpen} previous={previous} next={next} onGo={go} onToggleInfo={() => setInfoOpen(value => !value)} onUpdated={onMediaUpdated}/>
  </main>;
}

// Context query for "Open on map": the favorite view the item is played in,
// otherwise its library and folder, so the map title shows the item's path.
function mapContextOf(libraryId:ID, item:Media, fav:string|null) {
  return fav ? `inFavorite=${encodeURIComponent(fav)}` : `inLibrary=${libraryId}&inFolder=${item.folderId}`;
}

export interface ItemNav {
  root?:string;
  // "all" or a comma list of media kinds (see kindsParam).
  kind?:string;
  gps?:"gps"|"nogps";
  bounds?:{west:number; south:number; east:number; north:number};
  list?:string;
  fav?:string;
}

function libraryItemURL(libraryId:ID, item:Media, sort:string = "name", nav?:ItemNav) {
  const query = new URLSearchParams({item:String(item.id)});
  if (sort !== "name") query.set("sort", sort);
  if (nav?.root != null) query.set("root", nav.root);
  if (nav?.kind != null && nav.kind !== "all") query.set("kind", nav.kind);
  if (nav?.gps != null) query.set("gps", nav.gps);
  if (nav?.fav) query.set("fav", String(nav.fav));
  if (nav?.list) query.set("list", nav.list);
  if (nav?.bounds) {
    query.set("w", String(nav.bounds.west));
    query.set("s", String(nav.bounds.south));
    query.set("e", String(nav.bounds.east));
    query.set("n", String(nav.bounds.north));
  }
  return `/library/${libraryId}/view/${item.folderId}?${query.toString()}`;
}

function isEditableTarget(target:EventTarget|null) {
  const element = target instanceof HTMLElement ? target : null;
  if (!element) return false;
  const tag = element.tagName.toLowerCase();
  // Range inputs don't accept text; Space on a range slider should not be
  // suppressed (e.g. play/pause in the video player).
  if (tag === "input") return (element as HTMLInputElement).type !== "range";
  return tag === "textarea" || tag === "select" || element.isContentEditable;
}

// Range sliders are not treated as editable by isEditableTarget (so Space
// still toggles play/pause in the video player), but arrow keys on a focused
// slider must adjust its value (seek the video) instead of navigating media.
function isRangeInput(target:EventTarget|null) {
  const element = target instanceof HTMLElement ? target : null;
  return !!element && element.tagName.toLowerCase() === "input" && (element as HTMLInputElement).type === "range";
}

const SWIPE_THRESHOLD = 50;
const LONG_PRESS_MS = 600;
const LONG_PRESS_SLOP = 14;

function mediaDimensions(metadata:Record<string, unknown>): {width:number; height:number}|null {
  const dimension = (value:unknown) => typeof value === "string" ? Number(value) : value;
  const streams = (metadata?.ffprobe as {streams?:Array<{codec_type?:string; width?:unknown; height?:unknown; tags?:Record<string,unknown>; side_data_list?:Array<{rotation?:number}>}>}|undefined)?.streams ?? [];
  const videoStream = streams.find(stream => stream?.codec_type === "video");
  // ffprobe reports the coded frame size; a rotated phone clip (rotate=90/270)
  // is stored landscape but displays portrait, so swap dimensions before deciding.
  const rotationTag = videoStream?.tags?.rotate;
  const rotationSide = Number(videoStream?.side_data_list?.find(side => typeof side.rotation === "number")?.rotation ?? NaN);
  const ffVars: Array<[unknown, unknown]> = [];
  if (videoStream) {
    ffVars.push([videoStream.width, videoStream.height]);
    const rotation = Number(Number(rotationTag) || rotationSide);
    if (rotation === 90 || rotation === 270) ffVars.push([videoStream.height, videoStream.width]);
  }
  const exif = (metadata?.exif ?? {}) as Record<string, unknown>;
  const candidates: Array<[unknown, unknown]> = [...ffVars, [exif.ImageWidth ?? exif.Width, exif.ImageHeight ?? exif.Height]];
  for (const [rawWidth, rawHeight] of candidates) {
    const width = dimension(rawWidth);
    const height = dimension(rawHeight);
    if (typeof width === "number" && typeof height === "number" && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      return {width, height};
    }
  }
  return null;
}

// Element size (before its rotate transform) that makes a width×height picture,
// turned by `rotation` degrees, the largest that fits a boxWidth×boxHeight
// area: a quarter turn swaps which side has to fit the box's width.
export function fitTurned(width:number, height:number, rotation:number, boxWidth:number, boxHeight:number) {
  const quarter = ((rotation % 180) + 180) % 180 === 90;
  const seenWidth = quarter ? height : width;
  const seenHeight = quarter ? width : height;
  const scale = Math.min(boxWidth / seenWidth, boxHeight / seenHeight);
  return {width: Math.floor(width * scale), height: Math.floor(height * scale)};
}

// Video volume/mute is a per-device convenience; storage may be unavailable.
const VIDEO_SOUND_KEY = "ml.videoSound";

export function loadVideoSound():{volume:number; muted:boolean} {
  try {
    const saved = JSON.parse(localStorage.getItem(VIDEO_SOUND_KEY) ?? "null") as {volume?:unknown; muted?:unknown}|null;
    const volume = typeof saved?.volume === "number" && saved.volume >= 0 && saved.volume <= 1 ? saved.volume : 1;
    return {volume, muted: saved?.muted === true};
  } catch {
    return {volume:1, muted:false};
  }
}

function saveVideoSound(sound:{volume:number; muted:boolean}) {
  try {
    localStorage.setItem(VIDEO_SOUND_KEY, JSON.stringify(sound));
  } catch {
    // Not persisted; the current video keeps the choice.
  }
}

function lockOrientation(item:Media) {
  try {
    const orientation = (screen as {orientation?:{lock?:(target:string)=>Promise<void>}}).orientation;
    if (!orientation?.lock) return;
    const dims = mediaDimensions(item.metadata);
    if (!dims) return;
    void orientation.lock(dims.width >= dims.height ? "landscape" : "portrait").catch(() => void 0);
  } catch {
    // Orientation locking needs fullscreen + a sensor on some browsers — ignore.
  }
}

function unlockOrientation() {
  try {
    (screen as {orientation?:{unlock?:()=>void}}).orientation?.unlock?.();
  } catch {
    // Unlocking is only allowed from fullscreen on some browsers — ignore.
  }
}

// Viewer "Share": the Android app hands the original to the system share sheet
// (its WebView can neither download a link nor use the Web Share API); a
// browser that can share files does so; anywhere else it stays a download link.
function ShareButton({item}:{item:Media}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const href = api.contentUrl(item.id, true);
  const nativeShare = Boolean(window.MLSafeInsets?.shareMedia);
  const webShare = typeof navigator.share === "function" && typeof navigator.canShare === "function";
  if (!nativeShare && !webShare) return <a className="viewer-download" href={href} aria-label="Download">⬇</a>;
  async function share() {
    setError("");
    if (window.MLSafeInsets?.shareMedia) {
      window.MLSafeInsets.shareMedia(new URL(href, window.location.href).toString(), item.name, item.mimeType || "");
      return;
    }
    setBusy(true);
    try {
      const file = await api.mediaFile(item.id, item.name, item.mimeType || "");
      if (!navigator.canShare({files:[file]})) { window.location.assign(href); return; }
      await navigator.share({files:[file], title:item.name});
    } catch (cause) {
      // Closing the share sheet is not an error.
      if ((cause as Error).name !== "AbortError") setError(`Share failed: ${(cause as Error).message}`);
    } finally {
      setBusy(false);
    }
  }
  return <>
    <button type="button" className="viewer-share" aria-label="Share" title="Share" disabled={busy} onClick={() => void share()}>
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4"/></svg>
    </button>
    <ErrorPopup message={error} onClose={() => setError("")}/>
  </>;
}

function Viewer({item,favoriteViewId,mapContext,infoOpen,previous,next,onGo,onToggleInfo,onUpdated}:{item:Media; favoriteViewId?:ID; mapContext?:string; infoOpen:boolean; previous:Media|null; next:Media|null; onGo:(media:Media|null)=>void; onToggleInfo:()=>void; onUpdated?:(updated:Media)=>void}) {
  const supported = supportedVideoCodecs();
  const navigate = useNavigate();
  const mediaRef = useRef<HTMLDivElement|null>(null);
  const [imageZoom, setImageZoom] = useState(1);
  const [imagePan, setImagePan] = useState({x:0, y:0});
  const [imageRotation, setImageRotation] = useState(0);
  // Mirroring in the media's own frame (applied before the rotation), saved
  // with the other adjustments.
  const [imageFlip, setImageFlip] = useState<{h:boolean; v:boolean}>({h:false, v:false});
  const [adjust, setAdjust] = useState<{brightness:number; hue:number; saturation:number; gamma:number; contrast:number}>({...defaultAdjust});
  const [adjustReady, setAdjustReady] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const savedNoticeTimer = useRef<ReturnType<typeof setTimeout>|null>(null);
  const [infoTab, setInfoTab] = useState<"details"|"metadata"|"notes">("details");
  const [drag, setDrag] = useState<{pointerId:number; startX:number; startY:number; originX:number; originY:number}|null>(null);
  const [docUrl, setDocUrl] = useState<string>("");
  const [docNative, setDocNative] = useState(false);
  const [docError, setDocError] = useState<string>("");
  // The media stays hidden until its saved adjustments are known, so it never
  // flashes unrotated/unadjusted. Neighbours' adjustments are prefetched and
  // applied before the first paint of the new item (layout effect), so paging
  // to a prefetched item shows it at once instead of a blank stage while
  // /adjust makes a round trip.
  useLayoutEffect(() => {
    let alive = true;
    setImagePan({x:0, y:0});
    setDrag(null);
    const apply = (saved:MediaAdjust|null) => {
      setImageRotation(saved && Number.isInteger(saved.rotation) && [0, 90, 180, 270].includes(saved.rotation) ? saved.rotation : 0);
      setImageFlip({h:saved?.flipH === true, v:saved?.flipV === true});
      setAdjust(saved ? adjustFromSaved(saved) : {...defaultAdjust});
      setAdjustReady(true);
    };
    const cached = adjustCache.get(item.id);
    if (cached) {
      apply(cached);
    } else {
      setImageRotation(0);
      setImageFlip({h:false, v:false});
      setAdjust({...defaultAdjust});
      setAdjustReady(false);
      loadAdjust(item.id).then(saved => { if (alive) apply(saved); }).catch(() => { if (alive) apply(null); });
    }
    return () => { alive = false; };
  }, [item.id]);
  useEffect(() => {
    for (const media of [previous, next]) if (media && media.kind !== "document") prefetchAdjust(media.id);
  }, [previous?.id, next?.id]);
  useEffect(() => { publishViewerItem(item.id, item.name); }, [item.id, item.name]);
  // The image element shows the item's own thumbnail until its full-size
  // bytes arrive, never the previous item's picture under the new title.
  const [fullSrc, setFullSrc] = useState<{id:ID; src:string}|null>(null);
  useLayoutEffect(() => {
    if (item.kind !== "image") return;
    let alive = true;
    const ready = loadedFullImage(item.id);
    setFullSrc(ready ? {id:item.id, src:ready} : null);
    const settle = ready ? undefined : window.setTimeout(() => loadFullImage(item.id).then(
      src => { if (alive) setFullSrc({id:item.id, src}); },
      () => { if (alive) setFullSrc({id:item.id, src:api.contentUrl(item.id)}); }), VIEWER_SETTLE_MS);
    return () => { alive = false; window.clearTimeout(settle); };
  }, [item.id, item.kind]);
  const imageSrc = fullSrc?.id === item.id ? fullSrc.src : api.thumbnailUrl(item.id, 0);
  useEffect(() => { if (imageZoom === 1) { setImagePan({x:0, y:0}); setDrag(null); } }, [imageZoom]);
  // Documents (PDFs, etc.) are shown in an <iframe> on desktop/iOS via a blob
  // URL fetched with credentials, so the request keeps the HttpOnly auth cookie
  // (a plain iframe navigation would drop it — "401 Authorization required").
  // The Android system WebView has no PDF renderer at all, so there the URL is
  // handed to MainActivity's MLSafeInsets.openDocument bridge instead, which
  // downloads the file and opens it through an external native viewer Intent.
  useEffect(() => {
    if (item.kind !== "document") return;
    let alive = true;
    setDocUrl(""); setDocError(""); setDocNative(false);
    const contentUrl = api.contentUrl(item.id);
    // The Android system WebView has no PDF renderer. When the native
    // bridge is available, hand the absolute URL to MainActivity which
    // downloads the file with the WebView's auth cookie and opens it via
    // an external Intent (ACTION_VIEW). On iOS/desktop, the blob/iframe
    // path is kept (WebKit and desktop browsers render PDFs inline).
    if (window.MLSafeInsets?.openDocument) {
      try {
        const absolute = new URL(contentUrl, window.location.href).toString();
        window.MLSafeInsets.openDocument(absolute);
        setDocNative(true);
      } catch (cause) { if (alive) setDocError((cause as Error).message); }
      return () => { alive = false; };
    }
    api.documentContent(item.id).then(url => { if (!alive) { URL.revokeObjectURL(url); return; } setDocUrl(prev => { if (prev) URL.revokeObjectURL(prev); return url; }); }, cause => { if (!alive) return; setDocError((cause as Error).message); });
    return () => {
      alive = false;
      setDocUrl(prev => { if (prev) URL.revokeObjectURL(prev); return ""; });
    };
  }, [item.id, item.kind]);
  function adjustImageZoom(delta:number) {
    const anchor = mediaCenterInViewport() ?? {x: window.innerWidth / 2, y: window.innerHeight / 2};
    anchoredZoom(clampZoom(Math.round((imageZoomRef.current + delta) * 100) / 100), anchor);
  }
  function mediaCenterInViewport():{x:number; y:number}|null {
    const rect = mediaRef.current?.getBoundingClientRect();
    return rect ? {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2} : null;
  }
  // Zoom while keeping a fixed screen point in place: the image scales around
  // that anchor instead of its own centre. With the current centre-origin
  // transform (screen = pan + centre + zoom·rotate(p − centre)), keeping the
  // viewport point v fixed when the zoom changes by ratio r (r = next/prev)
  // needs only a pan correction of (1 − r)·(v − V), where V is the element's
  // current on-screen centre (independent of rotate/scale, so the math holds
  // for rotated images too).
  function anchoredZoom(nextZoom:number, anchor:{x:number; y:number}) {
    const el = mediaRef.current?.querySelector<HTMLElement>(".video-stack, .viewer-media > img") ?? null;
    if (el) {
      const rect = el.getBoundingClientRect();
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const ratio = nextZoom / imageZoomRef.current;
      setImagePan(pan => ({
        x: pan.x + (1 - ratio) * (anchor.x - centerX),
        y: pan.y + (1 - ratio) * (anchor.y - centerY),
      }));
    }
    setImageZoom(nextZoom);
  }
  function rotateImage(clockwise = true, event?:React.MouseEvent) {
    // Ctrl/Cmd+click or "rotate left" rotates counter-clockwise instead.
    const direction = event?.ctrlKey || event?.metaKey || !clockwise ? -90 : 90;
    const rotation = (imageRotation + direction + 360) % 360;
    // Rotation is only persisted by the info panel's Save, never auto-saved.
    setImageRotation(rotation);
  }
  // Mirror as seen on screen: with a quarter turn the media's own axes are
  // swapped, so a left-right mirror flips the media top-bottom.
  function mirrorImage(horizontal:boolean) {
    const quarter = imageRotation % 180 === 90;
    const flipMediaH = horizontal !== quarter;
    setImageFlip(flip => flipMediaH ? {...flip, h:!flip.h} : {...flip, v:!flip.v});
  }
  function persistAdjust(rotation:number) {
    const demo = {brightness:adjust.brightness / 100, hue:adjust.hue, saturation:adjust.saturation / 100, gamma:adjust.gamma / 100, contrast:adjust.contrast / 100, rotation, flipH:imageFlip.h, flipV:imageFlip.v};
    const id = item.id;
    api.saveAdjust(id, demo).then(() => {
      rememberAdjust(id, demo);
      setSavedNotice(true);
      if (savedNoticeTimer.current !== null) clearTimeout(savedNoticeTimer.current);
      savedNoticeTimer.current = setTimeout(() => setSavedNotice(false), 1600);
    }).catch(() => setSavedNotice(false));
  }
  function saveAdjust() {
    persistAdjust(imageRotation);
  }
  // Slider or rotation changes not saved yet: the panel's Save saves them
  // together with the details.
  const savedAdjust = adjustCache.get(item.id);
  const adjustDirty = savedAdjust
    ? Math.round(savedAdjust.brightness * 100) !== adjust.brightness || Math.round(savedAdjust.contrast * 100) !== adjust.contrast
      || Math.round(savedAdjust.saturation * 100) !== adjust.saturation || Math.round(savedAdjust.gamma * 100) !== adjust.gamma || Math.round(savedAdjust.hue) !== adjust.hue
      || (savedAdjust.rotation ?? 0) !== imageRotation || (savedAdjust.flipH === true) !== imageFlip.h || (savedAdjust.flipV === true) !== imageFlip.v
    : imageRotation !== 0 || imageFlip.h || imageFlip.v || (Object.keys(defaultAdjust) as (keyof typeof defaultAdjust)[]).some(key => adjust[key] !== defaultAdjust[key]);
  function resetAdjust() {
    setAdjust({...defaultAdjust});
    setImageRotation(0);
    setImageFlip({h:false, v:false});
    const id = item.id;
    const neutral = {brightness:1, hue:0, saturation:1, gamma:1, contrast:1, rotation:0, flipH:false, flipV:false};
    api.saveAdjust(id, neutral).then(() => {
      rememberAdjust(id, neutral);
      setSavedNotice(true);
      if (savedNoticeTimer.current !== null) clearTimeout(savedNoticeTimer.current);
      savedNoticeTimer.current = setTimeout(() => setSavedNotice(false), 1600);
    }).catch(() => setSavedNotice(false));
  }
  useEffect(() => () => {
    if (savedNoticeTimer.current !== null) clearTimeout(savedNoticeTimer.current);
  }, []);
  function onImageWheel(event:WheelEvent<HTMLDivElement>) {
    if (item.kind !== "image" && item.kind !== "video") return;
    event.preventDefault();
    // Zoom about the cursor so the point being inspected stays put.
    anchoredZoom(clampZoom(Math.round((imageZoomRef.current + (event.deltaY < 0 ? 0.25 : -0.25)) * 100) / 100), {x: event.clientX, y: event.clientY});
  }
  function startImagePan(event:ReactPointerEvent<HTMLElement>) {
    if ((item.kind !== "image" && item.kind !== "video") || imageZoom <= 1) return;
    if (pinchStart.current != null) return;
    event.preventDefault();
    const point = eventPoint(event);
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDrag({pointerId:event.pointerId, startX:point.x, startY:point.y, originX:imagePan.x, originY:imagePan.y});
  }
  function moveImagePan(event:ReactPointerEvent<HTMLElement>) {
    if (!drag || drag.pointerId !== event.pointerId) return;
    const point = eventPoint(event);
    setImagePan({x:drag.originX + point.x - drag.startX, y:drag.originY + point.y - drag.startY});
  }
  function stopImagePan(event:ReactPointerEvent<HTMLElement>) {
    if (!drag || drag.pointerId !== event.pointerId) return;
    try {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    } catch {
      // Pointer capture may already be released by the browser.
    }
    setDrag(null);
  }
  const [isFullscreen, setIsFullscreen] = useState(false);
  // The Capacitor WebView never honours Element.requestFullscreen (its chrome
  // client immediately cancels the custom view), so the native app uses an
  // in-page fullscreen instead: the media element is pinned edge-to-edge with
  // CSS while MainActivity hides the system bars (setImmersive).
  const [nativeFullscreen, setNativeFullscreen] = useState(false);
  const nativeFullscreenRef = useRef(false);
  nativeFullscreenRef.current = nativeFullscreen;
  // In fullscreen the picture is sized from the screen's width and height and
  // its own proportions (swapped when turned 90°/270°), so the picture as seen
  // is the largest that fits entirely, centred on the screen. CSS alone
  // cannot do this: rotation is a visual transform that layout ignores, so a
  // turned picture was sized, and centred, as if it were not turned.
  const [naturalSize, setNaturalSize] = useState<{id:ID; width:number; height:number}|null>(null);
  const [screenBox, setScreenBox] = useState<{width:number; height:number}|null>(null);
  const fullscreenActive = isFullscreen || nativeFullscreen;
  useEffect(() => {
    const element = mediaRef.current;
    if (!fullscreenActive || !element) { setScreenBox(null); return; }
    const measure = () => setScreenBox({width:element.clientWidth, height:element.clientHeight});
    measure();
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(element);
    return () => { window.removeEventListener("resize", measure); observer?.disconnect(); };
  }, [fullscreenActive]);
  const fittedImage = fullscreenActive && screenBox && naturalSize && naturalSize.id === item.id
    ? fitTurned(naturalSize.width, naturalSize.height, imageRotation, screenBox.width, screenBox.height)
    : null;
  // Long press acts as the system back button. In the Android native app the
  // in-app fullscreen hides the system bars (setImmersive), so there is no
  // on-screen back/gesture target once the media is pinned edge-to-edge; a
  // long tap on the media always works as an escape hatch (leave fullscreen,
  // then a second long tap goes back a page).
  const longPressTimer = useRef<number|null>(null);
  const longPressStart = useRef<{x:number; y:number}|null>(null);
  const longPressTriggered = useRef(false);
  function cancelLongPress() {
    if (longPressTimer.current != null) {
      window.clearTimeout(longPressTimer.current);
      longPressTimer.current = null;
    }
    longPressStart.current = null;
  }
  function handleLongPress() {
    longPressTriggered.current = true;
    cancelLongPress();
    if (nativeFullscreenRef.current) {
      // Same exit path as toggleFullscreen-off: pop the fullscreen history
      // entry so the SPA restores the bars and unlocks orientation.
      setNativeFullscreen(false);
      try { window.MLSafeInsets?.setImmersive?.(false); } catch { /* bridge may be gone */ }
      unlockOrientation();
      try { history.back(); } catch { /* history may be unavailable */ }
      return;
    }
    if (document.fullscreenElement) {
      // Browser (DOM) fullscreen: long press exits it — same escape a
      // hidden browser chrome would otherwise need.
      try { void document.exitFullscreen?.(); } catch { /* ignore */ }
      return;
    }
    // In the Android native app a long press doubles as the system back
    // button outside fullscreen too. Browsers keep their native long-press
    // menu instead of being hijacked into navigating back.
    if (window.MLSafeInsets?.setImmersive) navigate(-1);
  }
  function onViewerContextMenu(event:React.MouseEvent) {
    // The Android WebView's long-press context menu would fight the back
    // gesture — suppress it in the native app (browser right-clicks keep the
    // normal image/video menu).
    if (window.MLSafeInsets?.setImmersive) event.preventDefault();
  }
  // Fullscreen chrome is immersive: a short tap on the media reveals the
  // overlay controls (time bar, zoom/rotate, arrows, favorite/download) and
  // another tap hides them again. Outside fullscreen the controls are always
  // visible regardless of this flag.
  const [controlsShown, setControlsShown] = useState(false);
  const controlsShownRef = useRef(controlsShown);
  controlsShownRef.current = controlsShown;
  const controlsHideTimer = useRef<number|null>(null);
  function hideControls() {
    setControlsShown(false);
    if (controlsHideTimer.current != null) {
      window.clearTimeout(controlsHideTimer.current);
      controlsHideTimer.current = null;
    }
  }
  function showControls() {
    if (!nativeFullscreenRef.current && !document.fullscreenElement) return;
    setControlsShown(true);
    if (controlsHideTimer.current != null) window.clearTimeout(controlsHideTimer.current);
    controlsHideTimer.current = window.setTimeout(() => {
      if (nativeFullscreenRef.current || document.fullscreenElement) setControlsShown(false);
    }, 4000);
  }
  function toggleControls() {
    if (controlsShownRef.current) hideControls();
    else showControls();
  }
  useEffect(() => () => {
    if (controlsHideTimer.current != null) window.clearTimeout(controlsHideTimer.current);
    if (longPressTimer.current != null) window.clearTimeout(longPressTimer.current);
    if (nativeFullscreenRef.current) window.MLSafeInsets?.setImmersive?.(false);
  }, []);
  useEffect(() => {
    if (!nativeFullscreen) return;
    // System back popped the fullscreen history entry: leave fullscreen.
    function onPopState() {
      setNativeFullscreen(false);
      window.MLSafeInsets?.setImmersive?.(false);
      unlockOrientation();
      hideControls();
    }
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [nativeFullscreen]);
  useEffect(() => {
    function syncFullscreen() {
      const active = Boolean(document.fullscreenElement);
      setIsFullscreen(active);
      if (active) {
        showControls();
      } else {
        unlockOrientation();
        hideControls();
      }
    }
    document.addEventListener("fullscreenchange", syncFullscreen);
    return () => document.removeEventListener("fullscreenchange", syncFullscreen);
  }, []);
  async function toggleFullscreen() {
    const el = mediaRef.current;
    if (!el) return;
    // In the native app, MainActivity's MLSafeInsets bridge is always injected
    // before the SPA boots; browsers never have it. Presence of setImmersive is
    // the feature check (the WebView cannot do DOM fullscreen).
    if (window.MLSafeInsets?.setImmersive) {
      const next = !nativeFullscreen;
      setNativeFullscreen(next);
      try { window.MLSafeInsets?.setImmersive?.(next); } catch {
        // Bridge interface may not be injected yet — the class still applies.
      }
      if (next) {
        lockOrientation(item);
        // A history entry makes the system back button leave fullscreen first
        // (popstate below) instead of exiting the app or navigating away.
        try { history.pushState({mlFullscreen:true}, ""); } catch { /* history may be unavailable */ }
        showControls();
      } else {
        unlockOrientation();
        hideControls();
        try { history.back(); } catch { /* ignore */ }
      }
      return;
    }
    try {
      if (document.fullscreenElement) await document.exitFullscreen?.();
      else {
        await el.requestFullscreen?.();
        lockOrientation(item);
      }
    } catch {
      // Fullscreen can be denied (permissions/iframe) — ignore.
    }
  }
  const swipeStart = useRef<{x:number; y:number}|null>(null);
  const imageZoomRef = useRef(imageZoom);
  imageZoomRef.current = imageZoom;
  const pinchStart = useRef<{distance:number; zoom:number}|null>(null);
  useEffect(() => {
    function onFullscreenKey(event:KeyboardEvent) {
      if (isEditableTarget(event.target)) return;
      if (event.key === "f" || event.key === "F") {
        event.preventDefault();
        void toggleFullscreen();
      }
    }
    window.addEventListener("keydown", onFullscreenKey);
    return () => window.removeEventListener("keydown", onFullscreenKey);
  }, [item.id]);
  useEffect(() => {
    if (item.kind !== "image" && item.kind !== "video") return;
    function onZoomKey(event:KeyboardEvent) {
      if (isEditableTarget(event.target)) return;
      if (!(event.ctrlKey || event.metaKey)) return;
      if (event.key === "ArrowUp" || event.key === "=" || event.key === "+") { event.preventDefault(); adjustImageZoom(0.25); }
      else if (event.key === "ArrowDown" || event.key === "-" || event.key === "_") { event.preventDefault(); adjustImageZoom(-0.25); }
    }
    window.addEventListener("keydown", onZoomKey);
    return () => window.removeEventListener("keydown", onZoomKey);
  }, [item.id]);
  useEffect(() => {
    if (item.kind !== "image" && item.kind !== "video") return;
    function onRotateKey(event:KeyboardEvent) {
      if (isEditableTarget(event.target)) return;
      if (event.key === "l" || event.key === "L") { event.preventDefault(); rotateImage(false); }
      else if (event.key === "r" || event.key === "R") { event.preventDefault(); rotateImage(true); }
      else if (event.key === "h" || event.key === "H") { event.preventDefault(); mirrorImage(true); }
      else if (event.key === "v" || event.key === "V") { event.preventDefault(); mirrorImage(false); }
    }
    window.addEventListener("keydown", onRotateKey);
    return () => window.removeEventListener("keydown", onRotateKey);
  }, [item.id, imageRotation]); // eslint-disable-line react-hooks/exhaustive-deps
  function onTouchStart(event:React.TouchEvent<HTMLDivElement>) {
    const target = event.target;
    const onControl = target instanceof HTMLElement && (isEditableTarget(target) || Boolean(target.closest("button, a, .video-controls")));
    const touch = event.touches[0];
    if (longPressTimer.current != null) window.clearTimeout(longPressTimer.current);
    longPressStart.current = touch && !onControl ? {x:touch.clientX, y:touch.clientY} : null;
    longPressTriggered.current = false;
    // A hold is how a zoomed image/video is panned, so only the unzoomed media
    // (and documents) treat a long tap as back.
    const pressable = touch != null && !onControl && !((item.kind === "image" || item.kind === "video") && imageZoom > 1);
    if (pressable) {
      longPressTimer.current = window.setTimeout(handleLongPress, LONG_PRESS_MS);
    }
    if (item.kind !== "image" && item.kind !== "video") return;
    if (event.touches.length >= 2) { setDrag(null); cancelLongPress(); return; }
    if (imageZoom > 1) { swipeStart.current = null; return; }
    if (onControl) {
      swipeStart.current = null;
      return;
    }
    swipeStart.current = touch ? {x:touch.clientX, y:touch.clientY} : null;
  }
  function onTouchMove(event:React.TouchEvent<HTMLDivElement>) {
    if (longPressStart.current != null && !longPressTriggered.current) {
      const touch = event.touches[0];
      if (touch && (Math.abs(touch.clientX - longPressStart.current.x) > LONG_PRESS_SLOP || Math.abs(touch.clientY - longPressStart.current.y) > LONG_PRESS_SLOP)) {
        cancelLongPress();
      }
    }
    if (event.touches.length >= 2) cancelLongPress();
    if (item.kind !== "image" && item.kind !== "video") return;
    if (event.touches.length < 2) {
      // A pinch is only active while two fingers stay down; once one lifts,
      // either pan the zoomed media or resume normal single-finger behavior.
      if (pinchStart.current != null) {
        pinchStart.current = null;
        swipeStart.current = null;
      }
      return;
    }
    // Two fingers anywhere mean pinch-zoom, never prev/next.
    swipeStart.current = null;
    setDrag(null);
    const start = pinchStart.current;
    const [a, b] = Array.from(event.touches);
    const dx = a.clientX - b.clientX;
    const dy = a.clientY - b.clientY;
    const distance = Math.hypot(dx, dy) || 1;
    if (start == null) {
      pinchStart.current = {distance, zoom: imageZoomRef.current};
      return;
    }
    event.preventDefault();
    const next = clampZoom(start.zoom * (distance / start.distance));
    // Keep the point between the two fingers anchored while the pinch scales.
    anchoredZoom(Math.round(next * 100) / 100, {x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2});
  }
  function onTouchEnd(event:React.TouchEvent<HTMLDivElement>) {
    if (longPressTriggered.current) {
      // A touch that already fired the back gesture must not also act as a
      // plain tap (play/pause, swipe) once the finger lifts.
      event.preventDefault();
      longPressStart.current = null;
      return;
    }
    cancelLongPress();
    if (pinchStart.current != null) {
      pinchStart.current = null;
      swipeStart.current = null;
      // If more than one finger is still down the move handler manages the state.
      return;
    }
    const start = swipeStart.current;
    swipeStart.current = null;
    if (!start) return;
    const touch = event.changedTouches[0];
    if (!touch) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_THRESHOLD) return;
    if (Math.abs(dx) > Math.abs(dy)) {
      if (dx < 0) { if (next) onGo(next); } else { if (previous) onGo(previous); }
    } else {
      if (dy < 0) { if (next) onGo(next); } else { if (previous) onGo(previous); }
    }
  }
  return <div className={`viewer-stage ${infoOpen ? "info-open" : ""}`} aria-label={item.name}>
    <div className={`viewer-media${nativeFullscreen ? " ml-fullscreen" : ""}${(nativeFullscreen || isFullscreen) && !controlsShown ? " ml-controls-hidden" : ""}`} ref={mediaRef} onWheel={onImageWheel} onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd} onContextMenu={onViewerContextMenu} onClick={event => {
        if (longPressTriggered.current) { event.preventDefault(); event.stopPropagation(); longPressTriggered.current = false; return; }
        // A short tap anywhere on the bare media toggles the fullscreen
        // chrome; taps on an actual control (buttons, time bar, zoom/rotate)
        // keep doing their own thing instead of hiding the overlay.
        const target = event.target;
        const onControl = target instanceof HTMLElement && (isEditableTarget(target) || Boolean(target.closest("button, a, .video-controls, .zoom-controls, .video-badge-wrap")));
        if (onControl) return;
        toggleControls();
      }}>
      <FavoriteButton key={`favorite-${item.id}`} item={item} viewId={favoriteViewId}/>
      <ShareButton key={`share-${item.id}`} item={item}/>
      {(item.kind === "image" || item.kind === "video") && <button type="button" className="viewer-fullscreen" aria-label={isFullscreen || nativeFullscreen ? "Exit full screen" : "Full screen"} onClick={() => void toggleFullscreen()}>{isFullscreen || nativeFullscreen ? "⤡" : "⛶"}</button>}
      <button type="button" className="viewer-arrow viewer-arrow-left" aria-label="Previous media" disabled={!previous} onClick={() => onGo(previous)}>{"<"}</button>
      {item.kind === "video" ? <VideoPlayer key={`video-${item.id}`} item={item} supported={supported} isFullscreen={isFullscreen || nativeFullscreen} onToggleFullscreen={toggleFullscreen} imageZoom={imageZoom} imageRotation={imageRotation} imageFlip={imageFlip} imagePan={imagePan} drag={drag} adjust={adjust} ready={adjustReady} onPointerDown={startImagePan} onPointerMove={moveImagePan} onPointerUp={stopImagePan} onPointerCancel={stopImagePan}/> :
        item.kind === "image" ?
        <img key={`image-${item.id}`} className={`${imageZoom > 1 ? "zoomed-image" : ""} ${drag ? "panning-image" : ""}${fullSrc?.id === item.id ? "" : " placeholder-image"}`}
          onLoad={event => { const image = event.currentTarget; if (image.naturalWidth > 0 && image.naturalHeight > 0) setNaturalSize({id:item.id, width:image.naturalWidth, height:image.naturalHeight}); }}
          style={{...(fittedImage && screenBox ? {position:"absolute", left:(screenBox.width - fittedImage.width) / 2, top:(screenBox.height - fittedImage.height) / 2, margin:0, width:fittedImage.width, height:fittedImage.height, maxWidth:"none", maxHeight:"none", aspectRatio:"auto"} : {}), opacity:adjustReady ? 1 : 0, transform:`translate(${imagePan.x}px, ${imagePan.y}px) rotate(${imageRotation}deg) scale(${imageZoom})${mirrorTransform(imageFlip)}`, filter:applyAdjust(adjust)}} src={imageSrc} alt={item.name}
          onPointerDown={startImagePan} onPointerMove={moveImagePan} onPointerUp={stopImagePan} onPointerCancel={stopImagePan}/> :
        <>
          {docNative
            ? <div className="map-notice" role="status">Opening document in the system viewer…</div>
            : <>
              <iframe key={`document-${item.id}`} className="viewer-document" hidden={!docUrl && !docError} title={item.name} src={docUrl}/>
              {!docUrl && !docError && <div className="map-notice" role="status">Opening document…</div>}
            </>}
          {docError && <div className="map-notice" role="alert">{`Cannot open document: ${docError}`}</div>}
        </>}
      <button type="button" className="viewer-arrow viewer-arrow-right" aria-label="Next media" disabled={!next} onClick={() => onGo(next)}>{">"}</button>
      {(item.kind === "image" || item.kind === "video") && <div className="zoom-controls" aria-label="Zoom controls">
        <button type="button" aria-label="Zoom in" disabled={imageZoom >= 10} onClick={() => adjustImageZoom(0.25)}>+</button>
        <button type="button" aria-label="Reset zoom" disabled={imageZoom === 1} onClick={() => setImageZoom(1)}>{Math.round(imageZoom * 100)}%</button>
        <button type="button" aria-label="Zoom out" disabled={imageZoom <= 0.5} onClick={() => adjustImageZoom(-0.25)}>−</button>
        <div className="zoom-controls-separator" aria-hidden="true"/>
        <button type="button" aria-label="Rotate media" title="Rotate right (Ctrl rotates left)" onClick={event => rotateImage(true, event)}>↻</button>
        <button type="button" aria-label="Mirror horizontally" title="Mirror left–right (H)" aria-pressed={imageRotation % 180 === 90 ? imageFlip.v : imageFlip.h} onClick={() => mirrorImage(true)}>⇆</button>
        <button type="button" aria-label="Mirror vertically" title="Mirror top–bottom (V)" aria-pressed={imageRotation % 180 === 90 ? imageFlip.h : imageFlip.v} onClick={() => mirrorImage(false)}>⇅</button>
      </div>}
      <svg width="0" height="0" style={{position:"absolute", width:0, height:0}} aria-hidden="true" focusable="false">
        <filter id="ml-tone" colorInterpolationFilters="sRGB">
          <feComponentTransfer>
            <feFuncR type="linear" slope="1" intercept={brightnessOffset(adjust.brightness)}/>
            <feFuncG type="linear" slope="1" intercept={brightnessOffset(adjust.brightness)}/>
            <feFuncB type="linear" slope="1" intercept={brightnessOffset(adjust.brightness)}/>
          </feComponentTransfer>
          <feComponentTransfer>
            <feFuncR type="gamma" amplitude="1" exponent={Math.max(0.3, 100 / Math.max(20, adjust.gamma))} offset="0"/>
            <feFuncG type="gamma" amplitude="1" exponent={Math.max(0.3, 100 / Math.max(20, adjust.gamma))} offset="0"/>
            <feFuncB type="gamma" amplitude="1" exponent={Math.max(0.3, 100 / Math.max(20, adjust.gamma))} offset="0"/>
          </feComponentTransfer>
        </filter>
      </svg>
    </div>
    <button type="button" className="info-handle" aria-label={infoOpen ? "Hide info panel" : "Show info panel"} onClick={onToggleInfo}>{infoOpen ? ">>" : "<<"}</button>
    <aside className={`info-drawer ${infoOpen ? "open" : ""}`} aria-hidden={!infoOpen}>
      {infoOpen && <MediaInfo key={`info-${item.id}`} item={item} mapContext={mapContext} onUpdated={onUpdated} activeTab={infoTab} onTabChange={setInfoTab} adjust={adjust} onAdjustChange={patch => setAdjust(prev => ({...prev, ...patch}))} adjustSaved={savedNotice} adjustDirty={adjustDirty} onSaveAdjust={saveAdjust} onResetAdjust={resetAdjust}/>}
    </aside>
  </div>;
}

// Image/video zoom in play mode: 50% … 3000%.
export const MAX_IMAGE_ZOOM = 30;
function clampZoom(value:number) {
  return Math.min(MAX_IMAGE_ZOOM, Math.max(0.5, value));
}

// The media's own mirroring, applied before rotation and zoom (rightmost).
export function mirrorTransform(flip?:{h:boolean; v:boolean}) {
  return flip && (flip.h || flip.v) ? ` scale(${flip.h ? -1 : 1}, ${flip.v ? -1 : 1})` : "";
}

const defaultAdjust = {brightness:100, hue:0, saturation:100, gamma:100, contrast:100} as const;

function adjustFromSaved(saved:MediaAdjust) {
  return {
    brightness: Number.isFinite(saved.brightness) ? Math.round(Math.min(300, Math.max(20, saved.brightness * 100))) : defaultAdjust.brightness,
    hue: Number.isFinite(saved.hue) ? Math.round(Math.min(360, Math.max(-360, saved.hue))) : defaultAdjust.hue,
    saturation: Number.isFinite(saved.saturation) ? Math.round(Math.min(400, Math.max(0, saved.saturation * 100))) : defaultAdjust.saturation,
    gamma: Number.isFinite(saved.gamma) ? Math.round(Math.min(300, Math.max(20, saved.gamma * 100))) : defaultAdjust.gamma,
    contrast: Number.isFinite(saved.contrast) ? Math.round(Math.min(300, Math.max(20, saved.contrast * 100))) : defaultAdjust.contrast,
  };
}

// Saved per-media adjustments, shared by every viewer instance: filled by the
// viewer's own fetch, by neighbour prefetch and by saves. Bounded so a long
// paging session does not grow it forever.
const ADJUST_CACHE_LIMIT = 500;
const adjustCache = new Map<ID, MediaAdjust>();
const adjustRequests = new Map<ID, Promise<MediaAdjust>>();

function rememberAdjust(id:ID, saved:MediaAdjust) {
  adjustCache.delete(id);
  adjustCache.set(id, saved);
  while (adjustCache.size > ADJUST_CACHE_LIMIT) adjustCache.delete(adjustCache.keys().next().value!);
}

function loadAdjust(id:ID) {
  let request = adjustRequests.get(id);
  if (!request) {
    request = api.getAdjust(id).then(saved => { rememberAdjust(id, saved); return saved; }).finally(() => adjustRequests.delete(id));
    adjustRequests.set(id, request);
  }
  return request;
}

function prefetchAdjust(id:ID) {
  if (!adjustCache.has(id)) loadAdjust(id).catch(() => void 0);
}

// Full-size viewer images are fetched as blobs rather than set as a plain
// <img src>/Image() so a download can really be aborted the moment its item
// leaves the paging window. An abandoned <img> load keeps its connection busy
// to the end, and fast paging then queues the current item (and its /adjust)
// behind several stale multi-MB downloads. Without fetch/blob support the
// plain content URL is used as before.
// Upper bound of kept full images; usePlayPrefetch sizes it to the user's
// play cache window (unlimited windows keep everything).
let fullImageLimit = 8;
interface FullImage { controller:AbortController|null; promise:Promise<string>; url:string|null }
const fullImages = new Map<ID, FullImage>();

function dropFullImage(id:ID) {
  const entry = fullImages.get(id);
  if (!entry) return;
  fullImages.delete(id);
  entry.controller?.abort();
  if (entry.url?.startsWith("blob:")) URL.revokeObjectURL(entry.url);
}

function loadedFullImage(id:ID) {
  return fullImages.get(id)?.url ?? null;
}

function loadFullImage(id:ID):Promise<string> {
  const existing = fullImages.get(id);
  if (existing) {
    fullImages.delete(id);
    fullImages.set(id, existing);
    return existing.promise;
  }
  const direct = api.contentUrl(id);
  if (typeof fetch !== "function" || typeof AbortController === "undefined" || typeof URL.createObjectURL !== "function") {
    return Promise.resolve(direct);
  }
  const controller = new AbortController();
  const entry:FullImage = {controller, url:null, promise:Promise.resolve(direct)};
  entry.promise = fetch(direct, {credentials:"same-origin", signal:controller.signal})
    .then(response => {
      if (!response.ok) throw new Error(`${response.status}`);
      return response.blob();
    })
    .then(blob => {
      entry.controller = null;
      if (fullImages.get(id) !== entry) return direct;
      entry.url = URL.createObjectURL(blob);
      return entry.url;
    }, cause => {
      entry.controller = null;
      if (controller.signal.aborted) throw cause;
      // Let the <img> hit the URL itself (and surface its own error state).
      if (fullImages.get(id) === entry) fullImages.delete(id);
      return direct;
    });
  fullImages.set(id, entry);
  while (fullImages.size > fullImageLimit) dropFullImage(fullImages.keys().next().value!);
  return entry.promise;
}

// Aborts (or frees) every full image outside the given window. Images in
// `loadedKeep` survive too, but only once fully loaded: a download still in
// flight outside the window is aborted either way.
function retainFullImages(keep:Set<ID>, loadedKeep:Set<ID> = new Set()) {
  for (const [id, entry] of Array.from(fullImages.entries())) {
    if (keep.has(id) || (loadedKeep.has(id) && entry.url != null)) continue;
    dropFullImage(id);
  }
}

// Pauses prefetching: every download still in flight except the given one is
// aborted (already loaded images stay), so the item on screen gets the whole
// bandwidth. The window effect restarts them once that item is in.
function pauseFullImages(except:ID) {
  for (const [id, entry] of Array.from(fullImages.entries())) if (id !== except && entry.controller) dropFullImage(id);
}

// Play-mode cache: how many items ahead of / behind the current one stay
// downloaded (user setting; PLAY_CACHE_UNLIMITED keeps the whole list).
export const PLAY_CACHE_UNLIMITED = -1;
export const DEFAULT_PLAY_CACHE = {forward:3, backward:1, keep:0};
export const PlayCacheCtx = createContext(DEFAULT_PLAY_CACHE);
const MEDIA_NEIGHBORS_MAX = 50;
// Neighbour downloads run a few at a time, nearest first, so even an
// unlimited window never floods the connection ahead of the next item.
const PREFETCH_CONCURRENCY = 3;

export function normalizePlayCache(value:number|undefined, fallback:number) {
  if (typeof value !== "number" || !Number.isInteger(value)) return fallback;
  return value < 0 ? PLAY_CACHE_UNLIMITED : value;
}

// Prefetches the play cache window around list[index]: images download their
// full bytes (abortable, see loadFullImage), videos warm their cover frame
// only (the play URL would download or even transcode every clip). Items
// leaving the window are aborted; once the current item settles, other
// in-flight downloads pause so it loads alone, then the window fills nearest
// first, alternating ahead and behind.
function usePlayPrefetch(list:Media[], index:number, item:Media|null) {
  const {forward, backward, keep} = useContext(PlayCacheCtx);
  const coversRef = useRef<Map<number, HTMLImageElement>>(new Map());
  const itemId = item?.id ?? null;
  const itemKind = item?.kind ?? null;
  useEffect(() => {
    const unlimited = forward < 0 || backward < 0 || keep < 0;
    fullImageLimit = unlimited ? Infinity : Math.max(forward + backward + 1, 2 * keep + 1);
    const ordered:Media[] = [];
    if (index >= 0) {
      const ahead = forward < 0 ? list.length : forward;
      const behind = backward < 0 ? list.length : backward;
      for (let distance = 1; distance <= Math.max(ahead, behind); distance++) {
        if (distance <= ahead && index + distance < list.length) ordered.push(list[index + distance]);
        if (distance <= behind && index - distance >= 0) ordered.push(list[index - distance]);
        if (index + distance >= list.length && index - distance < 0) break;
      }
    }
    const images = ordered.filter(media => media.kind === "image").map(media => media.id);
    const covers = new Set(ordered.filter(media => media.kind === "video").map(media => media.id));
    // Already loaded items within the keep distance stay in memory; anything
    // else that left the window is released or aborted: the current item and
    // the window are all that may hold a connection.
    const kept = new Set<ID>();
    if (index >= 0 && keep !== 0) {
      const reach = keep < 0 ? list.length : keep;
      for (let i = Math.max(0, index - reach); i <= Math.min(list.length - 1, index + reach); i++) kept.add(list[i].id);
    }
    retainFullImages(new Set(itemId != null && itemKind === "image" ? [itemId, ...images] : images), kept);
    const jobs = coversRef.current;
    for (const [id, image] of Array.from(jobs.entries())) {
      if (!covers.has(id)) {
        image.src = "";
        jobs.delete(id);
      }
    }
    let alive = true;
    const settle = window.setTimeout(() => {
      const isImage = itemId != null && itemKind === "image";
      if (isImage && !loadedFullImage(itemId)) pauseFullImages(itemId);
      const current = isImage ? loadFullImage(itemId) : Promise.resolve("");
      void current.catch(() => "").then(() => {
        const queue = ordered.slice();
        let running = 0;
        const pump = () => {
          while (alive && running < PREFETCH_CONCURRENCY && queue.length > 0) {
            const media = queue.shift()!;
            let job:Promise<unknown>|null = null;
            if (media.kind === "image" && !loadedFullImage(media.id)) {
              job = loadFullImage(media.id);
            } else if (media.kind === "video" && !jobs.has(media.id)) {
              const image = new Image();
              image.decoding = "async";
              job = new Promise(done => { image.onload = image.onerror = done; });
              image.src = api.thumbnailUrl(media.id, 0);
              jobs.set(media.id, image);
            }
            // Saved adjustments follow the window, so a paged-to item is
            // never held back (hidden) waiting for its /adjust round trip.
            if (media.kind !== "document") prefetchAdjust(media.id);
            if (!job) continue;
            running++;
            void job.catch(() => void 0).finally(() => { running--; pump(); });
          }
        };
        if (alive) pump();
      });
    }, VIEWER_SETTLE_MS);
    return () => { alive = false; window.clearTimeout(settle); };
  }, [list, index, itemId, itemKind, forward, backward, keep]);
  useEffect(() => () => {
    // Leaving play mode aborts everything still downloading.
    for (const image of coversRef.current.values()) image.src = "";
    coversRef.current.clear();
    retainFullImages(new Set());
  }, []);
}

// An item counts as the one being looked at only after it stayed on screen
// this long; while paging through faster than that only thumbnails load.
const VIEWER_SETTLE_MS = 200;

export function clearAdjustCacheForTests() {
  adjustCache.clear();
  adjustRequests.clear();
}
// Brightness is intentionally NOT the CSS brightness() multiplier (that scales
// highlights and clips them to white while leaving shadows untouched). Like
// VLC's adjust filter it is an additive luma offset, applied in the SVG filter
// chain together with gamma; contrast/saturation/hue stay CSS functions.
function brightnessOffset(brightness:number) {
  return (brightness - 100) / 200;
}
function applyAdjust(adjust: {brightness:number; hue:number; saturation:number; gamma:number; contrast:number}) {
  let filter = `contrast(${adjust.contrast}%) saturate(${adjust.saturation}%) hue-rotate(${adjust.hue}deg)`;
  if (adjust.gamma !== 100 || adjust.brightness !== 100) filter += ` url(#ml-tone)`;
  return filter;
}

function eventPoint(event:ReactPointerEvent<HTMLElement>) {
  const native = event.nativeEvent;
  return {
    x: Number.isFinite(event.clientX) ? Number(event.clientX) : Number(native.pageX ?? 0),
    y: Number.isFinite(event.clientY) ? Number(event.clientY) : Number(native.pageY ?? 0),
  };
}

const MONTH_NAMES = ["January","February","March","April","May","June","July","August","September","October","November","December"];
const WEEK_HEADERS = ["Mo","Tu","We","Th","Fr","Sa","Su"];

function DateCalendar({anchor, initialDate, onSelect, onClose}:{anchor:HTMLElement; initialDate:Date|null; onSelect:(date:Date)=>void; onClose:()=>void}) {
  const ref = useRef<HTMLDivElement|null>(null);
  const [view, setView] = useState<Date>(initialDate ?? new Date());
  const [position, setPosition] = useState<{top:number; right:number}>(() => computePosition(anchor));
  useEffect(() => {
    const handler = (event:PointerEvent) => { if (ref.current && !ref.current.contains(event.target as Node) && !anchor.contains(event.target as Node)) onClose(); };
    const keyHandler = (event:KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    const reposition = () => setPosition(computePosition(anchor));
    window.addEventListener("resize", reposition);
    document.addEventListener("pointerdown", handler);
    document.addEventListener("keydown", keyHandler);
    return () => {
      window.removeEventListener("resize", reposition);
      document.removeEventListener("pointerdown", handler);
      document.removeEventListener("keydown", keyHandler);
    };
  }, [anchor, onClose]);
  const year = view.getFullYear();
  const month = view.getMonth();
  const firstWeekday = new Date(year, month, 1).getDay();
  const days = new Date(year, month + 1, 0).getDate();
  const offset = (firstWeekday + 6) % 7;
  const cells: Array<{key:string; day:number|null}> = [];
  for (let i = 0; i < offset; i++) cells.push({key:`pad-${i}`, day:null});
  for (let d = 1; d <= days; d++) cells.push({key:`day-${d}`, day:d});
  while (cells.length % 7 !== 0) cells.push({key:`pad-t-${cells.length}`, day:null});
  function prev() { setView(new Date(year, month - 1, 1)); }
  function next() { setView(new Date(year, month + 1, 1)); }
  return <div className="media-date-calendar" ref={ref} role="dialog" aria-label="Pick date" style={{top:position.top, right:position.right}}>
    <div className="media-date-calendar-head">
      <button type="button" className="secondary" aria-label="Previous month" onClick={prev}>‹</button>
      <strong>{MONTH_NAMES[month]} {year}</strong>
      <button type="button" className="secondary" aria-label="Next month" onClick={next}>›</button>
    </div>
    <div className="media-date-calendar-grid">
      {WEEK_HEADERS.map(label => <div className="dow" key={label}>{label}</div>)}
      {cells.map(cell => cell.day == null
        ? <div className="pad" key={cell.key}/>
        : <button type="button" className="day" key={cell.key} onClick={() => onSelect(new Date(year, month, cell.day!))}>{cell.day}</button>)}
    </div>
  </div>;
}

function computePosition(anchor:HTMLElement):{top:number; right:number} {
  const rect = anchor.getBoundingClientRect();
  // Right-align the popup's right edge to the button's right edge so it
  // stays on screen even when the page is scrolled or the button sits near the
  // right edge of the viewport (e.g. inside the info drawer).
  return {
    top: Math.max(8, rect.bottom + 6),
    right: Math.max(8, window.innerWidth - rect.right),
  };
}

// Global dropdown convention: the popup's top-left corners to the trigger's
// bottom-left. Popups that belong to controls designed for the right edge of
// the screen (e.g. the date picker inside the info drawer) keep the right
// alignment of computePosition above. The left edge is nudged in only when the
// popup would otherwise leave the viewport.
function dropdownBelow(anchor:HTMLElement, popupWidth:number):{top:number; left:number} {
  const rect = anchor.getBoundingClientRect();
  return {
    top: rect.bottom + 6,
    left: Math.max(8, Math.min(rect.left, window.innerWidth - Math.max(160, popupWidth) - 8)),
  };
}

function MediaInfo({item, mapContext, onUpdated, activeTab, onTabChange, adjust, onAdjustChange, adjustSaved, adjustDirty = false, onSaveAdjust, onResetAdjust}:{item:Media; mapContext?:string; onUpdated?:(updated:Media)=>void; activeTab:"details"|"metadata"|"notes"; onTabChange:(tab:"details"|"metadata"|"notes")=>void; adjust?:{brightness:number; hue:number; saturation:number; gamma:number; contrast:number}; onAdjustChange?:(patch:Partial<{brightness:number; hue:number; saturation:number; gamma:number; contrast:number}>)=>void; adjustSaved?:boolean; adjustDirty?:boolean; onSaveAdjust?:()=>void; onResetAdjust?:()=>void}) {
  const dateFormat = useUserDateFormat();
  const [name, setName] = useState(item.name);
  const [gpsValue, setGPSValue] = useState(item.gps ?? "");
  const [takenAt, setTakenAt] = useState(() => formatDateTime(item.takenAt, dateFormat));
  const [notes, setNotes] = useState(item.notes ?? "");
  const [current, setCurrent] = useState(item);
  const [saving, setSaving] = useState(false);
  const [_saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const pickerAnchorRef = useRef<HTMLButtonElement|null>(null);
  useEffect(() => {
    setName(item.name); setGPSValue(item.gps ?? ""); setTakenAt(formatDateTime(item.takenAt, dateFormat)); setCurrent(item); setNotes(item.notes ?? ""); setSaved(false); setError(""); setCalendarOpen(false);
  }, [item, dateFormat]);
  const trimmedName = name.trim();
  const trimmedGPS = gpsValue.trim();
  const dirty = trimmedName !== current.name || trimmedGPS !== (current.gps ?? "") || takenAt.trim() !== formatDateTime(current.takenAt, dateFormat) || notes.trim() !== (current.notes ?? "").trim();
  async function save() {
    if (adjustDirty) onSaveAdjust?.();
    if (!dirty) return;
    const trimmedName = name.trim();
    const trimmedGPS = gpsValue.trim();
    if (!trimmedName) {
      setError("name is required");
      return;
    }
    let dateValue = "";
    if (takenAt.trim() !== "") {
      const parsed = parseDateTimeText(takenAt, dateFormat);
      if (!parsed) {
        setError("Date must be in the configured format, for example: " + formatDateTime(new Date().toISOString(), dateFormat));
        return;
      }
      dateValue = dateToUTCString(parsed);
    }
    setSaving(true); setSaved(false); setError("");
    try {
      const updated = await api.updateMediaDetails(item.id, {name:trimmedName, gps:trimmedGPS, takenAt:dateValue, notes:notes.trim()});
      setCurrent(updated); setName(updated.name); setGPSValue(updated.gps ?? ""); setTakenAt(formatDateTime(updated.takenAt, dateFormat)); setNotes(updated.notes ?? "");
      setSaved(true);
      // Propagate the saved row into the parent list so previous/next items
      // and future navigation show the new values instead of the stale row.
      onUpdated?.(updated);
    } catch (cause) {
      const message = (cause as Error).message;
      setError(message === "media not found"
        ? "Media not found — the item may have been removed or rescanned since this view was opened. Close this item and reopen it."
        : message);
    } finally {
      setSaving(false);
    }
  }
  async function copyDate() {
    const text = formatDateTime(current.takenAt, dateFormat);
    if (!text || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setError("Could not copy the date");
    }
  }
  function pickerInitialDate():Date|null {
    const parsed = takenAt.trim() ? parseDateTimeText(takenAt, dateFormat) : current.takenAt ? new Date(current.takenAt) : null;
    if (!parsed || Number.isNaN(parsed.getTime())) return null;
    return parsed;
  }
  function pickDate(date:Date) {
    // Keep the time-of-day already in the field; the calendar only sets the date.
    const base = new Date(pickerInitialDate() ?? Date.now());
    const merged = new Date(date.getFullYear(), date.getMonth(), date.getDate(), base.getHours(), base.getMinutes(), base.getSeconds());
    setTakenAt(formatDateTime(merged.toISOString(), dateFormat));
    setCalendarOpen(false);
  }
  const gps = current.gps ? parseGPS(current.gps) : null;
  const currentDate = formatDateTime(current.takenAt, dateFormat);
  return <div className="info-panel"><h2>{current.name}</h2>
    <p>{current.kind} · {formatBytes(current.size)}</p>
    <div className="info-tabs" role="tablist" aria-label="Media details">
      <button type="button" role="tab" id="media-tab-details" aria-selected={activeTab === "details"} className={`info-tab${activeTab === "details" ? " active" : ""}`} onClick={() => onTabChange("details")}>Details</button>
      <button type="button" role="tab" id="media-tab-metadata" aria-selected={activeTab === "metadata"} className={`info-tab${activeTab === "metadata" ? " active" : ""}`} onClick={() => onTabChange("metadata")}>Metadata</button>
      <button type="button" role="tab" id="media-tab-notes" aria-selected={activeTab === "notes"} className={`info-tab${activeTab === "notes" ? " active" : ""}`} onClick={() => onTabChange("notes")}>Notes</button>
    </div>
    {activeTab === "details" && <div className="media-edit" role="tabpanel" aria-label="Details" aria-labelledby="media-tab-details">
      <label className="media-edit-row"><span>Name</span><input value={name} onChange={event => setName(event.target.value)} required/></label>
      <label className="media-edit-row"><span>Date</span><span className="media-date-editor joined-field"><input value={takenAt} onChange={event => setTakenAt(event.target.value)} placeholder={formatDateTime(new Date().toISOString(), dateFormat)}/>{currentDate && <button type="button" className="joined-action" aria-label="Copy date" data-hint="Copy date" onClick={() => void copyDate()}>{copied ? "✓" : "⧉"}</button>}<button ref={pickerAnchorRef} type="button" className="joined-action" aria-label="Pick date and time" data-hint="Pick date and time" aria-expanded={calendarOpen} onClick={() => setCalendarOpen(value => !value)}><span className="calendar-glyph" aria-hidden="true">📅</span></button>{calendarOpen && pickerAnchorRef.current && createPortal(<DateCalendar anchor={pickerAnchorRef.current} initialDate={pickerInitialDate()} onSelect={pickDate} onClose={() => setCalendarOpen(false)}/>, document.body)}</span></label>
      <div className="media-edit-row"><span><label htmlFor={`media-gps-${current.id}`}>GPS</label></span><span className="joined-field"><input id={`media-gps-${current.id}`} value={gpsValue} onChange={event => setGPSValue(event.target.value)} placeholder="50.45,30.52"/>{gps && <Link to={`/map?item=${current.id}${mapContext ? `&${mapContext}` : ""}`} className="joined-action" aria-label="Open on map" data-hint="Open on map">📍</Link>}</span></div>
      {(item.kind === "image" || item.kind === "video") && adjust && onAdjustChange && <div className="media-adjust" role="group" aria-label="Media adjustments">
        <span className="media-adjust-title">Media adjustments</span>
        {([
          ["Media brightness", "brightness", adjust.brightness, 20, 300, 5] as const,
          ["Media contrast", "contrast", adjust.contrast, 20, 300, 5] as const,
          ["Media hue", "hue", adjust.hue, -360, 360, 5] as const,
          ["Media saturation", "saturation", adjust.saturation, 0, 400, 5] as const,
          ["Media gamma", "gamma", adjust.gamma, 20, 300, 5] as const,
        ]).map(([label, key, value, min, max, step]) => (
          <label key={key} className="media-adjust-row">
            <span>{label}</span>
            <input type="range" min={min} max={max} step={step} value={value} aria-label={label}
              onChange={event => onAdjustChange({[key]: Number(event.currentTarget.value)} as Partial<{brightness:number; hue:number; saturation:number; gamma:number; contrast:number}>)}/>
          </label>
        ))}
        <div className="media-adjust-actions">
          <button type="button" onClick={onResetAdjust}>Reset adjustments</button>
        </div>
        {adjustSaved && <span className="media-adjust-saved" role="status">Adjustments saved</span>}
      </div>}
      <ErrorPopup message={error} onClose={() => setError("")}/>
    </div>}
    {activeTab === "metadata" && <div role="tabpanel" aria-label="Metadata" aria-labelledby="media-tab-metadata"><MetadataSummary metadata={current.metadata}/></div>}
    {activeTab === "notes" && <div className="media-notes-panel" role="tabpanel" aria-label="Notes" aria-labelledby="media-tab-notes">
      <div className="media-notes-row"><NotesEditor key={item.id} value={notes} onChange={setNotes} placeholder="Add notes about this media"/></div>
    </div>}
    <div className="action-row media-action-row">
      <button type="button" disabled={saving || !(dirty || adjustDirty)} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</button>
    </div>
  </div>;
}

// The metadata key search survives paging to the previous/next item, so the
// same field (e.g. "Model") stays in view while stepping through photos.
let lastMetadataQuery = "";

// fuzzyKeyScore ranks a metadata key for a typed query (lower is better):
// exact, then prefix, then substring (earlier and shorter first), then the
// query's letters in order with gaps; null when the key does not match.
export function fuzzyKeyScore(key:string, query:string):number|null {
  const k = key.toLowerCase();
  const q = query.toLowerCase().trim();
  if (!q) return null;
  if (k === q) return 0;
  if (k.startsWith(q)) return 1 + k.length / 1000;
  const at = k.indexOf(q);
  if (at >= 0) return 2 + at / 100 + k.length / 1000;
  let position = 0;
  let gaps = 0;
  for (const char of q) {
    const found = k.indexOf(char, position);
    if (found < 0) return null;
    gaps += found - position;
    position = found + 1;
  }
  return 10 + gaps + k.length / 1000;
}

const METADATA_KEY_LINE = /^\s*"((?:[^"\\]|\\.)*)":/;

function MetadataSummary({metadata}:{metadata:Record<string, unknown>}) {
  const entries = Object.entries(metadata ?? {})
    .filter(([, value]) => value != null)
    .sort(([left], [right]) => left.localeCompare(right));
  const [active, setActive] = useState<string>(entries[0]?.[0] ?? "");
  // Reset the active subtab to the alphabetically first source when the
  // metadata map changes (e.g. user navigated from a photo to a video).
  useEffect(() => {
    if (entries.length > 0 && !entries.some(([key]) => key === active)) setActive(entries[0][0]);
  }, [entries, active]);
  const sections = useMemo(() => Object.entries(metadata ?? {})
    .filter(([, value]) => value != null)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => ({key, lines: (JSON.stringify(value, null, 2) ?? "").split("\n")})), [metadata]);
  // Typing a key (fuzzy: "ode" finds Model) jumps to it without filtering;
  // Enter/↓ and Shift+Enter/↑ step through every match across the sections.
  const [query, setQueryState] = useState(lastMetadataQuery);
  const [matchIndex, setMatchIndex] = useState(0);
  function setQuery(value:string) {
    lastMetadataQuery = value;
    setQueryState(value);
    setMatchIndex(0);
  }
  useEffect(() => { setMatchIndex(0); }, [metadata]);
  const matches = useMemo(() => {
    if (!query.trim()) return [];
    const found:{section:string; line:number; score:number; order:number}[] = [];
    sections.forEach((section, order) => section.lines.forEach((line, index) => {
      const key = line.match(METADATA_KEY_LINE)?.[1];
      const score = key == null ? null : fuzzyKeyScore(key, query);
      if (score != null) found.push({section:section.key, line:index, score, order});
    }));
    return found.sort((left, right) => left.score - right.score || left.order - right.order || left.line - right.line);
  }, [sections, query]);
  const current = matches.length > 0 ? matches[((matchIndex % matches.length) + matches.length) % matches.length] : null;
  useEffect(() => {
    if (current && current.section !== active) setActive(current.section);
  }, [current, active]);
  const preRef = useRef<HTMLPreElement|null>(null);
  useLayoutEffect(() => {
    const pre = preRef.current;
    if (!pre || !current || current.section !== active) return;
    const line = pre.querySelector<HTMLElement>(`[data-line="${current.line}"]`);
    if (line) pre.scrollTop = Math.max(0, line.offsetTop - pre.clientHeight / 2);
  }, [current, active]);
  if (entries.length === 0) return <p className="muted">No camera metadata.</p>;
  const activeEntry = entries.find(([key]) => key === active) ?? entries[0];
  const activeSection = sections.find(section => section.key === activeEntry[0]);
  const hitLines = new Set(matches.filter(match => match.section === activeEntry[0]).map(match => match.line));
  function step(delta:number) {
    if (matches.length > 0) setMatchIndex(index => index + delta);
  }
  return <div className="metadata-summary">
    <div className="metadata-head">
      <div className="metadata-search">
        <input type="search" aria-label="Find metadata key" placeholder="Find key…" value={query}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.key === "Enter" || event.key === "ArrowDown") { event.preventDefault(); step(event.key === "Enter" && event.shiftKey ? -1 : 1); }
            else if (event.key === "ArrowUp") { event.preventDefault(); step(-1); }
            else if (event.key === "Escape" && query) { event.preventDefault(); event.stopPropagation(); setQuery(""); }
          }}/>
        {query.trim() && <span className="metadata-search-count" aria-live="polite">{matches.length > 0 ? `${matches.indexOf(current!) + 1}/${matches.length}` : "0/0"}</span>}
        <button type="button" className="metadata-search-step" aria-label="Previous match" disabled={matches.length < 2} onClick={() => step(-1)}>↑</button>
        <button type="button" className="metadata-search-step" aria-label="Next match" disabled={matches.length < 2} onClick={() => step(1)}>↓</button>
      </div>
    </div>
    <div className="metadata-tabs info-tabs" role="tablist" aria-label="Metadata sections">
      {entries.map(([key]) => <button type="button" role="tab" key={key} id={`metadata-tab-${key}`} aria-selected={key === active} className={`info-tab small ${key === active ? "active" : ""}`} onClick={() => setActive(key)}>{key}</button>)}
    </div>
    <section className="metadata-json-section" role="tabpanel" aria-labelledby={`metadata-tab-${activeEntry[0]}`}>
      <pre ref={preRef} translate="no">{(activeSection?.lines ?? []).map((line, index) =>
        <span key={index} data-line={index} className={current && current.section === activeEntry[0] && current.line === index ? "metadata-line current" : hitLines.has(index) ? "metadata-line hit" : "metadata-line"}>{line}{"\n"}</span>)}</pre>
    </section>
  </div>;
}

function videoMetadataDuration(metadata:Record<string, unknown>): number {
  const ffprobe = metadata?.ffprobe as {format?:{duration?:unknown}}|undefined;
  const raw = ffprobe?.format?.duration;
  const value = typeof raw === "string" ? Number(raw) : raw;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

const TRANSCODE_SCHEMAS: Record<UserSettingsPayload["codec"], {videoLabel:string; audioLabel:string; containerLabel:string; supportLabel:string; compressionLabel:string; probe:string[]}> = {
  "h264-aac-mp4":  {videoLabel:"H.264", audioLabel:"AAC", containerLabel:"MP4", supportLabel:"Excellent", compressionLabel:"Good", probe:['video/mp4; codecs="avc1.42E01E,mp4a.40.2"']},
  "h264-opus-mp4": {videoLabel:"H.264", audioLabel:"Opus", containerLabel:"MP4", supportLabel:"Good, but less universal", compressionLabel:"Good", probe:['video/mp4; codecs="avc1.42E01E,opus"']},
  "vp9-opus-webm":  {videoLabel:"VP9", audioLabel:"Opus", containerLabel:"WebM", supportLabel:"Excellent", compressionLabel:"Very good", probe:['video/webm; codecs="vp9,opus"', 'video/webm; codecs="vp09.00.10.08,opus"']},
  "vp9-vorbis-webm":{videoLabel:"VP9", audioLabel:"Vorbis", containerLabel:"WebM", supportLabel:"Very good", compressionLabel:"Very good", probe:['video/webm; codecs="vp9,vorbis"']},
  "av1-opus-webm":  {videoLabel:"AV1", audioLabel:"Opus", containerLabel:"WebM", supportLabel:"Very good on modern devices", compressionLabel:"Excellent", probe:['video/webm; codecs="av01.0.04M.08,opus"']},
  "hevc-aac-mp4":   {videoLabel:"HEVC", audioLabel:"AAC", containerLabel:"MP4", supportLabel:"Platform-dependent", compressionLabel:"Excellent", probe:['video/mp4; codecs="hvc1.1.6.L153.B0,mp4a.40.2"', 'video/mp4; codecs="hev1.1.6.L153.B0,mp4a.40.2"', 'video/mp4; codecs="hvc1.1.6.L93.B0,mp4a.40.2"', 'video/mp4; codecs="hvc1,mp4a.40.2"', 'video/mp4; codecs="hev1,mp4a.40.2"']},
  "hevc-opus-mp4":  {videoLabel:"HEVC", audioLabel:"Opus", containerLabel:"MP4", supportLabel:"Poor / inconsistent", compressionLabel:"Excellent", probe:['video/mp4; codecs="hvc1,opus"', 'video/mp4; codecs="hev1,opus"']},
  "vp8-vorbis-webm":{videoLabel:"VP8", audioLabel:"Vorbis", containerLabel:"WebM", supportLabel:"Excellent", compressionLabel:"Fair", probe:['video/webm; codecs="vp8,vorbis"']},
  "vp8-opus-webm":  {videoLabel:"VP8", audioLabel:"Opus", containerLabel:"WebM", supportLabel:"Excellent", compressionLabel:"Fair", probe:['video/webm; codecs="vp8,opus"']}
};

function normalizeSchemaId(value:string): UserSettingsPayload["codec"] {
  if (value in TRANSCODE_SCHEMAS) return value as UserSettingsPayload["codec"];
  const legacy:Record<string, UserSettingsPayload["codec"]> = {h264:"h264-aac-mp4", h265:"hevc-aac-mp4", vp9:"vp9-opus-webm"};
  return legacy[value] ?? "h264-aac-mp4";
}

function transcodeShortLabel(id:UserSettingsPayload["codec"]) {
  const schema = TRANSCODE_SCHEMAS[id];
  return `${schema.videoLabel} + ${schema.audioLabel} → ${schema.containerLabel}`;
}

function codecLabel(codecName:string) {
  const names:Record<string,string> = {h264:"H.264", h265:"H.265 / HEVC", hevc:"H.265 / HEVC", vp9:"VP9", vp8:"VP8", av1:"AV1", mpeg1video:"MPEG-1", mpeg2video:"MPEG-2", msmpeg4v3:"MPEG-4 Part 2 (msmpeg4v3)", aac:"AAC", mp3:"MP3", mp2:"MP2", opus:"Opus", vorbis:"Vorbis", ac3:"AC-3", eac3:"E-AC-3", flac:"FLAC"};
  return names[codecName] ?? codecName;
}

const DIRECT_PLAY_AUDIO: Record<string,string[]> = {h264:["aac"], h265:["aac"], hevc:["aac"], vp9:["opus","vorbis"], vp8:["opus","vorbis"], av1:["opus"]};
const DIRECT_PLAY_CONTAINER: Record<string,string[]> = {h264:["video/mp4","video/x-m4v"], h265:["video/mp4","video/x-m4v"], hevc:["video/mp4","video/x-m4v"], vp9:["video/webm"], vp8:["video/webm"], av1:["video/webm"]};

function videoPlaybackReport(item:Media, supported:string[]): {mode:"original"|"transcoded"; reasons:string[]} {
  const streams = (item.metadata?.ffprobe as {streams?:Array<{codec_type?:string; codec_name?:string}>}|undefined)?.streams ?? [];
  const video = streams.find(stream => stream.codec_type === "video");
  const audio = streams.find(stream => stream.codec_type === "audio");
  const codecName = video?.codec_name ?? "";
  const sourceCodec = codecName === "h264" ? "h264" : codecName === "hevc" || codecName === "h265" ? "h265" : codecName === "vp9" ? "vp9" : codecName === "vp8" ? "vp8" : codecName === "av1" ? "av1" : "";
  const audioName = audio?.codec_name ?? "";
  const mime = (item.mimeType || "").split(";")[0].trim().toLowerCase();
  const reasons: string[] = [];
  if (!sourceCodec) {
    reasons.push(`Video codec "${codecLabel(codecName) || "unknown"}" is not supported by your browser.`);
  } else if (!supported.includes(sourceCodec)) {
    reasons.push(`Video codec "${codecLabel(sourceCodec)}" is not supported by your browser.`);
  }
  if (sourceCodec) {
    const expectedAudio = DIRECT_PLAY_AUDIO[sourceCodec] ?? [];
    if (audioName !== "" && !expectedAudio.includes(audioName)) {
      reasons.push(`Audio track is ${codecLabel(audioName)}, but ${codecLabel(sourceCodec)} video needs ${expectedAudio.map(codecLabel).join(" or ")} audio to play without transcoding.`);
    }
    const containerOk = (DIRECT_PLAY_CONTAINER[sourceCodec] ?? []).includes(mime);
    if (!containerOk) {
      reasons.push(`File container is ${mime || "unknown"}, but ${codecLabel(sourceCodec)} video needs a ${sourceCodec === "vp9" || sourceCodec === "vp8" || sourceCodec === "av1" ? "WebM" : "MP4"} container.`);
    }
  }
  return {mode: reasons.length > 0 ? "transcoded" : "original", reasons};
}

// Formats the browser failed to play directly this session (container, codecs,
// profile, pixel format): the next file of the same format is transcoded at once.
// (v2: the first list also held formats whose file was merely unavailable.)
const DIRECT_PLAY_FAILURES_KEY = "media-library-direct-play-failures-v2";

function directPlayFailures():Set<string> {
  try { return new Set(JSON.parse(sessionStorage.getItem(DIRECT_PLAY_FAILURES_KEY) ?? "[]") as string[]); } catch { return new Set(); }
}

function rememberDirectPlayFailure(key:string) {
  const failures = directPlayFailures();
  failures.add(key);
  try { sessionStorage.setItem(DIRECT_PLAY_FAILURES_KEY, JSON.stringify([...failures])); } catch { /* quota: retried next time */ }
}

type FFprobeStream = {codec_type?:string; codec_name?:string; profile?:string; pix_fmt?:string};

function ffprobeStreams(item:Media):FFprobeStream[] {
  return (item.metadata?.ffprobe as {streams?:FFprobeStream[]}|undefined)?.streams ?? [];
}

function videoFormatKey(item:Media) {
  const streams = ffprobeStreams(item);
  const video = streams.find(stream => stream.codec_type === "video");
  const audio = streams.find(stream => stream.codec_type === "audio");
  const mime = (item.mimeType || "").split(";")[0].trim().toLowerCase();
  return [mime, video?.codec_name ?? "", video?.profile ?? "", video?.pix_fmt ?? "", audio?.codec_name ?? ""].join("|");
}

function hasVideoStream(item:Media) {
  return ffprobeStreams(item).some(stream => stream.codec_type === "video");
}

// Containers worth trying as they are: whatever the browser claims it can
// open, plus QuickTime and Matroska, which Chrome often plays while its
// canPlayType denies them. Others (AVI, WMV, MPEG-PS…) no browser demuxes.
function browserMayOpenContainer(mimeType:string) {
  const mime = (mimeType || "").split(";")[0].trim().toLowerCase();
  if (mime === "video/quicktime" || mime === "video/x-matroska") return true;
  try { return mime !== "" && document.createElement("video").canPlayType(mime) !== ""; } catch { return false; }
}

// Playback that runs while the decoder produces no picture (an unsupported
// video codec next to a supported audio track plays sound over black).
function decodesNoFrames(video:HTMLVideoElement) {
  if (video.currentTime < 1.5 || typeof video.getVideoPlaybackQuality !== "function") return false;
  return video.getVideoPlaybackQuality().totalVideoFrames === 0;
}

function VideoPlayer({item,supported,isFullscreen,onToggleFullscreen,imageZoom,imageRotation,imageFlip,imagePan,drag,adjust,ready,onPointerDown,onPointerMove,onPointerUp,onPointerCancel}:{item:Media; supported:string[]; isFullscreen?:boolean; onToggleFullscreen?:()=>void; imageZoom?:number; imageRotation?:number; imageFlip?:{h:boolean; v:boolean}; imagePan?:{x:number;y:number}; drag?:{pointerId:number}|null; adjust:{brightness:number; hue:number; saturation:number; gamma:number; contrast:number}; ready?:boolean; onPointerDown?:(e:React.PointerEvent<HTMLElement>)=>void; onPointerMove?:(e:React.PointerEvent<HTMLElement>)=>void; onPointerUp?:(e:React.PointerEvent<HTMLElement>)=>void; onPointerCancel?:(e:React.PointerEvent<HTMLElement>)=>void}) {
  const metadataDuration = videoMetadataDuration(item.metadata);
  // Fullscreen sizes the (rotatable) video stack from the screen box and the
  // clip's own resolution, like the image viewer, so the picture as seen is
  // the largest that fits; the controls overlay its bottom edge when shown.
  const boxRef = useRef<HTMLDivElement|null>(null);
  const [clipSize, setClipSize] = useState<{width:number; height:number}|null>(() => mediaDimensions(item.metadata));
  const [screenBox, setScreenBox] = useState<{width:number; height:number}|null>(null);
  useEffect(() => {
    const element = boxRef.current?.closest<HTMLElement>(".viewer-media");
    if (!isFullscreen || !element) { setScreenBox(null); return; }
    const measure = () => setScreenBox({width:element.clientWidth, height:element.clientHeight});
    measure();
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(element);
    return () => { window.removeEventListener("resize", measure); observer?.disconnect(); };
  }, [isFullscreen]);
  const fittedClip = isFullscreen && screenBox && clipSize ? fitTurned(clipSize.width, clipSize.height, imageRotation ?? 0, screenBox.width, screenBox.height) : null;
  const [thumbs, setThumbs] = useState<VideoThumbnail[]>([]);
  // Hovering the time bar: the nearest stored frame and the time pointed at.
  const [hover, setHover] = useState<{thumb:VideoThumbnail; seconds:number}|null>(null);
  const [hoverLeft, setHoverLeft] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [stopped, setStopped] = useState(false);
  const [current, setCurrent] = useState(0);
  const [duration, setDuration] = useState(metadataDuration);
  // The viewer may first show the item from a folder list without metadata and
  // fill it in once the full record arrives: take the length then too.
  useEffect(() => { if (metadataDuration > 0) setDuration(metadataDuration); }, [metadataDuration]);
  const [offsets, setOffsets] = useState<[number,number]>([0,0]);
  const [active, setActive] = useState(0);
  const [pending, setPending] = useState<number|null>(null);
  const videoRefs = [useRef<HTMLVideoElement|null>(null), useRef<HTMLVideoElement|null>(null)];
  // Stable per-slot refs: a <video> that leaves (paging away, or a seek slot
  // being replaced) stops its download at once; Chrome otherwise keeps
  // buffering a detached element with preload="auto" and starves the item on
  // screen of bandwidth.
  const slotRefs = useMemo(() => [0, 1].map(slot => (el:HTMLVideoElement|null) => {
    const previous = videoRefs[slot].current;
    if (previous && previous !== el) stopVideoDownload(previous);
    videoRefs[slot].current = el;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), []);
  const activeRef = useRef(0);
  const seekTimer = useRef<ReturnType<typeof setTimeout>|null>(null);
  const seekPending = useRef(false);
  const report = videoPlaybackReport(item, supported);
  // The original file is tried first whenever the browser can open its
  // container, whatever the codec probes say; a decode error, or playback
  // that shows no video frames, falls back to a transcode from the same
  // position. A format that failed is remembered for this browser session.
  const formatKey = videoFormatKey(item);
  const [directFailed, setDirectFailed] = useState(() => directPlayFailures().has(formatKey));
  const tryOriginal = !directFailed && (report.mode === "original" || browserMayOpenContainer(item.mimeType));
  const transcoded = !tryOriginal;
  const playback = directFailed ? {mode:"transcoded" as const, reasons:[...report.reasons, "Your browser could not play the original file."]} : report;
  const [loadError, setLoadError] = useState("");
  const checkingError = useRef(false);
  // A missing file, an expired login or a restarting server raises the same
  // <video> error as an undecodable file. Only the latter is a reason to
  // transcode; otherwise the server's answer is shown and Play tries again.
  async function onPlaybackError(video:HTMLVideoElement) {
    if (transcoded || checkingError.current) return;
    const networkError = video.error?.code === 2; // MEDIA_ERR_NETWORK
    checkingError.current = true;
    const problem = await api.originalVideoProblem(item.id);
    checkingError.current = false;
    if (!video.isConnected) return;
    if (problem) { setLoadError(problem); setPlaying(false); return; }
    fallBackToTranscode(!networkError);
  }
  function fallBackToTranscode(remember = true) {
    if (transcoded) return;
    if (remember) rememberDirectPlayFailure(formatKey);
    const resume = Math.floor(current);
    setOffsets([resume, resume]);
    setActive(0);
    setPending(null);
    setDirectFailed(true);
  }
  const [reportOpen, setReportOpen] = useState(false);
  const [seekNotice, setSeekNotice] = useState<string|null>(null);
  const seekNoticeTimer = useRef<ReturnType<typeof setTimeout>|null>(null);
  // Volume and mute carry over from video to video (and across visits).
  const [muted, setMuted] = useState(() => loadVideoSound().muted);
  const [volume, setVolume] = useState(() => loadVideoSound().volume);
  useEffect(() => { saveVideoSound({volume, muted}); }, [volume, muted]);
  const [volumeOpen, setVolumeOpen] = useState(false);
  const volumeRef = useRef<HTMLSpanElement|null>(null);
  const targetSlot = active === 0 ? 1 : 0;
  useEffect(() => { api.videoThumbnails(item.id).then(setThumbs).catch(() => setThumbs([])); }, [item.id]);
  useEffect(() => () => {
    if (seekTimer.current !== null) clearTimeout(seekTimer.current);
    if (seekNoticeTimer.current !== null) clearTimeout(seekNoticeTimer.current);
  }, []);
  useEffect(() => { activeRef.current = active; }, [active]);
  useEffect(() => {
    // Keep the audible element in sync with the volume control. Applied
    // imperatively because React does not manage the media `volume` property.
    const video = activeVideo();
    if (!video) return;
    video.muted = muted;
    video.volume = volume;
  }, [muted, volume, active]);
  useEffect(() => {
    // The volume panel floats above the control bar; close it on outside
    // clicks and Escape so it never needs a second tap to dismiss.
    if (!volumeOpen) return;
    const handler = (event:PointerEvent) => {
      if (volumeRef.current && volumeRef.current.contains(event.target as Node)) return;
      setVolumeOpen(false);
    };
    const keyHandler = (event:KeyboardEvent) => { if (event.key === "Escape") setVolumeOpen(false); };
    document.addEventListener("pointerdown", handler);
    document.addEventListener("keydown", keyHandler);
    return () => {
      document.removeEventListener("pointerdown", handler);
      document.removeEventListener("keydown", keyHandler);
    };
  }, [volumeOpen]);
  const toggleRef = useRef(toggle);
  toggleRef.current = toggle;
  const jumpRef = useRef(jump);
  jumpRef.current = jump;
  const playingRef = useRef(playing);
  playingRef.current = playing;
  const stoppedRef = useRef(stopped);
  stoppedRef.current = stopped;
  useEffect(() => {
    function onKeyDown(event:KeyboardEvent) {
      // Arrows while a clip is playing scrub through it (holding the key scans
      // fast via auto-repeat) instead of switching to the adjacent item; only
      // once playback is paused/stopped do Left/Right fall through to the
      // viewer's previous/next navigation. Modifier combos are left alone
      // (Ctrl+arrows drive zoom).
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        if (isEditableTarget(event.target) || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
        if (stoppedRef.current || !playingRef.current) return;
        event.preventDefault();
        event.stopPropagation();
        jumpRef.current(event.key === "ArrowRight" ? 5 : -5);
        return;
      }
      if (event.key !== " ") return;
      // Space while typing in a field should insert a space, not toggle playback.
      if (isEditableTarget(event.target)) return;
      // Always pause/resume on Space, even when the focus is on a nav or
      // control button, so Space never activates that button (e.g. "next
      // media") instead of toggling play/pause.
      event.preventDefault();
      event.stopPropagation();
      toggleRef.current();
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);
  function showSeekNotice(delta:number) {
    setSeekNotice(`${delta > 0 ? "+" : "−"}${Math.abs(delta)} seconds`);
    if (seekNoticeTimer.current !== null) clearTimeout(seekNoticeTimer.current);
    seekNoticeTimer.current = setTimeout(() => setSeekNotice(null), 700);
  }
  function activeVideo() {
    return videoRefs[activeRef.current].current;
  }
  function toggle() {
    if (stopped) { replay(); return; }
    const video = activeVideo();
    if (!video) return;
    if (video.error) { setLoadError(""); setPlaying(true); video.load(); void video.play()?.catch(() => { /* onError reports it */ }); return; }
    if (video.paused) void video.play();
    else video.pause();
  }
  function toggleMuted() {
    setMuted(value => {
      const next = !value;
      const video = activeVideo();
      if (video) video.muted = next;
      return next;
    });
  }
  function changeVolume(level:number) {
    setVolume(level);
    const video = activeVideo();
    if (video) video.volume = level;
    if (level === 0) setMuted(true);
    else if (muted) setMuted(false);
  }
  function seek(value:number) {
    if (!Number.isFinite(duration)) return;
    const clamped = Math.min(Math.max(value, 0), duration || value);
    setCurrent(clamped);
    if (!transcoded) {
      const video = activeVideo();
      if (video) video.currentTime = clamped;
      return;
    }
    if (seekTimer.current !== null) clearTimeout(seekTimer.current);
    seekPending.current = true;
    seekTimer.current = setTimeout(() => {
      const slot = activeRef.current === 0 ? 1 : 0;
      setPending(clamped);
      setOffsets(prev => { const next = [...prev] as [number,number]; next[slot] = clamped; return next; });
    }, 400);
  }
  function jump(delta:number) {
    seek(current + delta);
    showSeekNotice(delta);
  }
  function onVideoDoubleClick(event:React.MouseEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    jump(event.clientX < rect.left + rect.width / 2 ? -10 : 10);
  }
  function stop() {
    if (seekTimer.current !== null) clearTimeout(seekTimer.current);
    seekPending.current = false;
    setPending(null);
    setCurrent(0);
    setPlaying(false);
    setStopped(true);
    if (!transcoded) {
      const video = activeVideo();
      if (video) { video.pause(); video.currentTime = 0; }
    } else {
      for (const ref of videoRefs) ref.current?.pause();
      setOffsets([0,0]);
    }
  }
  function replay() {
    setStopped(false);
    if (seekTimer.current !== null) clearTimeout(seekTimer.current);
    seekPending.current = false;
    setCurrent(0);
    setPlaying(true);
    if (!transcoded) {
      const video = activeVideo();
      if (video) { video.currentTime = 0; void video.play(); }
      return;
    }
    const slot = activeRef.current === 0 ? 1 : 0;
    setPending(0);
    setOffsets(prev => { const next = [...prev] as [number,number]; next[slot] = 0; return next; });
  }
  function hoverTimeline(event:MouseEvent<HTMLDivElement>) {
    if (thumbs.length === 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = Math.min(0.999, Math.max(0, (event.clientX - rect.left) / rect.width));
    const second = duration > 0 ? ratio * duration : thumbs[Math.min(thumbs.length - 1, Math.floor(ratio * thumbs.length))].timeSeconds;
    const closest = thumbs.reduce((best, candidate) =>
      Math.abs(candidate.timeSeconds - second) < Math.abs(best.timeSeconds - second) ? candidate : best, thumbs[0]);
    setHover({thumb:closest, seconds:second});
    setHoverLeft(ratio * 100);
  }
  function renderVideo(slot:number) {
    const isActive = active === slot;
    const offset = offsets[slot];
    const filterStyle = { filter: applyAdjust(adjust) };
    return <video key={`slot-${slot}-${offset}`} ref={slotRefs[slot]} src={directFailed ? api.playbackUrl(item.id, supported, offset, false, true) : transcoded ? api.playbackUrl(item.id, supported, offset) : api.playbackUrl(item.id, supported, 0, true)} poster={api.thumbnailUrl(item.id, 0)}
      style={isActive ? filterStyle : {...filterStyle, visibility:"hidden", position:"absolute", top:0, left:0, width:"100%"}}
      preload="auto" muted={!isActive || muted} autoPlay={isActive && playing} playsInline
      onCanPlay={() => {
        if (isActive) return;
        if (pending === null || offsets[slot] !== pending) return;
        seekPending.current = false;
        setPending(null);
        setActive(slot);
        const el = videoRefs[slot].current;
        if (!el) return;
        el.muted = muted;
        if (playing) {
          try { void el.play(); } catch { /* ignore */ }
        } else el.pause();
      }}
      onError={event => { if (isActive) void onPlaybackError(event.currentTarget); }}
      onLoadedMetadata={event => { const clip = event.currentTarget; if (isActive && !transcoded && hasVideoStream(item) && clip.videoWidth === 0) { fallBackToTranscode(); return; } if (isActive && clip.videoWidth > 0 && clip.videoHeight > 0) setClipSize({width:clip.videoWidth, height:clip.videoHeight}); const reported = clip.duration; if (!(metadataDuration > 0) && Number.isFinite(reported) && reported > 0) setDuration(reported); }}
      onTimeUpdate={event => { if (!isActive || seekPending.current) return; if (!transcoded && decodesNoFrames(event.currentTarget)) { fallBackToTranscode(); return; } const position = offset + event.currentTarget.currentTime; setCurrent(duration > 0 ? Math.min(position, duration) : position); }}
      onPlay={isActive ? () => setPlaying(true) : undefined}
      onPause={isActive ? () => setPlaying(false) : undefined}>
      Your browser cannot play this video.
    </video>;
  }
  // The badge sits beside the box, in the viewer's own layer like the top-left
  // buttons: in fullscreen the control bar is centred and would carry it along.
  return <>
    {userShowTranscodeReason && <div className="video-badge-wrap">
      {transcoded ? <>
        <button type="button" className="video-badge" aria-expanded={reportOpen} aria-controls="playback-report"
          onClick={event => { event.stopPropagation(); setReportOpen(v => !v); }}><span>Transcoded</span><span className="video-badge-arrow" aria-hidden="true">▴</span></button>
        {reportOpen && <div className="video-badge-popover" id="playback-report" role="tooltip">
          <strong>Why transcoded?</strong>
          <ul>{playback.reasons.map(reason => <li key={reason}>{reason}</li>)}</ul>
        </div>}
      </> : <span className="video-badge video-badge-direct">Direct play</span>}
    </div>}
    <div className={`video-box${fittedClip ? " video-fitted" : ""}`} ref={boxRef}>
    <ErrorPopup message={loadError} onClose={() => setLoadError("")}/>
    {stopped ? <div className="video-stack video-stopped" aria-label="Video stopped" onDoubleClick={onVideoDoubleClick}/> :
    <div className={`video-stack${imageZoom != null && imageZoom > 1 ? " zoomed-image" : ""}${drag ? " panning-image" : ""}`} style={{...(fittedClip && screenBox ? {position:"absolute", left:(screenBox.width - fittedClip.width) / 2, top:(screenBox.height - fittedClip.height) / 2, width:fittedClip.width, height:fittedClip.height, flex:"none"} : {}), opacity:ready === false ? 0 : 1, transform:`translate(${imagePan?.x ?? 0}px, ${imagePan?.y ?? 0}px) rotate(${imageRotation}deg) scale(${imageZoom ?? 1})${mirrorTransform(imageFlip)}`}} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerCancel} onDoubleClick={onVideoDoubleClick}>
      {renderVideo(active)}
      {transcoded && pending !== null && renderVideo(targetSlot)}
    </div>}
    <div className="video-controls">
      <span className="video-time-current">{formatTime(current)}</span>
      <div className="timeline" onMouseMove={hoverTimeline} onMouseLeave={() => setHover(null)}>
        <input aria-label="Seek video" type="range" min="0" max={duration || 0} step="0.1" value={Math.min(current, duration || current)}
          onChange={event => seek(Number(event.target.value))}/>
        {hover && <div className="timeline-preview" style={{left:`${hoverLeft}%`}}>
          <img src={api.thumbnailUrl(item.id, hover.thumb.index)} alt=""/><small>{formatTime(hover.seconds)}</small>
        </div>}
      </div>
      <span className="video-time-total">{duration ? formatTime(duration) : "0:00"}</span>
      <button type="button" className="video-ctrl-icon video-ctrl-play" aria-label={playing ? "Pause" : "Play"} onClick={toggle}>{playing ? "❚❚" : "▶"}</button>
      <span className="video-volume-control" ref={volumeRef}>
        <button type="button" className="video-ctrl-icon video-ctrl-mute" aria-label="Volume control" aria-haspopup="true" aria-expanded={volumeOpen} onClick={() => setVolumeOpen(open => !open)}>{muted ? "🔇" : "🔊"}</button>
        {volumeOpen && <div className="video-volume-popover" role="group">
          <div className="video-volume-slot">
            <input className="video-volume" type="range" min="0" max="1" step="0.05" value={volume} aria-label="Volume" onChange={event => changeVolume(Number(event.currentTarget.value))}/>
          </div>
          <button type="button" className="video-volume-mute" aria-label={muted ? "Unmute" : "Mute"} onClick={toggleMuted}>{muted ? "🔇" : "🔊"}</button>
        </div>}
      </span>
      <button type="button" className="video-ctrl-icon video-ctrl-stop" aria-label="Stop" onClick={stop}>■</button>
      {onToggleFullscreen && <button type="button" className="video-ctrl-icon video-ctrl-fullscreen" aria-label={isFullscreen ? "Exit full screen" : "Full screen"} onClick={() => void onToggleFullscreen()}>{isFullscreen ? "⤡" : "⛶"}</button>}
    </div>
    {seekNotice && <div className="seek-notice" role="status">{seekNotice}</div>}
    </div>
  </>;
}

const VIDEO_FORMAT_PROBES: Record<string,{label:string; probe:string[]}> = {
  h264: {label:"MP4 — H.264 + AAC", probe:['video/mp4; codecs="avc1.42E01E,mp4a.40.2"', 'video/mp4; codecs="avc1.42E01E,opus"']},
  // Chrome answers only for full HEVC codec strings (profile/level), never
  // for a bare "hvc1"/"hev1", so both forms are probed.
  h265: {label:"MP4 — H.265 / HEVC + AAC", probe:['video/mp4; codecs="hvc1.1.6.L153.B0,mp4a.40.2"', 'video/mp4; codecs="hev1.1.6.L153.B0,mp4a.40.2"', 'video/mp4; codecs="hvc1.1.6.L93.B0,mp4a.40.2"', 'video/mp4; codecs="hvc1,mp4a.40.2"', 'video/mp4; codecs="hev1,mp4a.40.2"', 'video/mp4; codecs="hvc1,opus"', 'video/mp4; codecs="hev1,opus"']},
  vp9: {label:"WebM — VP9 + Opus", probe:['video/webm; codecs="vp9,opus"', 'video/webm; codecs="vp09.00.10.08,opus"', 'video/webm; codecs="vp9,vorbis"']},
  vp8: {label:"WebM — VP8 + Vorbis", probe:['video/webm; codecs="vp8,vorbis"', 'video/webm; codecs="vp8,opus"']},
  av1: {label:"WebM — AV1 + Opus", probe:['video/webm; codecs="av01.0.04M.08,opus"']}
};

export function stopVideoDownload(video:HTMLVideoElement) {
  try { video.pause(); } catch { /* not playing */ }
  video.removeAttribute("src");
  try { video.load(); } catch { /* nothing to reset */ }
}

function supportedVideoFormats() {
  const video = document.createElement("video");
  return Object.values(VIDEO_FORMAT_PROBES)
    .filter(entry => entry.probe.some(type => video.canPlayType(type) !== ""))
    .map(entry => entry.label);
}

function supportedVideoCodecs() {
  const video = document.createElement("video");
  return Object.entries(VIDEO_FORMAT_PROBES)
    .filter(([,entry]) => entry.probe.some(type => video.canPlayType(type) !== ""))
    .map(([codec]) => codec);
}

function loginErrorMessage(cause:unknown) {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (message.includes("Expected JSON") || message.includes("Unexpected token") || message.includes("<html")) {
    return "API is not reachable from the login page. Check that the backend/gateway is running and /api is proxied to this project.";
  }
  if (message.includes("502") || message.includes("503") || message.includes("504")) {
    return "Backend is not reachable. Check that the API container is running.";
  }
  return message;
}

// `atLeast` reveals that many items at once (e.g. through the date group that
// holds the item to return to), so the batches never delay it.
function useProgressiveReveal<T>(items:readonly T[], batch = 200, atLeast = 0): readonly T[] {
  const [count, setCount] = useState(() => Math.min(batch, items.length));
  const currentRef = useRef(count);
  useEffect(() => {
    let alive = true;
    let frame = 0;
    currentRef.current = Math.min(batch, items.length);
    setCount(currentRef.current);
    const step = () => {
      if (!alive) return;
      currentRef.current = Math.min(currentRef.current + batch, items.length);
      setCount(currentRef.current);
      if (currentRef.current < items.length) frame = requestAnimationFrame(step);
    };
    if (currentRef.current < items.length) frame = requestAnimationFrame(step);
    return () => { alive = false; cancelAnimationFrame(frame); };
  }, [items, batch]);
  return items.slice(0, Math.max(count, atLeast));
}

// The media to return to on this arrival, fixed per location so that
// consuming it does not shrink an early reveal made for it.
function useReturnTarget():ID|null {
  const location = useLocation();
  const returnToMediaId = useReturnMediaId();
  const ref = useRef<{key:string; id:ID|null}|null>(null);
  if (ref.current?.key !== location.key) ref.current = {key:location.key, id:returnToMediaId};
  return ref.current.id;
}

// Index of the date group holding `id` (-1 when none or not found).
function groupIndexOf(groups:readonly {items:readonly {id:ID}[]}[], id:ID|null) {
  return id == null ? -1 : groups.findIndex(group => group.items.some(item => item.id === id));
}

// Timeline date groups render their cards only near the screen: every group
// is on the page (caption + a placeholder of its estimated height, so the
// date rail and scroll length stay right), and a group gets its real cards
// once it comes within a margin of the viewport, then keeps them. Coming back
// from the viewer, the anchor group (the item that was open) is the only one
// drawn at first, so it is focused at once; the groups around it follow as
// they fall inside the margin. Without IntersectionObserver (tests) every
// group is drawn progressively, outward from the anchor.
const LIVE_MARGIN_PX = 1600;
const LIVE_BUDGET_CARDS = 600;
function useLiveGroups(groups:readonly {items:readonly unknown[]}[], anchor:number, containerRef:React.RefObject<HTMLElement|null>, thumbSize:number) {
  const initial = () => {
    const next = new Set<number>();
    if (anchor >= 0 && anchor < groups.length) { next.add(anchor); return next; }
    let cards = 0;
    for (let index = 0; index < groups.length && (index === 0 || cards < LIVE_BUDGET_CARDS); index++) { next.add(index); cards += groups[index].items.length; }
    return next;
  };
  const [live, setLive] = useState<Set<number>>(initial);
  const liveRef = useRef(live);
  liveRef.current = live;
  const [grid, setGrid] = useState<{cols:number; rowH:number}|null>(null);
  useEffect(() => {
    const fresh = initial();
    liveRef.current = fresh;
    setLive(fresh);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups, anchor]);
  // Grows the live set by up to a card budget per frame from `queue`.
  const queue = useRef<number[]>([]);
  const frame = useRef(0);
  const flush = useCallback(() => {
    frame.current = 0;
    const next = new Set(liveRef.current);
    let cards = 0;
    while (queue.current.length > 0 && (cards === 0 || cards < LIVE_BUDGET_CARDS)) {
      const index = queue.current.shift()!;
      if (next.has(index) || index < 0 || index >= groups.length) continue;
      next.add(index);
      cards += groups[index].items.length;
    }
    if (next.size !== liveRef.current.size) { liveRef.current = next; setLive(next); }
    if (queue.current.length > 0) frame.current = requestAnimationFrame(flush);
  }, [groups]);
  const enqueue = useCallback((indices:number[]) => {
    queue.current.push(...indices);
    if (!frame.current) frame.current = requestAnimationFrame(flush);
  }, [flush]);
  useEffect(() => () => { cancelAnimationFrame(frame.current); frame.current = 0; queue.current = []; }, [groups, anchor]);
  // Placeholders entering the margin around the viewport get their cards.
  const observer = useRef<IntersectionObserver|null>(null);
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") {
      // No observer: draw everything, the anchor's neighbours first.
      const order:number[] = [];
      const from = anchor >= 0 && anchor < groups.length ? anchor : 0;
      for (let step = 1; from + step < groups.length || from - step >= 0; step++) {
        if (from + step < groups.length) order.push(from + step);
        if (from - step >= 0) order.push(from - step);
      }
      enqueue(order);
      return;
    }
    const io = new IntersectionObserver(entries => {
      const indices = entries.filter(entry => entry.isIntersecting).map(entry => Number((entry.target as HTMLElement).dataset.groupIndex));
      // Nearest to the screen first, so the rows next to what is shown fill in before far ones.
      indices.sort((a, b) => a - b);
      if (indices.length > 0) enqueue(indices);
    }, {rootMargin:`${LIVE_MARGIN_PX}px 0px`});
    observer.current = io;
    return () => { io.disconnect(); observer.current = null; };
  }, [groups, anchor, enqueue]);
  useEffect(() => {
    const io = observer.current;
    const container = containerRef.current;
    if (!io || !container) return;
    container.querySelectorAll<HTMLElement>(".timeline-group.placeholder").forEach(element => io.observe(element));
    container.querySelectorAll<HTMLElement>(".timeline-group:not(.placeholder)").forEach(element => io.unobserve(element));
  });
  // Placeholder height: rows of the real grid (columns and row height measured
  // from a drawn group, or estimated from the tile size until one exists).
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const measure = () => {
      const drawn = container.querySelector<HTMLElement>(".timeline-group:not(.placeholder) .timeline-group-grid");
      const card = drawn?.querySelector<HTMLElement>(".card");
      const cols = drawn ? getComputedStyle(drawn).gridTemplateColumns.split(" ").filter(Boolean).length : 0;
      const width = container.querySelector<HTMLElement>(".timeline-grid")?.clientWidth ?? container.clientWidth;
      const next = {
        cols: Math.max(1, cols || Math.floor((width + 14) / (thumbSize + 14)) || 1),
        rowH: Math.max(40, card?.offsetHeight || thumbSize + 70),
      };
      setGrid(current => current && current.cols === next.cols && current.rowH === next.rowH ? current : next);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [containerRef, thumbSize, live]);
  const cols = grid?.cols ?? 4;
  const rowH = grid?.rowH ?? thumbSize + 70;
  return useMemo(() => ({
    isLive: (index:number) => live.has(index),
    placeholderHeight: (count:number) => Math.ceil(count / cols) * (rowH + 14) - 14,
  }), [live, cols, rowH]);
}

// One date group of a timeline. Memoized so drawing the next batch of groups
// does not re-render the thousands of cards already on the page.
const TimelineGroupView = memo(function TimelineGroupView({group, index, live, placeholderHeight, libraryId, favoriteViewId, trajectoryFolderId, sort, nav, keyByIndex = false, selected, onToggleSelected, focusId, bandIds, focus}:{group:{label:string; items:Media[]}; index:number; live:boolean; placeholderHeight:number; libraryId?:ID; favoriteViewId?:ID; trajectoryFolderId?:ID; sort:string; nav?:ItemNav; keyByIndex?:boolean; selected:ID[]; onToggleSelected:(id:ID)=>void; focusId:string|null; bandIds:string[]; focus:(id:string)=>void}) {
  if (!live) return <div className="timeline-group placeholder" data-group-index={index}>
    <div className="timeline-group-caption">{group.label}</div>
    <div className="timeline-group-placeholder" style={{height:placeholderHeight}}/>
  </div>;
  return <div className="timeline-group" data-group-index={index}>
    <div className="timeline-group-caption">{group.label}</div>
    <div className="timeline-group-grid">{group.items.map((item, itemIndex) =>
      <MediaCard key={keyByIndex ? `${item.id}-${itemIndex}` : item.id} item={item} view="tile" libraryId={libraryId} favoriteViewId={favoriteViewId} trajectoryFolderId={trajectoryFolderId} selected={selected.includes(item.id)} onToggleSelected={onToggleSelected} caption="date-name" sort={sort} nav={nav} kbFocused={focusId === `m${item.id}`} kbRange={bandIds.includes(`m${item.id}`)} kbFocus={() => focus(`m${item.id}`)}/>
    )}</div>
  </div>;
});

// Mapy.com REST API tiles (api.mapy.com/v1/maptiles). Basic and Outdoor have
// 512px retina tiles; the terms require the Mapy.com logo and copyright link.
const MAPY_ATTRIBUTION = '<a href="https://api.mapy.com/copyright" target="_blank" rel="noopener noreferrer">&copy; Seznam.cz a.s. a další</a>';

export function mapyTileUrl(mapset:string, encodedKey:string, retina = L.Browser.retina) {
  const size = retina && (mapset === "basic" || mapset === "outdoor") ? "256@2x" : "256";
  return `https://api.mapy.com/v1/maptiles/${mapset}/${size}/{z}/{x}/{y}?apikey=${encodedKey}`;
}

function MapyLogo() {
  const map = useMap();
  useEffect(() => {
    const logo = new L.Control({position:"bottomleft"});
    logo.onAdd = () => {
      const link = L.DomUtil.create("a", "mapy-logo") as HTMLAnchorElement;
      link.href = "https://mapy.com/";
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.innerHTML = '<img src="https://api.mapy.com/img/api/logo.svg" alt="Mapy.com"/>';
      L.DomEvent.disableClickPropagation(link);
      return link;
    };
    logo.addTo(map);
    return () => { logo.remove(); };
  }, [map]);
  return null;
}

function GeoMap({theme, tileSettings}:{theme:"light"|"dark"|"forest"; tileSettings:{providerLight:MapTileSource; providerDark:MapTileSource; mapProviders:Record<string, Record<string, string>>; maxZoom:number}}) {
  const navigate = useNavigate();
  useSyncBrowserBarMetrics();
  // Loaded points with the scope they belong to: while the next scope loads
  // the previous one's points are not shown (nor used to focus or fit).
  const [loadedItems, setLoadedItems] = useState<{scope:string; items:MapMedia[]}>({scope:"", items:[]});
  const [pickedGPS, setPickedGPS] = useState("");
  const [pointMenu, setPointMenu] = useState<MapPointMenuState|null>(null);
  const [coordinateInput, setCoordinateInput] = useState("");
  const [coordinateError, setCoordinateError] = useState("");
  const [flyTo, setFlyTo] = useState("");
  const [selectMode, setSelectMode] = useState(false);
  const [area, setArea] = useState<{bounds:L.LatLngBounds; items:MapMedia[]}|null>(null);
  const [rendering, setRendering] = useState(false);
  const [mapError, setMapError] = useState("");
  const mapRef = useRef<L.Map|null>(null);
  const [query, setQuery] = useSearchParams();
  const libraryParam = query.get("library");
  const folderParam = query.get("folder");
  const favoriteParam = query.get("favorite");
  const folderScoped = !!folderParam;
  const itemsScope = `${libraryParam}|${folderParam}|${favoriteParam}|${query.get("item")}|${query.get("inLibrary")}`;
  const items = useMemo(() => loadedItems.scope === itemsScope ? loadedItems.items : [], [loadedItems, itemsScope]);
  const setItems = (list:MapMedia[]) => setLoadedItems({scope:itemsScope, items:list});
  const [selectedTrajectories, setSelectedTrajectories] = useState<number[]>([]);
  const [trajDropdownOpen, setTrajDropdownOpen] = useState(false);
  const trajDropdownRef = useRef<HTMLButtonElement|null>(null);
  const [hideMarkers, setHideMarkers] = useState(false);
  const [showNoGPS, setShowNoGPS] = useState(false);
  const [noGPSItems, setNoGPSItems] = useState<Media[]>([]);
  const [noGPSLoading, setNoGPSLoading] = useState(false);
  const [showTrajectoryNumbers, setShowTrajectoryNumbers] = useState(false);
  const [showPOIs, setShowPOIs] = useState(false);
  const [poiCategories, setPoiCategories] = useState<POICategory[]>([]);
  const [poiDropdownOpen, setPoiDropdownOpen] = useState(false);
  const poiDropdownRef = useRef<HTMLButtonElement|null>(null);
  const layersDropdownRef = useRef<HTMLButtonElement|null>(null);
  const [layersDropdownOpen, setLayersDropdownOpen] = useState(false);
  const [pois, setPois] = useState<POI[]>([]);
  const [poiLoading, setPoiLoading] = useState(false);
  const [poiError, setPoiError] = useState("");
  const [walkMode, setWalkMode] = useState(false);
  const [recenterTick, setRecenterTick] = useState(0);
  const [walkRadius, setWalkRadius] = useState(loadWalkRadius);
  // A point the user picked on the map stands in for the device position, so
  // walking mode also works for planning a walk elsewhere or without GPS.
  const [walkAnchor, setWalkAnchor] = useState<[number,number]|null>(null);
  // The device keeps being tracked meanwhile, so "Use my location" is instant.
  const {position:devicePosition, error:walkError} = useMyPosition(walkMode);
  const myPosition:MyPosition|null = !walkMode ? null : walkAnchor ? {lat:walkAnchor[0], lng:walkAnchor[1], accuracy:0} : devicePosition;
  const walkFrom = useMemo(() => walkMode ? (gps:string) => {
    const point = parseGPS(gps);
    if (point) { setWalkAnchor(point); setPickedGPS(""); }
  } : undefined, [walkMode]);
  useEffect(() => { if (!walkMode) setWalkAnchor(null); }, [walkMode]);
  const segments = useMemo(() => folderScoped ? buildTrajectories(items) : [], [items, folderScoped]);
  useEffect(() => {
    setSelectedTrajectories(prev => prev.filter(index => index < segments.length));
  }, [segments.length]);
  const itemParam = query.get("item");
  const inLibraryParam = query.get("inLibrary");
  // Library, favorite and all-libraries maps load only the viewport, grouped
  // server-side into clusters; a folder map (trajectories) and a single
  // item's map load their points in full.
  const clustered = !folderScoped && itemParam == null;
  const mapScope = useMemo(() => ({
    libraryId: libraryParam ? Number(libraryParam) : undefined,
    favoriteViewId: favoriteParam ? Number(favoriteParam) : undefined
  }), [libraryParam, favoriteParam]);
  useEffect(() => {
    if (clustered) {
      setItems([]);
      return;
    }
    // "Open on map" for one item played in a library shows only that marker:
    // fetch just the item rather than every geotagged item of all libraries.
    if (!libraryParam && !folderParam && !favoriteParam && itemParam && inLibraryParam) {
      api.media(Number(itemParam)).then(item => setItems([{...item, libraryId:Number(inLibraryParam)}])).catch(cause => setMapError((cause as Error).message));
      return;
    }
    let cancelled = false;
    api.map(libraryParam ? Number(libraryParam) : undefined, folderParam ? Number(folderParam) : undefined, undefined, favoriteParam ? Number(favoriteParam) : undefined).then(loaded => {
      if (cancelled) return;
      setItems(loaded);
      if (folderParam && itemParam == null) lastFolderMap = {folderId:Number(folderParam), firstId:firstGeotaggedItem(loaded)};
    }).catch(cause => { if (!cancelled) setMapError((cause as Error).message); });
    return () => { cancelled = true; };
  }, [libraryParam, folderParam, favoriteParam, itemParam, inLibraryParam, clustered]);
  // Walking mode lists the media around the position: on a clustered map they
  // are fetched for the radius box instead of picked from loaded points.
  const [nearbyItems, setNearbyItems] = useState<MapMedia[]>([]);
  const nearbyKey = clustered && walkMode && myPosition ? `${myPosition.lat.toFixed(4)},${myPosition.lng.toFixed(4)},${walkRadius}` : "";
  useEffect(() => {
    if (!nearbyKey || !myPosition) { setNearbyItems([]); return; }
    let cancelled = false;
    const dLat = walkRadius / 111320;
    const dLng = walkRadius / (111320 * Math.max(0.01, Math.cos(myPosition.lat * Math.PI / 180)));
    api.map(mapScope.libraryId, undefined, {
      west:Math.max(-180, myPosition.lng - dLng), south:Math.max(-90, myPosition.lat - dLat),
      east:Math.min(180, myPosition.lng + dLng), north:Math.min(90, myPosition.lat + dLat)
    }, mapScope.favoriteViewId).then(found => { if (!cancelled) setNearbyItems(found); }).catch(cause => { if (!cancelled) setMapError((cause as Error).message); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nearbyKey, mapScope]);
  useEffect(() => {
    if (!showNoGPS || !folderScoped || !libraryParam || !folderParam) {
      setNoGPSLoading(false);
      setNoGPSItems([]);
      return;
    }
    let cancelled = false;
    setNoGPSLoading(true);
    api.folderMedia(Number(libraryParam), Number(folderParam)).then(items => {
      if (cancelled) return;
      setNoGPSItems(items.filter(item => item.gps === ""));
      setNoGPSLoading(false);
    }).catch(cause => {
      if (cancelled) return;
      setNoGPSLoading(false);
      setMapError((cause as Error).message);
    });
    return () => { cancelled = true; };
  }, [showNoGPS, folderScoped, libraryParam, folderParam]);
  // Back from the viewer (or a breadcrumb) to a folder map zooms in on the
  // item that was open, once per arrival.
  const location = useLocation();
  const returnMediaId = useReturnMediaId();
  // Going up from a subfolder's map (Back or a breadcrumb) centres on that
  // subfolder's first geotagged item; fixed per arrival, read before this map
  // records itself as the folder map shown last.
  const navigationType = useNavigationType();
  const returnFolderItem = useRef<{key:string; id:ID|null}>({key:"", id:null});
  if (returnFolderItem.current.key !== location.key) {
    const handed = (location.state as {returnToFolderId?:ID} | null)?.returnToFolderId != null;
    const last = lastFolderMap;
    returnFolderItem.current = {key:location.key, id:folderScoped && (handed || navigationType === "POP") && last && last.folderId !== Number(folderParam) ? last.firstId : null};
  }
  // A refresh reopens the map where it was instead of fitting it to the
  // markers again; changing the trajectories still fits them.
  const viewKey = `${location.key}|${location.pathname}${location.search}`;
  const savedView = useMemo(() => loadMapView(viewKey), [viewKey]);
  const keepView = useRef<{key:string; keep:boolean}>({key:"", keep:false});
  if (keepView.current.key !== location.key) keepView.current = {key:location.key, keep:savedView != null};
  // The same targets handed in the URL (a crumb opened in a new tab has no
  // in-memory history): focus=<media> or from=<subfolder>, whose first
  // geotagged item is looked up. A refresh keeps its remembered view instead.
  const focusParam = query.get("focus");
  const fromParam = query.get("from");
  const [urlReturn, setUrlReturn] = useState<{key:string; id:ID|null}>({key:"", id:null});
  useEffect(() => {
    if (!folderScoped || savedView) return;
    if (focusParam) { setUrlReturn({key:location.key, id:Number(focusParam)}); return; }
    if (!fromParam || !libraryParam) return;
    const from = Number(fromParam);
    if (lastFolderMap?.folderId === from) { setUrlReturn({key:location.key, id:lastFolderMap.firstId}); return; }
    let cancelled = false;
    const key = location.key;
    api.map(Number(libraryParam), from).then(list => { if (!cancelled) setUrlReturn({key, id:firstGeotaggedItem(list)}); }).catch(() => undefined);
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key]);
  // On Back the last viewer item may come from anywhere (an older visit), so
  // the first candidate that is on this map wins.
  const returnIds = [returnMediaId, returnFolderItem.current.id, urlReturn.key === location.key ? urlReturn.id : null].filter((id): id is ID => id != null);
  // Each arrival focuses once; Back/Forward to the same history entry is a new arrival.
  const arrival = useRef<{key:string; count:number}>({key:"", count:0});
  if (arrival.current.key !== location.key) arrival.current = {key:location.key, count:arrival.current.count + 1};
  const returnFocus = folderScoped && itemParam == null && returnIds.length > 0 ? {ids:returnIds, key:`${location.key}#${arrival.current.count}`} : undefined;
  const focused = items.find(item => item.id === Number(query.get("item")));
  const focusedGPS = focused ? parseGPS(focused.gps) : null;
  // "Open on map" links to /map?item=… (no library/folder/favorite scope): show
  // only that one item's marker instead of every marker in the whole library.
  const displayItems = useMemo(() => {
    if (folderScoped || libraryParam || favoriteParam || query.get("item") == null) return items;
    const single = items.find(item => item.id === Number(query.get("item")));
    return single ? [single] : items;
  }, [items, query, folderScoped, libraryParam, favoriteParam]);
  function setByCoordinates() {
    const pt = parseGPS(coordinateInput.trim());
    if (!pt) { setCoordinateError("Enter coordinates like 50.45,30.52 or a Google Maps link (e.g. N 50° 4.035, E 19° 56.614)."); return; }
    const gps = formatGPS(pt[0], pt[1]);
    setPickedGPS(gps);
    setCoordinateInput(gps);
    setCoordinateError("");
    setFlyTo(gps);
  }
  function selectArea(start:L.LatLng, end:L.LatLng) {
    const bounds = L.latLngBounds(start, end);
    const southWest = bounds.getSouthWest();
    const northEast = bounds.getNorthEast();
    api.map(
      libraryParam ? Number(libraryParam) : undefined,
      folderParam ? Number(folderParam) : undefined,
      {west:southWest.lng, south:southWest.lat, east:northEast.lng, north:northEast.lat},
      favoriteParam ? Number(favoriteParam) : undefined
    ).then(selected => {
      const sortedItems = sortMedia(selected, "desc");
      storeMapSelection(sortedItems);
      setMapError("");
      setArea({bounds, items: sortedItems});
    }).catch(cause => setMapError((cause as Error).message));
  }
  function selectCluster(cluster:MapMedia[]) {
    const points = cluster.map(item => parseGPS(item.gps)).filter((point): point is [number,number] => point !== null);
    const sortedItems = sortMedia(cluster, "desc");
    storeMapSelection(sortedItems);
    setArea({bounds: points.length > 0 ? L.latLngBounds(points) : L.latLngBounds([0,0],[0,0]), items: sortedItems});
  }
  const poiTheme = theme === "light" ? "light" : theme;
  async function fetchPOIs(bounds:L.LatLngBounds) {
    if (!showPOIs || poiCategories.length === 0) return;
    const sw = bounds.getSouthWest();
    const ne = bounds.getNorthEast();
    setPoiLoading(true);
    try {
      const results = await api.poi({west:sw.lng, south:sw.lat, east:ne.lng, north:ne.lat}, poiCategories, poiTheme);
      setPois(results);
      setPoiError("");
    } finally {
      setPoiLoading(false);
    }
  }
  const darkMode = theme !== "light";
  const source = darkMode ? tileSettings.providerDark : tileSettings.providerLight;
  const provider = source.split(":")[0];
  const subStyle = source.split(":")[1] ?? "";
  const isSatellite = source === "esri:satellite" || source === "mapy:aerial";
  // Esri satellite can show a dated Wayback release instead of the latest
  // imagery: the date lives in the URL (imagery=YYYY-MM-DD or "latest"); a
  // folder map without one starts at the release nearest its photos' dates.
  const esriSatellite = source === "esri:satellite";
  const [waybackReleases, setWaybackReleases] = useState<WaybackRelease[]>([]);
  const [waybackError, setWaybackError] = useState(false);
  useEffect(() => {
    if (!esriSatellite) return;
    let cancelled = false;
    api.waybackReleases().then(releases => { if (!cancelled) { setWaybackReleases(releases); setWaybackError(false); } })
      .catch(() => { if (!cancelled) setWaybackError(true); });
    return () => { cancelled = true; };
  }, [esriSatellite]);
  const imageryParam = query.get("imagery") ?? "";
  const photosDate = useMemo(() => folderScoped ? medianTakenDate(items) : "", [folderScoped, items]);
  const imageryRelease = !esriSatellite || imageryParam === "latest" ? undefined
    : imageryParam ? waybackReleases.find(entry => entry.date === imageryParam) ?? nearestWaybackRelease(waybackReleases, imageryParam)
    : photosDate ? nearestWaybackRelease(waybackReleases, photosDate) : undefined;
  function setImagery(value:string) {
    setQuery(current => { const next = new URLSearchParams(current); next.set("imagery", value); return next; }, {replace:true});
  }
  // In dark mode treat a non-dark CARTO basemap as native dark so it does not
  // render as a light map with only a filter overlaid.
  const effectiveSubStyle = darkMode && provider === "carto" && subStyle !== "dark" && subStyle !== "light" ? "dark" : subStyle;
  const cartoKey = tileSettings.mapProviders["carto"]?.apiKey ?? "";
  const cartoTiles = provider === "carto";
  const esriTiles = provider === "esri";
  const mapyTiles = provider === "mapy";
  const mapyKey = encodeURIComponent(tileSettings.mapProviders["mapy"]?.apiKey ?? "");
  const cartoPath = effectiveSubStyle === "dark" ? "dark_all" : effectiveSubStyle === "light" ? "light_all" : "rastertiles/voyager";
  const tileUrl = cartoTiles
    ? `https://basemaps.cartocdn.com/${cartoPath}/{z}/{x}/{y}.png${cartoKey !== "" ? `?key=${encodeURIComponent(cartoKey)}` : ""}`
    : mapyTiles
      ? mapyTileUrl(subStyle, mapyKey)
    : esriTiles
      ? isSatellite
        ? imageryRelease ? waybackTileUrl(imageryRelease.release) : "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
        : "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}"
      : "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png";
  const tileAttribution = cartoTiles ? "&copy; OpenStreetMap contributors &copy; CARTO"
    : mapyTiles ? MAPY_ATTRIBUTION
    : esriTiles ? `Tiles &copy; Esri — Source: Esri, Maxar, Earthstar Geographics${imageryRelease ? ` — Wayback ${imageryRelease.date}` : ""}`
    : "&copy; OpenStreetMap contributors";
  // Mapy.com serves tiles up to zoom 20; deeper levels upscale them.
  const mapMaxZoom = Math.min(mapyTiles ? 20 : 24, Math.max(1, Math.round(tileSettings.maxZoom || 19)));
  const filterDark = darkMode && !(isSatellite || (cartoTiles && effectiveSubStyle === "dark"));
  useEffect(() => {
    const container = mapRef.current?.getContainer();
    if (!container) return;
    container.classList.toggle("dark-tile-filter", filterDark);
  }, [filterDark]);
  return <main className={`map-page ${area ? "panel-open" : ""}`} aria-label="Media map">
      <div className="browser-bar"><div className="browser-bar-inner">
        {(() => {
          const foldersUrl = libraryParam ? `/library/${libraryParam}${folderParam ? `/folder/${folderParam}` : ""}` : favoriteParam ? `/favorites/${favoriteParam}` : "/";
          const timelineUrl = libraryParam ? `/library/${libraryParam}/timeline${folderParam ? `/${folderParam}` : ""}` : "/";
          const mapUrl = `/map${libraryParam ? `?library=${libraryParam}${folderParam ? `&folder=${folderParam}` : ""}` : favoriteParam ? `?favorite=${favoriteParam}` : ""}`;
          return <BarSelect value={mapUrl} options={[
            {value:foldersUrl, label:"Folders"},
            {value:timelineUrl, label:"Timeline"},
            {value:mapUrl, label:"Map"},
          ]} onChange={v => { if (v) navigate(v); }}/>;
        })()}
      {folderScoped && <span className="bar-group">
        {segments.length > 0 && <>
          <button ref={trajDropdownRef} type="button" className="trajectory-filter-trigger" aria-haspopup="dialog" aria-expanded={trajDropdownOpen} title="Pick which trajectories to show" onClick={() => setTrajDropdownOpen(value => !value)}>
            {`Trajectories · ${selectedTrajectories.length > 0 ? `${selectedTrajectories.length}/${segments.length}` : "none"}`} <span className="caret" aria-hidden="true">▾</span>
          </button>
          {trajDropdownOpen && trajDropdownRef.current && createPortal(
            <TrajectoryFilterPanel
              anchor={trajDropdownRef.current}
              segments={segments}
              selected={selectedTrajectories}
              onChange={value => { keepView.current.keep = false; setSelectedTrajectories(value); }}
              showNumbers={showTrajectoryNumbers}
              onShowNumbers={setShowTrajectoryNumbers}
              onClose={() => setTrajDropdownOpen(false)}
            />,
            document.body
          )}
        </>}
      </span>}
      <span className="bar-group">
        <div className="button-group map-icon-group">
          <button type="button" className={`map-icon-button select-area-button ${selectMode ? "active" : ""}`} aria-pressed={selectMode} aria-label={selectMode ? "Cancel area selection" : "Select area"} title={selectMode ? "Cancel area selection" : "Select area — drag a rectangle on the map to list the media inside it"} onClick={() => setSelectMode(value => !value)}>
            <MapToolIcon name={selectMode ? "cancel" : "area"}/>
          </button>
        </div>
        <form className="map-coordinate-input" onSubmit={event => { event.preventDefault(); setByCoordinates(); }}>
          <input aria-label="Set point by coordinates" value={coordinateInput} onChange={event => { setCoordinateInput(event.target.value); setCoordinateError(""); }} placeholder="lat, lng or Google Maps link"/>
          <button type="submit" className="map-icon-button secondary" aria-label="Set point" title="Set point — put a marker at the typed coordinates (lat, lng, DMS or a Google Maps link)"><MapToolIcon name="pin"/></button>
        </form>
      </span>
      <span className="bar-group">
        <button ref={layersDropdownRef} type="button" className="trajectory-filter-trigger" aria-haspopup="dialog" aria-expanded={layersDropdownOpen} title="Pick what the map shows" onClick={() => setLayersDropdownOpen(value => !value)}>
          {"Layers"}{" · "}{mapLayersLabel([showNoGPS && "No GPS", hideMarkers && "Map only", walkMode && "Walk", showPOIs && "POI"])} <span className="caret" aria-hidden="true">▾</span>
        </button>
        {layersDropdownOpen && layersDropdownRef.current && createPortal(
          <MapLayersPanel anchor={layersDropdownRef.current} onClose={() => setLayersDropdownOpen(false)} layers={[
            {label:"No GPS", hint:"List the media in this folder that have no GPS coordinates", checked:showNoGPS, onChange:setShowNoGPS},
            {label:"Map only", hint:"Hide all item and cluster markers, leaving only the basemap", checked:hideMarkers, onChange:setHideMarkers},
            {label:"Walk", hint:"Show your own position and how far away each photo was taken", checked:walkMode, onChange:setWalkMode},
            {label:"POI", hint:"Show points of interest (restaurants, fuel, hotels, …) from the configured provider", checked:showPOIs, onChange:checked => { setShowPOIs(checked); if (!checked) setPois([]); }},
          ]}/>,
          document.body
        )}
      </span>
      {esriSatellite && waybackReleases.length > 0 && <span className="bar-group">
        <BarSelect ariaLabel="Satellite imagery date" value={imageryRelease?.date ?? "latest"} options={[
          {value:"latest", label:"Imagery · latest"},
          ...waybackReleases.map(entry => ({value:entry.date, label:`Imagery · ${entry.date}`})),
        ]} onChange={setImagery}/>
      </span>}
      <ErrorPopup message={esriSatellite && waybackError ? "Could not load satellite imagery dates." : ""} onClose={() => setWaybackError(false)}/>
      {(walkMode || showPOIs) && <span className="bar-group">
        {walkMode && <WalkRadiusInput radius={walkRadius} onChange={meters => { setWalkRadius(meters); saveWalkRadius(meters); }}/>}
        {showPOIs && <button ref={poiDropdownRef} type="button" className="secondary poi-cat-trigger" aria-haspopup="dialog" aria-expanded={poiDropdownOpen} title="Pick which places to show" onClick={() => setPoiDropdownOpen(value => !value)}>
          {`Categories · ${poiCategoriesLabel(poiCategories)}`} <span className="caret" aria-hidden="true">▾</span>
        </button>}
        {showPOIs && poiDropdownOpen && poiDropdownRef.current && createPortal(
          <POICategoryPanel anchor={poiDropdownRef.current} selected={poiCategories} onChange={setPoiCategories} onClose={() => setPoiDropdownOpen(false)}/>,
          document.body
        )}
      </span>}
      {poiLoading && <span className="map-render-status" role="status">Loading POI…</span>}
      <ErrorPopup message={poiError ? `POI error: ${poiError}` : ""} onClose={() => setPoiError("")}/>
      <ErrorPopup message={coordinateError} onClose={() => setCoordinateError("")}/>
      {rendering && <span className="map-render-status" role="status">Rendering markers…</span>}
      {walkMode && !myPosition && !walkError && <span className="map-render-status" role="status">Locating you…</span>}
      <ErrorPopup message={walkMode && !walkAnchor ? walkError : ""}/>
      {walkMode && !walkAnchor && walkError && <span className="map-render-status" role="status">Right-click or long-press the map, then “Walk from here”.</span>}
    </div></div>
    <div className="map-stage">
      <ErrorPopup message={mapError} onClose={() => setMapError("")}/>
      <MapContainer ref={mapRef} center={savedView ? [savedView.lat, savedView.lng] : focusedGPS ?? [20,0]} zoom={savedView ? savedView.zoom : focusedGPS ? 15 : 2} className={`map${filterDark ? " dark-tile-filter" : ""}`}>
        <TileLayer key={`${theme}-${mapyTiles ? source : isSatellite ? `satellite-${imageryRelease?.release ?? "latest"}` : cartoTiles ? effectiveSubStyle || "voyager" : esriTiles ? "esri" : "osm"}`} attribution={tileAttribution} url={tileUrl}
          maxZoom={24} maxNativeZoom={mapMaxZoom} minZoom={2}/>
        {source === "mapy:aerial" && <TileLayer key={`${theme}-mapy-names`} url={mapyTileUrl("names-overlay", mapyKey)} maxZoom={24} maxNativeZoom={mapMaxZoom} minZoom={2}/>}
        {mapyTiles && <MapyLogo/>}
        <ScaleControl position="bottomleft" imperial={false}/>
        <MapViewMemory storageKey={viewKey} saved={savedView}/>
        <MapPointMenu menu={pointMenu} disabled={selectMode} myPosition={myPosition} onWalkFrom={walkFrom} onOpen={setPointMenu} onClose={() => setPointMenu(null)}/>
        <PlaceSearch onWalkFrom={walkFrom} onPointMenu={setPointMenu}/>
        <POILayer active={showPOIs} categories={poiCategories} pois={pois} onFetch={fetchPOIs} onError={setPoiError}/>
        {clustered && <ServerClusters scope={mapScope} keepView={savedView != null} selectMode={selectMode} hideMarkers={hideMarkers} onSelectCluster={selectCluster} onLoading={setRendering} onError={setMapError} onPointMenu={setPointMenu}/>}
        <MapItems items={displayItems} keepView={keepView} focused={focused} returnFocus={returnFocus} returnZoom={mapMaxZoom} pickedGPS={pickedGPS} selectMode={selectMode} onPick={value => setPickedGPS(value)} onSelectCluster={selectCluster} onRenderProgress={setRendering} segments={segments} selectedTrajectories={selectedTrajectories} hideMarkers={hideMarkers} showTrajectoryNumbers={showTrajectoryNumbers} flyTo={flyTo} onPointMenu={setPointMenu}/>
        {myPosition && <MyPositionLayer key={walkAnchor ? walkAnchor.join(",") : "device"} position={myPosition} custom={walkAnchor !== null} radius={walkRadius} recenterTick={recenterTick}/>}
        <AreaSelector enabled={selectMode} onArea={selectArea}/>
        {area && <SelectionRectangle bounds={area.bounds}/>}
      </MapContainer>
      {area && <MapAreaPanel items={area.items} onClear={() => setArea(null)}/>}
      {walkMode && myPosition && !area && !(showNoGPS && folderScoped) && <NearbyPanel items={clustered ? nearbyItems : displayItems} position={myPosition} custom={walkAnchor !== null} radius={walkRadius} onRecenter={() => setRecenterTick(value => value + 1)} onUseDevice={() => setWalkAnchor(null)} onClose={() => setWalkMode(false)}/>}
      {showNoGPS && folderScoped && <NoGPSPanel items={noGPSItems} loading={noGPSLoading} libraryId={Number(libraryParam)} folderId={Number(folderParam)} onClose={() => setShowNoGPS(false)}/>}
    </div>
  </main>;
}

// The map selection is handed to the media viewer as a comma-separated id list
// in the `list` query parameter so the temporary filtered view is reproducible
// across reloads/new tabs. The full objects (names/thumbs, possibly spanning
// several folders) are additionally cached in sessionStorage under that same
// id-list key; when the cache is missing the viewer reconstructs the selection
// from the folder's entries, so the URL alone always yields the right range.
// Reads a viewer `list` selection by id, a few requests at a time, keeping the
// list order and skipping ids that are gone or not readable.
export async function fetchListedMedia(ids:number[], concurrency = 6):Promise<Media[]> {
  const found:(Media|null)[] = new Array(ids.length).fill(null);
  let next = 0;
  async function worker() {
    while (next < ids.length) {
      const index = next++;
      try { found[index] = await api.media(ids[index]); } catch { found[index] = null; }
    }
  }
  await Promise.all(Array.from({length: Math.min(concurrency, ids.length)}, worker));
  return found.filter((media): media is Media => media !== null);
}

export const MAP_SELECTION_KEY = "media-library-map-selection";

function storeMapSelection(items:MapMedia[]) {
  try {
    if (items.length === 0) return;
    sessionStorage.setItem(items.map(entry => entry.id).join(","), JSON.stringify(items));
  } catch {
    // Quota errors are non-fatal: the viewer falls back to the folder entries.
  }
}

type MapPointMenuState = {x:number; y:number; lat:number; lng:number; gps:string};

// Leaflet reports a marker's own position for events on that marker, so the
// menu of a marker is about the exact point and not about the click's pixel.
// A media marker passes its stored coordinates (a cluster: its first item's).
function pointMenuAt(event:L.LeafletMouseEvent, gps = ""):MapPointMenuState {
  const point = event.latlng.wrap();
  const [lat, lng] = parseGPS(gps) ?? [point.lat, point.lng];
  return {x:event.originalEvent.clientX, y:event.originalEvent.clientY, lat, lng, gps:gps || formatGPS(lat, lng)};
}

// Google's keyless Maps URL: it opens the panorama closest to the viewpoint.
export function streetViewUrl(lat:number, lng:number) {
  return `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${encodeURIComponent(`${lat.toFixed(6)},${lng.toFixed(6)}`)}`;
}

// OpenStreetMap centred on the point, with a marker on it.
export function openStreetMapUrl(lat:number, lng:number) {
  const [latitude, longitude] = [lat.toFixed(6), lng.toFixed(6)];
  return `https://www.openstreetmap.org/?mlat=${latitude}&mlon=${longitude}#map=18/${latitude}/${longitude}`;
}

// Google's tracker entry for Street View staying black on a browser's first visit.
export const STREET_VIEW_ISSUE_URL = "https://issuetracker.google.com/issues/593548110";

// Right-click (long press on touch) menu of a point on the map.
function MapPointMenu({menu,disabled,myPosition,onWalkFrom,onOpen,onClose}:{myPosition:MyPosition|null; onWalkFrom?:(gps:string)=>void; menu:MapPointMenuState|null; disabled:boolean; onOpen:(menu:MapPointMenuState)=>void; onClose:()=>void}) {
  const ref = useRef<HTMLDivElement|null>(null);
  const [position, setPosition] = useState<{top:number; left:number}|null>(null);
  useMapEvents({
    contextmenu: event => { if (!disabled) onOpen(pointMenuAt(event)); },
    movestart: onClose
  });
  useLayoutEffect(() => {
    const popup = ref.current;
    if (!menu || !popup) { setPosition(null); return; }
    setPosition(placeCardMenu({top:menu.y, bottom:menu.y, left:menu.x, right:menu.x}, popup.scrollWidth, popup.scrollHeight, window.innerWidth, window.innerHeight));
  }, [menu]);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState("");
  useEffect(() => { setCopied(false); setCopyError(""); }, [menu]);
  // "Copied." stays readable for a moment before the menu closes.
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => closeRef.current(), 900);
    return () => window.clearTimeout(timer);
  }, [copied]);
  async function copyCoordinates(gps:string) {
    try {
      await copyText(gps);
      setCopied(true);
    } catch {
      setCopyError(`Could not copy automatically: ${gps}`);
    }
  }
  useEffect(() => {
    if (!menu) return;
    const onMouseDown = (event:Event) => { if (!ref.current?.contains(event.target as Node)) closeRef.current(); };
    const onKey = (event:globalThis.KeyboardEvent) => { if (event.key === "Escape") closeRef.current(); };
    const close = () => closeRef.current();
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
    };
  }, [menu]);
  if (!menu) return null;
  return createPortal(<div className="item-submenu portal-fixed map-point-menu" role="menu" ref={ref} style={position ?? {top:0, left:0, visibility:"hidden"}}>
    <button type="button" role="menuitem" title={menu.gps} onClick={() => void copyCoordinates(menu.gps)}>{copied ? "Copied." : "Copy coordinates"}</button>
    <a role="menuitem" href={openStreetMapUrl(menu.lat, menu.lng)} target="_blank" rel="noopener noreferrer" title="Opens this point on openstreetmap.org in a new tab" onClick={onClose}>Open in OpenStreetMap</a>
    <a role="menuitem" href={streetViewUrl(menu.lat, menu.lng)} target="_blank" rel="noopener noreferrer" title="Opens the Google Street View panorama nearest to this point in a new tab" onClick={onClose}>Open in Google Maps Street View</a>
    <small className="map-point-hint">If it opens black the first time, reload that tab. <a href={STREET_VIEW_ISSUE_URL} target="_blank" rel="noopener noreferrer" onClick={onClose}>Google Maps issue</a></small>
    {onWalkFrom && <button type="button" role="menuitem" onClick={() => { onWalkFrom(formatGPS(menu.lat, menu.lng)); onClose(); }}>Walk from here</button>}
    {myPosition && <small className="map-point-distance"><span>From you</span> <span className="walk-distance">{distanceFromYou(myPosition, [menu.lat, menu.lng])}</span></small>}
    <ErrorPopup message={copyError} onClose={() => setCopyError("")}/>
  </div>, document.body);
}

function PlaceSearch({onWalkFrom,onPointMenu}:{onWalkFrom?:(gps:string)=>void; onPointMenu:(menu:MapPointMenuState)=>void}) {
  const map = useMap();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<GeocodeResult[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<GeocodeResult|null>(null);
  useEffect(() => {
    if (query.trim() === "") {
      setResults([]);
      setOpen(false);
      setError("");
      setPicked(null);
    }
  }, [query]);
  async function search(event:FormEvent) {
    event.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) return;
    setBusy(true); setError(""); setOpen(false);
    try {
      const found = await api.geocode(trimmed);
      const center = map.getCenter();
      const sorted = [...found].sort((left, right) => haversineKm(Number(left.lat), Number(left.lon), center.lat, center.lng) - haversineKm(Number(right.lat), Number(right.lon), center.lat, center.lng));
      setResults(sorted);
      setOpen(true);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function select(result:GeocodeResult) {
    setPicked(result);
    setOpen(false);
    map.flyTo([Number(result.lat), Number(result.lon)], Math.max(map.getZoom(), 16));
  }
  const pickedGPS = picked ? [Number(picked.lat), Number(picked.lon)] as [number,number] : null;
  return <>
    <form className="map-search" aria-label="Search a place" onSubmit={search}>
      <input aria-label="Place search query" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search by street or place…"/>
      <button type="submit" disabled={busy || query.trim() === ""}>{busy ? "…" : "Search"}</button>
    </form>
    <ErrorPopup message={error} onClose={() => setError("")}/>
    {open && <div className="map-search-results" role="listbox" aria-label="Search results">
      {results.length === 0 ? <div className="map-search-empty">No places found.</div> : results.map((result, index) =>
        <button key={result.place_id} role="option" aria-selected={index === 0} onClick={() => select(result)}>
          <strong>{index === 0 ? "Nearest: " : ""}{result.display_name}</strong>
        </button>
      )}
    </div>}
    {pickedGPS && <Marker position={pickedGPS} icon={searchedPointIcon()} eventHandlers={{contextmenu: event => onPointMenu(pointMenuAt(event))}}>
      <Popup><strong>{picked?.display_name}</strong><small>{pickedGPS[0].toFixed(5)}, {pickedGPS[1].toFixed(5)}</small>
        {onWalkFrom && <button type="button" className="secondary" onClick={() => { onWalkFrom(formatGPS(pickedGPS[0], pickedGPS[1])); setPicked(null); }}>Walk from here</button>}
      </Popup>
    </Marker>}
  </>;
}

function haversineKm(lat1:number, lon1:number, lat2:number, lon2:number) {
  const toRad = (degrees:number) => degrees * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}

const MAP_VIEW_KEY = "media-library-map-view";
type SavedMapView = {lat:number; lng:number; zoom:number};

// Only the latest map position is kept (sessionStorage, with the router
// location key it belongs to, which a refresh keeps), so a reload of that
// same page reopens it there; any other map page fits its markers as usual.
export function loadMapView(key:string):SavedMapView|null {
  try {
    const entry = JSON.parse(sessionStorage.getItem(MAP_VIEW_KEY) ?? "null") as ({key:string}&SavedMapView)|null;
    return entry && entry.key === key && Number.isFinite(entry.lat) && Number.isFinite(entry.lng) && Number.isFinite(entry.zoom) ? {lat:entry.lat, lng:entry.lng, zoom:entry.zoom} : null;
  } catch { return null; }
}

export function saveMapView(key:string, view:SavedMapView) {
  try { sessionStorage.setItem(MAP_VIEW_KEY, JSON.stringify({key, ...view})); } catch { /* storage disabled: nothing to remember */ }
}

function MapViewMemory({storageKey, saved}:{storageKey:string; saved:SavedMapView|null}) {
  const map = useMap();
  const keyRef = useRef(storageKey);
  useEffect(() => {
    if (keyRef.current === storageKey) return;
    keyRef.current = storageKey;
    if (saved) map.setView([saved.lat, saved.lng], saved.zoom);
  }, [storageKey, saved, map]);
  useMapEvents({moveend: () => {
    if (map.getSize().x === 0) return;
    const center = map.getCenter();
    saveMapView(keyRef.current, {lat:center.lat, lng:center.lng, zoom:map.getZoom()});
  }});
  return null;
}

const AREA_MIN_DRAG_PX = 5;

function AreaSelector({enabled,onArea}:{enabled:boolean; onArea:(start:L.LatLng,end:L.LatLng)=>void}) {
  const map = useMap();
  const rectangleRef = useRef<L.Rectangle|null>(null);
  const dragRef = useRef<{start:L.LatLng; current:L.LatLng}|null>(null);
  function clearRectangle() {
    if (rectangleRef.current) {
      map.removeLayer(rectangleRef.current);
      rectangleRef.current = null;
    }
  }
  function finishDrag() {
    const drag = dragRef.current;
    if (!drag) return;
    // A press without a real drag (a click beside the selected box) is not an
    // area: it used to send a zero-size box that the server rejected.
    if (map.latLngToContainerPoint(drag.start).distanceTo(map.latLngToContainerPoint(drag.current)) >= AREA_MIN_DRAG_PX) onArea(drag.start, drag.current);
    dragRef.current = null;
    clearRectangle();
  }
  useEffect(() => {
    if (enabled) {
      map.dragging.disable();
      map.boxZoom.disable();
    } else {
      map.dragging.enable();
      map.boxZoom.enable();
      dragRef.current = null;
      clearRectangle();
    }
  }, [enabled, map]);
  useEffect(() => {
    window.addEventListener("mouseup", finishDrag);
    return () => window.removeEventListener("mouseup", finishDrag);
  });
  useMapEvents({
    mousedown: event => {
      if (!enabled) return;
      dragRef.current = {start:event.latlng, current:event.latlng};
      if (!rectangleRef.current) {
        rectangleRef.current = L.rectangle(L.latLngBounds(event.latlng, event.latlng), {color:getComputedStyle(document.documentElement).getPropertyValue("--map-rect").trim()||"#1769e0", weight:2, dashArray:"6 6", fillOpacity:0.12}).addTo(map);
      }
    },
    mousemove: event => {
      if (!enabled || !dragRef.current) return;
      dragRef.current = {...dragRef.current, current:event.latlng};
      rectangleRef.current?.setBounds(L.latLngBounds(dragRef.current.start, event.latlng));
    },
    mouseup: finishDrag
  });
  return null;
}

function SelectionRectangle({bounds}:{bounds:L.LatLngBounds}) {
  const map = useMap();
  useEffect(() => {
    const layer = L.rectangle(bounds, {color:getComputedStyle(document.documentElement).getPropertyValue("--map-rect").trim()||"#1769e0", weight:2, dashArray:"6 6", fillOpacity:0.1}).addTo(map);
    return () => { map.removeLayer(layer); };
  }, [bounds, map]);
  return null;
}

function MapAreaPanel({items,onClear}:{items:MapMedia[]; onClear:()=>void}) {
  const [sort, setSort] = useState<"desc"|"asc">("desc");
  const sorted = useMemo(() => sortMedia(items, sort), [items, sort]);
  // Every note of the cluster / area, in the panel's order, behind one button.
  const noted = useMemo(() => sorted.filter(item => item.notes?.trim()).map(item => ({id:item.id, name:item.name, takenAt:item.takenAt, notes:item.notes!.trim()})), [sorted]);
  const visible = useProgressiveReveal(sorted, 100);
  // Group by date, ordering every item within a date by time exactly as the
  // timeline view does (following the Newest/Oldest toggle); date groups
  // themselves follow the same toggle.
  const groups = useMemo(() => {
    const built = groupByDate(visible);
    return built.map(group => ({
      ...group,
      items: [...group.items].sort((left, right) => {
        const diff = mediaTime(left) - mediaTime(right);
        return (diff !== 0 ? diff : left.name.localeCompare(right.name)) * (sort === "desc" ? -1 : 1);
      }),
    }));
  }, [visible, sort]);
  // The panel is user-resizable by dragging its left edge; the thumbnail grid
  // uses auto-fill so items-per-row follows the panel width.
  const [width, setWidth] = useState<number | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const dragRef = useRef<{pointer:number; width:number} | null>(null);
  const thumb = useContext(ThumbCtx);
  const effectiveWidth = width ?? panelRef.current?.offsetWidth ?? 360;
  function startResize(event:React.PointerEvent<HTMLDivElement>) {
    event.preventDefault();
    dragRef.current = {pointer: event.clientX, width: effectiveWidth};
    document.body.style.cursor = "ew-resize";
    document.body.style.userSelect = "none";
    const onMove = (move:PointerEvent) => {
      if (!dragRef.current || !panelRef.current) return;
      const next = dragRef.current.width + (dragRef.current.pointer - move.clientX);
      // The CSS default is min(360px, 100vw - 24px); never clamp below it,
      // otherwise dragging wider on a narrow viewport would shrink the panel.
      const defaultWidth = Math.min(360, window.innerWidth - 24);
      const clamped = Math.min(Math.max(next, 220), Math.max(220, defaultWidth, window.innerWidth - 80));
      panelRef.current.style.width = `${clamped}px`;
      setWidth(clamped);
    };
    const onUp = () => {
      dragRef.current = null;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }
  const style = {
    ...(width != null ? {width} : {}),
    "--thumb-tile": mapThumbTile(thumb.min, thumb.max),
  } as CSSProperties;
  return <aside ref={panelRef} className={`map-timeline-panel${width != null ? " resized" : ""}`} aria-label="Selected area" style={style}>
    <div className="map-resize-handle" aria-hidden="true" onPointerDown={startResize}/>
    <div className="map-timeline-head">
      <strong>{sorted.length} {sorted.length === 1 ? "item" : "items"}</strong>
      {noted.length > 0 && <NotesButton className="secondary" title="Notes" label={`📝 ${noted.length}`} entries={noted}/>}
      <button className="secondary" onClick={() => setSort(value => value === "desc" ? "asc" : "desc")}>{sort === "desc" ? "Newest first" : "Oldest first"}</button>
      <button className="secondary" onClick={onClear}>Clear</button>
    </div>
    {visible.length < sorted.length && <p className="map-render-status inline">{`Loading ${visible.length} of ${sorted.length}…`}</p>}
    {sorted.length === 0 ? <div className="empty-state"><p>No media with GPS inside the selected area.</p></div> :
      <div className="timeline-grid map-area-grid">{groups.map(group =>
        <div className="timeline-group" key={group.label}>
          <div className="timeline-group-caption">{group.label}</div>
          <div className="timeline-group-grid">{group.items.map(item =>
            <MapAreaItem key={item.id} item={item} sort={sort} selection={sorted}/>
          )}</div>
        </div>
      )}</div>}
  </aside>;
}

// The map side panels use the generic thumbnail min/max, and the tile grid
// template is built here so max 0 keeps the legacy "grow with the panel"
// behavior while min == max freezes the size.
function mapThumbTile(min:number, max:number) {
  return max > 0 ? `minmax(${min}px, ${max}px)` : `minmax(${min}px, 1fr)`;
}

function MapAreaItem({item,sort,selection,note}:{item:MapMedia; sort:"desc"|"asc"; selection:MapMedia[]; note?:string}) {
  const list = selection.map(entry => entry.id).join(",");
  const query = new URLSearchParams({item:String(item.id), list});
  if (sort === "asc") query.set("sort", "date-asc"); else query.set("sort", "date");
  return <Link className="map-area-item" to={`/library/${item.libraryId}/view/${item.folderId}?${query.toString()}`} aria-label={`Open ${item.name} in folder`}>
    <span className="thumb-wrap"><ThumbImage src={api.thumbnailUrl(item.id)} kind={item.kind}/>{item.kind === "video" && <span className="play-badge" aria-hidden="true">▶</span>}</span>
    <small>{item.name}</small>
    {note && <small className="walk-distance">{note}</small>}
  </Link>;
}

// "350 m · NE": distance plus the compass direction to walk.
function distanceFromYou(position:MyPosition, target:[number,number]) {
  const here:[number,number] = [position.lat, position.lng];
  return `${formatDistance(distanceMeters(here, target))} · ${compassPoint(bearingDegrees(here, target))}`;
}

// Walk radius in meters. Applied on Enter or when the field loses focus, so
// typing a number digit by digit does not re-zoom the map on every keystroke;
// an invalid entry snaps back to the current radius.
function WalkRadiusInput({radius, onChange}:{radius:number; onChange:(meters:number)=>void}) {
  const [draft, setDraft] = useState(String(radius));
  useEffect(() => setDraft(String(radius)), [radius]);
  const commit = () => {
    const meters = parseWalkRadius(draft);
    if (meters === null) setDraft(String(radius));
    else if (meters !== radius) onChange(meters);
    else setDraft(String(radius));
  };
  return <form className="map-trajectory-toggle" title="Only list media taken within this distance from you" onSubmit={event => { event.preventDefault(); commit(); }}>
    <label><span>Radius</span> <input type="number" inputMode="numeric" min={1} step={1} className="walk-radius" aria-label="Walk radius"
      value={draft} onChange={event => setDraft(event.target.value)} onBlur={commit}/> m</label>
  </form>;
}

// Own position for walking mode: the walk radius, an accuracy circle and a
// dot. The first fix centers the map once; afterwards only the "Center on me"
// button recenters, so panning around while walking is not fought by every
// new fix. Changing the radius zooms to fit the new circle. A point picked by
// the user ("Walk from here") is drawn in orange instead of the GPS blue.
function MyPositionLayer({position, custom, radius, recenterTick}:{position:MyPosition; custom:boolean; radius:number; recenterTick:number}) {
  const map = useMap();
  const centered = useRef(false);
  const lastTick = useRef(recenterTick);
  const lastRadius = useRef(radius);
  useEffect(() => {
    if (lastRadius.current !== radius) {
      lastRadius.current = radius;
      if (map.getSize().x > 0) map.fitBounds(L.latLng(position.lat, position.lng).toBounds(radius * 2));
    } else if (!centered.current || lastTick.current !== recenterTick) {
      centered.current = true;
      lastTick.current = recenterTick;
      map.setView([position.lat, position.lng], Math.max(map.getZoom(), 16));
    }
  }, [map, position, radius, recenterTick]);
  return <>
    <Circle center={[position.lat, position.lng]} radius={radius} interactive={false}
      pathOptions={{color:"#2563eb", weight:2, opacity:0.7, dashArray:"6 6", fill:false}}/>
    {position.accuracy > 0 && <Circle center={[position.lat, position.lng]} radius={position.accuracy} interactive={false}
      pathOptions={{color:"#2563eb", weight:1, opacity:0.5, fillColor:"#3b82f6", fillOpacity:0.12}}/>}
    <CircleMarker center={[position.lat, position.lng]} radius={8} interactive={false}
      pathOptions={{color:"#ffffff", weight:3, fillColor:custom ? "#ea580c" : "#2563eb", fillOpacity:1}}/>
  </>;
}

const NEARBY_LIMIT = 200;

// Walking-mode side panel: the geotagged media within the walk radius,
// nearest to the current position first, each labelled with its distance and
// direction. The position is either the device fix or a point the user picked
// ("custom"), which can be dropped again in favour of the device location.
function NearbyPanel({items, position, custom, radius, onRecenter, onUseDevice, onClose}:{items:MapMedia[]; position:MyPosition; custom:boolean; radius:number; onRecenter:()=>void; onUseDevice:()=>void; onClose:()=>void}) {
  const thumb = useContext(ThumbCtx);
  const style = {"--thumb-tile": mapThumbTile(thumb.min, thumb.max)} as CSSProperties;
  const nearby = useMemo(() => {
    const here:[number,number] = [position.lat, position.lng];
    return items
      .map(item => ({item, point:parseGPS(item.gps)}))
      .filter((entry): entry is {item:MapMedia; point:[number,number]} => entry.point !== null)
      .map(entry => ({item:entry.item, meters:distanceMeters(here, entry.point), bearing:bearingDegrees(here, entry.point)}))
      .filter(entry => entry.meters <= radius)
      .sort((left, right) => left.meters - right.meters)
      .slice(0, NEARBY_LIMIT);
  }, [items, position, radius]);
  const selection = useMemo(() => nearby.map(entry => entry.item), [nearby]);
  return <aside className="map-timeline-panel nearby" aria-label="Media near you" style={style}>
    <div className="map-timeline-head">
      <strong><span>{custom ? "Near this point" : "Near you"}</span> <span className="walk-distance">{nearby.length} · ≤ {formatDistance(radius)}</span></strong>
      <button className="secondary" onClick={onRecenter}>{custom ? "Center on point" : "Center on me"}</button>
      {custom && <button className="secondary" onClick={onUseDevice}>Use my location</button>}
      <button className="secondary" onClick={onClose}>Close</button>
    </div>
    {position.accuracy > 0 && <p className="map-render-status inline"><span>Accuracy</span> ±{formatDistance(position.accuracy)}</p>}
    {nearby.length === 0 ? <div className="empty-state"><p>No media within this radius.</p></div> :
      <div className="timeline-grid map-area-grid"><div className="timeline-group-grid">{nearby.map(entry =>
        <MapAreaItem key={entry.item.id} item={entry.item} sort="desc" selection={selection}
          note={`${formatDistance(entry.meters)} · ${compassPoint(entry.bearing)}`}/>
      )}</div></div>}
  </aside>;
}

function NoGPSPanel({items,loading,libraryId,folderId,onClose}:{items:Media[]; loading:boolean; libraryId:ID; folderId:ID; onClose:()=>void}) {
  const thumb = useContext(ThumbCtx);
  const style = {"--thumb-tile": mapThumbTile(thumb.min, thumb.max)} as CSSProperties;
  const [sort, setSort] = useState<"desc"|"asc">("desc");
  const sorted = useMemo(() => sortMedia(items, sort), [items, sort]);
  const visible = useProgressiveReveal(sorted, 100);
  const groups = useMemo(() => groupByDate(visible), [visible]);
  return <aside className="map-timeline-panel nogps" aria-label="Media without GPS in this folder" style={style}>
    <div className="map-timeline-head">
      <strong>{`${sorted.length} ${sorted.length === 1 ? "item" : "items"} without GPS`}</strong>
      <button className="secondary" onClick={() => setSort(value => value === "desc" ? "asc" : "desc")}>{sort === "desc" ? "Newest first" : "Oldest first"}</button>
      <button className="secondary" onClick={onClose}>Close</button>
    </div>
    {loading && <p className="map-render-status inline" role="status">Loading media without GPS…</p>}
    {!loading && sorted.length === 0 ? <div className="empty-state"><p>Every item in this folder has GPS.</p></div> :
      <div className="timeline-grid map-area-grid">{groups.map(group =>
        <div className="timeline-group" key={group.label}>
          <div className="timeline-group-caption">{group.label}</div>
          <div className="timeline-group-grid">{group.items.map(item =>
            <Link key={item.id} className="map-area-item" to={libraryItemURL(libraryId, item, sort === "asc" ? "date-asc" : "date", {root:String(folderId), gps:"nogps"})} aria-label={`Open ${item.name} in folder`}>
              <span className="thumb-wrap"><ThumbImage src={api.thumbnailUrl(item.id)} kind={item.kind}/>{item.kind === "video" && <span className="play-badge" aria-hidden="true">▶</span>}</span>
              <small>{item.name}</small>
            </Link>
          )}</div>
        </div>
      )}</div>}
  </aside>;
}

// Wikipedia thumbnails for POI popups. The summary endpoint is keyless and
// returns a thumbnail + short intro when the subject has an article/Commons
// image. Results are cached to avoid refetching while panning. Wikidata Q-ids
// (which many POI providers return instead of a title) are resolved through
// the Wikidata entity P18 (image) claim to a Commons thumbnail.
const wikipediaCache = new Map<string, {thumbnail?:string; extract?:string; url?:string}>();
export async function wikipediaSummary(title:string):Promise<{thumbnail?:string; extract?:string; url?:string}> {
  const cached = wikipediaCache.get(title);
  if (cached) return cached;
  try {
    const resp = await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/_/g, " "))}`);
    if (!resp.ok) return {};
    const data = await resp.json();
    const result: {thumbnail?:string; extract?:string; url?:string} = {};
    if (data.thumbnail && data.thumbnail.source) result.thumbnail = data.thumbnail.source;
    if (data.extract) result.extract = data.extract.slice(0, 220);
    if (data.content_urls && data.content_urls.desktop && data.content_urls.desktop.page) result.url = data.content_urls.desktop.page;
    wikipediaCache.set(title, result);
    return result;
  } catch {
    return {};
  }
}

const wikidataImageCache = new Map<string, {thumbnail?:string; url?:string}>();
export async function wikidataPhoto(qid:string):Promise<{thumbnail?:string; url?:string}> {
  const cached = wikidataImageCache.get(qid);
  if (cached) return cached;
  const result: {thumbnail?:string; url?:string} = {};
  try {
    const resp = await fetch(`https://www.wikidata.org/wiki/Special:EntityData/${encodeURIComponent(qid)}.json`);
    if (resp.ok) {
      const data = await resp.json();
      const entity = data.entities && data.entities[qid];
      const image = entity?.claims?.P18?.[0]?.mainsnak?.datavalue?.value as string | undefined;
      if (image) result.thumbnail = `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(image)}?width=360`;
      result.url = `https://www.wikidata.org/wiki/${qid}`;
    }
  } catch {
    // ignore
  }
  if (result.thumbnail || result.url) wikidataImageCache.set(qid, result);
  return result;
}

function POIMarker({poi}:{poi:POI}) {
  const [details, setDetails] = useState<{thumbnail?:string; extract?:string; url?:string}|null>(null);
  const done = useRef(false);
  const icon = L.divIcon({
    className:"poi-icon",
    html:`<span style="background:${POI_COLORS[poi.category]}">${POI_ICONS[poi.category]}</span>`,
    iconSize:[30,30],
    iconAnchor:[15,15],
  });
  return <Marker position={[poi.lat, poi.lon]} icon={icon} eventHandlers={{click: event => { L.DomEvent.stopPropagation(event.originalEvent); }}}>
    <Popup minWidth={190} maxWidth={260} eventHandlers={{
      popupopen: () => {
        if (done.current) return;
        done.current = true;
        if (poi.wikipediaTitle) {
          if (poi.wikipediaTitle.startsWith("Q")) {
            void wikidataPhoto(poi.wikipediaTitle).then(setDetails);
          } else if (details == null) {
            void wikipediaSummary(poi.wikipediaTitle).then(setDetails);
          }
        }
      }
    }}>
      <div className="poi-popup">
        <strong>{poi.name || "Point of interest"}</strong>
        <span className={`poi-cat cat-${poi.category}`}>{POI_ICONS[poi.category]}{POI_CATEGORIES.find(cat => cat.id === poi.category)?.label}</span>
        {details?.thumbnail && <img className="poi-photo" src={details.thumbnail} alt={poi.name} loading="lazy" referrerPolicy="no-referrer"/>}
        {details?.extract && <p className="poi-extract">{details.extract}…</p>}
        <div className="poi-actions">
          {poi.website && <a href={poi.website} target="_blank" rel="noopener noreferrer">Website</a>}
          {details?.url && <a href={details.url} target="_blank" rel="noopener noreferrer">Wikipedia</a>}
          {(poi.imageUrl && !details?.thumbnail) && <a href={poi.imageUrl} target="_blank" rel="noopener noreferrer">Photo</a>}
        </div>
      </div>
    </Popup>
  </Marker>;
}

function POILayer({active, categories, pois, onFetch, onError}:{active:boolean; categories:POICategory[]; pois:POI[]; onFetch:(bounds:L.LatLngBounds)=>void; onError:(message:string)=>void}) {
  const map = useMap();
  const onFetchRef = useRef(onFetch);
  onFetchRef.current = onFetch;
  useEffect(() => {
    if (!active || categories.length === 0) return;
    const timer = {current: 0};
    const run = () => {
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(async () => {
        const b = map.getBounds();
        if (!b.isValid()) return;
        try {
          await onFetchRef.current(b);
        } catch (cause) {
          onError((cause as Error).message);
        }
      }, 400);
    };
    map.on("moveend zoomend", run);
    run();
    return () => {
      window.clearTimeout(timer.current);
      map.off("moveend zoomend", run);
    };
  }, [active, categories, map, onError]);
  // Track viewport changes so the focus filter recomputes when the user pans.
  const [viewportTick, setViewportTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const handler = () => setViewportTick(value => value + 1);
    map.on("moveend zoomend resize", handler);
    return () => {
      map.off("moveend zoomend resize", handler);
    };
  }, [active, map]);
  // Only render POIs that fall inside a small focus area around the on-screen
  // centre (map.getCenter(), NOT the geographic centroid of the loaded
  // data). Skip every point whose lat/lon is more than ~1° away from the
  // centre — small enough that dense cities still cap at a handful of
  // markers and the user can pan/zoom to bring more into view.
  const focused = useMemo(() => {
    if (!active || categories.length === 0 || pois.length === 0) return [];
    const center = map.getCenter();
    const bounds = map.getBounds();
    // Cap the focus area at roughly 0.5° around the centre, regardless of
    // zoom-out; only widen to 25% of the smaller viewport extent when the
    // visible area is smaller than that floor.
    const latSpan = bounds.getNorth() - bounds.getSouth();
    const lonSpan = bounds.getEast() - bounds.getWest();
    const span = Math.min(0.5, Math.max(0.05, Math.min(latSpan, lonSpan) * 0.5));
    return pois.filter(point => Math.abs(point.lat - center.lat) <= span && Math.abs(point.lon - center.lng) <= span);
  }, [active, categories, pois, viewportTick, map]);
  // Chunk the markers into the DOM one tick at a time so a city block with
  // 100+ hits does not freeze Leaflet's first paint.
  const [rendered, setRendered] = useState(0);
  useEffect(() => {
    if (focused.length === 0) { setRendered(0); return; }
    let cancelled = false;
    setRendered(0);
    const chunk = 25;
    const step = (count:number) => {
      if (cancelled) return;
      setRendered(count);
      if (count >= focused.length) return;
      window.setTimeout(() => step(Math.min(count + chunk, focused.length)), 16);
    };
    step(Math.min(chunk, focused.length));
    return () => { cancelled = true; };
  }, [focused]);
  if (!active || pois.length === 0) return null;
  return <>{focused.slice(0, rendered).map(point => <POIMarker key={point.id} poi={point}/>)}</>;
}

// Markers of a clustered map: on every pan or zoom the viewport (padded a
// quarter each way) is requested grouped server-side into cells of the zoom's
// cluster size, so only what is on screen is loaded. The first answer's scope
// extent fits the map; a click lists the cell's media through its box.
function ServerClusters({scope, keepView, selectMode, hideMarkers, onSelectCluster, onLoading, onError, onPointMenu}:{onPointMenu:(menu:MapPointMenuState)=>void; scope:{libraryId?:ID; favoriteViewId?:ID}; keepView:boolean; selectMode:boolean; hideMarkers:boolean; onSelectCluster:(items:MapMedia[])=>void; onLoading:(loading:boolean)=>void; onError:(message:string)=>void}) {
  const map = useMap();
  const [clusters, setClusters] = useState<MapCluster[]>([]);
  const [loading, setLoading] = useState(false);
  const [moves, setMoves] = useState(0);
  const visibleClusters = useProgressiveReveal(clusters, 200);
  useEffect(() => {
    onLoading(loading || visibleClusters.length < clusters.length);
  }, [loading, visibleClusters.length, clusters.length, onLoading]);
  const fitted = useRef(false);
  useMapEvents({moveend: () => setMoves(count => count + 1)});
  useEffect(() => { fitted.current = keepView; }, [scope]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const controller = new AbortController();
    const load = () => {
      const padded = map.getBounds().pad(0.25);
      let bounds = {west:Math.max(-180, padded.getWest()), south:Math.max(-90, padded.getSouth()), east:Math.min(180, padded.getEast()), north:Math.min(90, padded.getNorth())};
      // A map not laid out yet (or panned off the world) has no usable box.
      if (!(bounds.west < bounds.east && bounds.south < bounds.north)) bounds = {west:-180, south:-90, east:180, north:90};
      setLoading(true);
      api.mapView(scope, bounds, clusterCellSize(map.getZoom()), controller.signal).then(view => {
        setClusters(view.clusters);
        setLoading(false);
        if (!fitted.current) {
          fitted.current = true;
          if (view.extent) map.fitBounds([[view.extent.south, view.extent.west], [view.extent.north, view.extent.east]], {padding:[36,36], maxZoom:13});
        }
      }).catch(cause => {
        if (controller.signal.aborted) return;
        setLoading(false);
        onError((cause as Error).message);
      });
    };
    // The first view loads at once; later pans and zooms settle briefly so a
    // drag or a wheel spin asks only for where it stops.
    const timer = fitted.current ? window.setTimeout(load, 120) : undefined;
    if (!fitted.current) load();
    return () => { controller.abort(); window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, moves, scope]);
  function open(cluster:MapCluster) {
    if (selectMode) return;
    const pad = 0.000001;
    api.map(scope.libraryId, undefined, {west:cluster.west - pad, south:cluster.south - pad, east:cluster.east + pad, north:cluster.north + pad}, scope.favoriteViewId)
      .then(found => onSelectCluster(found.filter(item => parseGPS(item.gps) !== null)))
      .catch(cause => onError((cause as Error).message));
  }
  if (hideMarkers) return null;
  return <>{visibleClusters.map(cluster => {
    const gps = cluster.gps || formatGPS(cluster.lat, cluster.lng);
    return <Marker key={`${cluster.id}-${cluster.count}`} position={[cluster.lat, cluster.lng]} icon={cluster.count === 1 ? mediaPointIcon("none") : clusterIcon(cluster.count)} eventHandlers={{click: () => open(cluster), contextmenu: event => { if (!selectMode) onPointMenu(pointMenuAt(event, gps)); }}}/>;
  })}</>;
}


// Where a folder map goes when the drawn trajectories change from `previous`
// to `next` points. Null: fit them (the map is not zoomed in closer than the
// previous fit). Zoomed in, the zone stays: the current centre when it shows
// any of the new points, else the new point nearest to it.
const MAP_FIT_PADDING = 36;
const MAP_FIT_MAX_ZOOM = 13;
export function zoomedZoneCenter(map:L.Map, previous:[number,number][], next:[number,number][]):L.LatLng|null {
  if (previous.length === 0 || next.length === 0) return null;
  const fitZoom = Math.min(MAP_FIT_MAX_ZOOM, map.getBoundsZoom(L.latLngBounds(previous), false, L.point(2 * MAP_FIT_PADDING, 2 * MAP_FIT_PADDING)));
  if (!(map.getZoom() > fitZoom)) return null;
  const center = map.getCenter();
  const view = map.getBounds();
  if (next.some(point => view.contains(point))) return center;
  return next.map(point => L.latLng(point)).reduce((best, point) => center.distanceTo(point) < center.distanceTo(best) ? point : best);
}

function MapItems({items,keepView,focused,returnFocus,returnZoom,pickedGPS,selectMode,onPick,onSelectCluster,onRenderProgress,segments,selectedTrajectories,hideMarkers,showTrajectoryNumbers,flyTo,onPointMenu}:{onPointMenu:(menu:MapPointMenuState)=>void; items:MapMedia[]; keepView?:{current:{keep:boolean}}; focused?:MapMedia; returnFocus?:{ids:ID[]; key:string}; returnZoom:number; pickedGPS:string; selectMode:boolean; onPick:(gps:string)=>void; onSelectCluster:(items:MapMedia[])=>void; onRenderProgress:(rendering:boolean)=>void; segments:TrajectorySegment[]; selectedTrajectories:number[]; hideMarkers:boolean; showTrajectoryNumbers:boolean; flyTo:string}) {
  const map = useMap();
  const [zoom, setZoom] = useState(map.getZoom());
  useMapEvents({
    click: event => { if (!selectMode) onPick(formatGPS(event.latlng.lat, event.latlng.lng)); },
    zoomend: event => setZoom(event.target.getZoom())
  });
  const drawnTrajectories = useMemo(
    () => selectedTrajectories.map(index => segments[index]).filter((segment): segment is TrajectorySegment => segment !== undefined),
    [selectedTrajectories, segments]
  );
  const trajectoryIds = useMemo(() => new Set(drawnTrajectories.flatMap(segment => segment.ids)), [drawnTrajectories]);
  const fitItems = useMemo(
    () => drawnTrajectories.length > 0 ? items.filter(item => trajectoryIds.has(item.id)) : items,
    [items, drawnTrajectories, trajectoryIds]
  );
  const markerItems = useMemo(
    () => hideMarkers ? [] : fitItems,
    [hideMarkers, fitItems]
  );
  const hideMarkersRef = useRef(hideMarkers);
  hideMarkersRef.current = hideMarkers;
  const fitted = useRef<{items:MapMedia[]; coords:[number,number][]}|null>(null);
  useEffect(() => {
    const coords = fitItems.map(item => parseGPS(item.gps)).filter((point): point is [number,number] => point !== null);
    // Same media, other trajectories: a zoomed-in zone is kept.
    const previous = fitted.current?.items === items ? fitted.current.coords : null;
    fitted.current = {items, coords};
    if (keepView?.current.keep) return;
    const gps = focused ? parseGPS(focused.gps) : null;
    if (gps) {
      map.setView(gps, Math.max(map.getZoom(), 15));
      return;
    }
    if (hideMarkersRef.current) return;
    const zone = previous && zoomedZoneCenter(map, previous, coords);
    if (zone) {
      if (!zone.equals(map.getCenter())) map.setView(zone, map.getZoom());
      return;
    }
    if (coords.length === 1) {
      map.setView(coords[0], Math.max(map.getZoom(), MAP_FIT_MAX_ZOOM));
    } else if (coords.length > 1) {
      map.fitBounds(coords, {padding:[MAP_FIT_PADDING,MAP_FIT_PADDING], maxZoom:MAP_FIT_MAX_ZOOM});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focused, fitItems, map]);
  // Runs after the fit above, so the zoom onto the returned-to item wins; the
  // arrival key makes it happen once, not on every later trajectory change.
  const returnedKey = useRef<string|null>(null);
  useEffect(() => {
    if (!returnFocus || returnedKey.current === returnFocus.key) return;
    for (const id of returnFocus.ids) {
      const item = items.find(entry => entry.id === id);
      const gps = item ? parseGPS(item.gps) : null;
      if (!gps) continue;
      returnedKey.current = returnFocus.key;
      consumeReturnMediaId(id);
      map.setView(gps, returnZoom);
      return;
    }
  }, [returnFocus?.ids.join(","), returnFocus?.key, items, map]); // eslint-disable-line react-hooks/exhaustive-deps
  // External "set point by coordinates" (from the map menu) recenters the map.
  const flyToRef = useRef<string | null>(null);
  useEffect(() => {
    if (flyTo && flyTo !== flyToRef.current) {
      flyToRef.current = flyTo;
      const pt = parseGPS(flyTo);
      if (pt) map.setView(pt, Math.max(map.getZoom(), 15));
    }
  }, [flyTo, map]);
  const clusters = useMemo(() => clusterMedia(markerItems, zoom, map.getMaxZoom()), [markerItems, zoom, map]);
  // Only markers near the view are in the page (the view padded by its own
  // size each way, refreshed when a pan or zoom ends): thousands of off-screen
  // markers made every zoom animation crawl.
  const [viewBox, setViewBox] = useState(() => paddedMapBox(map));
  useMapEvents({moveend: () => setViewBox(paddedMapBox(map))});
  const inView = useMemo(() => viewBox ? clusters.filter(cluster => cluster.lat >= viewBox.south && cluster.lat <= viewBox.north && cluster.lng >= viewBox.west && cluster.lng <= viewBox.east) : clusters, [clusters, viewBox]);
  // Markers already on the map come first and stay at once; only new ones
  // are revealed progressively.
  const mountedKeys = useRef(new Set<string>());
  const ordered = useMemo(() => {
    const kept:typeof inView = [];
    const fresh:typeof inView = [];
    for (const cluster of inView) (mountedKeys.current.has(cluster.id) ? kept : fresh).push(cluster);
    return {list:[...kept, ...fresh], kept:kept.length};
  }, [inView]);
  const visibleClusters = useProgressiveReveal(ordered.list, 200, ordered.kept);
  useEffect(() => { mountedKeys.current = new Set(visibleClusters.map(cluster => cluster.id)); }, [visibleClusters]);
  useEffect(() => {
    onRenderProgress(visibleClusters.length < ordered.list.length);
  }, [visibleClusters.length, ordered.list.length, onRenderProgress]);
  const actions = useRef({selectMode, onSelectCluster, onPointMenu});
  actions.current = {selectMode, onSelectCluster, onPointMenu};
  const openCluster = useCallback((items:MapMedia[]) => { if (!actions.current.selectMode) actions.current.onSelectCluster(items); }, []);
  const openPointMenu = useCallback((event:L.LeafletMouseEvent, gps:string) => { if (!actions.current.selectMode) actions.current.onPointMenu(pointMenuAt(event, gps)); }, []);
  const drawn = selectedTrajectories
    .map((segmentIndex, drawIndex) => ({segment: segments[segmentIndex], index: segmentIndex, key: drawIndex}))
    .filter((entry): entry is {segment:TrajectorySegment; index:number; key:number} => entry.segment !== undefined);
  return <>
    {drawn.map(({segment, index, key}) => <TrajectoryLayer key={key} segment={segment} drawKey={key} color={TRAJECTORY_COLORS[index % TRAJECTORY_COLORS.length]} zoom={zoom} showNumbers={showTrajectoryNumbers}/>)}
    {visibleClusters.map(cluster => {
      const item = cluster.items[0];
      const icon = cluster.items.length === 1
        ? mediaPointIcon(trajectoryIds.has(item.id) ? (item.trajectoryStart ? "start" : item.trajectoryEnd ? "end" : "none") : "none")
        : clusterIcon(cluster.items.length);
      return <ClusterMarker key={cluster.id} lat={cluster.lat} lng={cluster.lng} icon={icon} items={cluster.items} gps={item.gps} onOpen={openCluster} onMenu={openPointMenu}/>;
    })}
    {/* The click handler keeps a click on the pin from reaching the map and nudging it. */}
    {pickedGPS && parseGPS(pickedGPS) && <Marker position={parseGPS(pickedGPS)!} icon={pickedPointIcon()} eventHandlers={{click: () => undefined, contextmenu: event => { if (!selectMode) onPointMenu(pointMenuAt(event, pickedGPS)); }}}/>}
  </>;
}

// The view padded by its own size each way, or null while the map has no size
// yet (then every marker is kept).
export function paddedMapBox(map:L.Map) {
  const size = map.getSize();
  if (!size.x || !size.y) return null;
  const bounds = map.getBounds();
  if (!bounds.isValid()) return null;
  const padded = bounds.pad(1);
  return {south:padded.getSouth(), north:padded.getNorth(), west:padded.getWest(), east:padded.getEast()};
}

// One media/cluster marker. Memoized with a cached icon and stable handlers,
// so re-rendering the map (zoom, reveal steps) leaves its DOM alone.
const ClusterMarker = memo(function ClusterMarker({lat, lng, icon, items, gps, onOpen, onMenu}:{lat:number; lng:number; icon:L.DivIcon; items:MapMedia[]; gps:string; onOpen:(items:MapMedia[])=>void; onMenu:(event:L.LeafletMouseEvent, gps:string)=>void}) {
  const position = useMemo<[number, number]>(() => [lat, lng], [lat, lng]);
  const eventHandlers = useMemo(() => ({click: () => onOpen(items), contextmenu: (event:L.LeafletMouseEvent) => onMenu(event, gps)}), [items, gps, onOpen, onMenu]);
  return <Marker position={position} icon={icon} eventHandlers={eventHandlers}/>;
});

// A drawn trajectory: line, travel-order numbers and direction arrows. Only
// redrawn when the trajectory, its colour, the zoom or the numbers toggle change.
const TrajectoryLayer = memo(function TrajectoryLayer({segment, drawKey, color, zoom, showNumbers}:{segment:TrajectorySegment; drawKey:number; color:string; zoom:number; showNumbers:boolean}) {
  const pathOptions = useMemo(() => ({color, weight: 3, opacity: 0.85}), [color]);
  const numbers = useMemo(() => {
    if (!showNumbers || segment.points.length < 2) return [];
    const spansDays = trajectorySpansDays(segment.times);
    return Array.from({length: segment.points.length - 1}, (_, edgeIndex) => {
      const a = segment.points[edgeIndex];
      const b = segment.points[edgeIndex + 1];
      return {edge: edgeIndex, position: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] as [number, number], icon: trajectoryNumberIcon(trajectoryStepLabel(edgeIndex + 1, segment.times[edgeIndex + 1], spansDays), color)};
    });
  }, [segment, color, showNumbers]);
  const arrows = useMemo(() => segment.points.length >= 2 ? trajectoryArrows(segment.points, zoom, showNumbers).map(arrow => ({...arrow, icon: trajectoryArrowIcon(arrow.angle, color)})) : [], [segment, zoom, showNumbers, color]);
  if (segment.points.length < 2) return null;
  return <>
    <Polyline positions={segment.points} pathOptions={pathOptions}/>
    {numbers.map(number => <Marker key={`${drawKey}-e${number.edge}`} position={number.position} icon={number.icon} interactive={false} keyboard={false}/>)}
    {arrows.map(arrow => <Marker key={`${drawKey}-a${arrow.edge}`} position={arrow.position} icon={arrow.icon} interactive={false} keyboard={false}/>)}
  </>;
});

const TRAJECTORY_COLORS = ["#f43f5e", "#3b82f6", "#22c55e", "#f59e0b", "#a855f7", "#14b8a6", "#ec4899", "#84cc16"];

const POI_CATEGORIES: {id:POICategory; label:string}[] = [
  {id:"food", label:"Food"},
  {id:"fuel_parking", label:"Fuel & parking"},
  {id:"lodging", label:"Hotels"},
  {id:"attraction", label:"Attractions"},
  {id:"health", label:"Health & ATMs"},
  {id:"shops", label:"Shops"},
];
const POI_COLORS: Record<POICategory, string> = {
  food:"#f97316", fuel_parking:"#0ea5e9", lodging:"#8b5cf6", attraction:"#e11d48", health:"#10b981", shops:"#f59e0b",
};
const POI_ICONS: Record<POICategory, string> = {
  food:"🍽", fuel_parking:"⛽", lodging:"🏨", attraction:"⭐", health:"✚", shops:"🛒",
};

function poiCategoriesLabel(selected:POICategory[]) {
  if (selected.length === 0) return "none";
  if (selected.length === POI_CATEGORIES.length) return "all";
  return `${selected.length}/${POI_CATEGORIES.length}`;
}

function POICategoryPanel({anchor, selected, onChange, onClose}:{anchor:HTMLElement; selected:POICategory[]; onChange:(next:POICategory[])=>void; onClose:()=>void}) {
  const ref = useRef<HTMLDivElement|null>(null);
  const [position, setPosition] = useState<{top:number; left:number}>(() => dropdownBelow(anchor, 0));
  useEffect(() => {
    const handler = (event:PointerEvent) => { if (ref.current && !ref.current.contains(event.target as Node) && !anchor.contains(event.target as Node)) onClose(); };
    const keyHandler = (event:KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    // Clamp the left edge once the real panel width is known, so the popup
    // cannot slide past the right edge of the viewport.
    const reposition = () => setPosition(dropdownBelow(anchor, ref.current?.offsetWidth ?? 0));
    window.addEventListener("resize", reposition);
    document.addEventListener("pointerdown", handler);
    document.addEventListener("keydown", keyHandler);
    reposition();
    return () => {
      window.removeEventListener("resize", reposition);
      document.removeEventListener("pointerdown", handler);
      document.removeEventListener("keydown", keyHandler);
    };
  }, [anchor, onClose]);
  function toggle(id:POICategory, checked:boolean) {
    onChange(checked ? [...selected, id] : selected.filter(c => c !== id));
  }
  return <div className="poi-cat-panel" ref={ref} role="dialog" aria-label="POI categories" style={{top:position.top, left:position.left}}
    onKeyDown={event => event.stopPropagation()}>
    {POI_CATEGORIES.map(cat => (
      <label key={cat.id} className="poi-cat-row">
        <input type="checkbox" checked={selected.includes(cat.id)} onChange={event => toggle(cat.id, event.target.checked)}/>
        <span className="poi-cat-swatch" style={{background:POI_COLORS[cat.id]}} aria-hidden="true">{POI_ICONS[cat.id]}</span>
        <span className="poi-cat-text">{cat.label}</span>
      </label>
    ))}
    <div className="poi-cat-actions">
      <button type="button" className="secondary" onClick={() => onChange(POI_CATEGORIES.map(c => c.id))} disabled={selected.length === POI_CATEGORIES.length}>Select all</button>
      <button type="button" className="secondary" onClick={() => onChange([])} disabled={selected.length === 0}>Clear</button>
    </div>
  </div>;
}

// Checkbox dropdown that picks which trajectories are drawn on the map. Nothing
// is shown until at least one trajectory is checked (none selected by default).
function TrajectoryFilterPanel({anchor, segments, selected, onChange, showNumbers, onShowNumbers, onClose}:{anchor:HTMLElement; segments:TrajectorySegment[]; selected:number[]; onChange:(next:number[])=>void; showNumbers:boolean; onShowNumbers:(show:boolean)=>void; onClose:()=>void}) {
  const ref = useRef<HTMLDivElement|null>(null);
  const [position, setPosition] = useState<{top:number; left:number}>(() => dropdownBelow(anchor, 0));
  useEffect(() => {
    const handler = (event:PointerEvent) => { if (ref.current && !ref.current.contains(event.target as Node) && !anchor.contains(event.target as Node)) onClose(); };
    const keyHandler = (event:KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    const reposition = () => setPosition(dropdownBelow(anchor, ref.current?.offsetWidth ?? 0));
    window.addEventListener("resize", reposition);
    document.addEventListener("pointerdown", handler);
    document.addEventListener("keydown", keyHandler);
    reposition();
    return () => {
      window.removeEventListener("resize", reposition);
      document.removeEventListener("pointerdown", handler);
      document.removeEventListener("keydown", keyHandler);
    };
  }, [anchor, onClose]);
  function toggle(index:number, checked:boolean) {
    onChange(checked ? [...selected, index] : selected.filter(i => i !== index));
  }
  return <div className="poi-cat-panel trajectory-filter-panel" ref={ref} role="dialog" aria-label="Trajectories" style={{top:position.top, left:position.left}}
    onKeyDown={event => event.stopPropagation()}>
    {segments.map((segment, index) => (
      <label key={index} className="poi-cat-row">
        <input type="checkbox" checked={selected.includes(index)} onChange={event => toggle(index, event.target.checked)}/>
        <span className="trajectory-swatch" style={{background:TRAJECTORY_COLORS[index % TRAJECTORY_COLORS.length]}} aria-hidden="true"/>
        <span className="poi-cat-text">{segment.name}</span>
      </label>
    ))}
    {selected.length > 0 && <label className="poi-cat-row trajectory-numbers-row" title="Show travel-order numbers along each trajectory">
      <input type="checkbox" checked={showNumbers} onChange={event => onShowNumbers(event.target.checked)}/>
      <span className="trajectory-numbers-swatch" aria-hidden="true">1</span>
      <span className="poi-cat-text">Numbers</span>
    </label>}
    <div className="poi-cat-actions">
      <button type="button" className="secondary" onClick={() => onChange(segments.map((_, index) => index))} disabled={selected.length === segments.length}>Select all</button>
      <button type="button" className="secondary" onClick={() => onChange([])} disabled={selected.length === 0}>Clear</button>
    </div>
  </div>;
}

// Each name is its own text node so the DOM translation pass can translate it.
function mapLayersLabel(active:(string|false)[]) {
  const on = active.filter((name):name is string => name !== false);
  return on.length === 0 ? "none" : on.map((name, index) => <Fragment key={name}>{index > 0 && ", "}{name}</Fragment>);
}

// Multi-select dropdown of the map's overlay switches (No GPS list, Map only,
// Walk, POI); stays open while toggling so several can be changed at once.
function MapLayersPanel({anchor, layers, onClose}:{anchor:HTMLElement; layers:{label:string; hint:string; checked:boolean; onChange:(checked:boolean)=>void}[]; onClose:()=>void}) {
  const ref = useRef<HTMLDivElement|null>(null);
  const [position, setPosition] = useState<{top:number; left:number}>(() => dropdownBelow(anchor, 0));
  useEffect(() => {
    const handler = (event:PointerEvent) => { if (ref.current && !ref.current.contains(event.target as Node) && !anchor.contains(event.target as Node)) onClose(); };
    const keyHandler = (event:KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    const reposition = () => setPosition(dropdownBelow(anchor, ref.current?.offsetWidth ?? 0));
    window.addEventListener("resize", reposition);
    document.addEventListener("pointerdown", handler);
    document.addEventListener("keydown", keyHandler);
    reposition();
    return () => {
      window.removeEventListener("resize", reposition);
      document.removeEventListener("pointerdown", handler);
      document.removeEventListener("keydown", keyHandler);
    };
  }, [anchor, onClose]);
  return <div className="poi-cat-panel map-layers-panel" ref={ref} role="dialog" aria-label="Map layers" style={{top:position.top, left:position.left}}
    onKeyDown={event => event.stopPropagation()}>
    {layers.map(layer => (
      <label key={layer.label} className="poi-cat-row" title={layer.hint}>
        <input type="checkbox" aria-label={layer.label} checked={layer.checked} onChange={event => layer.onChange(event.target.checked)}/>
        <span className="poi-cat-text">{layer.label}<small>{layer.hint}</small></span>
      </label>
    ))}
  </div>;
}

function MapToolIcon({name}:{name:"area"|"cancel"|"pin"}) {
  return <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    {name === "area" && <><rect x="4" y="4" width="16" height="16" rx="1" strokeDasharray="3 3"/><path d="M12 9v6M9 12h6"/></>}
    {name === "cancel" && <path d="M6 6l12 12M18 6L6 18"/>}
    {name === "pin" && <><path d="M12 21s-6-5.6-6-11a6 6 0 0 1 12 0c0 5.4-6 11-6 11z"/><circle cx="12" cy="10" r="2.2"/></>}
  </svg>;
}

export function TrajectoryDialog({item,onClose,onSetStart,onSetEnd,onSetName}:{item:MapMedia; onClose:()=>void; onSetStart:(item:MapMedia, start:boolean)=>void; onSetEnd:(item:MapMedia, end:boolean)=>void; onSetName?:(item:MapMedia, name:string)=>void}) {
  const [name, setName] = useState(item.trajectoryName ?? "");
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setName(item.trajectoryName ?? ""); setSaved(false); }, [item.id, item.trajectoryName]);
  async function saveName() {
    if (!onSetName) return;
    const value = name.trim();
    setBusy(true); setSaved(false);
    try { await onSetName(item, value); setSaved(true); onClose(); } finally { setBusy(false); }
  }
  async function toggle(kind:"start"|"end", value:boolean) {
    setBusy(true);
    try {
      if (kind === "start") await onSetStart(item, value);
      else await onSetEnd(item, value);
      onClose();
    } finally { setBusy(false); }
  }
  return <ModalBackdrop ariaLabel="Trajectory" onClick={event => closeOnBackdropClick(event as unknown as React.MouseEvent<HTMLDivElement>, onClose)}>
    <div className="card settings modal trajectory-dialog" onMouseDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
      <div className="panel-title"><h2>Trajectory</h2><button type="button" className="secondary" disabled={busy} onClick={onClose}>Close</button></div>
      <p className="muted"><strong>{item.name}</strong></p>
      <small className="muted">Start breaks a new segment here; end closes the segment after this point.</small>
      <div className="trajectory-dialog-row">
        <span>Start</span>
        {item.trajectoryStart
          ? <button type="button" className="secondary" disabled={busy} onClick={() => toggle("start", false)}>Unset start</button>
          : <button type="button" disabled={busy} onClick={() => toggle("start", true)}>Set as start</button>}
      </div>
      <div className="trajectory-dialog-row">
        <span>End</span>
        {item.trajectoryEnd
          ? <button type="button" className="secondary" disabled={busy} onClick={() => toggle("end", false)}>Unset end</button>
          : <button type="button" disabled={busy} onClick={() => toggle("end", true)}>Set as end</button>}
      </div>
      {onSetName && <form className="trajectory-dialog-name" onSubmit={event => { event.preventDefault(); void saveName(); }}>
        <label>Trajectory name<input aria-label="Trajectory name" placeholder="Trajectory name" value={name} disabled={busy} onChange={event => { setName(event.target.value); setSaved(false); }} /></label>
        <div className="action-row">
          <button type="submit" disabled={busy || !name.trim()}>Save</button>
        </div>
        {saved && <small className="success">Saved.</small>}
        {item.trajectoryName?.trim() && <small className="muted">{`Current: ${item.trajectoryName.trim()}`}</small>}
      </form>}
    </div>
  </ModalBackdrop>;
}

export function TrajectoryPopup(props:{item:MapMedia; onSetStart:(item:MapMedia, start:boolean)=>void; onSetEnd:(item:MapMedia, end:boolean)=>void; onSetName?:(item:MapMedia, name:string)=>void}) {
  return <TrajectoryDialog item={props.item} onClose={() => {}} onSetStart={props.onSetStart} onSetEnd={props.onSetEnd} onSetName={props.onSetName}/>;
}

export function TrajectoryNameDialog({item,onClose,onSave,onRemove,initialName,rename=false}:{item:Media; onClose:()=>void; onSave:(name:string)=>Promise<void>; onRemove?:()=>Promise<void>; initialName?:string; rename?:boolean}) {
  const [value, setValue] = useState(initialName ?? item.trajectoryName ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  useEffect(() => { setValue(initialName ?? item.trajectoryName ?? ""); setSaved(false); }, [item.id, item.trajectoryName, initialName]);
  async function submit(event:FormEvent) {
    event.preventDefault();
    const trimmed = value.trim();
    setBusy(true); setError(""); setSaved(false);
    try { await onSave(trimmed); setSaved(true); onClose(); }
    catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }
  async function remove() {
    if (!onRemove) return;
    setBusy(true); setError(""); setSaved(false);
    try { await onRemove(); onClose(); }
    catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }
  return <ModalBackdrop ariaLabel={`Name trajectory for ${item.name}`} onClick={event => closeOnBackdropClick(event as unknown as React.MouseEvent<HTMLDivElement>, onClose)}>
    <div className="card settings modal trajectory-name-modal" onMouseDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
      <div className="panel-title"><h2>{rename ? "Rename trajectory" : "New trajectory"}</h2><button type="button" className="secondary" disabled={busy} onClick={onClose}>Close</button></div>
      <ErrorPopup message={error} onClose={() => setError("")}/>
      <form onSubmit={submit}>
        <input aria-label="Trajectory name" placeholder="Trajectory name" value={value} disabled={busy} onChange={event => { setValue(event.target.value); setSaved(false); }} autoFocus />
        <div className="action-row">
          {onRemove && <button type="button" className="secondary" disabled={busy} onClick={() => void remove()}>Unset</button>}
          <button type="submit" disabled={busy}>{rename ? "Rename" : "Save"}</button>
        </div>
        {saved && <small className="success">Saved.</small>}
      </form>
    </div>
  </ModalBackdrop>;
}

export interface TrajectorySegment {
  points: [number, number][];
  // takenAt of the media at each point (same order as points).
  times: string[];
  start: MapMedia;
  ids: number[];
  name: string;
}

export function buildTrajectories(items:readonly MapMedia[]): TrajectorySegment[] {
  const ordered = items
    .map(item => ({item, gps: parseGPS(item.gps), time: item.takenAt ? Date.parse(item.takenAt) : NaN}))
    // A trajectoryStart/End flag changes the segmentation even when the marker
    // item itself has no GPS (e.g. a photo taken without a fix). Those flags
    // must survive the filter; only actual trajectory points need coordinates.
    .filter(entry => !Number.isNaN(entry.time) || entry.item.trajectoryStart || entry.item.trajectoryEnd)
    .sort((a, b) => {
      const ta = Number.isNaN(a.time) ? Infinity : a.time;
      const tb = Number.isNaN(b.time) ? Infinity : b.time;
      return ta - tb || a.item.id - b.item.id;
    });
  const segments: TrajectorySegment[] = [];
  let current: {points:[number,number][]; times:string[]; ids:number[]; start:MapMedia} | null = null;
  for (const {item, gps} of ordered) {
    if (item.trajectoryStart) {
      if (current !== null) segments.push(toSegment(current));
      current = {points: [], times: [], ids: [], start: item};
    }
    if (current === null) continue;
    if (gps !== null) {
      current.ids.push(item.id);
      current.points.push(gps);
      current.times.push(item.takenAt ?? "");
    }
    if (item.trajectoryEnd) {
      segments.push(toSegment(current));
      current = null;
    }
  }
  if (current !== null) segments.push(toSegment(current));
  return segments;
}

function toSegment(current:{points:[number,number][]; times:string[]; ids:number[]; start:MapMedia}): TrajectorySegment {
  const savedName = current.start.trajectoryName?.trim();
  const name = savedName || (current.start.takenAt ? formatDateTime(current.start.takenAt) : `Trajectory from ${current.start.name}`);
  return {points: current.points, times: current.times, ids: current.ids, start: current.start, name};
}

// Close in (zoom 18+ or the map's max zoom) only media at the very same
// coordinates share a marker: nearby points metres apart (e.g. a photo and a
// video taken at the same spot an hour later on a trajectory) stay separate.
export const EXACT_CLUSTER_ZOOM = 18;
export function clusterMedia(items:readonly MapMedia[], zoom:number, maxZoom = Infinity) {
  const exact = zoom >= Math.min(EXACT_CLUSTER_ZOOM, maxZoom);
  const cell = clusterCellSize(zoom);
  const grouped = new Map<string,{items:MapMedia[];lat:number;lng:number}>();
  for (const item of items) {
    const gps = parseGPS(item.gps);
    if (!gps) continue;
    const key = exact ? `${gps[0]},${gps[1]}` : `${Math.round(gps[0]/cell)},${Math.round(gps[1]/cell)}`;
    const existing = grouped.get(key) ?? {items:[], lat:0, lng:0};
    existing.items.push(item); existing.lat += gps[0]; existing.lng += gps[1];
    grouped.set(key, existing);
  }
  return [...grouped.entries()].map(([id, group]) => ({
    id, items:group.items, lat:group.lat/group.items.length, lng:group.lng/group.items.length
  }));
}

function clusterCellSize(zoom:number) {
  if (zoom >= 16) return 0.0001;
  if (zoom >= 13) return 0.002;
  if (zoom >= 10) return 0.01;
  if (zoom >= 7) return 0.05;
  if (zoom >= 4) return 0.5;
  return 5;
}

// Icons are cached: a marker handed a new icon object rebuilds its DOM, and a
// map re-renders its markers on every zoom and every progressive-reveal step.
const MAP_ICON_CACHE = new Map<string, L.DivIcon>();
function cachedIcon(key:string, make:()=>L.DivIcon) {
  let icon = MAP_ICON_CACHE.get(key);
  if (!icon) { icon = make(); MAP_ICON_CACHE.set(key, icon); }
  return icon;
}

export function clusterIcon(count:number) {
  return cachedIcon(`cluster:${count}`, () => L.divIcon({className:"cluster-marker", html:`<span>${count}</span>`, iconSize:[38,38], iconAnchor:[19,19]}));
}

function pickedPointIcon() {
  return L.divIcon({className:"picked-point-marker", html:"<span></span>", iconSize:[28,28], iconAnchor:[14,14]});
}

function searchedPointIcon() {
  return L.divIcon({className:"searched-point-marker", html:"<span></span>", iconSize:[30,30], iconAnchor:[15,15]});
}

export function mediaPointIcon(kind:"start"|"end"|"none" = "none") {
  return cachedIcon(`point:${kind}`, () => makeMediaPointIcon(kind));
}
function makeMediaPointIcon(kind:"start"|"end"|"none") {
  if (kind === "start") return L.divIcon({className:"media-point-marker trajectory-start-marker", html:"<span>⛳</span>", iconSize:[30,34], iconAnchor:[15,32]});
  if (kind === "end") return L.divIcon({className:"media-point-marker trajectory-end-marker", html:"<span>🏁</span>", iconSize:[30,34], iconAnchor:[15,32]});
  return L.divIcon({className:"media-point-marker", html:"<span></span>", iconSize:[30,30], iconAnchor:[15,15]});
}

// Number glyph marking travel order along a trajectory (1 = first point).
// Direction arrows along a trajectory: points are in taken-at order, so each
// edge's arrow points from the earlier item to the later one. The angle is
// taken in Web Mercator screen space (zoom-independent); edges shorter than
// the arrow on screen get none. With travel-order numbers on, the number sits
// at the edge's middle, so the arrow moves to three quarters and needs a
// longer edge to fit beside it.
export function trajectoryArrows(points:[number, number][], zoom:number, withNumbers:boolean) {
  const world = 256 * 2 ** zoom;
  const project = ([lat, lng]:[number, number]) => [
    (lng + 180) / 360 * world,
    (1 - Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360)) / Math.PI) / 2 * world,
  ];
  const along = withNumbers ? 0.75 : 0.5;
  const minLength = withNumbers ? 64 : 28;
  const arrows:{edge:number; position:[number, number]; angle:number}[] = [];
  for (let edge = 0; edge < points.length - 1; edge++) {
    const a = points[edge];
    const b = points[edge + 1];
    const [ax, ay] = project(a);
    const [bx, by] = project(b);
    if (Math.hypot(bx - ax, by - ay) < minLength) continue;
    arrows.push({
      edge,
      position:[a[0] + (b[0] - a[0]) * along, a[1] + (b[1] - a[1]) * along],
      angle:Math.atan2(by - ay, bx - ax) * 180 / Math.PI,
    });
  }
  return arrows;
}

function trajectoryArrowIcon(angle:number, color:string) {
  return L.divIcon({
    className:"trajectory-arrow-marker",
    html:`<svg viewBox="0 0 14 14" width="14" height="14" style="transform:rotate(${angle.toFixed(1)}deg)" aria-hidden="true"><path d="M2 2 L12 7 L2 12 L5 7 Z" fill="${color}" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"/></svg>`,
    iconSize:[14,14],
    iconAnchor:[7,7],
  });
}

// Travel-order step label: the step number and the time of the latest photo
// reached by that step (the edge's later point), with the date too when the
// trajectory spans several days, e.g. "3 · 14:05" or "3 · 12.07 14:05".
export function trajectoryStepLabel(step:number, takenAt:string|undefined, withDate:boolean, format:DateFormat = userDateFormat) {
  const date = takenAt ? new Date(takenAt) : null;
  if (!date || Number.isNaN(date.getTime())) return String(step);
  const twelveHour = format === "mdy" || format === "mdy-ss" || (format === "auto" && /[ap]\.?m/i.test(new Intl.DateTimeFormat(undefined, {timeStyle:"short"}).format(date)));
  const hours = date.getHours();
  const time = twelveHour ? `${hours % 12 || 12}:${pad2(date.getMinutes())} ${hours < 12 ? "AM" : "PM"}` : `${pad2(hours)}:${pad2(date.getMinutes())}`;
  if (!withDate) return `${step} · ${time}`;
  const day = format === "mdy" || format === "mdy-ss" ? `${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}`
    : format === "iso" ? `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
    : `${pad2(date.getDate())}.${pad2(date.getMonth() + 1)}`;
  return `${step} · ${day} ${time}`;
}

// Whether a trajectory's photos were taken on more than one (local) day.
export function trajectorySpansDays(times:readonly string[]) {
  const days = new Set(times.map(value => { const date = value ? new Date(value) : null; return date && !Number.isNaN(date.getTime()) ? date.toDateString() : ""; }).filter(Boolean));
  return days.size > 1;
}

function trajectoryNumberIcon(label:string, color:string) {
  const width = Math.max(24, 10 + label.length * 7);
  return L.divIcon({
    className:"trajectory-number-marker",
    html:`<span style="color:${color}">${label}</span>`,
    iconSize:[width, 24],
    iconAnchor:[width / 2, 12],
  });
}

function formatBytes(value:number) {
  if (value < 1024) return `${value} B`;
  if (value < 1048576) return `${(value/1024).toFixed(1)} KB`;
  return `${(value/1048576).toFixed(1)} MB`;
}

function formatTime(seconds:number) {
  const minutes = Math.floor(seconds / 60);
  const rest = Math.floor(seconds % 60).toString().padStart(2, "0");
  return `${minutes}:${rest}`;
}

function parseGPS(gps:string):[number,number]|null {
  const input = gps.trim();
  if (!input) return null;
  const fromURL = coordinatesFromGoogleMapsURL(input);
  if (fromURL) return fromURL;
  const at = input.lastIndexOf("@");
  if (at >= 0) {
    const match = input.slice(at + 1).match(/^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
    if (match) {
      const pair = validPair(Number(match[1]), Number(match[2]));
      if (pair) return pair;
    }
  }
  return parsePairText(input);
}

function validPair(lat:number, lng:number):[number,number]|null {
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? [lat, lng] : null;
}

// Splits "lat,lng" text into two coordinate groups, then parses each group as
// decimal degrees, degrees+decimal minutes (Google Maps' "N 050° 4.035" DMM),
// or degrees-minutes-seconds. Groups may carry a leading or trailing N/S/E/W
// hemisphere letter and decimal-degree values may use a comma or a space before
// the comma-free pair ("50.45 30.52", "50.45N 30.52E").
function parsePairText(raw:string):[number,number]|null {
  const text = raw.trim();
  if (!text) return null;
  const bySeparator = text.split(/[;,]+/).map(part => part.trim()).filter(Boolean);
  let groups: string[];
  if (bySeparator.length >= 2) {
    groups = bySeparator;
  } else {
    const spaceParts = text.split(/\s+/).filter(Boolean);
    if (spaceParts.length === 2 && parseDegreesToken(spaceParts[0]) != null && parseDegreesToken(spaceParts[1]) != null) {
      groups = spaceParts;
    } else {
      // A bare hemisphere letter begins a new group (Google's "N 050° 4.035").
      groups = [];
      let current: string[] = [];
      for (const part of spaceParts) {
        if (/^[NSEW]$/i.test(part) && current.length > 0) {
          groups.push(current.join(" "));
          current = [];
        }
        current.push(part);
      }
      if (current.length > 0) groups.push(current.join(" "));
    }
  }
  const parsed: number[] = [];
  for (const group of groups) {
    const value = parseDegreesToken(group);
    if (value != null) parsed.push(value);
    if (parsed.length === 2) break;
  }
  return parsed.length >= 2 ? validPair(parsed[0], parsed[1]) : null;
}

// Parses a single lat- or lng-style token. The numeric parts are counted: one
// value means decimal degrees ("50.45"), two mean degrees + decimal minutes
// ("050° 4.035" → 50 + 4.035/60), three mean DMS ("50°26'34.5"). A hemisphere
// letter or leading minus negates the result when S/W.
function parseDegreesToken(value:string):number|null {
  const token = value.trim();
  if (!token) return null;
  let body = token;
  let sign = 1;
  const leading = body.match(/^([NSEW])\s*/i);
  const trailing = body.match(/\s*([NSEW])$/i);
  if (leading?.[1]) { if (/[SW]/i.test(leading[1])) sign = -1; body = body.replace(/^[NSEW]\s*/i, ""); }
  else if (trailing?.[1]) { if (/[SW]/i.test(trailing[1])) sign = -1; body = body.replace(/\s*[NSEW]$/i, ""); }
  if (/^[-−]/.test(body)) { sign = -sign; body = body.slice(1).trim(); }
  const numbers = body.match(/\d+(?:\.\d+)?/g);
  if (!numbers || numbers.length === 0 || numbers.length > 3) return null;
  const parts = numbers.map(Number);
  const degrees = parts.length === 1 ? parts[0] : parts.length === 2 ? parts[0] + parts[1] / 60 : parts[0] + parts[1] / 60 + parts[2] / 3600;
  return Number.isFinite(degrees) ? sign * degrees : null;
}

// Extracts coordinates from shared Google Maps links and geo: URIs: ?q=/ll=/
// query= query params (coordinates may be DMM text or decimal), the trailing
// "@lat,lng,z" form, and "!3d…!4d…" place markers.
function coordinatesFromGoogleMapsURL(input:string):[number,number]|null {
  if (!/maps\.google|google\.com\/maps|goo\.gl|geo:/i.test(input)) return null;
  if (/^geo:/i.test(input)) {
    const coordPart = input.replace(/^geo:/i, "").split(/[?#]/)[0];
    const pair = parsePairText(coordPart);
    if (pair) return pair;
  }
  for (const key of ["q", "ll", "query"]) {
    const match = input.match(new RegExp(`[?&]${key}=([^&#]+)`));
    if (!match) continue;
    const pair = parsePairText(decodeURIComponent(match[1].replace(/\+/g, " ")));
    if (pair) return pair;
  }
  const at = input.lastIndexOf("@");
  if (at >= 0) {
    const match = input.slice(at + 1).match(/^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)(?:,\d+(?:\.\d+)?z?)?/i);
    if (match) {
      const pair = validPair(Number(match[1]), Number(match[2]));
      if (pair) return pair;
    }
  }
  const latRaw = input.match(/!3d(-?\d+(?:\.\d+)?)/);
  const lngRaw = input.match(/!4d(-?\d+(?:\.\d+)?)/);
  if (latRaw && lngRaw) {
    const pair = validPair(Number(latRaw[1]), Number(lngRaw[1]));
    if (pair) return pair;
  }
  return null;
}

function formatGPS(lat:number, lng:number) {
  return `${Number(lat.toFixed(6))},${Number(lng.toFixed(6))}`;
}

async function copyText(value:string) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }
  const input = document.createElement("textarea");
  input.value = value;
  input.style.position = "fixed";
  input.style.opacity = "0";
  document.body.appendChild(input);
  input.select();
  const copied = document.execCommand("copy");
  input.remove();
  if (!copied) throw new Error("copy failed");
}

// ---------------------------------------------------------------------------
// Native server gate (Capacitor builds)
//
// The Android/iOS app boots from bundled assets on a virtual origin, so the
// self-hosted server address cannot be assumed. Before anything else renders,
// ask for (or recall) the server base URL, verify it answers, and navigate the
// WebView there. From that point the app is same-origin with the API and the
// existing Strict/Secure cookie auth works unchanged.
// ---------------------------------------------------------------------------
const SERVER_URL_KEY = "ml.server.url";
// Most-recently-used list of servers the app has connected to. Stored on the
// bundled origin (the gate only ever runs there); SERVER_URL_KEY stays the
// last-used entry so boots keep auto-connecting to the preferred server.
// Entries carry a user-editable display name (empty falls back to the host).
const SERVER_LIST_KEY = "ml.server.list";
type SavedServer = {url:string; name:string};
type ServerState = {url:string; list:SavedServer[]};

// The remembered-server state must be readable from ANY origin the WebView
// visits: the bundled gate (https://localhost) records servers, but the login
// page that must display them is served from the user's self-hosted server.
// localStorage is origin-scoped, so the Android build persists the state in
// native SharedPreferences behind the MLServerStore bridge instead; the
// browser build and unit tests fall back to localStorage.
const serverStateBridge = () =>
  (window as unknown as {MLServerStore?:{getServerState?:()=>string; setServerState?:(json:string)=>void}}).MLServerStore;

function readServerState():ServerState {
  const bridge = serverStateBridge();
  if (bridge?.getServerState) {
    try {
      const raw:unknown = JSON.parse(bridge.getServerState() ?? "");
      if (raw && typeof raw === "object" && typeof (raw as ServerState).url === "string" && Array.isArray((raw as ServerState).list)) {
        return raw as ServerState;
      }
    } catch { /* corrupted native state -> empty */ }
    return {url:"", list:[]};
  }
  const url = localStorage.getItem(SERVER_URL_KEY) ?? "";
  let list:SavedServer[] = [];
  let raw:unknown[] = [];
  try {
    const parsed:unknown = JSON.parse(localStorage.getItem(SERVER_LIST_KEY) ?? "[]");
    if (Array.isArray(parsed)) raw = parsed;
  } catch { /* empty list */ }
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim()) {
      list.push({url:entry, name:""}); // legacy string entries
    } else if (entry && typeof entry === "object") {
      const record = entry as {url?:unknown; name?:unknown};
      if (typeof record.url === "string" && record.url.trim()) {
        list.push({url:record.url, name:typeof record.name === "string" ? record.name : ""});
      }
    }
  }
  // Upgrade installs that predate the list: the last-used server joins it.
  if (url && !list.some(server => server.url === url)) list = [{url, name:""}, ...list];
  return {url, list};
}

function writeServerState(state:ServerState) {
  const bridge = serverStateBridge();
  if (bridge?.setServerState) {
    bridge.setServerState(JSON.stringify(state));
    return;
  }
  localStorage.setItem(SERVER_URL_KEY, state.url);
  localStorage.setItem(SERVER_LIST_KEY, JSON.stringify(state.list));
}

function loadServerList():SavedServer[] {
  return readServerState().list;
}

function saveServerList(list:SavedServer[]) {
  writeServerState({url:readServerState().url, list});
}

function rememberServer(base:string) {
  const previous = readServerState();
  const known = previous.list.find(server => server.url === base);
  writeServerState({
    url:base,
    list:[{url:base, name:known?.name ?? ""}, ...previous.list.filter(server => server.url !== base)],
  });
}

function forgetServer(base:string) {
  const state = readServerState();
  writeServerState({
    url:state.url === base ? "" : state.url,
    list:state.list.filter(server => server.url !== base),
  });
}

// Drop the "always connect here" default without removing the server from the
// saved list (used by the connecting screen's "Change server" escape hatch).
function clearServerDefault() {
  writeServerState({url:"", list:readServerState().list});
}

function renameServer(url:string, name:string) {
  saveServerList(loadServerList().map(server => server.url === url ? {...server, name} : server));
}

// Bundled-origin gate URL with the picker forced, so the in-app login page can
// hand the user back to the remembered-server list even while a default server
// is saved (otherwise the gate would auto-connect straight past it).
function bundledGateURL():string {
  const origin = Capacitor.getPlatform() === "ios" ? "capacitor://localhost" : "https://localhost";
  return `${origin}/?change-server=1`;
}

function normalizeServerUrl(raw:string):string|null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (!parsed.host) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

const serverHost = (value:string) => {
  try { return new URL(value).host; } catch { return value; }
};

// Shared picker for every point that must list the remembered servers: the
// native gate on the bundled origin and the login page on a server origin.
// The pick action differs per context (probe+connect on the gate, direct
// navigation from the login page), the rename/forget handling does not.
function SavedServers({servers, onServersChanged, onPick}:{servers:SavedServer[]; onServersChanged:(servers:SavedServer[])=>void; onPick:(server:SavedServer)=>void}) {
  const [editing, setEditing] = useState<{url:string; name:string}|null>(null);
  if (servers.length === 0) return null;
  return <div className="server-list" aria-label="Saved servers">
    {servers.map(server => {
      const host = serverHost(server.url);
      const label = server.name || host;
      if (editing && editing.url === server.url) {
        return <div key={server.url} className="server-row joined-field">
          <label className="server-name-field">Name<input aria-label="Server name" value={editing.name} placeholder={host} onChange={event => setEditing({url:server.url, name:event.target.value})}/></label>
          <button type="button" className="server-icon joined-action" aria-label={`Save name for ${host}`} onClick={() => { renameServer(server.url, editing.name.trim()); onServersChanged(loadServerList()); setEditing(null); }}>✓</button>
          <button type="button" className="server-icon joined-action" aria-label={`Cancel rename of ${host}`} onClick={() => setEditing(null)}>✕</button>
        </div>;
      }
      return <div key={server.url} className="server-row joined-field">
        <button type="button" className="server-pick" onClick={() => onPick(server)}>
          <span title={label}>{label}</span>{server.name ? <small title={host}>{host}</small> : null}
        </button>
        <button type="button" className="server-icon joined-action" aria-label={`Rename ${label}`} onClick={() => setEditing({url:server.url, name:server.name})}>✎</button>
        <button type="button" className="server-icon joined-action" aria-label={`Forget ${label}`} onClick={() => { forgetServer(server.url); onServersChanged(loadServerList()); }}>✕</button>
      </div>;
    })}
  </div>;
}

// Overridden only by unit tests to exercise the picker without a device.
let nativeOverrideForTests:boolean|null = null;
// A tab left open across a deploy keeps running the old bundle, and its saves
// can write stale data back (e.g. an old library editor). Compare the bundle
// this page runs with the one the server now serves, on focus and every few
// minutes, and offer a reload when they differ.
const BUNDLE_SCRIPT = /\/assets\/index-[^"']+\.js/;
export function servedBundleChanged(currentSrc:string, html:string) {
  const served = html.match(BUNDLE_SCRIPT)?.[0];
  return Boolean(served && !currentSrc.endsWith(served));
}
function useNewBuildAvailable() {
  const [changed, setChanged] = useState(false);
  useEffect(() => {
    if (isNativeApp()) return;
    const current = Array.from(document.querySelectorAll<HTMLScriptElement>("script[src]"))
      .map(script => script.src).find(src => BUNDLE_SCRIPT.test(src));
    if (!current) return;
    let last = 0;
    const check = () => {
      if (document.visibilityState === "hidden" || Date.now() - last < 30_000) return;
      last = Date.now();
      fetch("/", {cache:"no-store", credentials:"same-origin"})
        .then(response => response.ok ? response.text() : "")
        .then(html => { if (servedBundleChanged(current, html)) setChanged(true); })
        .catch(() => { /* offline: try again later */ });
    };
    const timer = window.setInterval(check, 5 * 60_000);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", check); document.removeEventListener("visibilitychange", check); };
  }, []);
  return changed;
}

export function setNativePlatformForTests(value:boolean|null) { nativeOverrideForTests = value; }

const isNativeApp = () => nativeOverrideForTests ?? Capacitor.isNativePlatform();

// The Capacitor WebView boots from a bundled https://localhost (Android) or
// capacitor://localhost (iOS) origin. Once it has navigated to the self-hosted
// server the location is that server's own origin and this is false.
function isBundledOrigin():boolean {
  let origin = "";
  try { origin = window.location.origin || `${window.location.protocol}//${window.location.hostname}`; } catch { /* no location */ }
  return /^(https?:\/\/|capacitor:\/\/)localhost($|[:/])/.test(origin);
}

function useNativeServerGate():ReactNode|null {
  const native = isNativeApp();
  const [mode, setMode] = useState<"idle"|"form"|"connecting">("idle");
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [servers, setServers] = useState<SavedServer[]>([]);
  // The gate only belongs on the bundled Capacitor origin. Once the WebView has
  // navigated to the self-hosted server, the page is same-origin with the API
  // and the app must render directly — otherwise the gate would re-arm on that
  // origin and loop reloading into the server-address form.
  const bundledOrigin = isBundledOrigin();
  const forcedPicker = bundledOrigin && new URLSearchParams(window.location.search).has("change-server");
  useEffect(() => {
    if (!native || !bundledOrigin) return;
    const saved = readServerState().url;
    setServers(loadServerList());
    if (forcedPicker || !saved) {
      setMode("form");
      return;
    }
    setUrl(saved);
    setMode("connecting");
    void connect(saved);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [native]);
  async function connect(raw:string) {
    const base = normalizeServerUrl(raw);
    if (!base) {
      setError("Enter a valid server address");
      setMode("form");
      return;
    }
    setMode("connecting");
    setError("");
    console.log(`ML connect: probing ${base}/api/v1/setup`);
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(`${base}/api/v1/setup`, {signal:controller.signal});
      console.log(`ML connect: setup responded ${response.status}`);
      if (!response.ok) throw new Error(`server responded ${response.status}`);
      rememberServer(base);
      setServers(loadServerList());
      console.log(`ML connect: navigating to ${base}`);
      window.location.replace(base);
    } catch (cause) {
      console.error(`ML connect: failed — ${(cause as Error).message}`, cause);
      setError(cause instanceof DOMException && cause.name === "AbortError"
        ? "No answer from the server (timeout)"
        : `Cannot reach server: ${(cause as Error).message}`);
      setMode("form");
    } finally {
      window.clearTimeout(timeout);
    }
  }
  if (!native || !bundledOrigin || mode === "idle") return null;
  if (mode === "connecting") {
    const host = serverHost(url);
    const knownName = servers.find(server => server.url === url)?.name;
    return <main className="center"><div className="card login" role="status">
      <h1>Media Library</h1>
      <p className="muted">Connecting to <strong>{knownName || host}</strong>…</p>
      <button type="button" className="secondary" onClick={() => { clearServerDefault(); setMode("form"); }}>Change server</button>
    </div></main>;
  }
  return <main className="center"><form className="card login" onSubmit={event => { event.preventDefault(); void connect(url); }}>
    <h1>Media Library</h1>
    <p className="muted">Where is your library hosted?</p>
    <SavedServers servers={servers} onServersChanged={setServers} onPick={server => void connect(server.url)}/>
    <label>Server address<input value={url} onChange={event => setUrl(event.target.value)} type="url" inputMode="url" autoComplete="url"
      placeholder="https://media.example.com" required/></label>
    <ErrorPopup message={error} onClose={() => setError("")}/>
    <button type="submit">Connect</button>
  </form></main>;
}
