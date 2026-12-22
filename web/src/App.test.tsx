import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { readFileSync } from "node:fs";
import L from "leaflet";
import { servedBundleChanged, App, clearAdjustCacheForTests, clusterIcon, mediaPointIcon, paddedMapBox, fuzzyKeyScore, ErrorPopup, loadMapView, nearestShown, zoomedZoneCenter, saveMapView, firstGeotaggedItem, POPUP_TIMEOUT_MS, fitTurned, mapyTileUrl, parseFolderReference, placeCardMenu, resetFolderEntriesCache, resetTimelineMediaCacheForTests, setNativePlatformForTests, stopVideoDownload, TrajectoryNameDialog, TrajectoryPopup, useBufferedFolderEntries } from "./App";
import { mockApi, resetMockApi } from "./test-support/api-mock";

// Parses a top-level CSS rule block for the given selector and returns its
// declared z-index. Used to guard the stacking order that keeps the portaled
// selection lists above the modal backdrop.
function cssZIndex(selector:string):number {
  const css = readFileSync("src/styles.css", "utf8");
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const block = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
  const match = block.match(/z-index:\s*(-?\d+)/);
  return match ? Number(match[1]) : NaN;
}

// The API client is mocked at the module boundary only, but the replacement is
// a fully functional in-memory backend (see ./test-support/api-mock): stateful
// CRUD, derived stats and realistic URL builders instead of per-test stubs.
vi.mock("./api", async () => {
  const {mockApi} = await import("./test-support/api-mock");
  return {api:mockApi, MAX_VIDEO_THUMBNAILS:100};
});

beforeAll(() => {
  HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined) as any;
  window.scrollTo = vi.fn() as any;
  // jsdom throws "not implemented" on the real one; default to confirming.
  window.confirm = vi.fn(() => true);
});

beforeEach(() => {
  clearAdjustCacheForTests();
  // Restores both the in-memory backend state and every method's default
  // implementation, so per-test overrides cannot leak between tests.
  resetMockApi();
  resetFolderEntriesCache();
  resetTimelineMediaCacheForTests();
  (window as any).matchMedia = undefined;
  localStorage.clear();
  sessionStorage.clear();
  delete document.documentElement.dataset.theme;
  document.documentElement.style.fontSize = "";
});

afterEach(() => {
  cleanup();
  // Restores prototype spies (getBoundingClientRect, media stubs, confirms).
  vi.restoreAllMocks();
});

// Custom comboboxes render their selection list inside a portal on document.body;
// picking a value is one click to open the list, then one click on the option.
function pickOption(combobox:HTMLElement, optionName:string) {
  fireEvent.click(combobox);
  const listbox = screen.getByRole("listbox");
  fireEvent.click(within(listbox).getByRole("option", {name:optionName}));
}

// The map's No GPS / Map only / Walk / POI switches live in the Layers dropdown.
function mapLayer(name:string) {
  if (!screen.queryByRole("dialog", {name:"Map layers"})) fireEvent.click(screen.getByRole("button", {name:/^Layers/}));
  return within(screen.getByRole("dialog", {name:"Map layers"})).getByRole("checkbox", {name});
}

test("shows login for an unauthenticated visitor", async () => {
  render(<MemoryRouter><App/></MemoryRouter>);
  expect(await screen.findByRole("button", {name:"Sign in"})).toBeInTheDocument();
  expect(screen.getByLabelText("Password")).toHaveAttribute("autocomplete", "current-password");
  expect(screen.getByLabelText("Login")).toHaveAttribute("autocomplete", "username");
});

test("unknown frontend route shows a 404 fallback", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  render(<MemoryRouter initialEntries={["/missing/page"]}><App/></MemoryRouter>);
  expect(await screen.findByRole("heading", {name:"Page not found"})).toBeInTheDocument();
  expect(screen.getByText("/missing/page")).toBeInTheDocument();
  expect(screen.getByRole("link", {name:"Open libraries"})).toHaveAttribute("href", "/");
  expect(mockApi.libraries).not.toHaveBeenCalled();
});

test("settings navigation opens thumbnail subsection and shows video thumbnail settings", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("Admin panel menu"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"Thumbnails"}));
  expect(await screen.findByRole("heading", {name:"Admin panel"})).toBeInTheDocument();
  expect(screen.getByRole("button", {name:"Thumbnails"})).toBeInTheDocument();
  expect(screen.getByText("Video thumbnails")).toBeInTheDocument();
  expect(screen.getByLabelText("Max thumbnails")).toHaveValue(100);
  expect(screen.getByLabelText("Minimum interval, seconds")).toHaveValue(120);
});

test("settings navigation exposes network mail and timeout subsections", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("Admin panel menu"));
  expect(await screen.findByRole("menuitem", {name:"Network"})).toBeInTheDocument();
  expect(screen.getByRole("menuitem", {name:"Mail"})).toBeInTheDocument();
  expect(screen.getByRole("menuitem", {name:"Jobs"})).toBeInTheDocument();
  fireEvent.click(screen.getByRole("menuitem", {name:"Network"}));
  expect(await screen.findByRole("heading", {name:"Network"})).toBeInTheDocument();
  expect(screen.getByLabelText("Enable HTTP")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Mail"}));
  expect(await screen.findByRole("heading", {name:"Mail"})).toBeInTheDocument();
  expect(screen.getByLabelText("SMTP host")).toHaveValue("");
  fireEvent.click(screen.getByRole("button", {name:"Jobs"}));
  expect(await screen.findByRole("heading", {name:"Jobs", level:2})).toBeInTheDocument();
  expect(screen.getByLabelText("Remove inactive jobs after, minutes")).toHaveValue(10);
});

test("admin hidden folders: list with links, show again, hide from a pasted folder link", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  let hidden = [{id:2397, name:"private", libraryId:3, libraryName:"Family", relativePath:"family/2021/private"}];
  mockApi.hiddenFolders.mockImplementation(async () => hidden.map(item => ({...item})));
  mockApi.setFolderShowAsChild.mockImplementation(async (id:number, show:boolean) => {
    if (show) hidden = hidden.filter(item => item.id !== id);
    else hidden = [...hidden, {id, name:"trip", libraryId:3, libraryName:"Family", relativePath:"family/trip"}];
  });
  render(<MemoryRouter initialEntries={["/admin?section=hidden"]}><App/></MemoryRouter>);
  expect(await screen.findByRole("heading", {name:"Hidden folders", level:2})).toBeInTheDocument();
  expect(await screen.findByText("family/2021/private")).toBeInTheDocument();
  expect(screen.getByRole("link", {name:"Open"})).toHaveAttribute("href", "/library/3/folder/2397");
  expect(screen.getByRole("link", {name:"Timeline"})).toHaveAttribute("href", "/library/3/timeline/2397");
  expect(screen.getByRole("link", {name:"Map"})).toHaveAttribute("href", "/map?library=3&folder=2397");
  fireEvent.click(screen.getByRole("button", {name:"Show in parent"}));
  await waitFor(() => expect(mockApi.setFolderShowAsChild).toHaveBeenCalledWith(2397, true));
  expect(await screen.findByText("No hidden folders.")).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Folder link or id"), {target:{value:"http://192.168.13.1:8099/library/3/timeline/2421?x=1"}});
  fireEvent.click(screen.getByRole("button", {name:"Hide folder"}));
  await waitFor(() => expect(mockApi.setFolderShowAsChild).toHaveBeenCalledWith(2421, false));
  expect(await screen.findByText("family/trip")).toBeInTheDocument();
  expect(screen.getByLabelText("Folder link or id")).toHaveValue("");
  fireEvent.change(screen.getByLabelText("Folder link or id"), {target:{value:"not a folder"}});
  fireEvent.click(screen.getByRole("button", {name:"Hide folder"}));
  expect(await screen.findByRole("alert")).toHaveTextContent("Enter a folder link or id");
  expect(mockApi.setFolderShowAsChild).toHaveBeenCalledTimes(2);
});

test("admins hide a folder from its parent right in the folder view; regular users have no such item", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:21, name:"Private", relativePath:"Photos/Private", type:"folder"},
    {id:22, name:"Trip", relativePath:"Photos/Trip", type:"folder"}
  ], chain:[{id:20, parentId:-1, relativePath:"Photos", name:"Photos"}]});
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  try {
    const first = render(<MemoryRouter initialEntries={["/library/1/folder/20"]}><App/></MemoryRouter>);
    await screen.findByText("Private");
    fireEvent.click(screen.getByRole("button", {name:"Folder menu Private"}));
    fireEvent.click(await screen.findByRole("menuitem", {name:"Hide from parent…"}));
    expect(confirm.mock.calls[0][0]).toContain(`Hide folder "Private" from its parent?`);
    await waitFor(() => expect(mockApi.setFolderShowAsChild).toHaveBeenCalledWith(21, false));
    await waitFor(() => expect(screen.queryByText("Private")).not.toBeInTheDocument());
    expect(screen.getByText("Trip")).toBeInTheDocument();
    first.unmount();
    mockApi.me.mockResolvedValue({id:2, login:"alice", role:"regular"});
    render(<MemoryRouter initialEntries={["/library/1/folder/20"]}><App/></MemoryRouter>);
    await screen.findByText("Private");
    fireEvent.click(screen.getByRole("button", {name:"Folder menu Private"}));
    await screen.findByRole("menuitem", {name:"Download as ZIP"});
    expect(screen.queryByRole("menuitem", {name:"Hide from parent…"})).not.toBeInTheDocument();
  } finally {
    confirm.mockRestore();
  }
});

test("card menus open below, flip above near the bottom, and scroll when taller than the screen", () => {
  const anchor = (top:number) => ({top, bottom:top + 38, left:300, right:338});
  // Fits below.
  expect(placeCardMenu(anchor(100), 180, 200, 1200, 800)).toEqual({top:142, left:300});
  // A card at the bottom: opens above the ⋮ button instead of running off screen.
  expect(placeCardMenu(anchor(700), 180, 200, 1200, 800)).toEqual({top:496, left:300});
  // Taller than the space both ways: pinned inside the viewport with a max height.
  expect(placeCardMenu(anchor(300), 180, 900, 1200, 800)).toEqual({top:8, left:300, maxHeight:784});
  // Kept on screen horizontally near the right edge.
  expect(placeCardMenu({top:100, bottom:138, left:1150, right:1188}, 180, 200, 1200, 800).left).toBe(1012);
});

test("folder references parse links, map links and ids", () => {
  expect(parseFolderReference("2397")).toBe(2397);
  expect(parseFolderReference(" /library/3/folder/2397 ")).toBe(2397);
  expect(parseFolderReference("http://nas:8099/library/3/timeline/2421")).toBe(2421);
  expect(parseFolderReference("/map?library=3&folder=77")).toBe(77);
  expect(parseFolderReference("/library/3")).toBeNull();
  expect(parseFolderReference("0")).toBeNull();
  expect(parseFolderReference("")).toBeNull();
});

test("all backend settings have visible admin controls", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin?section=network"]}><App/></MemoryRouter>);
  expect(await screen.findByLabelText("Enable HTTP")).toBeInTheDocument();
  fireEvent.click(screen.getByLabelText("Enable HTTPS with Let’s Encrypt"));
  expect(await screen.findByLabelText("Public DNS name")).toBeInTheDocument();
  expect(screen.getByLabelText("Let’s Encrypt email")).toBeInTheDocument();
  expect(screen.getByLabelText("Certificate expires")).toHaveValue("Not installed yet");

  fireEvent.click(screen.getByRole("button", {name:"Mail"}));
  expect(await screen.findByLabelText("SMTP host")).toBeInTheDocument();
  expect(screen.getByLabelText("SMTP port")).toBeInTheDocument();
  expect(screen.getByLabelText("From address")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", {name:"Thumbnails"}));
  expect(await screen.findByLabelText("Width")).toBeInTheDocument();
  expect(screen.getByLabelText("Height")).toBeInTheDocument();
  expect(screen.getByLabelText("First thumbnail, seconds")).toBeInTheDocument();
  expect(screen.getByLabelText("Max thumbnails")).toBeInTheDocument();
  expect(screen.getByLabelText("Minimum interval, seconds")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", {name:"Jobs"}));
  expect(await screen.findByLabelText("Worker pool size")).toBeInTheDocument();
  expect(screen.getByLabelText("Remove inactive jobs after, minutes")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", {name:"Logs"}));
  expect(await screen.findByRole("combobox", {name:"Logging level"})).toBeInTheDocument();
  expect(screen.getByLabelText("Rotate after, MB")).toBeInTheDocument();
  expect(screen.getByLabelText("Keep rotated files")).toBeInTheDocument();
  expect(screen.getByLabelText("Keep logs, days")).toBeInTheDocument();
});

test("HTTPS controls are hidden when the gateway is not enabled", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.settings.mockResolvedValue({
    httpEnabled:true, httpsEnabled:false, publicDns:"", acmeEmail:"", httpsCertificateExpiresAt:"", httpsGatewayEnabled:false,
    thumbnailWidth:480, thumbnailHeight:360, videoThumbnailFirstSeconds:5, videoThumbnailMaxCount:100, videoThumbnailMinIntervalSeconds:120, workerPoolSize:4,
    sessionMaxAgeHours:720, finishedJobRetentionMinutes:10, logLevel:"I", logRotateMaxSizeMB:10, logRotateMaxBackups:5, logRotateMaxAgeDays:30,
    smtpHost:"", smtpPort:587, smtpUsername:"", smtpPassword:"", smtpFrom:"", mapTileProviders:{carto:{apiKey:""}}
  });
  render(<MemoryRouter initialEntries={["/admin?section=network"]}><App/></MemoryRouter>);
  expect(await screen.findByLabelText("Enable HTTP")).toBeInTheDocument();
  expect(screen.queryByLabelText("Enable HTTPS with Let’s Encrypt")).not.toBeInTheDocument();
  expect(screen.getByText(/optional gateway container is not enabled/)).toBeInTheDocument();
});

test("settings navigation opens libraries section", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("Admin panel menu"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"Libraries"}));
  expect(await screen.findByRole("heading", {name:"Admin panel"})).toBeInTheDocument();
  expect(screen.getByRole("button", {name:"Libraries"})).toBeInTheDocument();
  expect(screen.getByText("Family")).toBeInTheDocument();
});

test("library tile edit dialog shows statistics in a tab-independent footer", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  let resolveStats:(value:{images:number; videos:number; documents:number}) => void = () => {};
  mockApi.libraryStats.mockReturnValueOnce(new Promise(resolve => { resolveStats = resolve; }));
  render(<MemoryRouter><App/></MemoryRouter>);
  expect(await screen.findByRole("link", {name:"Open library Family"})).toBeInTheDocument();
  fireEvent.click(screen.getByLabelText("Edit library Family"));
  const dialog = await screen.findByRole("dialog", {name:"Library actions Family"});
  expect(within(dialog).getByText("Loading statistics…")).toBeInTheDocument();
  resolveStats({images:10, videos:2, documents:0});
  await waitFor(() => expect(within(dialog).getByText(/Images: 10 · Videos: 2 · Documents: 0/)).toBeInTheDocument());
  // The statistics line lives in the dialog footer, so it stays visible
  // whichever tab is open.
  fireEvent.click(within(dialog).getByRole("tab", {name:"Rights per users"}));
  expect(within(dialog).getByRole("group", {name:"Read access"})).toBeInTheDocument();
  expect(within(dialog).getByText(/Images: 10 · Videos: 2 · Documents: 0/)).toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole("tab", {name:"Root folders"}));
  expect(within(dialog).getByText(/Images: 10 · Videos: 2 · Documents: 0/)).toBeInTheDocument();
});

test("item menu closes on outside click", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.entries.mockResolvedValue([{id:20, name:"Photos", relativePath:"Photos", type:"folder"}]);
  render(<MemoryRouter initialEntries={["/library/1"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("Folder menu Photos"));
  expect(await screen.findByRole("menuitem", {name:"Refresh items"})).toBeInTheDocument();
  fireEvent.mouseDown(document.body);
  await waitFor(() => expect(screen.queryByRole("menuitem", {name:"Refresh items"})).not.toBeInTheDocument());
});

test("library dots open the actions dialog instead of a menu", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin?section=libraries"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("Edit library Family"));
  expect(await screen.findByRole("dialog", {name:"Library actions Family"})).toBeInTheDocument();
  expect(document.querySelector(".item-submenu")).toBeNull();
  // Delete is a row button, never a menu action.
  expect(document.querySelector(".dialog-footer")).not.toBeNull();
  fireEvent.click(screen.getByRole("button", {name:"Close"}));
  expect(screen.queryByRole("dialog", {name:"Library actions Family"})).not.toBeInTheDocument();
  const row = (await screen.findByText("Family")).closest(".library-row") as HTMLElement;
  expect(within(row).getByRole("button", {name:"Delete"})).toBeInTheDocument();
  expect(within(row).queryByRole("menuitem")).not.toBeInTheDocument();
});

test("library dialog hides admin-only tabs and actions from regular users", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.libraries.mockResolvedValue([{id:1, name:"Family", roots:[{id:10, path:"/media/family/photos"}]}]);
  render(<MemoryRouter><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("Edit library Family"));
  const dialog = await screen.findByRole("dialog", {name:"Library actions Family"});
  expect(within(dialog).queryByRole("tab")).not.toBeInTheDocument();
  expect(within(dialog).queryByRole("button", {name:"Save changes"})).not.toBeInTheDocument();
  expect(within(dialog).queryByRole("button", {name:"Delete"})).not.toBeInTheDocument();
  // The statistics footer stays, since every reader can see it.
  await waitFor(() => expect(within(dialog).getByText(/Images:/)).toBeInTheDocument());
});

test("favorite views page keeps the create editor as a separate panel above the list", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.favoriteViews.mockResolvedValue([{id:30, name:"Best", count:1}]);
  mockApi.createFavoriteView.mockResolvedValue({id:99, name:"Holiday 2026", count:0});
  const {container} = render(<MemoryRouter initialEntries={["/favorites"]}><App/></MemoryRouter>);
  await screen.findByText("Best");
  const form = container.querySelector("form.inline-create");
  expect(form).not.toBeNull();
  expect(form!.querySelector("input")).not.toBeNull();
  // editor renders before (and detached from) the list of views
  const table = container.querySelector(".library-table");
  expect(table).not.toBeNull();
  expect(form!.compareDocumentPosition(table!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.change(form!.querySelector("input")!, {target:{value:"Holiday 2026"}});
  fireEvent.submit(form!);
  expect(await screen.findByText("Holiday 2026")).toBeInTheDocument();
});

test("library tile links into the library without a per-library map button", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter><App/></MemoryRouter>);
  const openLink = await screen.findByRole("link", {name:"Open library Family"});
  expect(openLink).toHaveAttribute("href", "/library/1");
  expect(screen.queryByRole("link", {name:"Map of library Family"})).not.toBeInTheDocument();
  expect(screen.queryByText(/folders ·/)).not.toBeInTheDocument();
});

test("admin library list keeps statistics out of the row menu and inside the edit dialog", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.libraryStats.mockResolvedValue({images:10, videos:2, documents:0});
  render(<MemoryRouter initialEntries={["/admin?section=libraries"]}><App/></MemoryRouter>);
  await screen.findByRole("heading", {name:"Libraries"});
  expect(await screen.findByText("Family")).toBeInTheDocument();
  expect(document.body.querySelector(".folder-stats-inline")).not.toBeInTheDocument();
  fireEvent.click(screen.getByLabelText("Edit library Family"));
  const dialog = await screen.findByRole("dialog", {name:"Library actions Family"});
  await waitFor(() => expect(within(dialog).getByText(/Images: 10 · Videos: 2/)).toBeInTheDocument());
  expect(within(dialog).getByText(/Images: 10/).closest(".dialog-footer")).not.toBeNull();
});

test("admin can move a single root path from the dialog without starting a scan", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin?section=libraries"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("Edit library Family"));
  const dialog = await screen.findByRole("dialog", {name:"Library actions Family"});
  fireEvent.click(within(dialog).getByRole("button", {name:"Move path…"}));
  const moveDialog = await screen.findByRole("dialog", {name:"Move root path /media/family/photos"});
  expect(within(moveDialog).getByLabelText("Old base path")).toHaveValue("/media/family/photos");
  fireEvent.change(within(moveDialog).getByLabelText("New base path"), {target:{value:"/media/moved/family"}});
  fireEvent.click(within(moveDialog).getByRole("button", {name:"Update database paths"}));
  await waitFor(() => expect(mockApi.moveLibraryPath).toHaveBeenCalledWith(1, {oldPath:"/media/family/photos", newPath:"/media/moved/family"}));
  expect(mockApi.deleteLibrary).not.toHaveBeenCalled();
  expect(mockApi.scanLibrary).not.toHaveBeenCalled();
  expect(await within(dialog).findByText("Updated 1 folder paths and 1 media paths. No scan was started.")).toBeInTheDocument();
  // The moved root is reflected in the dialog, not by rewriting the whole library.
  expect(within(dialog).getByLabelText("Root path")).toHaveValue("/media/moved/family");
});

test("library dialog never re-points an existing root path by typing, only Move path does", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin?section=libraries"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("Edit library Family"));
  const dialog = await screen.findByRole("dialog", {name:"Library actions Family"});
  // An existing root is read-only: editing it through updateLibrary would add a
  // second empty root and orphan the old subtree, so only Move path may change it.
  expect(within(dialog).getByLabelText("Root path")).toHaveAttribute("readonly");
  expect(within(dialog).queryByRole("button", {name:"Browse"})).not.toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole("button", {name:"Add root folder"}));
  const paths = within(dialog).getAllByLabelText("Root path");
  expect(paths).toHaveLength(2);
  // A root added in this dialog is still free to be typed and browsed.
  expect(paths[1]).not.toHaveAttribute("readonly");
  expect(within(dialog).getByRole("button", {name:"Browse"})).toBeInTheDocument();
  fireEvent.change(paths[1], {target:{value:"/media/new-root"}});
  fireEvent.click(within(dialog).getByRole("button", {name:"Save changes"}));
  await waitFor(() => expect(mockApi.updateLibrary).toHaveBeenCalledWith(1, expect.objectContaining({
    roots: [expect.objectContaining({path:"/media/family/photos"}), expect.objectContaining({path:"/media/new-root"})]
  })));
});

test("library dialog starts from the stored roots, not a stale list, and scans added roots", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  // The admin list was loaded before a second root was saved elsewhere.
  mockApi.libraries
    .mockResolvedValueOnce([{id:1, name:"Family", roots:[{id:10, path:"/media/family/photos"}]}])
    .mockResolvedValue([{id:1, name:"Family", roots:[{id:10, path:"/media/family/photos"}, {id:11, path:"/media/family/videos"}]}]);
  render(<MemoryRouter initialEntries={["/admin?section=libraries"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("Edit library Family"));
  const dialog = await screen.findByRole("dialog", {name:"Library actions Family"});
  await waitFor(() => expect(within(dialog).getAllByLabelText("Root path")).toHaveLength(2));
  fireEvent.click(within(dialog).getByRole("button", {name:"Add root folder"}));
  fireEvent.change(within(dialog).getAllByLabelText("Root path")[2], {target:{value:"/media/family/new"}});
  fireEvent.click(within(dialog).getByRole("button", {name:"Save changes"}));
  await waitFor(() => expect(mockApi.updateLibrary).toHaveBeenCalledWith(1, expect.objectContaining({
    roots: [{path:"/media/family/photos"}, {path:"/media/family/videos"}, {path:"/media/family/new"}]
  })));
  await waitFor(() => expect(mockApi.scanLibrary).toHaveBeenCalledWith(1));
});

test("folder picker opens a pasted path and adds checked subfolders as roots", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.filesystem.mockImplementation(async (path:string) => path === "/media/data1/0ira"
    ? {path:"/media/data1/0ira", parent:"/media/data1", directories:[
        {name:"a", path:"/media/data1/0ira/a"}, {name:"b", path:"/media/data1/0ira/b"}, {name:"c", path:"/media/data1/0ira/c"}]}
    : {path:"/media", parent:"", directories:[]});
  render(<MemoryRouter initialEntries={["/admin?section=libraries"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Add"}));
  const dialog = await screen.findByRole("dialog", {name:"Add library"});
  fireEvent.click(within(dialog).getByRole("button", {name:"Browse"}));
  const picker = await screen.findByRole("dialog", {name:"Choose root folder"});
  fireEvent.change(within(picker).getByLabelText("Folder path"), {target:{value:" /media/data1/0ira "}});
  fireEvent.click(within(picker).getByRole("button", {name:"Open"}));
  await waitFor(() => expect(mockApi.filesystem).toHaveBeenCalledWith("/media/data1/0ira"));
  fireEvent.click(await within(picker).findByLabelText("Check a"));
  fireEvent.click(within(picker).getByLabelText("Check c"));
  expect(within(picker).getByText("2 folders checked")).toBeInTheDocument();
  fireEvent.click(within(picker).getByRole("button", {name:"Add checked"}));
  await waitFor(() => expect(screen.queryByRole("dialog", {name:"Choose root folder"})).not.toBeInTheDocument());
  const paths = within(dialog).getAllByLabelText("Root path").map(input => (input as HTMLInputElement).value);
  expect(paths).toEqual(["/media/data1/0ira/a", "/media/data1/0ira/c"]);
});

test("a deploy that serves a different bundle is detected for the reload banner", () => {
  const html = '<script type="module" crossorigin src="/assets/index-NEW123.js"></script>';
  expect(servedBundleChanged("http://nas:8099/assets/index-OLD999.js", html)).toBe(true);
  expect(servedBundleChanged("http://nas:8099/assets/index-NEW123.js", html)).toBe(false);
  expect(servedBundleChanged("http://nas:8099/assets/index-OLD999.js", "<html>offline</html>")).toBe(false);
});

test("authenticated header renders user menu and clicking logout logs out", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter><App/></MemoryRouter>);
  const userMenu = await screen.findByLabelText("User menu");
  expect(userMenu).toHaveTextContent("admin");
  expect(screen.queryByText("User: admin")).not.toBeInTheDocument();
  fireEvent.click(userMenu);
  const logoutButton = await screen.findByRole("menuitem", {name:"Logout"});
  expect(logoutButton).toBeInTheDocument();
  fireEvent.click(logoutButton);
  expect(userMenu.closest("details")).not.toHaveAttribute("open");
  await waitFor(() => expect(mockApi.logout).toHaveBeenCalledTimes(1));
  expect(await screen.findByRole("button", {name:"Sign in"})).toBeInTheDocument();
});

test("user menu opens About dialog with version information", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.about.mockResolvedValue({product:"Media Library", version:"0.1.0", revision:"abc123", buildDate:"2026-01-02T03:04:05Z", goVersion:"go1.23.4", gatewayEnabled:true});
  render(<MemoryRouter><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("User menu"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"About"}));
  const dialog = await screen.findByRole("dialog", {name:"About"}, {timeout:3000});
  expect(dialog).toBeInTheDocument();
  expect(screen.getByText("Media Library — self-hosted, multi-user photo and video library.")).toBeInTheDocument();
  expect(screen.getByText("0.1.0")).toBeInTheDocument();
  expect(screen.getByText("go1.23.4 · v0.1.0")).toBeInTheDocument();
  expect(within(dialog).getByText("Gateway")).toBeInTheDocument();
  await waitFor(() => expect(mockApi.about).toHaveBeenCalledTimes(1));
});

test("dialog stays open when a text selection drag ends on the backdrop", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.about.mockResolvedValue({product:"Media Library", version:"0.1.0", revision:"abc123", buildDate:"2026-01-02T03:04:05Z", goVersion:"go1.23.4", gatewayEnabled:true});
  render(<MemoryRouter><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("User menu"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"About"}));
  const dialog = await screen.findByRole("dialog", {name:"About"}, {timeout:3000});
  // Press inside the panel (start of a text selection), release over the backdrop.
  fireEvent.mouseDown(within(dialog).getByText("0.1.0"));
  fireEvent.mouseUp(dialog);
  fireEvent.click(dialog);
  expect(screen.getByRole("dialog", {name:"About"})).toBeInTheDocument();
  // A press that starts and ends on the backdrop still closes it.
  fireEvent.mouseDown(dialog);
  fireEvent.mouseUp(dialog);
  fireEvent.click(dialog);
  await waitFor(() => expect(screen.queryByRole("dialog", {name:"About"})).not.toBeInTheDocument());
});

test("About dialog omits the gateway entry in an HTTP-only deployment", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.about.mockResolvedValue({product:"Media Library", version:"0.1.0", revision:"abc123", buildDate:"2026-01-02T03:04:05Z", goVersion:"go1.23.4", gatewayEnabled:false});
  render(<MemoryRouter><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("User menu"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"About"}));
  const dialog = await screen.findByRole("dialog", {name:"About"}, {timeout:3000});
  expect(within(dialog).queryByText("Gateway")).not.toBeInTheDocument();
});

test("About dialog Copy button copies the version info", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.about.mockResolvedValue({product:"Media Library", version:"0.1.0", revision:"abc123", buildDate:"2026-01-02T03:04:05Z", goVersion:"go1.23.4", gatewayEnabled:true});
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {value:{writeText}, configurable:true});
  render(<MemoryRouter><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("User menu"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"About"}));
  await screen.findByRole("dialog", {name:"About"});
  fireEvent.click(screen.getByRole("button", {name:"Copy"}));
  await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining("Media Library 0.1.0"));
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining("Gateway: Caddy"));
  expect(await screen.findByText("Copied.")).toBeInTheDocument();
});

test("admin settings menu duplicates settings sections and opens selected section", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter><App/></MemoryRouter>);
  const settingsMenu = await screen.findByLabelText("Admin panel menu");
  fireEvent.click(settingsMenu);
  const topMenu = settingsMenu.closest("details")?.querySelector('[role="menu"]');
  if (!(topMenu instanceof HTMLElement)) throw new Error("Settings submenu was not rendered");
  expect(within(topMenu).getByText("Media")).toBeInTheDocument();
  expect(within(topMenu).getByText("System")).toBeInTheDocument();
  expect(topMenu.querySelectorAll(".submenu-group-label").length).toBeGreaterThanOrEqual(1);
  expect(await screen.findByRole("menuitem", {name:"Libraries"})).toBeInTheDocument();
  expect(screen.getByRole("menuitem", {name:"Network"})).toBeInTheDocument();
  expect(screen.getByRole("menuitem", {name:"Mail"})).toBeInTheDocument();
  expect(screen.queryByRole("menuitem", {name:"Add library"})).not.toBeInTheDocument();
  expect(screen.getByRole("menuitem", {name:"Jobs"})).toBeInTheDocument();
  expect(screen.getByRole("menuitem", {name:"Logs"})).toBeInTheDocument();
  fireEvent.click(screen.getByRole("menuitem", {name:"Jobs"}));
  expect(screen.getByLabelText("Admin panel menu").closest("details")).not.toHaveAttribute("open");
  expect(await screen.findByRole("heading", {name:"Jobs", level:2})).toBeInTheDocument();
  const sidebar = screen.getByLabelText("Admin panel sections");
  expect(within(sidebar).getByText("Media")).toBeInTheDocument();
  expect(within(sidebar).getByText("Access")).toBeInTheDocument();
  expect(within(sidebar).getByText("System")).toBeInTheDocument();
  expect(within(sidebar).getAllByText("Database").length).toBeGreaterThanOrEqual(1);
  expect(within(sidebar).getAllByRole("button").map(button => button.getAttribute("aria-label"))).toEqual([
    "Libraries",
    "Hidden folders",
    "Thumbnails",
    "Users",
    "Network",
    "Map settings",
    "Mail",
    "Logs",
    "Jobs",
    "Database",
  ]);
});

test("top menus close when another menu or page content is clicked", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter><App/></MemoryRouter>);
  const settingsMenu = await screen.findByLabelText("Admin panel menu");
  const userMenu = await screen.findByLabelText("User menu");
  fireEvent.click(settingsMenu);
  expect(settingsMenu.closest("details")).toHaveAttribute("open");
  fireEvent.pointerDown(userMenu);
  fireEvent.click(userMenu);
  expect(settingsMenu.closest("details")).not.toHaveAttribute("open");
  expect(userMenu.closest("details")).toHaveAttribute("open");
  fireEvent.pointerDown(await screen.findByText("Family"));
  expect(userMenu.closest("details")).not.toHaveAttribute("open");
});

test("regular user has no settings menu and picks theme in user settings", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"ice", role:"regular"});
  render(<MemoryRouter><App/></MemoryRouter>);
  expect(await screen.findByText("Your libraries")).toBeInTheDocument();
  expect(screen.queryByLabelText("Admin panel menu")).not.toBeInTheDocument();
  fireEvent.click(await screen.findByLabelText("User menu"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"User settings"}));
  const dialog = await screen.findByRole("dialog", {name:"User settings"});
  await waitFor(() => expect(within(dialog).getByRole("button", {name:"Save settings"})).toBeEnabled());
  pickOption(within(dialog).getByRole("combobox", {name:"Theme"}), "Dark");
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(mockApi.updateUserSettings).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", {name:"Save settings"}));
  await waitFor(() => expect(mockApi.updateUserSettings).toHaveBeenCalledWith({theme:"dark", codec:"h264-aac-mp4", zoom:100, dateFormat:"auto", streamChunkSize:10000, defaultThumbImage:"mountains", defaultThumbVideo:"mountains", defaultThumbFolder:"mountains", language:"auto", mapTileProviderLight:"osm", mapTileProviderDark:"osm", mapMaxZoom:19, poiProviderLight:"overpass", poiProviderDark:"overpass", poiProviders:{overpass:{endpoint:""}}, thumbMin:90, thumbMax:0, playCacheForward:3, playCacheBackward:1, playCacheKeep:0, showTranscodeReason:true}));
  await waitFor(() => expect(document.documentElement.dataset.theme).toBe("dark"));
});

test("system theme resolves via prefers-color-scheme and updates on change", async () => {
  let dark = false;
  const listeners:Array<(event:{matches:boolean})=>void> = [];
  const media:any = {
    get matches() { return dark; },
    addEventListener: (_:string, listener:any) => { listeners.push(listener); },
    removeEventListener: () => undefined,
  };
  window.matchMedia = vi.fn().mockReturnValue(media);
  mockApi.me.mockResolvedValue({id:1, login:"ice", role:"regular"});
  render(<MemoryRouter><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("User menu"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"User settings"}));
  const dialog = await screen.findByRole("dialog", {name:"User settings"});
  await waitFor(() => expect(within(dialog).getByRole("button", {name:"Save settings"})).toBeEnabled());
  pickOption(within(dialog).getByRole("combobox", {name:"Theme"}), "System — match device");
  expect(document.documentElement.dataset.theme).toBe("light");
  fireEvent.click(within(dialog).getByRole("button", {name:"Save settings"}));
  await waitFor(() => expect(mockApi.updateUserSettings).toHaveBeenCalledWith({theme:"system", codec:"h264-aac-mp4", zoom:100, dateFormat:"auto", streamChunkSize:10000, defaultThumbImage:"mountains", defaultThumbVideo:"mountains", defaultThumbFolder:"mountains", language:"auto", mapTileProviderLight:"osm", mapTileProviderDark:"osm", mapMaxZoom:19, poiProviderLight:"overpass", poiProviderDark:"overpass", poiProviders:{overpass:{endpoint:""}}, thumbMin:90, thumbMax:0, playCacheForward:3, playCacheBackward:1, playCacheKeep:0, showTranscodeReason:true}));
  dark = true;
  listeners.forEach(listener => listener({matches:true}));
  await waitFor(() => expect(document.documentElement.dataset.theme).toBe("dark"));
  dark = false;
  listeners.forEach(listener => listener({matches:false}));
  await waitFor(() => expect(document.documentElement.dataset.theme).toBe("light"));
});

test("user settings lets each user pick CARTO map tiles per theme", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"ice", role:"regular"});
  render(<MemoryRouter><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("User menu"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"User settings"}));
  const dialog = await screen.findByRole("dialog", {name:"User settings"});
  await waitFor(() => expect(within(dialog).getByRole("button", {name:"Save settings"})).toBeEnabled());
  settingsTab(dialog, "Map");
  const light = within(dialog).getByRole("combobox", {name:"Tile source in light mode"});
  const dark = within(dialog).getByRole("combobox", {name:"Tile source in dark/forest mode"});
  expect(light).toHaveTextContent("OpenStreetMap");
  expect(dark).toHaveTextContent("OpenStreetMap");
  fireEvent.click(light);
  const lightList = screen.getByRole("listbox");
  expect(within(lightList).getByRole("option", {name:"CARTO — Voyager"})).toBeInTheDocument();
  expect(within(lightList).getByRole("option", {name:"Esri — Satellite"})).toBeInTheDocument();
  expect(within(lightList).getByRole("option", {name:"CARTO — Light"})).toBeInTheDocument();
  expect(within(lightList).queryByRole("option", {name:"CARTO — Native dark tiles"})).not.toBeInTheDocument();
  fireEvent.click(within(lightList).getByRole("option", {name:"CARTO — Voyager"}));
  fireEvent.click(dark);
  const darkList = screen.getByRole("listbox");
  expect(within(darkList).getByRole("option", {name:"Esri — Satellite"})).toBeInTheDocument();
  expect(within(darkList).getByRole("option", {name:"CARTO — Voyager (native dark)"})).toBeInTheDocument();
  expect(within(darkList).getByRole("option", {name:"CARTO — Native dark tiles"})).toBeInTheDocument();
  expect(within(darkList).queryByRole("option", {name:"CARTO — Light"})).not.toBeInTheDocument();
  fireEvent.click(within(darkList).getByRole("option", {name:"CARTO — Native dark tiles"}));
  fireEvent.click(within(dialog).getByRole("button", {name:"Save settings"}));
  await waitFor(() => expect(mockApi.updateUserSettings).toHaveBeenCalledWith(expect.objectContaining({mapTileProviderLight:"carto:voyager", mapTileProviderDark:"carto:dark"})));
});

test("changing the map tile source in user settings updates the open map immediately", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"ice", role:"regular"});
  mockApi.map.mockResolvedValue([]);
  mockApi.userSettings.mockResolvedValue({theme:"light", language:"auto", codec:"h264-aac-mp4", zoom:100, dateFormat:"auto", streamChunkSize:10000, defaultThumbImage:"mountains", defaultThumbVideo:"mountains", defaultThumbFolder:"mountains", mapTileProviderLight:"osm", mapTileProviderDark:"osm", mapMaxZoom:19, mapTileProviders:{carto:{apiKey:""}}});
  render(<MemoryRouter initialEntries={["/map"]}><App/></MemoryRouter>);
  const tileSource = () => Array.from(document.querySelectorAll<HTMLImageElement>("img.leaflet-tile")).map(tile => tile.src);
  await waitFor(() => expect(tileSource().some(src => src.includes("tile.openstreetmap.org"))).toBe(true));
  fireEvent.click(await screen.findByLabelText("User menu"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"User settings"}));
  const dialog = await screen.findByRole("dialog", {name:"User settings"});
  await waitFor(() => expect(within(dialog).getByRole("button", {name:"Save settings"})).toBeEnabled());
  settingsTab(dialog, "Map");
  pickOption(within(dialog).getByRole("combobox", {name:"Tile source in light mode"}), "CARTO — Voyager");
  fireEvent.click(within(dialog).getByRole("button", {name:"Save settings"}));
  await waitFor(() => expect(tileSource().some(src => src.includes("basemaps.cartocdn.com/rastertiles/voyager"))).toBe(true));
});

test("map shows Mapy.com aerial imagery with its labels overlay, logo and copyright", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"ice", role:"regular"});
  mockApi.map.mockResolvedValue([]);
  mockApi.userSettings.mockResolvedValue({theme:"light", language:"auto", codec:"h264-aac-mp4", zoom:100, dateFormat:"auto", streamChunkSize:10000, defaultThumbImage:"mountains", defaultThumbVideo:"mountains", defaultThumbFolder:"mountains", mapTileProviderLight:"mapy:aerial", mapTileProviderDark:"osm", mapMaxZoom:22, mapTileProviders:{mapy:{apiKey:"k y"}}});
  render(<MemoryRouter initialEntries={["/map"]}><App/></MemoryRouter>);
  const tileSource = () => Array.from(document.querySelectorAll<HTMLImageElement>("img.leaflet-tile")).map(tile => tile.src);
  await waitFor(() => expect(tileSource().some(src => src.includes("api.mapy.com/v1/maptiles/aerial/256/") && src.endsWith("apikey=k%20y"))).toBe(true));
  expect(tileSource().some(src => src.includes("api.mapy.com/v1/maptiles/names-overlay/256/"))).toBe(true);
  expect(screen.getByRole("img", {name:"Mapy.com"}).closest("a")).toHaveAttribute("href", "https://mapy.com/");
  expect(document.querySelector(".leaflet-control-attribution")?.textContent).toContain("Seznam.cz");
});

test("Esri satellite map offers dated Wayback imagery, defaulting to the release nearest the folder's photos", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"ice", role:"regular"});
  mockApi.map.mockResolvedValue([
    {id:1, libraryId:1, folderId:2, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:1, metadata:{}, gps:"50.45,30.52", takenAt:"2020-08-02T10:00:00Z"},
    {id:2, libraryId:1, folderId:2, relativePath:"b.jpg", name:"b.jpg", kind:"image", mimeType:"image/jpeg", size:1, metadata:{}, gps:"50.46,30.52", takenAt:"2020-08-02T11:00:00Z"},
  ]);
  mockApi.userSettings.mockResolvedValue({theme:"light", language:"auto", codec:"h264-aac-mp4", zoom:100, dateFormat:"auto", streamChunkSize:10000, defaultThumbImage:"mountains", defaultThumbVideo:"mountains", defaultThumbFolder:"mountains", mapTileProviderLight:"esri:satellite", mapTileProviderDark:"osm", mapMaxZoom:19, mapTileProviders:{}});
  render(<MemoryRouter initialEntries={["/map?library=1&folder=2"]}><App/></MemoryRouter>);
  const tileSource = () => Array.from(document.querySelectorAll<HTMLImageElement>("img.leaflet-tile")).map(tile => tile.src);
  const picker = await screen.findByRole("combobox", {name:"Satellite imagery date"});
  expect(picker).toHaveTextContent("Imagery · 2020-07-29");
  await waitFor(() => expect(tileSource().some(src => src.includes("wayback.maptiles.arcgis.com/") && src.includes("/MapServer/tile/4230/"))).toBe(true));
  fireEvent.click(picker);
  fireEvent.click(await screen.findByRole("option", {name:"Imagery · latest"}));
  await waitFor(() => expect(tileSource().some(src => src.startsWith("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/"))).toBe(true));
  expect(tileSource().some(src => src.includes("wayback.maptiles.arcgis.com/"))).toBe(false);
  expect(screen.getByRole("combobox", {name:"Satellite imagery date"})).toHaveTextContent("Imagery · latest");
});

test("street maps show no satellite imagery date picker", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"ice", role:"regular"});
  mockApi.map.mockResolvedValue([]);
  render(<MemoryRouter initialEntries={["/map?library=1&folder=2"]}><App/></MemoryRouter>);
  await screen.findByRole("button", {name:/Layers/});
  expect(screen.queryByRole("combobox", {name:"Satellite imagery date"})).not.toBeInTheDocument();
  expect(mockApi.waybackReleases).not.toHaveBeenCalled();
});

test("Mapy.com retina tiles only for the basic and outdoor map sets", () => {
  expect(mapyTileUrl("basic", "key", true)).toBe("https://api.mapy.com/v1/maptiles/basic/256@2x/{z}/{x}/{y}?apikey=key");
  expect(mapyTileUrl("outdoor", "key", true)).toContain("/outdoor/256@2x/");
  expect(mapyTileUrl("winter", "key", true)).toContain("/winter/256/");
  expect(mapyTileUrl("aerial", "key", true)).toContain("/aerial/256/");
  expect(mapyTileUrl("basic", "key", false)).toContain("/basic/256/");
});

test("admin map settings section saves tile and POI provider keys", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin?section=map"]}><App/></MemoryRouter>);
  expect(await screen.findByRole("heading", {name:"Map settings"})).toBeInTheDocument();
  await waitFor(() => expect(screen.getByLabelText("CARTO Basemaps API key")).toBeEnabled());
  fireEvent.change(screen.getByLabelText("CARTO Basemaps API key"), {target:{value:"carto-test-key"}});
  fireEvent.change(screen.getByLabelText("Mapy.com API key"), {target:{value:"mapy-test-key"}});
  fireEvent.change(screen.getByLabelText("Overpass endpoint"), {target:{value:"https://overpass.example.com/api/interpreter"}});
  fireEvent.change(screen.getByLabelText("Geoapify API key"), {target:{value:"geoapify-test-key"}});
  fireEvent.change(screen.getByLabelText("Mapbox token"), {target:{value:"mapbox-test-token"}});
  await waitFor(() => expect(mockApi.updateSettings).toHaveBeenCalledWith(expect.objectContaining({mapTileProviders:{carto:{apiKey:"carto-test-key"},mapy:{apiKey:"mapy-test-key"}},poiProviders:{overpass:{endpoint:"https://overpass.example.com/api/interpreter"},geoapify:{apiKey:"geoapify-test-key"},mapbox:{token:"mapbox-test-token"}}})));
});

test("user settings lists the full direct-play formats the browser supports", async () => {
  const originalCanPlayType = HTMLVideoElement.prototype.canPlayType;
  HTMLVideoElement.prototype.canPlayType = (type:string) => type.startsWith("video/mp4") ? "maybe" : "";
  try {
    mockApi.me.mockResolvedValue({id:1, login:"ice", role:"regular"});
    render(<MemoryRouter><App/></MemoryRouter>);
    fireEvent.click(await screen.findByLabelText("User menu"));
    fireEvent.click(await screen.findByRole("menuitem", {name:"User settings"}));
    const dialog = await screen.findByRole("dialog", {name:"User settings"});
    settingsTab(dialog, "Playback");
    expect(await within(dialog).findByText("Your browser plays directly without transcoding: MP4 — H.264 + AAC, MP4 — H.265 / HEVC + AAC.")).toBeInTheDocument();
  } finally {
    HTMLVideoElement.prototype.canPlayType = originalCanPlayType;
  }
});

test("user settings modal changes codec email and password", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"ice", role:"regular", email:"ice@example.com"});
  render(<MemoryRouter><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("User menu"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"User settings"}));
  const dialog = await screen.findByRole("dialog", {name:"User settings"});
  settingsTab(dialog, "Playback");
  expect(await within(dialog).findByText(/Your browser plays directly without transcoding/)).toBeInTheDocument();

  await waitFor(() => expect(within(dialog).getByRole("button", {name:"Save settings"})).toBeEnabled());
  fireEvent.click(within(dialog).getByRole("button", {name:"Transcode schema"}));
  fireEvent.click(await within(dialog).findByRole("option", {name:/VP9 \+ Opus → WebM/}));
  expect(mockApi.updateUserSettings).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", {name:"Save settings"}));
  await waitFor(() => expect(mockApi.updateUserSettings).toHaveBeenCalledWith({theme:"light", codec:"vp9-opus-webm", zoom:100, dateFormat:"auto", streamChunkSize:10000, defaultThumbImage:"mountains", defaultThumbVideo:"mountains", defaultThumbFolder:"mountains", language:"auto", mapTileProviderLight:"osm", mapTileProviderDark:"osm", mapMaxZoom:19, poiProviderLight:"overpass", poiProviderDark:"overpass", poiProviders:{overpass:{endpoint:""}}, thumbMin:90, thumbMax:0, playCacheForward:3, playCacheBackward:1, playCacheKeep:0, showTranscodeReason:true}));

  settingsTab(dialog, "Account");
  fireEvent.change(within(dialog).getByLabelText("Email address"), {target:{value:"new@example.com"}});
  fireEvent.blur(within(dialog).getByLabelText("Email address"));
  await waitFor(() => expect(mockApi.updateEmail).toHaveBeenCalledWith("new@example.com"));
  expect(await within(dialog).findByText("Email saved.")).toBeInTheDocument();

  fireEvent.click(within(dialog).getByRole("button", {name:/Change password/}));
  const passwordDialog = await screen.findByRole("dialog", {name:"Change password"});
  fireEvent.change(within(passwordDialog).getByLabelText("Current password"), {target:{value:"old-password"}});
  fireEvent.change(within(passwordDialog).getByLabelText("New password"), {target:{value:"a-new-password"}});
  fireEvent.change(within(passwordDialog).getByLabelText("Confirm new password"), {target:{value:"a-new-password"}});
  fireEvent.click(within(passwordDialog).getByRole("button", {name:"Update password"}));
  await waitFor(() => expect(mockApi.changePassword).toHaveBeenCalledWith("old-password", "a-new-password"));
  expect(await within(passwordDialog).findByText("Password updated.")).toBeInTheDocument();
});

test("user settings modal changes zoom grade numerically", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"ice", role:"regular"});
  render(<MemoryRouter><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("User menu"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"User settings"}));
  const dialog = await screen.findByRole("dialog", {name:"User settings"});
  await waitFor(() => expect(within(dialog).getByRole("button", {name:"Save settings"})).toBeEnabled());
  const zoom = within(dialog).getByRole("combobox", {name:"Zoom"});
  expect(zoom).toHaveTextContent("100%");
  pickOption(zoom, "120%");
  expect(document.documentElement.style.fontSize).toBe("120%");
  expect(mockApi.updateUserSettings).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", {name:"Save settings"}));
  await waitFor(() => expect(mockApi.updateUserSettings).toHaveBeenCalledWith({theme:"light", codec:"h264-aac-mp4", zoom:120, dateFormat:"auto", streamChunkSize:10000, defaultThumbImage:"mountains", defaultThumbVideo:"mountains", defaultThumbFolder:"mountains", language:"auto", mapTileProviderLight:"osm", mapTileProviderDark:"osm", mapMaxZoom:19, poiProviderLight:"overpass", poiProviderDark:"overpass", poiProviders:{overpass:{endpoint:""}}, thumbMin:90, thumbMax:0, playCacheForward:3, playCacheBackward:1, playCacheKeep:0, showTranscodeReason:true}));
  pickOption(within(dialog).getByRole("combobox", {name:"Zoom"}), "80%");
  expect(document.documentElement.style.fontSize).toBe("80%");
  fireEvent.click(within(dialog).getByRole("button", {name:"Save settings"}));
  await waitFor(() => expect(mockApi.updateUserSettings).toHaveBeenCalledWith({theme:"light", codec:"h264-aac-mp4", zoom:80, dateFormat:"auto", streamChunkSize:10000, defaultThumbImage:"mountains", defaultThumbVideo:"mountains", defaultThumbFolder:"mountains", language:"auto", mapTileProviderLight:"osm", mapTileProviderDark:"osm", mapMaxZoom:19, poiProviderLight:"overpass", poiProviderDark:"overpass", poiProviders:{overpass:{endpoint:""}}, thumbMin:90, thumbMax:0, playCacheForward:3, playCacheBackward:1, playCacheKeep:0, showTranscodeReason:true}));
});

test("user settings saves a configured date format", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"ice", role:"regular"});
  render(<MemoryRouter><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("User menu"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"User settings"}));
  const dialog = await screen.findByRole("dialog", {name:"User settings"});
  await waitFor(() => expect(within(dialog).getByRole("button", {name:"Save settings"})).toBeEnabled());
  pickOption(within(dialog).getByRole("combobox", {name:"Date format"}), "16.08.2026 14:30");
  fireEvent.click(within(dialog).getByRole("button", {name:"Save settings"}));
  await waitFor(() => expect(mockApi.updateUserSettings).toHaveBeenCalledWith({theme:"light", codec:"h264-aac-mp4", zoom:100, dateFormat:"dmy", streamChunkSize:10000, defaultThumbImage:"mountains", defaultThumbVideo:"mountains", defaultThumbFolder:"mountains", language:"auto", mapTileProviderLight:"osm", mapTileProviderDark:"osm", mapMaxZoom:19, poiProviderLight:"overpass", poiProviderDark:"overpass", poiProviders:{overpass:{endpoint:""}}, thumbMin:90, thumbMax:0, playCacheForward:3, playCacheBackward:1, playCacheKeep:0, showTranscodeReason:true}));
});

test("user settings saves the date format with seconds", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"ice", role:"regular"});
  render(<MemoryRouter><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("User menu"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"User settings"}));
  const dialog = await screen.findByRole("dialog", {name:"User settings"});
  await waitFor(() => expect(within(dialog).getByRole("button", {name:"Save settings"})).toBeEnabled());
  const dateFormat = within(dialog).getByRole("combobox", {name:"Date format"});
  fireEvent.click(dateFormat);
  expect(within(screen.getByRole("listbox")).getByRole("option", {name:"16.08.2026 14:30:15"})).toBeInTheDocument();
  fireEvent.click(within(screen.getByRole("listbox")).getByRole("option", {name:"16.08.2026 14:30:15"}));
  fireEvent.click(within(dialog).getByRole("button", {name:"Save settings"}));
  await waitFor(() => expect(mockApi.updateUserSettings).toHaveBeenCalledWith({theme:"light", codec:"h264-aac-mp4", zoom:100, dateFormat:"dmy-ss", streamChunkSize:10000, defaultThumbImage:"mountains", defaultThumbVideo:"mountains", defaultThumbFolder:"mountains", language:"auto", mapTileProviderLight:"osm", mapTileProviderDark:"osm", mapMaxZoom:19, poiProviderLight:"overpass", poiProviderDark:"overpass", poiProviders:{overpass:{endpoint:""}}, thumbMin:90, thumbMax:0, playCacheForward:3, playCacheBackward:1, playCacheKeep:0, showTranscodeReason:true}));
});

test("user settings saves the american date format with seconds", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"ice", role:"regular"});
  render(<MemoryRouter><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("User menu"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"User settings"}));
  const dialog = await screen.findByRole("dialog", {name:"User settings"});
  await waitFor(() => expect(within(dialog).getByRole("button", {name:"Save settings"})).toBeEnabled());
  const dateFormat = within(dialog).getByRole("combobox", {name:"Date format"});
  fireEvent.click(dateFormat);
  expect(within(screen.getByRole("listbox")).getByRole("option", {name:"08/16/2026 2:30:15 PM"})).toBeInTheDocument();
  fireEvent.click(within(screen.getByRole("listbox")).getByRole("option", {name:"08/16/2026 2:30:15 PM"}));
  fireEvent.click(within(dialog).getByRole("button", {name:"Save settings"}));
  await waitFor(() => expect(mockApi.updateUserSettings).toHaveBeenCalledWith({theme:"light", codec:"h264-aac-mp4", zoom:100, dateFormat:"mdy-ss", streamChunkSize:10000, defaultThumbImage:"mountains", defaultThumbVideo:"mountains", defaultThumbFolder:"mountains", language:"auto", mapTileProviderLight:"osm", mapTileProviderDark:"osm", mapMaxZoom:19, poiProviderLight:"overpass", poiProviderDark:"overpass", poiProviders:{overpass:{endpoint:""}}, thumbMin:90, thumbMax:0, playCacheForward:3, playCacheBackward:1, playCacheKeep:0, showTranscodeReason:true}));
});

test("user settings customizes map sidebar thumbnail size", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"ice", role:"regular"});
  render(<MemoryRouter><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("User menu"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"User settings"}));
  const dialog = await screen.findByRole("dialog", {name:"User settings"});
  await waitFor(() => expect(within(dialog).getByRole("button", {name:"Save settings"})).toBeEnabled());
  settingsTab(dialog, "Browsing");
  fireEvent.change(within(dialog).getByLabelText("Minimum size, px", {exact:false}), {target:{value:"120"}});
  fireEvent.change(within(dialog).getByLabelText("Maximum size, px", {exact:false}), {target:{value:"120"}});
  fireEvent.click(within(dialog).getByRole("button", {name:"Save settings"}));
  await waitFor(() => expect(mockApi.updateUserSettings).toHaveBeenCalledWith(expect.objectContaining({thumbMin:120, thumbMax:120})));
});

test("portal selection lists stack above the modal backdrop", () => {
  // Regression: Combobox/BarSelect options are portaled into document.body. If
  // their z-index drops below the modal backdrop's, the list renders behind the
  // overlay and no option can be picked inside any modal dialog.
  const backdrop = cssZIndex(".modal-backdrop");
  const selectList = cssZIndex(".select-listbox");
  const barList = cssZIndex(".bar-listbox.portal-fixed");
  expect(backdrop).toBeGreaterThan(0);
  expect(barList).toBeGreaterThan(backdrop);
  // Non-portal listboxes live inside the modal card, so they only need to top
  // the card content, not the backdrop itself.
  expect(selectList).toBeGreaterThan(0);
  expect(selectList).toBeLessThan(backdrop);
});

test("combobox listbox stays interactive above an open modal", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"ice", role:"regular"});
  render(<MemoryRouter><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("User menu"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"User settings"}));
  const dialog = await screen.findByRole("dialog", {name:"User settings"});
  await waitFor(() => expect(within(dialog).getByRole("button", {name:"Save settings"})).toBeEnabled());
  // Open a combobox inside the modal: the options must be portaled to
  // document.body (not clipped by the modal card) and receive the click.
  fireEvent.click(within(dialog).getByRole("combobox", {name:"Theme"}));
  const listbox = screen.getByRole("listbox");
  expect(listbox.className).toContain("portal-fixed");
  expect(listbox.parentElement).toBe(document.body);
  fireEvent.click(within(listbox).getByRole("option", {name:"Dark"}));
  // Draft is staged in the combobox immediately; the live theme follows Save.
  expect(within(dialog).getByRole("combobox", {name:"Theme"})).toHaveTextContent("Dark");
  fireEvent.click(within(dialog).getByRole("button", {name:"Save settings"}));
  await waitFor(() => expect(document.documentElement.dataset.theme).toBe("dark"));
});

function pagedEntries(many:ReturnType<typeof makeMany>) {
  return (_libraryId:number, range?:{offset?:number; limit?:number}) => {
    const offset = range?.offset ?? 0;
    const limit = range?.limit ?? many.length;
    return Promise.resolve(many.slice(offset, offset + limit));
  };
}

function makeMany(count:number) {
  return Array.from({length:count}, (_, index) => {
    const media = {
      id:index + 1, folderId:20, relativePath:`img-${index + 1}.jpg`, name:`img-${index + 1}.jpg`,
      kind:"image" as const, mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""
    };
    return {id:media.id, name:media.name, relativePath:media.relativePath, type:"media" as const, media};
  });
}

test("long folder lists render every entry and rely on content-visibility for offscreen skipping", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  const many = makeMany(200);
  mockApi.entries.mockResolvedValue(many);
  render(<MemoryRouter initialEntries={["/library/1"]}><App/></MemoryRouter>);
  await screen.findByText("img-1.jpg");
  const browser = document.querySelector(".cv-browser");
  expect(browser).not.toBeNull();
  const mounted = document.querySelectorAll(".cv-browser .card");
  expect(mounted.length).toBe(many.length);
  expect(screen.getByText("img-200.jpg")).toBeInTheDocument();
});

test("folder entries hook pages by the configured chunk size", async () => {
  const many = makeMany(45);
  mockApi.entries.mockImplementation(pagedEntries(many));
  const {result} = renderHook(() => useBufferedFolderEntries(1, null, false, 10));
  await waitFor(() => expect(result.current.entries.length).toBe(10));
  expect(mockApi.entries).toHaveBeenLastCalledWith(1, {offset:0, limit:10});
  await act(async () => { await result.current.loadMore(); });
  expect(result.current.entries.length).toBe(20);
  await act(async () => { await result.current.loadMore(); });
  await act(async () => { await result.current.loadMore(); });
  expect(result.current.entries.length).toBe(40);
  expect(result.current.done).toBe(false);
  await act(async () => { await result.current.loadMore(); });
  expect(result.current.entries.length).toBe(45);
  expect(result.current.done).toBe(true);
  expect(mockApi.entries).toHaveBeenLastCalledWith(1, {offset:40, limit:10});
});

test("buffered folder list survives scrolling with a single full request", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  const many = makeMany(200);
  mockApi.entries.mockImplementation(pagedEntries(many));
  render(<MemoryRouter initialEntries={["/library/1"]}><App/></MemoryRouter>);
  await screen.findByText("img-1.jpg");
  await screen.findByText("img-200.jpg");
  fireEvent.scroll(window);
  await waitFor(() => expect(screen.getByText("img-200.jpg")).toBeInTheDocument());
  expect(screen.getByText("img-1.jpg")).toBeInTheDocument();
});

function settingsTab(dialog:HTMLElement, name:string) {
  fireEvent.click(within(dialog).getByRole("tab", {name}));
}

async function openPlayCacheSettings() {
  mockApi.me.mockResolvedValue({id:1, login:"ice", role:"regular"});
  render(<MemoryRouter><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("User menu"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"User settings"}));
  const dialog = await screen.findByRole("dialog", {name:"User settings"});
  await waitFor(() => expect(within(dialog).getByRole("button", {name:"Save settings"})).toBeEnabled());
  settingsTab(dialog, "Playback");
  return dialog;
}

test.each([
  ["typed counts both ways", "17", "9", 17, 9],
  ["no caching either way", "0", "0", 0, 0],
  ["forward only", "250", "0", 250, 0],
  ["large typed values", "123456", "98765", 123456, 98765],
])("user settings saves play cache %s", async (_name, forwardText, backwardText, forward, backward) => {
  const dialog = await openPlayCacheSettings();
  const ahead = within(dialog).getByRole("spinbutton", {name:"Items ahead"});
  const behind = within(dialog).getByRole("spinbutton", {name:"Items behind"});
  expect(ahead).toHaveValue(3);
  expect(behind).toHaveValue(1);
  fireEvent.change(ahead, {target:{value:forwardText}});
  fireEvent.change(behind, {target:{value:backwardText}});
  fireEvent.click(within(dialog).getByRole("button", {name:"Save settings"}));
  await waitFor(() => expect(mockApi.updateUserSettings).toHaveBeenCalledWith(expect.objectContaining({playCacheForward:forward, playCacheBackward:backward})));
});

test("user settings saves unlimited play cache both ways and restores the typed count when unchecked", async () => {
  const dialog = await openPlayCacheSettings();
  const ahead = within(dialog).getByRole("spinbutton", {name:"Items ahead"});
  fireEvent.change(ahead, {target:{value:"42"}});
  fireEvent.click(within(dialog).getByRole("checkbox", {name:"Items ahead: unlimited"}));
  fireEvent.click(within(dialog).getByRole("checkbox", {name:"Items behind: unlimited"}));
  expect(ahead).toBeDisabled();
  fireEvent.click(within(dialog).getByRole("button", {name:"Save settings"}));
  await waitFor(() => expect(mockApi.updateUserSettings).toHaveBeenCalledWith(expect.objectContaining({playCacheForward:-1, playCacheBackward:-1})));
  fireEvent.click(within(dialog).getByRole("checkbox", {name:"Items ahead: unlimited"}));
  expect(ahead).toBeEnabled();
  expect(ahead).toHaveValue(42);
});

test.each([
  ["typed", "12", 12],
  ["zero", "0", 0],
])("user settings saves a %s keep-loaded distance", async (_name, text, keep) => {
  const dialog = await openPlayCacheSettings();
  const field = within(dialog).getByRole("spinbutton", {name:"Keep loaded within"});
  expect(field).toHaveValue(0);
  fireEvent.change(field, {target:{value:"5"}});
  fireEvent.change(field, {target:{value:text}});
  fireEvent.click(within(dialog).getByRole("button", {name:"Save settings"}));
  await waitFor(() => expect(mockApi.updateUserSettings).toHaveBeenCalledWith(expect.objectContaining({playCacheKeep:keep})));
});

test("user settings saves an unlimited keep-loaded distance", async () => {
  const dialog = await openPlayCacheSettings();
  fireEvent.click(within(dialog).getByRole("checkbox", {name:"Keep loaded within: unlimited"}));
  fireEvent.click(within(dialog).getByRole("button", {name:"Save settings"}));
  await waitFor(() => expect(mockApi.updateUserSettings).toHaveBeenCalledWith(expect.objectContaining({playCacheKeep:-1})));
});

test("user settings shows saved unlimited play cache", async () => {
  mockApi.userSettings.mockResolvedValue({...(await mockApi.userSettings()), playCacheForward:-1, playCacheBackward:5});
  const dialog = await openPlayCacheSettings();
  expect(within(dialog).getByRole("checkbox", {name:"Items ahead: unlimited"})).toBeChecked();
  expect(within(dialog).getByRole("spinbutton", {name:"Items ahead"})).toBeDisabled();
  expect(within(dialog).getByRole("checkbox", {name:"Items behind: unlimited"})).not.toBeChecked();
  expect(within(dialog).getByRole("spinbutton", {name:"Items behind"})).toHaveValue(5);
});

test("user settings saves the media loading batch size", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"ice", role:"regular"});
  render(<MemoryRouter><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("User menu"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"User settings"}));
  const dialog = await screen.findByRole("dialog", {name:"User settings"});
  await waitFor(() => expect(within(dialog).getByRole("button", {name:"Save settings"})).toBeEnabled());
  settingsTab(dialog, "Browsing");
  const batchInput = within(dialog).getByLabelText(/Items per request/);
  expect(batchInput).toHaveValue(10000);
  fireEvent.change(batchInput, {target:{value:"25"}});
  expect(mockApi.updateUserSettings).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", {name:"Save settings"}));
  await waitFor(() => expect(mockApi.updateUserSettings).toHaveBeenCalledWith({theme:"light", codec:"h264-aac-mp4", zoom:100, dateFormat:"auto", streamChunkSize:25, defaultThumbImage:"mountains", defaultThumbVideo:"mountains", defaultThumbFolder:"mountains", language:"auto", mapTileProviderLight:"osm", mapTileProviderDark:"osm", mapMaxZoom:19, poiProviderLight:"overpass", poiProviderDark:"overpass", poiProviders:{overpass:{endpoint:""}}, thumbMin:90, thumbMax:0, playCacheForward:3, playCacheBackward:1, playCacheKeep:0, showTranscodeReason:true}));
});

test("native gate shows the server picker despite a saved default when asked to change server", async () => {
  localStorage.setItem("ml.server.url", "https://media.example.com");
  localStorage.setItem("ml.server.list", JSON.stringify([
    {url:"https://media.example.com", name:"House NAS"},
    {url:"https://nas.example.com", name:""},
  ]));
  const originalLocation = window.location;
  Object.defineProperty(window, "location", {value:{...originalLocation, origin: originalLocation.origin, search:"?change-server=1"}, configurable:true});
  setNativePlatformForTests(true);
  try {
    render(<MemoryRouter><App/></MemoryRouter>);
    // No auto-connect: the remembered-server list is presented instead.
    expect(await screen.findByLabelText("Server address")).toBeInTheDocument();
    expect(screen.queryByText(/Connecting to/)).not.toBeInTheDocument();
    const pick = (text:string) => screen.getByRole("button", {name:(accessible, element) =>
      !!element?.classList.contains("server-pick") && accessible.includes(text)});
    expect(pick("House NAS")).toBeInTheDocument();
    expect(pick("nas.example.com")).toBeInTheDocument();
  } finally {
    setNativePlatformForTests(null);
    Object.defineProperty(window, "location", {value:originalLocation, configurable:true});
  }
});

test("native login offers connecting to a different server, browser login does not", async () => {
  mockApi.me.mockRejectedValue(new Error("unauthorized"));
  render(<MemoryRouter><App/></MemoryRouter>);
  await screen.findByRole("button", {name:"Forgot password?"});
  expect(screen.queryByRole("link", {name:"Connect to a different server"})).not.toBeInTheDocument();
  cleanup();
  // On a device the app runs on the server origin once connected; only there
  // must the login page offer the gate link (jsdom's own origin counts as the
  // bundled one, so emulate the server origin explicitly).
  const originalLocation = window.location;
  Object.defineProperty(window, "location", {value:{...originalLocation, origin:"https://media.example.com", host:"media.example.com"}, configurable:true});
  setNativePlatformForTests(true);
  try {
    render(<MemoryRouter><App/></MemoryRouter>);
    expect(await screen.findByRole("link", {name:"Connect to a different server"})).toBeInTheDocument();
  } finally {
    setNativePlatformForTests(null);
    Object.defineProperty(window, "location", {value:originalLocation, configurable:true});
  }
});

test("native login shows the remembered-server list from native storage", async () => {
  // localStorage cannot be shared across the origins the WebView visits, so
  // the native build keeps the list in SharedPreferences behind MLServerStore.
  // The login page (server origin) must render it from there.
  const bridgeStore = {url:"https://media.example.com", list:[
    {url:"https://media.example.com", name:"House NAS"},
    {url:"https://nas.example.com", name:""},
  ]};
  (window as unknown as {MLServerStore?:{getServerState?:()=>string; setServerState?:(json:string)=>void}}).MLServerStore = {
    getServerState: () => JSON.stringify(bridgeStore),
    setServerState: json => { Object.assign(bridgeStore, JSON.parse(json)); },
  };
  const originalLocation = window.location;
  Object.defineProperty(window, "location", {value:{...originalLocation, origin:"https://media.example.com", host:"media.example.com"}, configurable:true});
  setNativePlatformForTests(true);
  mockApi.me.mockRejectedValue(new Error("unauthorized"));
  try {
    render(<MemoryRouter><App/></MemoryRouter>);
    expect(await screen.findByRole("button", {name:"Sign in"})).toBeInTheDocument();
    const pick = (text:string, wait:boolean) => (wait ? screen.findByRole : screen.getByRole)("button", {name:(accessible, element) =>
      !!element?.classList.contains("server-pick") && accessible.includes(text)});
    expect(await pick("House NAS", true)).toBeInTheDocument();
    expect(await pick("nas.example.com", true)).toBeInTheDocument();
    // Renaming and forgetting round-trip through the native store.
    fireEvent.click(screen.getByRole("button", {name:"Rename House NAS"}));
    fireEvent.change(await screen.findByLabelText("Server name"), {target:{value:"Main Library"}});
    fireEvent.click(screen.getByRole("button", {name:"Save name for media.example.com"}));
    await waitFor(() => expect(bridgeStore.list[0].name).toBe("Main Library"));
    fireEvent.click(screen.getByRole("button", {name:"Forget nas.example.com"}));
    await waitFor(() => expect(bridgeStore.list.some(server => server.url === "https://nas.example.com")).toBe(false));
  } finally {
    setNativePlatformForTests(null);
    Object.defineProperty(window, "location", {value:originalLocation, configurable:true});
    delete (window as unknown as {MLServerStore?:unknown}).MLServerStore;
  }
});

test("native login rescans autofill after the form is mounted, browser login does not", async () => {
  // WebViews only get username/password autofill offers when the platform
  // autofill framework rescans after the (async-rendered) inputs appear.
  const rescan = vi.fn();
  (window as unknown as {MLAutofill?:{rescanAutofill?:()=>void}}).MLAutofill = {rescanAutofill: rescan};
  const originalLocation = window.location;
  setNativePlatformForTests(true);
  mockApi.me.mockRejectedValue(new Error("unauthorized"));
  Object.defineProperty(window, "location", {value:{...originalLocation, origin:"https://media.example.com", host:"media.example.com"}, configurable:true});
  try {
    render(<MemoryRouter><App/></MemoryRouter>);
    expect(await screen.findByRole("button", {name:"Sign in"})).toBeInTheDocument();
    expect(rescan).toHaveBeenCalled();
  } finally {
    setNativePlatformForTests(null);
    Object.defineProperty(window, "location", {value:originalLocation, configurable:true});
    delete (window as unknown as {MLAutofill?:unknown}).MLAutofill;
  }
});

test("login forgot password flow requests a reset link", async () => {
  mockApi.me.mockRejectedValue(new Error("unauthorized"));
  render(<MemoryRouter><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Forgot password?"}));
  fireEvent.change(screen.getByLabelText("Email"), {target:{value:"ice@example.com"}});
  fireEvent.click(screen.getByRole("button", {name:"Send reset link"}));
  await waitFor(() => expect(mockApi.forgotPassword).toHaveBeenCalledWith("ice@example.com"));
  expect(await screen.findByText("If an account exists for this email, a reset link has been sent.")).toBeInTheDocument();
});

test("reset page sets a new password from the token", async () => {
  render(<MemoryRouter initialEntries={["/reset?token=abcdef123456"]}><App/></MemoryRouter>);
  fireEvent.change(await screen.findByLabelText("New password"), {target:{value:"a-brand-new-password"}});
  fireEvent.change(screen.getByLabelText("Confirm password"), {target:{value:"a-brand-new-password"}});
  fireEvent.click(screen.getByRole("button", {name:"Reset password"}));
  await waitFor(() => expect(mockApi.resetPassword).toHaveBeenCalledWith("abcdef123456", "a-brand-new-password"));
  expect(await screen.findByText("Your password has been reset. You can now sign in.")).toBeInTheDocument();
});

test("admin user submenu does not contain settings sections", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter><App/></MemoryRouter>);
  const userMenu = await screen.findByLabelText("User menu");
  fireEvent.click(userMenu);
  const userSubmenu = userMenu.parentElement?.querySelector(".user-submenu");
  expect(userSubmenu).toBeTruthy();
  expect(userSubmenu).not.toHaveTextContent("Libraries");
  expect(userSubmenu).not.toHaveTextContent("Jobs");
  expect(userSubmenu).not.toHaveTextContent("Logs");
  expect(userSubmenu).not.toHaveTextContent("Theme: light");
  expect(userSubmenu).toHaveTextContent("User settings");
  expect(userSubmenu).toHaveTextContent("Logout");
});

test("library edit dialog exposes root, rights and refresh actions", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin?section=libraries"]}><App/></MemoryRouter>);
  expect(await screen.findByRole("heading", {name:"Libraries"})).toBeInTheDocument();
  expect(screen.getByRole("button", {name:"Add"})).toBeInTheDocument();
  expect(await screen.findByText("Family")).toBeInTheDocument();
  // The row menu keeps only Delete; every other action moved into the dialog.
  fireEvent.click(await screen.findByLabelText("Edit library Family"));
  expect(document.querySelector(".item-submenu")).toBeNull();
  const dialog = await screen.findByRole("dialog", {name:"Library actions Family"});
  expect(within(dialog).getByLabelText("Library name")).toHaveValue("Family");
  fireEvent.click(within(dialog).getByRole("tab", {name:"Rights per users"}));
  expect(within(dialog).getByRole("group", {name:"Read access"})).toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole("tab", {name:"Refresh actions"}));
  fireEvent.click(within(dialog).getByRole("button", {name:"Refresh content"}));
  await waitFor(() => expect(mockApi.scanLibrary).toHaveBeenCalledWith(1));
  fireEvent.click(within(dialog).getByRole("button", {name:"Refresh thumbnails…"}));
  expect(await screen.findByRole("dialog", {name:"Refresh thumbnails Family"})).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Missing only"}));
  await waitFor(() => expect(mockApi.createThumbnails).toHaveBeenCalledWith(1, {recreateExisting:false}));
  fireEvent.click(within(dialog).getByRole("button", {name:"Refresh thumbnails…"}));
  fireEvent.click(await screen.findByRole("button", {name:"Recreate existing"}));
  await waitFor(() => expect(mockApi.createThumbnails).toHaveBeenCalledWith(1, {recreateExisting:true}));
  fireEvent.click(within(dialog).getByRole("button", {name:"Refresh thumbnails…"}));
  fireEvent.click(await screen.findByRole("button", {name:"Recreate folder covers only"}));
  await waitFor(() => expect(mockApi.createThumbnails).toHaveBeenCalledWith(1, {recreateExisting:true, foldersOnly:true}));
  fireEvent.click(within(dialog).getByRole("button", {name:"Refresh metadata…"}));
  expect(await screen.findByRole("dialog", {name:"Refresh metadata Family"})).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Refresh"}));
  await waitFor(() => expect(mockApi.metadataRenew).toHaveBeenCalledWith(1, expect.objectContaining({recreateExisting:false, updateGps:false, updateTakenAt:false})));
});

test("user language setting switches rendered UI to Polish", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.libraries.mockResolvedValue([{id:1, name:"Family", roots:[]}]);
  mockApi.userSettings.mockResolvedValue({theme:"light", codec:"h264-aac-mp4", zoom:100, dateFormat:"auto", language:"pl"});
  render(<MemoryRouter initialEntries={["/"]}><App/></MemoryRouter>);
  await screen.findByText("Family");
  await waitFor(() => expect(document.body.textContent).toContain("Ustawienia użytkownika"), {timeout: 3000});
  expect(document.body.textContent).toContain("Medioteka");
  expect(document.body.textContent).not.toContain("Media Library");
});

test("user language setting switches rendered UI to German", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.libraries.mockResolvedValue([{id:1, name:"Family", roots:[]}]);
  mockApi.userSettings.mockResolvedValue({theme:"light", codec:"h264-aac-mp4", zoom:100, dateFormat:"auto", language:"de"});
  render(<MemoryRouter initialEntries={["/"]}><App/></MemoryRouter>);
  await screen.findByText("Family");
  await waitFor(() => expect(document.body.textContent).toContain("Benutzereinstellungen"), {timeout: 3000});
  expect(document.body.textContent).toContain("Mediathek");
  expect(document.body.textContent).not.toContain("Media Library");
});

test("library dialog persists the library-level watch flag and sends it on save", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.libraries.mockResolvedValue([{id:1, name:"Family", watch:false, roots:[
    {id:10, path:"/media/family/photos"},
    {id:11, path:"/media/family/videos"}
  ]}]);
  render(<MemoryRouter initialEntries={["/admin?section=libraries"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("Edit library Family"));
  const dialog = await screen.findByRole("dialog", {name:"Library actions Family"});
  // One toggle for the whole library, not one per root.
  const checkboxes = within(dialog).getAllByRole("checkbox", {name:"Watch for changes"}) as HTMLInputElement[];
  expect(checkboxes).toHaveLength(1);
  expect(checkboxes[0].checked).toBe(false);
  fireEvent.click(checkboxes[0]);
  fireEvent.click(within(dialog).getByRole("button", {name:"Save changes"}));
  await waitFor(() => expect(mockApi.updateLibrary).toHaveBeenCalledWith(1, expect.objectContaining({
    watch: true,
    roots: [{path:"/media/family/photos"}, {path:"/media/family/videos"}]
  })));
  expect(await within(dialog).findByText("Library saved.")).toBeInTheDocument();
});

test("library row shows the root folder and the auto-refresh indicator", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.libraries.mockResolvedValue([{id:1, name:"Family", watch:true, roots:[
    {id:10, path:"/media/family/photos"}
  ]}]);
  render(<MemoryRouter initialEntries={["/admin?section=libraries"]}><App/></MemoryRouter>);
  const row = await screen.findByText("Family");
  expect(row.parentElement).toBeInTheDocument();
  expect(screen.getByText(/\/media\/family\/photos/)).toBeInTheDocument();
  expect(screen.getByText(/Auto-refresh on/)).toBeInTheDocument();
});

test("admin library row keeps Move and Delete on the name line", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.libraries.mockResolvedValue([{id:1, name:"Family", roots:[
    {id:10, path:"/media/family/photos"}
  ]}]);
  render(<MemoryRouter initialEntries={["/admin?section=libraries"]}><App/></MemoryRouter>);
  const row = (await screen.findByText("Family")).closest(".library-row") as HTMLElement;
  const name = row.querySelector(".library-name-button") as HTMLElement;
  const move = within(row).getByRole("button", {name:"Move"});
  const del = within(row).getByRole("button", {name:"Delete"});
  expect(name).toBeInTheDocument();
  // Move relocates the root through the same modal the dialog uses.
  fireEvent.click(move);
  const modal = await screen.findByRole("dialog", {name:/Move root path/});
  expect(within(modal).getByDisplayValue("/media/family/photos")).toBeInTheDocument();
  fireEvent.change(within(modal).getByLabelText("New base path"), {target:{value:"/media/moved/photos"}});
  fireEvent.click(within(modal).getByRole("button", {name:"Update database paths"}));
  await waitFor(() => expect(mockApi.moveLibraryPath).toHaveBeenCalledWith(1, {oldPath:"/media/family/photos", newPath:"/media/moved/photos"}));
  expect(within(row).getByRole("button", {name:"Delete"})).toBe(del);
});

test("multi-root library lets the row Move action pick which root to relocate", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.libraries.mockResolvedValue([{id:1, name:"Family", roots:[
    {id:10, path:"/media/family/photos"},
    {id:11, path:"/media/family/videos"}
  ]}]);
  render(<MemoryRouter initialEntries={["/admin?section=libraries"]}><App/></MemoryRouter>);
  const row = (await screen.findByText("Family")).closest(".library-row") as HTMLElement;
  fireEvent.click(within(row).getByRole("button", {name:"Move"}));
  const modal = await screen.findByRole("dialog", {name:/Move root path/});
  fireEvent.change(within(modal).getByLabelText("Root to move"), {target:{value:"/media/family/videos"}});
  fireEvent.change(within(modal).getByLabelText("New base path"), {target:{value:"/media/moved/videos"}});
  fireEvent.click(within(modal).getByRole("button", {name:"Update database paths"}));
  await waitFor(() => expect(mockApi.moveLibraryPath).toHaveBeenCalledWith(1, {oldPath:"/media/family/videos", newPath:"/media/moved/videos"}));
});

test("library row delete button removes a library after confirmation", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.libraries.mockResolvedValueOnce([{id:1, name:"Family", roots:[
    {id:10, path:"/media/family/photos"}
  ]}]).mockResolvedValueOnce([]);
  render(<MemoryRouter initialEntries={["/admin?section=libraries"]}><App/></MemoryRouter>);
  const row = (await screen.findByText("Family")).closest(".library-row") as HTMLElement;
  fireEvent.click(within(row).getByRole("button", {name:"Delete"}));
  expect(await screen.findByRole("dialog", {name:"Delete library Family"})).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Delete library"}));
  await waitFor(() => expect(mockApi.deleteLibrary).toHaveBeenCalledWith(1));
  expect(await screen.findByText(/deleted/i)).toBeInTheDocument();
});

test("settings menu switches between library subsections", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin?section=libraries"]}><App/></MemoryRouter>);
  expect(await screen.findByRole("button", {name:"Libraries"})).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Jobs"}));
  expect(await screen.findByRole("heading", {name:"Jobs", level:2})).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Logs"}));
  expect(await screen.findByRole("heading", {name:"Logs"})).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Database"}));
  expect(await screen.findByRole("heading", {name:"Database", level:2})).toBeInTheDocument();
});

test("emby import uses server directory pickers for config root and target paths", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.filesystem
    .mockResolvedValueOnce({root:"/runtime", path:"/runtime", parent:"", directories:[{name:"emby", path:"/runtime/emby"}]})
    .mockResolvedValueOnce({root:"/media", path:"/media", parent:"", directories:[{name:"photos", path:"/media/photos"}]});
  render(<MemoryRouter initialEntries={["/admin?section=database"]}><App/></MemoryRouter>);
  expect(await screen.findByRole("heading", {name:"Database", level:2})).toBeInTheDocument();

  fireEvent.click(screen.getAllByRole("button", {name:"Browse"})[0]);
  expect(await screen.findByRole("dialog", {name:"Choose Emby config root"})).toBeInTheDocument();
  fireEvent.click(await screen.findByRole("button", {name:"Select"}));
  expect(screen.getByLabelText("Emby config root inside API container")).toHaveValue("/runtime/emby");

  fireEvent.change(screen.getByLabelText("Emby path"), {target:{value:"/old/photos"}});
  fireEvent.click(screen.getAllByRole("button", {name:"Browse"})[1]);
  expect(await screen.findByRole("dialog", {name:"Choose Docker target folder"})).toBeInTheDocument();
  fireEvent.click(await screen.findByRole("button", {name:"Select"}));
  expect(screen.getByLabelText("Docker path")).toHaveValue("/media/photos");

  fireEvent.click(screen.getByRole("button", {name:"Import from Emby"}));
  await waitFor(() => expect(mockApi.importEmby).toHaveBeenCalledWith({
    configRoot:"/runtime/emby",
    pathMappings:[{from:"/old/photos", to:"/media/photos"}]
  }));
});

test("admin can create users from settings users section", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin?section=users"]}><App/></MemoryRouter>);
  expect(await screen.findByRole("heading", {name:"Users"})).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Login"), {target:{value:"bob"}});
  fireEvent.change(screen.getByLabelText("Password"), {target:{value:"verylongpass1"}});
  fireEvent.click(screen.getByRole("button", {name:"Add user"}));
  await waitFor(() => expect(mockApi.createUser).toHaveBeenCalledWith({login:"bob", role:"regular", password:"verylongpass1"}));
});

test("library dialog rights tab can grant regular user read access", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("Edit library Family"));
  const dialog = await screen.findByRole("dialog", {name:"Library actions Family"});
  fireEvent.click(within(dialog).getByRole("tab", {name:"Rights per users"}));
  expect(await within(dialog).findByRole("group", {name:"Read access"})).toBeInTheDocument();
  fireEvent.click(within(dialog).getByLabelText(/alice/));
  await waitFor(() => expect(mockApi.setLibraryAccess).toHaveBeenCalledWith(1, 2, true));
});

test("admin can compact the database from the database section", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
  try {
    render(<MemoryRouter initialEntries={["/admin?section=database"]}><App/></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", {name:"Compact database now"}));
    await waitFor(() => expect(mockApi.vacuumDatabase).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Vacuum started in the background. Track it in the job list below.")).toBeInTheDocument();
  } finally {
    confirmSpy.mockRestore();
  }
});

test("admin can start the thumbnail cleanup from the thumbnails section and sees it among the jobs", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin?section=thumbnails"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Clean up thumbnails now"}));
  await waitFor(() => expect(mockApi.cleanupOrphanThumbnails).toHaveBeenCalledTimes(1));
  expect(await screen.findByText("Thumbnail cleanup started in the background. Track it in the Jobs section.")).toBeInTheDocument();
  mockApi.jobs.mockResolvedValue([{id:"orphans-1", category:"orphan-thumbnail-cleanup", status:"running", cancelable:true, processed:1, total:2, libraryName:"All libraries"}]);
  fireEvent.click(screen.getByRole("button", {name:"Jobs"}));
  expect(await screen.findByText("Thumbnail cleanup")).toHaveClass("job-category-badge");
  expect(screen.queryByRole("button", {name:"Clean up thumbnails now"})).not.toBeInTheDocument();
});

test("vacuum job appears under its category without controls and without a root path label", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.jobs.mockResolvedValue([{id:"vacuum-1", category:"vacuum", status:"running", cancelable:false, processed:1, total:1, libraryName:"Database maintenance"}]);
  render(<MemoryRouter initialEntries={["/admin?section=jobs"]}><App/></MemoryRouter>);
  expect(await screen.findByText("Vacuum")).toBeInTheDocument();
  expect(screen.getAllByText("Database maintenance").length).toBeGreaterThan(0);
  expect(screen.getByText("1/1")).toBeInTheDocument();
  expect(screen.queryByText(/no root/)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", {name:"Pause"})).not.toBeInTheDocument();
  expect(screen.queryByRole("button", {name:"Cancel"})).not.toBeInTheDocument();
});

test("admin can request docker or process server stop from top settings action", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  const {unmount} = render(<MemoryRouter initialEntries={["/admin?section=libraries"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Stop Docker container"}));
  await waitFor(() => expect(mockApi.shutdown).toHaveBeenCalledWith("docker"));
  expect(screen.getByText("Server lifecycle")).toBeInTheDocument();
  unmount();
  mockApi.shutdown.mockClear();
  render(<MemoryRouter initialEntries={["/admin?section=libraries"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Stop server process"}));
  await waitFor(() => expect(mockApi.shutdown).toHaveBeenCalledWith("signal"));
  confirm.mockRestore();
});

test("admin logs section renders recent log lines and can refresh", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin?section=logs"]}><App/></MemoryRouter>);
  expect(await screen.findByRole("heading", {name:"Logs"})).toBeInTheDocument();
  expect(await screen.findByText(/media API listening/)).toBeInTheDocument();
  expect(screen.getByText(/thumbnail failed/)).toBeInTheDocument();
  expect(screen.getByText(/app.log/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Refresh"}));
  await waitFor(() => expect(mockApi.logs).toHaveBeenCalledTimes(2));
});

test("admin can clear the application log file from the logs section", async () => {
  const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
  try {
    mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
    mockApi.clearLogs.mockResolvedValue({path:"/runtime/app-config/logs/app.log"});
    render(<MemoryRouter initialEntries={["/admin?section=logs"]}><App/></MemoryRouter>);
    expect(await screen.findByText(/media API listening/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name:"Clear logs"}));
    await waitFor(() => expect(mockApi.clearLogs).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Logs cleared.")).toBeInTheDocument();
    expect(screen.queryByText(/media API listening/)).not.toBeInTheDocument();
    expect(screen.getByText("No log lines yet.")).toBeInTheDocument();
  } finally {
    confirmSpy.mockRestore();
  }
});

test("admin can download the full application log file from the logs section", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin?section=logs"]}><App/></MemoryRouter>);
  expect(await screen.findByText(/media API listening/)).toBeInTheDocument();
  const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  try {
    fireEvent.click(screen.getByRole("button", {name:"Download logs"}));
    await waitFor(() => expect(clickSpy).toHaveBeenCalledTimes(1));
  } finally {
    clickSpy.mockRestore();
  }
});

test("add library offers one watch toggle for the whole library", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin?section=libraries"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Add"}));
  const dialog = await screen.findByRole("dialog", {name:"Add library"});
  fireEvent.click(within(dialog).getByRole("button", {name:"Add root folder"}));
  // Two roots, but a single library-level watch flag.
  const watch = within(dialog).getAllByRole("checkbox", {name:"Watch for changes"}) as HTMLInputElement[];
  expect(watch).toHaveLength(1);
  expect(watch[0].checked).toBe(false);
  fireEvent.click(watch[0]);
  fireEvent.change(within(dialog).getByLabelText("Library name"), {target:{value:"Family"}});
  fireEvent.change(within(dialog).getAllByLabelText("Root path")[0], {target:{value:"/media/family/photos"}});
  fireEvent.change(within(dialog).getAllByLabelText("Root path")[1], {target:{value:"/media/family/videos"}});
  fireEvent.click(within(dialog).getByRole("button", {name:"Create library"}));
  await waitFor(() => expect(mockApi.createLibrary).toHaveBeenCalledWith({
    name:"Family", watch:true, roots:[{path:"/media/family/photos"}, {path:"/media/family/videos"}]
  }));
});

test("library root can be selected from docker filesystem picker", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin?section=libraries"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Add"}));
  fireEvent.click(await screen.findByRole("button", {name:"Browse"}));
  expect(await screen.findByRole("dialog", {name:"Choose root folder"})).toBeInTheDocument();
  fireEvent.click(await screen.findByRole("button", {name:"Select"}));
  expect(screen.getByLabelText("Root path")).toHaveValue("/media/photos");
});

test("modal windows close when clicking outside but not inside", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin?section=libraries"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Add"}));
  const dialog = await screen.findByRole("dialog", {name:"Add library"});
  fireEvent.click(dialog.querySelector(".card")!);
  expect(screen.getByRole("dialog", {name:"Add library"})).toBeInTheDocument();
  fireEvent.click(dialog);
  expect(screen.queryByRole("dialog", {name:"Add library"})).not.toBeInTheDocument();
});

test("confirmation modals do not close when clicking outside", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin?section=libraries"]}><App/></MemoryRouter>);
  const row = (await screen.findByText("Family")).closest(".library-row") as HTMLElement;
  fireEvent.click(within(row).getByRole("button", {name:"Delete"}));
  const dialog = await screen.findByRole("dialog", {name:"Delete library Family"});
  fireEvent.click(dialog);
  expect(screen.getByRole("dialog", {name:"Delete library Family"})).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Cancel"}));
  expect(screen.queryByRole("dialog", {name:"Delete library Family"})).not.toBeInTheDocument();
});

test("library browser renders folder entries", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.entries.mockResolvedValue([{id:20, name:"Photos", relativePath:"Photos", type:"folder", folderThumbnail:24}]);
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:23, name:"Nested", relativePath:"Photos/Nested", type:"folder"},
    {id:101, name:"one.jpg", relativePath:"Photos/one.jpg", type:"media", media:{id:101, folderId:20, relativePath:"Photos/one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}},
    {id:103, name:"two.mp4", relativePath:"Photos/two.mp4", type:"media", media:{id:103, folderId:20, relativePath:"Photos/two.mp4", name:"two.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{}, gps:"", takenAt:""}}
  ], chain: []});
  render(<MemoryRouter initialEntries={["/library/1"]}><App/></MemoryRouter>);
  await screen.findByRole("button", {name:"Open folder Photos"});
  expect(screen.getByLabelText("Breadcrumb")).toHaveTextContent("Libraries / Family");
  expect(screen.getByLabelText("Breadcrumb")).not.toHaveTextContent("Root");
  expect(await screen.findByRole("button", {name:"Open folder Photos"})).toBeInTheDocument();
  fireEvent.click(await screen.findByLabelText("Folder menu Photos"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"Refresh items"}));
  await waitFor(() => expect(mockApi.scanLibrary).toHaveBeenCalledWith(1, {rootId:20}));
  fireEvent.click(await screen.findByLabelText("Folder menu Photos"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"Refresh thumbnails…"}));
  expect(await screen.findByRole("dialog", {name:"Refresh thumbnails Photos"})).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Missing only"}));
  await waitFor(() => expect(mockApi.createThumbnails).toHaveBeenCalledWith(1, {recreateExisting:false, rootId:20}));
  fireEvent.click(await screen.findByLabelText("Folder menu Photos"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"Refresh thumbnails…"}));
  fireEvent.click(await screen.findByRole("button", {name:"Recreate folder covers only"}));
  await waitFor(() => expect(mockApi.createThumbnails).toHaveBeenCalledWith(1, {recreateExisting:true, foldersOnly:true, rootId:20}));
  fireEvent.click(screen.getByLabelText("Folder menu Photos"));
  await waitFor(() => expect(mockApi.folderStats).toHaveBeenCalledWith(1, 20));
  await waitFor(() => expect(document.body.querySelector(".folder-stats-inline")).toBeInTheDocument());
  expect(document.body.querySelector(".folder-stats-inline")!.textContent).toMatch(/Images:.*1.*Videos:.*1/);
  expect(screen.queryByRole("dialog", {name:"Folder statistics Photos"})).not.toBeInTheDocument();
  fireEvent.click(screen.getByLabelText("Folder menu Photos"));
  await waitFor(() => expect(document.body.querySelector(".folder-stats-inline")).not.toBeInTheDocument());
  // Reopening must show the statistics line again (regression: it used to
  // disappear because the cached result suppressed the toggle).
  fireEvent.click(screen.getByLabelText("Folder menu Photos"));
  expect(await screen.findByText("Images: 1 · Videos: 1", {exact:false})).toBeInTheDocument();
  expect(document.body.querySelector(".folder-stats-inline")).toBeInTheDocument();
});

test("favorite view renders media and star removes item from that view", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.favoriteViews.mockResolvedValue([{id:30, name:"Best", count:1}]);
  mockApi.favoriteViewMedia.mockResolvedValue([{id:100, name:"one.jpg", mimeType:"image/jpeg"}]);
  mockApi.favoriteViewMediaFull.mockResolvedValue([{id:100, name:"one.jpg", kind:"image" as const, mimeType:"image/jpeg", folderId:20, relativePath:"one.jpg", size:10, metadata:{}, gps:"", takenAt:""}]);
  render(<MemoryRouter initialEntries={["/favorites/30"]}><App/></MemoryRouter>);
  expect(await screen.findByText("Best")).toBeInTheDocument();
  expect(await screen.findByText("one.jpg")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Remove one.jpg from this favorite view"}));
  await waitFor(() => expect(mockApi.unfavoriteMedia).toHaveBeenCalledWith(30, 100));
  expect(screen.queryByText("one.jpg")).not.toBeInTheDocument();
});

test("favorite view folder cards offer top-left selection like media cards", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.favoriteViews.mockResolvedValue([{id:30, name:"Best", count:2}]);
  mockApi.favoriteViewMedia.mockResolvedValue([
    {id:55, name:"Trip", isFolder:true},
    {id:100, name:"one.jpg", mimeType:"image/jpeg"}
  ]);
  render(<MemoryRouter initialEntries={["/favorites/30"]}><App/></MemoryRouter>);
  const folderBox = await screen.findByRole("checkbox", {name:"Select Trip"});
  const mediaBox = screen.getByRole("checkbox", {name:"Select one.jpg"});
  expect(folderBox).toBeInTheDocument();
  expect(mediaBox).toBeInTheDocument();
  fireEvent.click(folderBox);
  expect(folderBox).toBeChecked();
  expect(screen.getByRole("checkbox", {name:"Select one.jpg"})).not.toBeChecked();
});

test("favorite view skips expanded media fetch until timeline mode opens", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.favoriteViews.mockResolvedValue([{id:30, name:"Best", count:1}]);
  mockApi.favoriteViewMedia.mockResolvedValue([{id:100, name:"one.jpg", mimeType:"image/jpeg"}]);
  mockApi.favoriteViewMediaFull.mockResolvedValue([{id:100, name:"one.jpg", kind:"image" as const, mimeType:"image/jpeg", folderId:20, relativePath:"one.jpg", size:10, metadata:{}, gps:"", takenAt:"2024-05-01T10:00:00Z"}]);
  render(<MemoryRouter initialEntries={["/favorites/30"]}><App/></MemoryRouter>);
  expect(await screen.findByText("one.jpg")).toBeInTheDocument();
  expect(mockApi.favoriteViewMediaFull).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("combobox", {name:"Display mode"}));
  fireEvent.click(await screen.findByRole("option", {name:"Timeline"}));
  await waitFor(() => expect(mockApi.favoriteViewMediaFull).toHaveBeenCalledWith(30, true));
  await waitFor(() => expect(document.body.querySelector(".timeline-group-caption")).toHaveTextContent("2024"));
});

test("favorite view menu shows backend-computed media statistics", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.seed(state => { state.favoriteViews = [{id:30, name:"Best", count:3}]; });
  render(<MemoryRouter initialEntries={["/favorites"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("Favorite view menu Best"));
  await waitFor(() => expect(mockApi.favoriteViewStats).toHaveBeenCalledWith(30));
  await waitFor(() => expect(document.body.querySelector(".folder-stats-inline")).toHaveTextContent("Images: 2 · Videos: 1"));
});

test("library media card shows favorite views with checkboxes and toggles membership", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.mediaFavoriteViews.mockResolvedValue([
    {id:30, name:"Best", count:2, contains:true},
    {id:31, name:"Travel", count:0, contains:false}
  ]);
  mockApi.entries.mockResolvedValue([{id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}]);
  render(<MemoryRouter initialEntries={["/library/1"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Manage favorite views for one.jpg"}));
  expect(await screen.findByRole("dialog", {name:"Favorite views for one.jpg"})).toBeInTheDocument();
  expect(screen.getByRole("checkbox", {name:/Best/})).toBeChecked();
  expect(screen.getByRole("checkbox", {name:/Travel/})).not.toBeChecked();
  fireEvent.click(screen.getByRole("checkbox", {name:/Travel/}));
  await waitFor(() => expect(mockApi.favoriteMedia).toHaveBeenCalledWith(31, 100));
});

test("favorite add dialog can create a new favorite view first", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.mediaFavoriteViews.mockResolvedValue([]);
  mockApi.createFavoriteView.mockResolvedValue({id:44, name:"New one", count:0});
  mockApi.entries.mockResolvedValue([{id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}]);
  render(<MemoryRouter initialEntries={["/library/1"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Manage favorite views for one.jpg"}));
  fireEvent.change(await screen.findByLabelText("New favorite view"), {target:{value:"New one"}});
  fireEvent.click(screen.getByRole("button", {name:"Create and add"}));
  await waitFor(() => expect(mockApi.createFavoriteView).toHaveBeenCalledWith("New one"));
  await waitFor(() => expect(mockApi.favoriteMedia).toHaveBeenCalledWith(44, 100));
});

test("trajectory markers set on a folder timeline belong to that folder, not the photo's subfolder", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.folderEntries.mockResolvedValue({entries:[], chain:[{id:20, parentId:-1, relativePath:"Trip", name:"Trip"}]});
  mockApi.folderMedia.mockResolvedValue([
    {id:100, folderId:21, relativePath:"Trip/day1/one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2020-08-21T12:34:00Z"}
  ]);
  mockApi.setTrajectoryStart.mockImplementation(async (_id:number, folderId:number, start:boolean) => ({folderId, mediaId:100, start, trajectoryStart:start}));
  mockApi.setTrajectoryEnd.mockImplementation(async (_id:number, folderId:number, end:boolean) => ({folderId, mediaId:100, end, trajectoryEnd:end}));
  mockApi.setTrajectoryName.mockResolvedValue({folderId:20, mediaId:100, name:"Walk"});
  render(<MemoryRouter initialEntries={["/library/1/timeline/20"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Set trajectory start"}));
  const dialog = await screen.findByRole("dialog", {name:/Name trajectory/});
  fireEvent.change(within(dialog).getByLabelText("Trajectory name"), {target:{value:"Walk"}});
  fireEvent.click(within(dialog).getByRole("button", {name:"Save"}));
  await waitFor(() => expect(mockApi.setTrajectoryStart).toHaveBeenCalledWith(100, 20, true));
  await waitFor(() => expect(mockApi.setTrajectoryName).toHaveBeenCalledWith(100, 20, "Walk"));
  fireEvent.click(screen.getByRole("button", {name:"Set trajectory end"}));
  await waitFor(() => expect(mockApi.setTrajectoryEnd).toHaveBeenCalledWith(100, 20, true));
});

test("trajectory start and end markers can be toggled from the media card", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.entries.mockResolvedValue([
    {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}
  ]);
  mockApi.setTrajectoryStart.mockImplementation(async (_id:number, _folderId:number, start:boolean) => ({folderId:20, mediaId:100, start, trajectoryStart:start}));
  mockApi.setTrajectoryEnd.mockImplementation(async (_id:number, _folderId:number, end:boolean) => ({folderId:20, mediaId:100, end, trajectoryEnd:end}));
  mockApi.setTrajectoryName.mockResolvedValue({folderId:20, mediaId:100, name:"Test"});
  mockApi.setTrajectoryStart.mockClear();
  mockApi.setTrajectoryEnd.mockClear();
  mockApi.setTrajectoryName.mockClear();
  // Re-apply implementations after clear (clear removes implementation, so re-set)
  mockApi.setTrajectoryStart.mockImplementation(async (_id:number, _folderId:number, start:boolean) => ({folderId:20, mediaId:100, start, trajectoryStart:start}));
  mockApi.setTrajectoryEnd.mockImplementation(async (_id:number, _folderId:number, end:boolean) => ({folderId:20, mediaId:100, end, trajectoryEnd:end}));
  render(<MemoryRouter initialEntries={["/library/1"]}><App/></MemoryRouter>);

  fireEvent.click(await screen.findByRole("button", {name:"Set trajectory start"}));
  const dialog = await screen.findByRole("dialog", {name:/Name trajectory/});
  fireEvent.change(within(dialog).getByLabelText("Trajectory name"), {target:{value:"Test"}});
  fireEvent.click(within(dialog).getByRole("button", {name:"Save"}));
  await waitFor(() => expect(mockApi.setTrajectoryStart).toHaveBeenCalledWith(100, 20, true));
  await waitFor(() => expect(mockApi.setTrajectoryName).toHaveBeenCalledWith(100, 20, "Test"));
  await waitFor(() => expect(screen.queryByRole("dialog", {name:/Name trajectory/})).not.toBeInTheDocument());
  await waitFor(() => expect(screen.getByRole("button", {name:"Edit trajectory start"})).toHaveAttribute("aria-pressed", "true"));
  // The single start button reopens the same form with the current name; its
  // Remove button deletes directly (no separate confirmation dialog).
  fireEvent.click(screen.getByRole("button", {name:"Edit trajectory start"}));
  const editDialog = await screen.findByRole("dialog", {name:/Name trajectory/});
  expect(within(editDialog).getByLabelText("Trajectory name")).toHaveValue("Test");
  fireEvent.click(within(editDialog).getByRole("button", {name:"Unset"}));
  await waitFor(() => expect(mockApi.setTrajectoryStart).toHaveBeenCalledWith(100, 20, false));
  await waitFor(() => expect(screen.getByRole("button", {name:"Set trajectory start"})).toHaveAttribute("aria-pressed", "false"));

  fireEvent.click(screen.getByRole("button", {name:"Set trajectory end"}));
  await waitFor(() => expect(mockApi.setTrajectoryEnd).toHaveBeenCalledWith(100, 20, true));
  await waitFor(() => expect(screen.getByRole("button", {name:"Unset trajectory end"})).toHaveAttribute("aria-pressed", "true"));
  fireEvent.click(screen.getByRole("button", {name:"Unset trajectory end"}));
  await waitFor(() => expect(mockApi.setTrajectoryEnd).toHaveBeenCalledWith(100, 20, false));
  await waitFor(() => expect(screen.getByRole("button", {name:"Set trajectory end"})).toHaveAttribute("aria-pressed", "false"));
  expect(screen.queryByRole("dialog", {name:/Remove trajectory end/})).not.toBeInTheDocument();
});

test("trajectory name can be set from the media card", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.entries.mockResolvedValue([
    {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"", trajectoryStart:false, trajectoryName:"Stale name"}}
  ]);
  mockApi.setTrajectoryStart.mockResolvedValue({folderId:20, mediaId:100, start:true, trajectoryStart:true});
  mockApi.setTrajectoryName.mockResolvedValue({folderId:20, mediaId:100, name:"Morning loop"});
  mockApi.setTrajectoryName.mockClear();
  render(<MemoryRouter initialEntries={["/library/1"]}><App/></MemoryRouter>);

  fireEvent.click(await screen.findByRole("button", {name:"Set trajectory start"}));
  const dialog = await screen.findByRole("dialog", {name:/Name trajectory/});
  // A start that isn't set yet must not show a previously stored name.
  expect(within(dialog).getByLabelText("Trajectory name")).toHaveValue("");
  const input = within(dialog).getByLabelText("Trajectory name");
  fireEvent.change(input, {target:{value:"Morning loop"}});
  fireEvent.click(within(dialog).getByRole("button", {name:"Save"}));
  await waitFor(() => expect(mockApi.setTrajectoryStart).toHaveBeenCalledWith(100, 20, true));
  await waitFor(() => expect(mockApi.setTrajectoryName).toHaveBeenCalledWith(100, 20, "Morning loop"));
  await waitFor(() => expect(screen.queryByRole("dialog", {name:/Name trajectory/})).not.toBeInTheDocument());
  await waitFor(() => expect(screen.getByRole("button", {name:"Edit trajectory start"})).toBeInTheDocument());
});

test("trajectory start can be renamed without removing and recreating it", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.entries.mockResolvedValue([
    {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"", trajectoryStart:true, trajectoryName:"Morning loop"}}
  ]);
  mockApi.setTrajectoryName.mockResolvedValue({folderId:20, mediaId:100, name:"Evening loop"});
  mockApi.setTrajectoryName.mockClear();
  mockApi.setTrajectoryStart.mockClear();
  render(<MemoryRouter initialEntries={["/library/1"]}><App/></MemoryRouter>);

  fireEvent.click(await screen.findByRole("button", {name:"Edit trajectory start"}));
  const dialog = await screen.findByRole("dialog", {name:/Name trajectory/});
  expect(within(dialog).getByText(/Rename trajectory/)).toBeInTheDocument();
  const input = within(dialog).getByLabelText("Trajectory name") as HTMLInputElement;
  expect(input.value).toBe("Morning loop");
  fireEvent.change(input, {target:{value:"Evening loop"}});
  fireEvent.click(within(dialog).getByRole("button", {name:"Rename"}));
  await waitFor(() => expect(mockApi.setTrajectoryName).toHaveBeenCalledWith(100, 20, "Evening loop"));
  // Renaming must not unset/recreate the marker.
  expect(mockApi.setTrajectoryStart).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByRole("dialog", {name:/Name trajectory/})).not.toBeInTheDocument());
  expect(screen.getByRole("button", {name:"Edit trajectory start"})).toBeInTheDocument();
});

test("trajectory start popup names the segment and saves it", async () => {
  const onSetName = vi.fn(async () => {});
  const item = {id:100, libraryId:1, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image" as const, mimeType:"image/jpeg", size:1, metadata:{}, gps:"10,20", takenAt:"2020-08-21T12:00:00Z", trajectoryStart:true, trajectoryName:""};
  const {unmount} = render(<TrajectoryPopup item={item} onSetStart={vi.fn(async () => {})} onSetEnd={vi.fn(async () => {})} onSetName={onSetName}/>);
  const input = screen.getByLabelText("Trajectory name");
  fireEvent.change(input, {target:{value:"  Morning loop  "}});
  fireEvent.click(screen.getByRole("button", {name:"Save"}));
  await waitFor(() => expect(onSetName).toHaveBeenCalledWith(expect.objectContaining({id:100, folderId:20}), "Morning loop"));
  onSetName.mockClear();
  fireEvent.change(input, {target:{value:"Evening walk"}});
  fireEvent.click(screen.getByRole("button", {name:"Save"}));
  await waitFor(() => expect(onSetName).toHaveBeenCalledWith(expect.objectContaining({id:100, folderId:20}), "Evening walk"));
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
  unmount();
});

test("trajectory name dialog trims and saves via big dialog", async () => {
  const onSave = vi.fn(async () => {});
  const onClose = vi.fn();
  const item = {id:100, folderId:20, name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:1, metadata:{}, gps:"", takenAt:"", trajectoryName:"old"} as any;
  const {unmount} = render(<TrajectoryNameDialog item={item} onClose={onClose} onSave={onSave}/>);
  const input = screen.getByLabelText("Trajectory name") as HTMLInputElement;
  expect(input.value).toBe("old");
  fireEvent.change(input, {target:{value:"  New loop  "}});
  fireEvent.click(screen.getByRole("button", {name:"Save"}));
  await waitFor(() => expect(onSave).toHaveBeenCalledWith("New loop"));
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
  expect(onClose).toHaveBeenCalled();
  unmount();
});

test("trajectory name dialog can be cancelled without saving", async () => {
  const onSave = vi.fn(async () => {});
  const onClose = vi.fn();
  const item = {id:100, folderId:20, name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:1, metadata:{}, gps:"", takenAt:"", trajectoryName:""} as any;
  const {unmount} = render(<TrajectoryNameDialog item={item} onClose={onClose} onSave={onSave}/>);
  fireEvent.change(screen.getByLabelText("Trajectory name"), {target:{value:"temp"}});
  fireEvent.click(screen.getByRole("button", {name:"Close"}));
  expect(onClose).toHaveBeenCalled();
  expect(onSave).not.toHaveBeenCalled();
  unmount();
});

test("selected media items can be downloaded as a zip archive", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.entries.mockResolvedValue([
    {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}},
    {id:101, name:"two.jpg", relativePath:"two.jpg", type:"media", media:{id:101, folderId:20, relativePath:"two.jpg", name:"two.jpg", kind:"image", mimeType:"image/jpeg", size:20, metadata:{}, gps:"", takenAt:""}}
  ]);
  render(<MemoryRouter initialEntries={["/library/1"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("Select one.jpg"));
  fireEvent.click(screen.getByLabelText("Select two.jpg"));
  fireEvent.click(screen.getByRole("button", {name:"Download"}));
  await waitFor(() => expect(mockApi.downloadArchive).toHaveBeenCalledWith([100, 101], []));
});

test("selected media items can receive the same gps in bulk", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.entries.mockResolvedValue([
    {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}},
    {id:101, name:"two.jpg", relativePath:"two.jpg", type:"media", media:{id:101, folderId:20, relativePath:"two.jpg", name:"two.jpg", kind:"image", mimeType:"image/jpeg", size:20, metadata:{}, gps:"", takenAt:""}}
  ]);
  mockApi.bulkUpdateMedia.mockImplementation(async (input:{selectedIds?:number[]; gps?:string|null}) => {
    return (input.selectedIds ?? []).map((id:number) => ({
      id, gps: input.gps ?? ""
    }));
  });
  render(<MemoryRouter initialEntries={["/library/1"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("Select one.jpg"));
  fireEvent.click(await screen.findByLabelText("Select two.jpg"));
  fireEvent.change(screen.getByLabelText("GPS"), {target:{value:"50.45,30.52"}});
  fireEvent.click(screen.getByRole("button", {name:"Apply"}));
  await waitFor(() => expect(mockApi.bulkUpdateMedia).toHaveBeenCalledTimes(1));
  expect(mockApi.bulkUpdateMedia).toHaveBeenCalledWith({selectedIds: [100, 101], gps: "50.45,30.52"});
});

test("folder timeline loads media for that folder and links back to it", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderMedia.mockResolvedValue([
    {id:200, folderId:20, relativePath:"day/two.jpg", name:"two.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2022-05-05T05:05:05Z"},
    {id:201, folderId:20, relativePath:"day/one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2021-04-04T04:04:04Z"}
  ]);
  render(<MemoryRouter initialEntries={["/library/1/timeline/20"]}><App/></MemoryRouter>);
  await waitFor(() => expect(mockApi.folderMedia).toHaveBeenCalledWith(1, 20));
  expect(await screen.findByText("two.jpg")).toBeInTheDocument();
  expect(await screen.findByText("one.jpg")).toBeInTheDocument();
  const viewButton = screen.getAllByRole("combobox", {name:/^Timeline/})[0];
  fireEvent.click(viewButton);
  const foldersOption = await screen.findByRole("option", {name:"Folders"});
  expect(foldersOption).toHaveAttribute("aria-selected", "false");
  expect(screen.getByRole("link", {name:"Timeline of Libraries"})).toHaveAttribute("href", "/");
  expect(screen.getByRole("link", {name:"Family"})).toHaveAttribute("href", "/library/1/timeline");
});

test("switching a folder timeline to Folders focuses the subfolder holding the first item", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.libraries.mockResolvedValue([{id:1, name:"Family", roots:[]}]);
  // The first item (oldest first) lives two levels down, in 22 under 21.
  mockApi.folderMedia.mockResolvedValue([
    {id:300, folderId:22, relativePath:"Trip/Day/a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2020-01-01T10:00:00Z"},
    {id:301, folderId:20, relativePath:"b.jpg", name:"b.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2021-01-01T10:00:00Z"}
  ]);
  const parents:Record<number, number> = {22:21, 21:20, 25:20};
  mockApi.folder.mockImplementation(async (_libraryId:number, folderId:number) => ({id:folderId, parentId:parents[folderId] ?? -1, relativePath:"", name:`f${folderId}`}));
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:25, name:"Other", relativePath:"Photos/Other", type:"folder"},
    {id:21, name:"Trip", relativePath:"Photos/Trip", type:"folder"},
    {id:301, name:"b.jpg", relativePath:"Photos/b.jpg", type:"media", media:{id:301, folderId:20, relativePath:"Photos/b.jpg", name:"b.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}
  ], chain:[{id:20, parentId:-1, relativePath:"Photos", name:"Photos"}]});
  render(<MemoryRouter initialEntries={["/library/1/timeline/20"]}><App/></MemoryRouter>);
  expect(await screen.findByText("a.jpg")).toBeInTheDocument();
  pickOption(screen.getAllByRole("combobox", {name:/^Timeline/})[0], "Folders");
  await waitFor(() => expect(document.querySelector('.folder-entry[data-kb-id="f21"]')).toHaveClass("kb-focus"));
  expect(document.querySelector('.folder-entry[data-kb-id="f25"]')).not.toHaveClass("kb-focus");
});

test("switching a folder timeline to Folders focuses the first item itself when it sits in that folder", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.libraries.mockResolvedValue([{id:1, name:"Family", roots:[]}]);
  mockApi.folderMedia.mockResolvedValue([
    {id:301, folderId:20, relativePath:"b.jpg", name:"b.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2020-01-01T10:00:00Z"}
  ]);
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:21, name:"Trip", relativePath:"Photos/Trip", type:"folder"},
    {id:301, name:"b.jpg", relativePath:"Photos/b.jpg", type:"media", media:{id:301, folderId:20, relativePath:"Photos/b.jpg", name:"b.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}
  ], chain:[{id:20, parentId:-1, relativePath:"Photos", name:"Photos"}]});
  render(<MemoryRouter initialEntries={["/library/1/timeline/20"]}><App/></MemoryRouter>);
  expect(await screen.findByText("b.jpg")).toBeInTheDocument();
  pickOption(screen.getAllByRole("combobox", {name:/^Timeline/})[0], "Folders");
  await waitFor(() => expect(document.querySelector('.folder-view [data-kb-id="m301"], .browser-page [data-kb-id="m301"]')).toHaveClass("kb-focus"));
  expect(document.querySelector('.folder-entry[data-kb-id="f21"]')).not.toHaveClass("kb-focus");
});

test("switching Folders to Timeline focuses the first item of the focused folder, or the focused item", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.libraries.mockResolvedValue([{id:1, name:"Family", roots:[]}]);
  const media = (id:number, path:string, takenAt:string) => ({id, folderId:20, relativePath:path, name:path.split("/").pop()!, kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt});
  mockApi.folderMedia.mockResolvedValue([
    media(300, "Photos/b.jpg", "2020-01-01T10:00:00Z"),
    media(301, "Photos/Other/x.jpg", "2021-01-01T10:00:00Z"),
    media(302, "Photos/Trip/Day/late.jpg", "2023-01-01T10:00:00Z"),
    media(303, "Photos/Trip/early.jpg", "2022-01-01T10:00:00Z"),
  ]);
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:25, name:"Other", relativePath:"Photos/Other", type:"folder"},
    {id:21, name:"Trip", relativePath:"Photos/Trip", type:"folder"},
    {id:300, name:"b.jpg", relativePath:"Photos/b.jpg", type:"media", media:media(300, "Photos/b.jpg", "")}
  ], chain:[{id:20, parentId:-1, relativePath:"Photos", name:"Photos"}]});
  // Cards sit below the bar and on screen (jsdom lays nothing out).
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function(this:Element) {
    const bar = this.classList.contains("browser-bar");
    return {top:bar ? 0 : 100, bottom:bar ? 50 : 300, left:0, right:100, width:100, height:bar ? 50 : 200, x:0, y:0, toJSON:() => ({})} as DOMRect;
  });
  const {unmount} = render(<MemoryRouter initialEntries={["/library/1/folder/20"]}><App/></MemoryRouter>);
  await waitFor(() => expect(document.querySelector('[data-kb-id="f21"]')).not.toBeNull());
  fireEvent.click(screen.getByLabelText("Select Trip"));
  await waitFor(() => expect(document.querySelector('[data-kb-id="f21"]')).toHaveClass("kb-focus"));
  pickOption(screen.getAllByRole("combobox", {name:/^Folders/})[0], "Timeline");
  // Oldest first: early.jpg is Trip's first item, though late.jpg sits deeper.
  await waitFor(() => expect(document.querySelector('[data-kb-id="m303"]')).toHaveClass("kb-focus"));
  expect(document.querySelectorAll(".kb-focus")).toHaveLength(1);
  unmount();
  render(<MemoryRouter initialEntries={["/library/1/folder/20"]}><App/></MemoryRouter>);
  await waitFor(() => expect(document.querySelector('[data-kb-id="m300"]')).not.toBeNull());
  fireEvent.click(screen.getByLabelText("Select b.jpg"));
  pickOption(screen.getAllByRole("combobox", {name:/^Folders/})[0], "Timeline");
  await waitFor(() => expect(document.querySelector('[data-kb-id="m300"]')).toHaveClass("kb-focus"));
});

test("keyboard focus, space check, and shift-range selection work in the library timeline", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderMedia.mockResolvedValue([
    {id:100, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2023-03-03T03:03:03Z"},
    {id:101, folderId:20, relativePath:"b.jpg", name:"b.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2022-02-02T02:02:02Z"},
    {id:102, folderId:20, relativePath:"c.jpg", name:"c.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2021-01-01T01:01:01Z"}
  ]);
  render(<MemoryRouter initialEntries={["/library/1/timeline/20"]}><App/></MemoryRouter>);
  await screen.findByText("a.jpg");
  const card = (id:number) => document.querySelector(`[data-kb-id="m${id}"]`) as HTMLElement;
  const check = (id:number) => card(id).querySelector("input[type=checkbox]") as HTMLInputElement;
  // The grid's cards mount with the reveal; pressing a key before they exist
  // is dropped by the handler (empty cards list) with no retry, which flaked.
  await waitFor(() => {
    expect(document.querySelector('[data-kb-id="m100"]')).not.toBeNull();
    expect(document.querySelector('[data-kb-id="m101"]')).not.toBeNull();
    expect(document.querySelector('[data-kb-id="m102"]')).not.toBeNull();
  });
  // Oldest-first (asc, now the default) orders c(2021), b(2022), a(2023).
  // Arrow focuses without a click.
  fireEvent.keyDown(window, {key:"ArrowRight"});
  await waitFor(() => expect(card(102)).toHaveClass("kb-focus"));
  // Space checks the focused item.
  fireEvent.keyDown(window, {key:" ", code:"Space"});
  await waitFor(() => expect(check(102).checked).toBe(true));
  // Shift+Arrow grows a band and Space checks the whole range; the earlier check stays.
  fireEvent.keyDown(window, {key:"ArrowRight"});
  await waitFor(() => expect(card(101)).toHaveClass("kb-focus"));
  fireEvent.keyDown(window, {key:"ArrowRight", shiftKey:true});
  await waitFor(() => expect(card(100)).toHaveClass("kb-range"));
  fireEvent.keyDown(window, {key:" ", code:"Space"});
  await waitFor(() => expect(check(102).checked).toBe(true));
  expect(check(101).checked).toBe(true);
  expect(check(100).checked).toBe(true);
  // Space on the focused item toggles just it back off.
  fireEvent.keyDown(window, {key:" ", code:"Space"});
  await waitFor(() => expect(check(100).checked).toBe(false));
});

test("checking a timeline item focuses its card", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderMedia.mockResolvedValue([
    {id:100, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2023-03-03T03:03:03Z"},
    {id:101, folderId:20, relativePath:"b.jpg", name:"b.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2022-02-02T02:02:02Z"}
  ]);
  render(<MemoryRouter initialEntries={["/library/1/timeline/20"]}><App/></MemoryRouter>);
  await screen.findByText("a.jpg");
  const card = (id:number) => document.querySelector(`[data-kb-id="m${id}"]`) as HTMLElement;
  fireEvent.click(screen.getByLabelText("Select b.jpg"));
  await waitFor(() => expect(card(101)).toHaveClass("kb-focus"));
  const check = (id:number) => card(id).querySelector("input[type=checkbox]") as HTMLInputElement;
  expect(check(101).checked).toBe(true);
});

test("timeline GPS filter narrows to geotagged or no-GPS items", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderMedia.mockResolvedValue([
    {id:100, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"50.45,30.52", takenAt:"2023-03-03T03:03:03Z"},
    {id:101, folderId:20, relativePath:"b.jpg", name:"b.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2022-02-02T02:02:02Z"}
  ]);
  render(<MemoryRouter initialEntries={["/library/1/timeline/20"]}><App/></MemoryRouter>);
  await screen.findByText("a.jpg");
  expect(screen.getByText("b.jpg")).toBeInTheDocument();
  pickOption(screen.getByRole("combobox", {name:"GPS"}), "No GPS");
  await waitFor(() => expect(screen.queryByText("a.jpg")).not.toBeInTheDocument());
  expect(screen.getByText("b.jpg")).toBeInTheDocument();
  pickOption(screen.getByRole("combobox", {name:"GPS"}), "Geotagged");
  await waitFor(() => expect(screen.queryByText("b.jpg")).not.toBeInTheDocument());
  expect(screen.getByText("a.jpg")).toBeInTheDocument();
});

test("changing a timeline filter keeps the focused item, or focuses the nearest previous one still shown", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  const media = (id:number, gps:string, kind = "image") => ({id, folderId:20, relativePath:`${id}.jpg`, name:`${id}.jpg`, kind, mimeType:kind === "image" ? "image/jpeg" : "video/mp4", size:10, metadata:{}, gps, takenAt:`2023-03-0${id - 99}T03:03:03Z`});
  mockApi.folderMedia.mockResolvedValue([media(100, "50,30"), media(101, "50,30", "video"), media(102, ""), media(103, "50,30"), media(104, "")]);
  render(<MemoryRouter initialEntries={["/library/1/timeline/20"]}><App/></MemoryRouter>);
  const card = (id:number) => document.querySelector(`[data-kb-id="m${id}"]`) as HTMLElement;
  await waitFor(() => expect(card(102)).not.toBeNull());
  fireEvent.click(screen.getByLabelText("Select 102.jpg"));
  await waitFor(() => expect(card(102)).toHaveClass("kb-focus"));
  // Still shown: it stays focused.
  pickOption(screen.getByRole("combobox", {name:"GPS"}), "No GPS");
  await waitFor(() => expect(card(103)).toBeNull());
  expect(card(102)).toHaveClass("kb-focus");
  // Filtered out: the previous shown item takes over, and keeps it afterwards.
  pickOption(screen.getByRole("combobox", {name:"GPS"}), "Geotagged");
  await waitFor(() => expect(card(101)).toHaveClass("kb-focus"));
  pickOption(screen.getByRole("combobox", {name:"GPS"}), "All");
  await waitFor(() => expect(card(102)).not.toBeNull());
  expect(card(101)).toHaveClass("kb-focus");
  // The kind filter does the same.
  fireEvent.click(screen.getByRole("button", {name:"Media kinds"}));
  fireEvent.click(within(await screen.findByRole("dialog", {name:"Media kinds"})).getByRole("checkbox", {name:"Videos"}));
  await waitFor(() => expect(card(100)).toHaveClass("kb-focus"));
});

test("changing the kind filter of a folder keeps a focused item in view", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  const entry = (id:number, kind:string) => ({id, name:`${id}`, relativePath:`${id}`, type:"media", media:{id, folderId:20, relativePath:`${id}`, name:`${id}`, kind, mimeType:kind === "image" ? "image/jpeg" : "video/mp4", size:10, metadata:{}, gps:"", takenAt:""}});
  mockApi.folderEntries.mockResolvedValue({entries:[entry(201, "video"), entry(202, "image"), entry(203, "image")], chain:[]});
  render(<MemoryRouter initialEntries={["/library/1/folder/20"]}><App/></MemoryRouter>);
  const card = (id:number) => document.querySelector(`[data-kb-id="m${id}"]`) as HTMLElement;
  await waitFor(() => expect(card(201)).not.toBeNull());
  fireEvent.click(screen.getByLabelText("Select 201"));
  await waitFor(() => expect(card(201)).toHaveClass("kb-focus"));
  // Nothing before it is shown, so the first one after it is focused.
  fireEvent.click(screen.getByRole("button", {name:"Media kinds"}));
  fireEvent.click(within(await screen.findByRole("dialog", {name:"Media kinds"})).getByRole("checkbox", {name:"Videos"}));
  await waitFor(() => expect(card(202)).toHaveClass("kb-focus"));
  expect(card(201)).toBeNull();
});

test("nearestShown prefers the item, then the previous shown one, then the next", () => {
  const all = ["a", "b", "c", "d"];
  expect(nearestShown(all, new Set(all), ["c"])).toBe("c");
  expect(nearestShown(all, new Set(["a", "d"]), ["c"])).toBe("a");
  expect(nearestShown(all, new Set(["d"]), ["c"])).toBe("d");
  expect(nearestShown(all, new Set(), ["c"])).toBeNull();
  expect(nearestShown(all, new Set(all), ["gone", "b"])).toBe("b");
  expect(nearestShown(all, new Set(all), [null, null])).toBeNull();
});

test("changing trajectories keeps a zoomed-in map zone, else moves to the nearest drawn point", async () => {
  const L = (await import("leaflet")).default;
  const map = L.map(document.createElement("div"), {zoomAnimation:false, fadeAnimation:false});
  map.getSize = () => L.point(800, 600);
  const first:[number,number][] = [[50, 30], [50.2, 30.2]];
  const second:[number,number][] = [[51, 31], [52, 32]];
  // Not zoomed in closer than the fit: fit the new trajectories.
  map.setView([50.1, 30.1], 6);
  expect(zoomedZoneCenter(map, first, second)).toBeNull();
  map.setView([50, 30], 16);
  expect(zoomedZoneCenter(map, first, [...first, ...second])?.equals(map.getCenter())).toBe(true);
  expect(zoomedZoneCenter(map, first, second)?.equals([51, 31])).toBe(true);
  expect(zoomedZoneCenter(map, [], second)).toBeNull();
  map.remove();
});

test("timeline Documents filter shows only document items", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderMedia.mockResolvedValue([
    {id:100, folderId:20, relativePath:"notes.pdf", name:"notes.pdf", kind:"document", mimeType:"application/pdf", size:10, metadata:{}, gps:"", takenAt:"2023-03-03T03:03:03Z"},
    {id:101, folderId:20, relativePath:"photo.jpg", name:"photo.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2023-03-03T03:03:03Z"},
    {id:102, folderId:20, relativePath:"clip.mp4", name:"clip.mp4", kind:"video", mimeType:"video/mp4", size:10, metadata:{}, gps:"", takenAt:"2023-03-03T03:03:03Z"}
  ]);
  render(<MemoryRouter initialEntries={["/library/1/timeline/20"]}><App/></MemoryRouter>);
  await screen.findByText("notes.pdf");
  expect(screen.getByText("photo.jpg")).toBeInTheDocument();
  expect(screen.getByText("clip.mp4")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Media kinds"}));
  const kinds = await screen.findByRole("dialog", {name:"Media kinds"});
  fireEvent.click(within(kinds).getByRole("checkbox", {name:"Images"}));
  fireEvent.click(within(kinds).getByRole("checkbox", {name:"Videos"}));
  await waitFor(() => {
    expect(screen.queryByText("photo.jpg")).not.toBeInTheDocument();
    expect(screen.queryByText("clip.mp4")).not.toBeInTheDocument();
  });
  expect(screen.getByText("notes.pdf")).toBeInTheDocument();
  // The last checked kind cannot be unchecked: something always shows.
  fireEvent.click(within(kinds).getByRole("checkbox", {name:"Documents"}));
  expect(within(kinds).getByRole("checkbox", {name:"Documents"})).toBeChecked();
  // Several kinds at once: documents + videos, and the viewer link carries both.
  fireEvent.click(within(kinds).getByRole("checkbox", {name:"Videos"}));
  await screen.findByText("clip.mp4");
  expect(screen.queryByText("photo.jpg")).not.toBeInTheDocument();
  expect(screen.getByRole("button", {name:"Media kinds"})).toHaveTextContent("Videos, Documents");
  expect(within(kinds).getAllByRole("checkbox")).toHaveLength(3);
  fireEvent.click(within(kinds).getByRole("checkbox", {name:"Images"}));
  await screen.findByText("photo.jpg");
  expect(screen.getByRole("button", {name:"Media kinds"})).toHaveTextContent("All");
  fireEvent.click(within(kinds).getByRole("checkbox", {name:"Images"}));
  // The viewer opened from the filtered timeline walks only those kinds.
  const clip = {id:102, folderId:20, relativePath:"clip.mp4", name:"clip.mp4", kind:"video", mimeType:"video/mp4", size:10, metadata:{}, gps:"", takenAt:"2023-03-03T03:03:03Z"};
  mockApi.media.mockResolvedValue(clip);
  mockApi.mediaNeighbors.mockResolvedValue({anchor:clip, before:[], after:[]});
  fireEvent.click(screen.getByText("clip.mp4"));
  await waitFor(() => expect(mockApi.mediaNeighbors).toHaveBeenCalledWith(1, 20, 102, expect.objectContaining({kind:"video,document"})));
});

test("map in a folder can list the media without GPS in a side panel", async () => {
  const L = (await import("leaflet")).default;
  (L.Browser as Record<string, unknown>).svg = true;
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.map.mockResolvedValue([
    {id:100, libraryId:1, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"10,20", takenAt:"2020-08-21T12:34:00Z"}
  ]);
  mockApi.folderMedia.mockResolvedValue([
    {id:100, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"10,20", takenAt:"2020-08-21T12:34:00Z"},
    {id:101, folderId:20, relativePath:"b.jpg", name:"b.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2021-01-01T01:01:01Z"},
    {id:102, folderId:20, relativePath:"c.jpg", name:"c.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2020-05-05T05:05:05Z"}
  ]);
  render(<MemoryRouter initialEntries={["/map?library=1&folder=20"]}><App/></MemoryRouter>);
  await waitFor(() => expect(mockApi.map).toHaveBeenCalledWith(1, 20, undefined, undefined));
  expect(screen.queryByRole("complementary", {name:"Media without GPS in this folder"})).not.toBeInTheDocument();
  expect(screen.getByRole("button", {name:"Layers · none"})).toBeInTheDocument();
  fireEvent.click(mapLayer("No GPS"));
  fireEvent.click(mapLayer("Map only"));
  // The dropdown stays open for several switches and the trigger names them.
  expect(screen.getByRole("button", {name:"Layers · No GPS, Map only"})).toBeInTheDocument();
  fireEvent.click(mapLayer("Map only"));
  expect(screen.getByRole("button", {name:"Select area"})).toHaveAttribute("title", expect.stringContaining("drag a rectangle"));
  expect(screen.getByRole("button", {name:"Set point"})).toHaveAttribute("title", expect.stringContaining("typed coordinates"));
  await waitFor(() => expect(screen.getByRole("complementary", {name:"Media without GPS in this folder"})).toBeInTheDocument());
  expect(await screen.findByText("b.jpg")).toBeInTheDocument();
  expect(screen.queryByText("a.jpg")).not.toBeInTheDocument();
  const order = () => Array.from(document.querySelectorAll(".map-area-item small")).map(el => el.textContent);
  expect(order()).toEqual(["b.jpg", "c.jpg"]);
  fireEvent.click(screen.getByRole("button", {name:"Newest first"}));
  await waitFor(() => expect(order()).toEqual(["c.jpg", "b.jpg"]));
  expect(screen.getByRole("button", {name:"Oldest first"})).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Close"}));
  await waitFor(() => expect(screen.queryByRole("complementary", {name:"Media without GPS in this folder"})).not.toBeInTheDocument());
});

test("walking mode shows own position and lists media within the walk radius nearest first", async () => {
  const L = (await import("leaflet")).default;
  (L.Browser as Record<string, unknown>).svg = true;
  const start = vi.fn();
  const stop = vi.fn();
  window.MLLocation = {start, stop};
  localStorage.removeItem("ml_walk_radius");
  try {
    mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
    mockApi.map.mockResolvedValue([
      {id:100, libraryId:1, folderId:20, relativePath:"far.jpg", name:"far.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"50.46,30.52", takenAt:"2020-08-21T12:34:00Z"},
      {id:101, libraryId:1, folderId:20, relativePath:"near.jpg", name:"near.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"50.4501,30.5001", takenAt:"2021-01-01T01:01:01Z"}
    ]);
    render(<MemoryRouter initialEntries={["/map?library=1&folder=20"]}><App/></MemoryRouter>);
    await waitFor(() => expect(mockApi.map).toHaveBeenCalled());
    fireEvent.click(mapLayer("Walk"));
    expect(start).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Locating you…")).toBeInTheDocument();
    act(() => { window.dispatchEvent(new CustomEvent("ml-location", {detail:{lat:50.45, lng:30.5, accuracy:10}})); });
    const panel = await screen.findByRole("complementary", {name:"Media near you"});
    const notes = () => Array.from(panel.querySelectorAll(".map-area-item small")).map(el => el.textContent);
    await waitFor(() => expect(notes()).toEqual(["near.jpg", "13 m · NE"]));
    const radius = screen.getByLabelText("Walk radius");
    fireEvent.change(radius, {target:{value:"2000"}});
    expect(notes()).toEqual(["near.jpg", "13 m · NE"]);
    fireEvent.blur(radius);
    await waitFor(() => expect(notes()).toEqual(["near.jpg", "13 m · NE", "far.jpg", "1.8 km · NE"]));
    expect(localStorage.getItem("ml_walk_radius")).toBe("2000");
    fireEvent.change(radius, {target:{value:"0"}});
    fireEvent.blur(radius);
    expect(radius).toHaveValue(2000);
    fireEvent.change(radius, {target:{value:"100"}});
    fireEvent.submit(radius.closest("form")!);
    await waitFor(() => expect(notes()).toEqual(["near.jpg", "13 m · NE"]));
    // Any picked point can stand in for the device position.
    fireEvent.change(screen.getByLabelText("Set point by coordinates"), {target:{value:"50.4599,30.5199"}});
    fireEvent.click(screen.getByRole("button", {name:"Set point"}));
    await waitFor(() => expect(document.querySelector(".picked-point-marker")).not.toBeNull());
    fireEvent.contextMenu(document.querySelector(".picked-point-marker")!, {clientX:40, clientY:30});
    fireEvent.click(await screen.findByRole("menuitem", {name:"Walk from here"}));
    await waitFor(() => expect(within(panel).getByText("Near this point")).toBeInTheDocument());
    await waitFor(() => expect(notes()).toEqual(["far.jpg", "13 m · NE"]));
    expect(document.querySelector(".picked-point-marker")).toBeNull();
    fireEvent.click(within(panel).getByRole("button", {name:"Use my location"}));
    await waitFor(() => expect(within(panel).getByText("Near you")).toBeInTheDocument());
    await waitFor(() => expect(notes()).toEqual(["near.jpg", "13 m · NE"]));
    // The right-click menu offers the same and shows the distance.
    fireEvent.contextMenu(document.querySelector(".media-point-marker, .cluster-marker")!, {clientX:40, clientY:30});
    expect((await screen.findByText("From you")).parentElement?.textContent).toMatch(/^From you .* · [NESW]+$/);
    fireEvent.click(screen.getByRole("menuitem", {name:"Walk from here"}));
    await waitFor(() => expect(within(panel).getByText("Near this point")).toBeInTheDocument());
    expect(document.querySelector(".map-point-menu")).toBeNull();
    fireEvent.click(screen.getByRole("button", {name:"Close"}));
    await waitFor(() => expect(screen.queryByRole("complementary", {name:"Media near you"})).not.toBeInTheDocument());
    expect(stop).toHaveBeenCalledTimes(1);
  } finally {
    delete window.MLLocation;
    localStorage.removeItem("ml_walk_radius");
  }
});

test("ctrl+space opens the favorite flow for the focused media item", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderMedia.mockResolvedValue([
    {id:100, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2023-03-03T03:03:03Z"}
  ]);
  render(<MemoryRouter initialEntries={["/library/1/timeline/20"]}><App/></MemoryRouter>);
  await screen.findByText("a.jpg");
  fireEvent.keyDown(window, {key:"ArrowRight"});
  await waitFor(() => expect(document.querySelector('[data-kb-id="m100"]')).toHaveClass("kb-focus"));
  fireEvent.keyDown(window, {key:" ", code:"Space", ctrlKey:true});
  expect(await screen.findByLabelText("Favorite views for a.jpg")).toBeInTheDocument();
});

test("enter on the focused media card opens the viewer in play mode", async () => {
  Object.defineProperty(HTMLMediaElement.prototype, "paused", {
    get(this:HTMLMediaElement) { return (this as unknown as {_paused?:boolean})._paused !== false; },
    set(this:HTMLMediaElement, value:boolean) { (this as unknown as {_paused?:boolean})._paused = value; },
    configurable:true
  });
  HTMLMediaElement.prototype.play = vi.fn(async function(this:HTMLMediaElement) {
    (this as unknown as {_paused?:boolean})._paused = false;
    this.dispatchEvent(new Event("play"));
  }) as any;
  HTMLMediaElement.prototype.pause = vi.fn(function(this:HTMLMediaElement) {
    (this as unknown as {_paused?:boolean})._paused = true;
    this.dispatchEvent(new Event("pause"));
  }) as any;
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  const video103 = {id:103, folderId:20, relativePath:"two.mp4", name:"two.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{ffprobe:{format:{duration:"61.5"}}}, gps:"", takenAt:""};
  mockApi.folderMedia.mockResolvedValue([video103]);
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:103, name:"two.mp4", relativePath:"two.mp4", type:"media", media:video103}
  ], chain: []});
  // The viewer walks the timeline scope one anchor at a time via MediaNeighbors;
  // the timeline targets the root= (subtree) viewer, so the anchor must come
  // back through the neighbors endpoint rather than the folder media dump.
  mockApi.mediaNeighbors.mockResolvedValue({anchor:video103, before:[], after:[]});
  mockApi.videoThumbnails.mockResolvedValue([{index:0, timeSeconds:1, url:"/thumb0.jpg"}]);
  render(<MemoryRouter initialEntries={["/library/1/timeline/20"]}><App/></MemoryRouter>);
  await screen.findByText("two.mp4");
  fireEvent.keyDown(window, {key:"ArrowRight"});
  await waitFor(() => expect(document.querySelector('[data-kb-id="m103"]')).toHaveClass("kb-focus"));
  fireEvent.keyDown(window, {key:"Enter"});
  expect(await screen.findByLabelText("Seek video")).toBeInTheDocument();
  expect(document.querySelector(".viewer-stage")).toHaveAttribute("aria-label", "two.mp4");
  expect(screen.getByRole("button", {name:"Pause"})).toBeInTheDocument();
});

test("timeline load can be cancelled while a big folder is still loading", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderMedia.mockReturnValue(new Promise(() => {}));
  render(<MemoryRouter initialEntries={["/library/1", "/library/1/timeline/20"]} initialIndex={1}><App/></MemoryRouter>);
  expect(await screen.findByRole("button", {name:"Cancel and go back"})).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Cancel and go back"}));
  await waitFor(() => expect(screen.getByLabelText("Breadcrumb")).toHaveTextContent("Libraries / Family"));
});

test("returning from the viewer to its folder focuses the item that was open", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.libraries.mockResolvedValue([{id:1, name:"Family", roots:[]}]);
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:101, name:"one.jpg", relativePath:"Photos/one.jpg", type:"media", media:{id:101, folderId:20, relativePath:"Photos/one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}},
    {id:103, name:"two.mp4", relativePath:"Photos/two.mp4", type:"media", media:{id:103, folderId:20, relativePath:"Photos/two.mp4", name:"two.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{}, gps:"", takenAt:""}}
  ], chain:[{id:20, parentId:-1, relativePath:"Photos", name:"Photos"}]});
  mockApi.media.mockResolvedValue({id:103, folderId:20, relativePath:"Photos/two.mp4", name:"two.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{}, gps:"", takenAt:""});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=103"]}><App/></MemoryRouter>);
  const breadcrumb = await screen.findByLabelText("Breadcrumb");
  expect(breadcrumb).toHaveTextContent("Libraries / Family / Photos");
  fireEvent.click(screen.getByRole("link", {name:"Photos"}));
  await waitFor(() => expect(screen.getByLabelText("Breadcrumb")).toHaveTextContent("Libraries / Family / Photos"));
  await waitFor(() => expect(document.querySelector('[data-kb-id="m103"]')).toHaveClass("kb-focus"));
  expect(document.querySelector('[data-kb-id="m101"]')).not.toHaveClass("kb-focus");
});

test("going Back from the viewer focuses the item the viewer showed last", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.libraries.mockResolvedValue([{id:1, name:"Family", roots:[]}]);
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:101, name:"one.jpg", relativePath:"Photos/one.jpg", type:"media", media:{id:101, folderId:20, relativePath:"Photos/one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}},
    {id:103, name:"two.mp4", relativePath:"Photos/two.mp4", type:"media", media:{id:103, folderId:20, relativePath:"Photos/two.mp4", name:"two.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{}, gps:"", takenAt:""}}
  ], chain:[{id:20, parentId:-1, relativePath:"Photos", name:"Photos"}]});
  mockApi.media.mockResolvedValue({id:103, folderId:20, relativePath:"Photos/two.mp4", name:"two.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{}, gps:"", takenAt:""});
  function BackButton() {
    const navigate = useNavigate();
    return <button type="button" onClick={() => navigate(-1)}>History back</button>;
  }
  render(<MemoryRouter initialEntries={["/library/1/folder/20", "/library/1/view/20?item=103"]} initialIndex={1}><App/><BackButton/></MemoryRouter>);
  await waitFor(() => expect(mockApi.media).toHaveBeenCalled());
  await waitFor(() => expect(document.querySelector(".viewer-media")).toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", {name:"History back"}));
  await waitFor(() => expect(document.querySelector('[data-kb-id="m103"]')).toHaveClass("kb-focus"));
  expect(document.querySelector('[data-kb-id="m101"]')).not.toHaveClass("kb-focus");
});

test("returning from the viewer keeps the folder focus behaviour for ancestor crumbs", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.libraries.mockResolvedValue([{id:1, name:"Family", roots:[]}]);
  mockApi.entries.mockResolvedValue([
    {id:20, name:"Photos", relativePath:"Photos", type:"folder"}
  ]);
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:101, name:"one.jpg", relativePath:"Photos/one.jpg", type:"media", media:{id:101, folderId:20, relativePath:"Photos/one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}
  ], chain:[{id:20, parentId:-1, relativePath:"Photos", name:"Photos"}]});
  mockApi.media.mockResolvedValue({id:101, folderId:20, relativePath:"Photos/one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=101"]}><App/></MemoryRouter>);
  await screen.findByLabelText("Breadcrumb");
  // The library crumb still hands back the folder the viewer was opened from.
  fireEvent.click(screen.getByRole("link", {name:"Family"}));
  await waitFor(() => expect(document.querySelector('[data-kb-id="f20"]')).toHaveClass("kb-focus"));
});

test("timeline play mode pages through the known neighbours without waiting for the server", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[], chain:[{id:20, parentId:-1, relativePath:"Photos", name:"Photos"}]});
  const items = [100, 101, 102, 103, 104].map(id => ({id, folderId:20, relativePath:`Photos/p${id}.jpg`, name:`p${id}.jpg`, kind:"image" as const, mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:`2020-08-21T12:${id - 50}:00Z`}));
  // Only the first walk answers; every later refresh hangs, as on a busy link.
  mockApi.mediaNeighbors.mockImplementation((_library:number, _folder:number|"all", anchorId:number) => anchorId === 100
    ? Promise.resolve({anchor:items[0], before:[], after:items.slice(1)})
    : new Promise(() => {}));
  mockApi.media.mockImplementation(async (id:number) => items.find(item => item.id === id)!);
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100&root=20"]}><App/></MemoryRouter>);
  await screen.findByRole("img", {name:"p100.jpg"});
  for (const name of ["p101.jpg", "p102.jpg", "p103.jpg"]) {
    await waitFor(() => expect(screen.getByRole("button", {name:"Next media"})).toBeEnabled());
    fireEvent.click(screen.getByRole("button", {name:"Next media"}));
    expect(await screen.findByRole("img", {name})).toBeInTheDocument();
  }
  expect(screen.getByRole("button", {name:"Previous media"})).toBeEnabled();
  fireEvent.click(screen.getByRole("button", {name:"Previous media"}));
  expect(await screen.findByRole("img", {name:"p102.jpg"})).toBeInTheDocument();
});

test("timeline play mode title keeps one library crumb while paging", async () => {
  // The library crumb links to the timeline of the root folder, the same URL
  // as that folder's own crumb; keying crumbs by URL duplicated React keys
  // and left a stale library crumb behind on every step.
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.libraries.mockResolvedValue([{id:1, name:"Family", roots:[]}]);
  // Paging crosses between the root folder and its subfolder, so the crumb
  // list changes length on the way, as with real nested folders.
  const photos = {id:20, parentId:-1, relativePath:"Photos", name:"Photos"};
  const trip = {id:21, parentId:20, relativePath:"Photos/Trip", name:"Trip"};
  mockApi.folderEntries.mockImplementation(async (_library:number, folderId:number) => ({entries:[], chain:folderId === 21 ? [photos, trip] : [photos]}));
  const items = [100, 101, 102, 103].map(id => ({id, folderId:id % 2 ? 21 : 20, relativePath:`Photos/p${id}.jpg`, name:`p${id}.jpg`, kind:"image" as const, mimeType:"image/jpeg", size:10, metadata:{}, gps:"50.45,30.52", takenAt:`2020-08-21T12:${id - 50}:00Z`}));
  mockApi.map.mockResolvedValue(items.map(item => ({...item, libraryId:1})));
  mockApi.mediaNeighbors.mockImplementation(async (_library:number, _folder:number|"all", anchorId:number) => {
    const at = items.findIndex(item => item.id === anchorId);
    return {anchor:items[at], before:items.slice(0, at).reverse(), after:items.slice(at + 1)};
  });
  mockApi.media.mockImplementation(async (id:number) => items.find(item => item.id === id)!);
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100&root=20"]}><App/></MemoryRouter>);
  const breadcrumb = await screen.findByLabelText("Breadcrumb");
  await waitFor(() => expect(breadcrumb).toHaveTextContent("p100.jpg"));
  for (const [button, name] of [["Next media", "p101.jpg"], ["Next media", "p102.jpg"], ["Next media", "p103.jpg"], ["Previous media", "p102.jpg"]]) {
    await waitFor(() => expect(screen.getByRole("button", {name:button})).toBeEnabled());
    fireEvent.click(screen.getByRole("button", {name:button}));
    await waitFor(() => expect(screen.getByLabelText("Breadcrumb")).toHaveTextContent(name));
  }
  const labels = Array.from(screen.getByLabelText("Breadcrumb").querySelectorAll(".crumb")).map(crumb => crumb.textContent?.replace(/^ \/ /, ""));
  expect(labels).toEqual(["Timeline of Libraries", "Family", "Photos", "p102.jpg"]);
  fireEvent.click(screen.getByRole("button", {name:"Next media"}));
  await waitFor(() => expect(screen.getByLabelText("Breadcrumb")).toHaveTextContent("p103.jpg"));
  const nested = Array.from(screen.getByLabelText("Breadcrumb").querySelectorAll(".crumb")).map(crumb => crumb.textContent?.replace(/^ \/ /, ""));
  expect(nested).toEqual(["Timeline of Libraries", "Family", "Photos", "Trip", "p103.jpg"]);
  // Switching to a title whose first crumb differs (the map) makes React
  // match the old crumbs by key; a duplicated key left an orphan behind.
  fireEvent.click(screen.getByRole("button", {name:"Previous media"}));
  await waitFor(() => expect(screen.getByLabelText("Breadcrumb")).toHaveTextContent("p102.jpg"));
  fireEvent.click(screen.getByRole("button", {name:"Show info panel"}));
  fireEvent.click((await screen.findAllByRole("link", {name:"Open on map"})).at(-1)!);
  await waitFor(() => expect(screen.getByLabelText("Breadcrumb")).toHaveTextContent("Map of Family"));
  await waitFor(() => expect(Array.from(screen.getByLabelText("Breadcrumb").querySelectorAll(".crumb")).map(crumb => crumb.textContent?.replace(/^ \/ /, ""))).toEqual(["Map of Family", "Photos", "p102.jpg"]));
});

test("returning from the viewer to the timeline focuses the item that was open", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.libraries.mockResolvedValue([{id:1, name:"Family", roots:[]}]);
  mockApi.folderEntries.mockResolvedValue({entries:[], chain:[
    {id:20, parentId:-1, relativePath:"Photos", name:"Photos"}
  ]});
  mockApi.folderMedia.mockResolvedValue([
    {id:100, folderId:20, relativePath:"Photos/one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2020-08-21T12:34:00Z"},
    {id:102, folderId:20, relativePath:"Photos/two.mp4", name:"two.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{}, gps:"", takenAt:"2020-08-21T13:34:00Z"}
  ]);
  mockApi.media.mockResolvedValue({id:102, folderId:20, relativePath:"Photos/two.mp4", name:"two.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{}, gps:"", takenAt:"2020-08-21T13:34:00Z"});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=102&root=20"]}><App/></MemoryRouter>);
  const breadcrumb = await screen.findByLabelText("Breadcrumb");
  await waitFor(() => expect(breadcrumb).toHaveTextContent("two.mp4"));
  fireEvent.click(screen.getByRole("link", {name:"Family"}));
  await waitFor(() => expect(document.querySelector('[data-kb-id="m102"]')).toHaveClass("kb-focus"));
  expect(document.querySelector('[data-kb-id="m100"]')).not.toHaveClass("kb-focus");
});

test("returning to a big timeline draws the open item's date group first, focuses it, then prepends the groups above", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.libraries.mockResolvedValue([{id:1, name:"Family", roots:[]}]);
  mockApi.folderEntries.mockResolvedValue({entries:[], chain:[{id:20, parentId:-1, relativePath:"Photos", name:"Photos"}]});
  // 600 one-item date groups; the item that was open sits in group 301, so
  // 300 cards precede it.
  const day = (i:number) => new Date(Date.UTC(2020, 0, 1) + i * 86_400_000).toISOString();
  const media = Array.from({length:600}, (_, i) => ({id:1000 + i, folderId:20, relativePath:`Photos/${i}.jpg`, name:`${i}.jpg`, kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:day(i)}));
  const target = media[300];
  mockApi.folderMedia.mockResolvedValue(media);
  mockApi.media.mockResolvedValue(target);
  // Cards on screen at the moment the item is first centred.
  let cardsWhenCentred = -1;
  let firstCardWhenCentred:string|undefined;
  (HTMLElement.prototype as unknown as {scrollIntoView:unknown}).scrollIntoView = function(this:HTMLElement, options:ScrollIntoViewOptions) {
    if (options?.block === "center" && this.dataset.kbId === `m${target.id}` && cardsWhenCentred < 0) {
      const cards = document.querySelectorAll<HTMLElement>("[data-kb-card]");
      cardsWhenCentred = cards.length;
      firstCardWhenCentred = cards[0]?.dataset.kbId;
    }
  };
  try {
    render(<MemoryRouter initialEntries={[`/library/1/view/20?item=${target.id}&root=20`]}><App/></MemoryRouter>);
    const breadcrumb = await screen.findByLabelText("Breadcrumb");
    await waitFor(() => expect(breadcrumb).toHaveTextContent(target.name));
    fireEvent.click(screen.getByRole("link", {name:"Family"}));
    await waitFor(() => expect(cardsWhenCentred).toBeGreaterThan(0));
    // The target's group is drawn first: none of the 300 cards above it yet.
    expect(firstCardWhenCentred).toBe(`m${target.id}`);
    expect(cardsWhenCentred).toBeLessThanOrEqual(300);
    // The groups above arrive afterwards, in date order, and focus stays.
    await waitFor(() => expect(document.querySelectorAll("[data-kb-card]")).toHaveLength(600));
    expect((document.querySelector("[data-kb-card]") as HTMLElement).dataset.kbId).toBe(`m${media[0].id}`);
    expect(document.querySelector(`[data-kb-id="m${target.id}"]`)).toHaveClass("kb-focus");
  } finally {
    delete (HTMLElement.prototype as unknown as {scrollIntoView?:unknown}).scrollIntoView;
  }
});

test("library timeline groups media by date along a vertical ruler", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.libraryMedia.mockResolvedValue([
    {id:100, folderId:20, relativePath:"2020/one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2020-08-21T12:34:00Z"},
    {id:102, folderId:20, relativePath:"2020/two.mp4", name:"two.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{}, gps:"", takenAt:"2020-08-21T13:34:00Z"},
    {id:101, folderId:21, relativePath:"old.jpg", name:"old.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}
  ]);
  render(<MemoryRouter initialEntries={["/library/1/timeline"]}><App/></MemoryRouter>);
  await screen.findByText("two.mp4");
  const cards = Array.from(document.querySelectorAll("article.card.media"));
  expect(cards.map(card => card.textContent)).toEqual([
    expect.stringContaining("old.jpg"),
    expect.stringContaining("one.jpg"),
    expect.stringContaining("two.mp4")
  ]);
  expect(screen.queryByRole("heading", {name:"2020-08-21"})).not.toBeInTheDocument();
  expect(screen.queryByRole("heading", {name:"Unknown date"})).not.toBeInTheDocument();
  const groups = Array.from(document.querySelectorAll(".timeline-grid .timeline-group"));
  expect(groups.length).toBe(2);
  const dateLabels0 = Array.from(document.querySelectorAll(".timeline-group-caption"));
  if (dateLabels0[0].textContent!.includes("2020")) {
    expect(groups[0].querySelectorAll(".timeline-group-grid .media").length).toBe(2);
    expect(groups[1].querySelectorAll(".timeline-group-grid .media").length).toBe(1);
    expect(dateLabels0.map(label => label.textContent)).toEqual([
      expect.stringContaining("2020"),
      "Unknown date"
    ]);
  } else {
    expect(groups[0].querySelectorAll(".timeline-group-grid .media").length).toBe(1);
    expect(groups[1].querySelectorAll(".timeline-group-grid .media").length).toBe(2);
    expect(dateLabels0.map(label => label.textContent)).toEqual([
      "Unknown date",
      expect.stringContaining("2020")
    ]);
  }
  fireEvent.click(screen.getByRole("button", {name:"Media kinds"}));
  const kinds = await screen.findByRole("dialog", {name:"Media kinds"});
  fireEvent.click(within(kinds).getByRole("checkbox", {name:"Videos"}));
  fireEvent.click(within(kinds).getByRole("checkbox", {name:"Documents"}));
  expect(screen.queryByText("two.mp4")).not.toBeInTheDocument();
  fireEvent.click(screen.getByText("one.jpg"));
  expect(mockApi.entries).not.toHaveBeenCalledWith(1, "2020");
});

test("long folder names are allowed to wrap inside the entry", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  const longName = "this_is_a_very_long_folder_name_without_spaces_that_should_wrap_inside_the_tile";
  mockApi.entries.mockResolvedValue([{id:22, name:longName, relativePath:longName, type:"folder", folderThumbnail:24}]);
  render(<MemoryRouter initialEntries={["/library/1"]}><App/></MemoryRouter>);
  const title = await screen.findByRole("button", {name:longName});
  expect(title).toHaveClass("folder-title-button");
});

test("media name and gps are saved only after explicit save", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}
  ], chain: []});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Show info panel"}));
  const name = await screen.findByLabelText("Name");
  fireEvent.change(name, {target:{value:"renamed.jpg"}});
  fireEvent.change(screen.getByLabelText("GPS"), {target:{value:"50.45,30.52"}});
  expect(mockApi.updateMediaDetails).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", {name:"Save"}));
  await waitFor(() => expect(mockApi.updateMediaDetails).toHaveBeenCalledWith(100, {name:"renamed.jpg", gps:"50.45,30.52", takenAt:"", notes:""}));
  expect(screen.getByRole("link", {name:"Open on map"})).toHaveAttribute("href", "/map?item=100&inLibrary=1&inFolder=20");
  fireEvent.click(screen.getByRole("button", {name:"Hide info panel"}));
  expect(screen.getByRole("button", {name:"Show info panel"})).toHaveTextContent("<<");
});

test("notes render Markdown with clickable links on cards and in the viewer Notes tab", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  const note = "**Spot** near\nhttps://maps.app.goo.gl/abc (https://www.google.com/maps/@50.4,30.4,3a)";
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"", notes:note}}
  ], chain: []});
  const {unmount} = render(<MemoryRouter initialEntries={["/library/1/folder/20"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Show notes"}));
  const popover = await screen.findByRole("dialog", {name:"Notes: one.jpg"});
  expect(within(popover).getByText("Spot").tagName).toBe("STRONG");
  expect(within(popover).getAllByRole("link").map(link => link.getAttribute("href"))).toEqual(["https://maps.app.goo.gl/abc", "https://www.google.com/maps/@50.4,30.4,3a"]);
  unmount();
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Show info panel"}));
  fireEvent.click(await screen.findByRole("tab", {name:"Notes"}));
  const formatted = await screen.findByLabelText("Formatted notes");
  expect(within(formatted).getAllByRole("link")[1]).toHaveAttribute("href", "https://www.google.com/maps/@50.4,30.4,3a");
  expect(within(formatted).getAllByRole("link")[1]).toHaveAttribute("target", "_blank");
  // Only one view at a time: the formatted note, no text box.
  expect(within(screen.getByRole("tabpanel", {name:"Notes"})).queryByRole("textbox")).toBeNull();
});

test("fuzzy metadata key scores prefer exact, prefix, substring, then letters in order", () => {
  expect(fuzzyKeyScore("Model", "model")).toBe(0);
  expect(fuzzyKeyScore("Model", "ode")).not.toBeNull();
  expect(fuzzyKeyScore("Model", "mdl")).not.toBeNull();
  expect(fuzzyKeyScore("Make", "ode")).toBeNull();
  expect(fuzzyKeyScore("ModelID", "mod")!).toBeLessThan(fuzzyKeyScore("Model", "ode")!);
  expect(fuzzyKeyScore("Model", "ode")!).toBeLessThan(fuzzyKeyScore("ExposureMode", "ode")!);
  expect(fuzzyKeyScore("Model", "ode")!).toBeLessThan(fuzzyKeyScore("Model", "mdl")!);
  expect(fuzzyKeyScore("Model", " ")).toBeNull();
});

test("metadata key search jumps to the match without filtering and survives paging to the next item", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  const exif = (model:string) => ({Make:"Google", Model:model, ExposureMode:0, ISO:50});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{exif:exif("Pixel 7a")}, gps:"", takenAt:""}},
    {id:101, name:"two.jpg", relativePath:"two.jpg", type:"media", media:{id:101, folderId:20, relativePath:"two.jpg", name:"two.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{exif:exif("Pixel 8")}, gps:"", takenAt:""}}
  ], chain: []});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Show info panel"}));
  fireEvent.click(await screen.findByRole("tab", {name:"Metadata"}));
  const search = await screen.findByLabelText("Find metadata key");
  fireEvent.change(search, {target:{value:"ode"}});
  const currentLine = () => document.querySelector(".metadata-line.current")?.textContent ?? "";
  // Model ranks first; nothing is filtered out.
  await waitFor(() => expect(currentLine()).toContain('"Model": "Pixel 7a"'));
  expect(document.querySelector(".metadata-json-section pre")?.textContent).toContain('"Make": "Google"');
  expect(screen.getByText("1/2")).toBeInTheDocument();
  fireEvent.keyDown(search, {key:"Enter"});
  await waitFor(() => expect(currentLine()).toContain('"ExposureMode"'));
  fireEvent.click(screen.getByRole("button", {name:"Previous match"}));
  await waitFor(() => expect(currentLine()).toContain('"Model"'));
  // The search stays when paging; the next item jumps to its own match.
  fireEvent.click(screen.getByRole("button", {name:"Next media"}));
  expect(await screen.findByRole("img", {name:"two.jpg"})).toBeInTheDocument();
  expect(screen.getByLabelText("Find metadata key")).toHaveValue("ode");
  await waitFor(() => expect(currentLine()).toContain('"Model": "Pixel 8"'));
  fireEvent.change(screen.getByLabelText("Find metadata key"), {target:{value:""}});
});

test("media notes are edited and saved from the Notes tab after metadata", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"", notes:"existing note"}}
  ], chain: []});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Show info panel"}));
  const metadataTab = await screen.findByRole("tab", {name:"Metadata"});
  const notesTab = screen.getByRole("tab", {name:"Notes"});
  expect(metadataTab.compareDocumentPosition(notesTab) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(notesTab);
  // A note opens formatted; Edit switches to the text box.
  fireEvent.click(within(screen.getByRole("tabpanel", {name:"Notes"})).getByRole("button", {name:"Edit"}));
  const textarea = within(screen.getByRole("tabpanel", {name:"Notes"})).getByRole("textbox");
  expect(textarea).toHaveValue("existing note");
  expect(screen.getByRole("button", {name:"Save"})).toBeDisabled();
  fireEvent.change(textarea, {target:{value:"a longer note"}});
  expect(screen.getByRole("button", {name:"Save"})).toBeEnabled();
  fireEvent.click(screen.getByRole("button", {name:"Save"}));
  await waitFor(() => expect(mockApi.updateMediaDetails).toHaveBeenCalledWith(100, {name:"one.jpg", gps:"", takenAt:"", notes:"a longer note"}));
  expect(textarea).toHaveValue("a longer note");
});

test("selected media info tab is remembered when navigating to adjacent items", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"", notes:"note one"}},
    {id:101, name:"two.jpg", relativePath:"two.jpg", type:"media", media:{id:101, folderId:20, relativePath:"two.jpg", name:"two.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"", notes:"note two"}}
  ], chain: []});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Show info panel"}));
  fireEvent.click(screen.getByRole("tab", {name:"Notes"}));
  expect(within(screen.getByRole("tabpanel", {name:"Notes"})).getByLabelText("Formatted notes")).toHaveTextContent("note one");
  fireEvent.click(screen.getByRole("button", {name:"Next media"}));
  expect(await screen.findByRole("img", {name:"two.jpg"})).toBeInTheDocument();
  expect(screen.getByRole("tab", {name:"Notes"})).toHaveAttribute("aria-selected", "true");
  expect(within(screen.getByRole("tabpanel", {name:"Notes"})).getByLabelText("Formatted notes")).toHaveTextContent("note two");
  fireEvent.click(screen.getByRole("button", {name:"Previous media"}));
  expect(await screen.findByRole("img", {name:"one.jpg"})).toBeInTheDocument();
  expect(screen.getByRole("tab", {name:"Notes"})).toHaveAttribute("aria-selected", "true");
});

test("saved gps and name stick when navigating to an adjacent item and back", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}},
    {id:101, name:"two.jpg", relativePath:"two.jpg", type:"media", media:{id:101, folderId:20, relativePath:"two.jpg", name:"two.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}
  ], chain: []});
  mockApi.updateMediaDetails.mockImplementation(async (id:number|string, input:{name:string; gps:string|null; takenAt:string|null}) => ({
    id:Number(id), folderId:20, relativePath:"one.jpg", name:input.name,
    kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:input.gps ?? "", takenAt:input.takenAt ?? ""
  }));
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Show info panel"}));
  fireEvent.change(await screen.findByLabelText("Name"), {target:{value:"edited.jpg"}});
  fireEvent.change(screen.getByLabelText("GPS"), {target:{value:"50.45,30.52"}});
  fireEvent.click(screen.getByRole("button", {name:"Save"}));
  await waitFor(() => expect(mockApi.updateMediaDetails).toHaveBeenCalledWith(100, {name:"edited.jpg", gps:"50.45,30.52", takenAt:"", notes:""}));
  fireEvent.click(screen.getByRole("button", {name:"Next media"}));
  expect(await screen.findByRole("img", {name:"two.jpg"})).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Previous media"}));
  expect(await screen.findByRole("img", {name:"edited.jpg"})).toBeInTheDocument();
  expect(screen.getByLabelText("GPS")).toHaveValue("50.45,30.52");
  expect(screen.getByLabelText("Name")).toHaveValue("edited.jpg");
});

test("media info shows the date in the configured format, copyable, and pasting saves it", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.userSettings.mockResolvedValue({theme:"light", codec:"h264-aac-mp4", zoom:100, dateFormat:"dmy", streamChunkSize:10000, defaultThumbImage:"mountains", defaultThumbVideo:"mountains", defaultThumbFolder:"mountains", language:"auto"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2020-08-21T12:34:00Z"}}
  ], chain: []});
  mockApi.updateMediaDetails.mockImplementation(async (id:number|string, input:{name:string; gps:string|null; takenAt:string|null}) => ({
    id:Number(id), folderId:20, relativePath:"one.jpg", name:input.name,
    kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:input.gps ?? "", takenAt:input.takenAt ?? ""
  }));
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Show info panel"}));
  const date = new Date("2020-08-21T12:34:00Z");
  const pad2 = (value:number) => String(value).padStart(2, "0");
  const expected = `${pad2(date.getDate())}.${pad2(date.getMonth() + 1)}.${date.getFullYear()} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const dateInput = await screen.findByLabelText("Date");
  expect(dateInput).toHaveValue(expected);
  expect(dateInput.closest(".media-date-editor")).toContainElement(screen.getByRole("button", {name:"Copy date"}));
  expect(screen.getByRole("button", {name:"Copy date"})).toBeInTheDocument();
  const pasted = new Date(2020, 7, 21, 14, 30);
  fireEvent.change(screen.getByLabelText("Date"), {target:{value:`${pad2(pasted.getDate())}.${pad2(pasted.getMonth() + 1)}.${pasted.getFullYear()} ${pad2(pasted.getHours())}:${pad2(pasted.getMinutes())}`}});
  fireEvent.click(screen.getByRole("button", {name:"Save"}));
  await waitFor(() => expect(mockApi.updateMediaDetails).toHaveBeenCalledWith(100, {name:"one.jpg", gps:"", takenAt:pasted.toISOString(), notes:""}));
});

test("media info shows and parses the date format with seconds", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.userSettings.mockResolvedValue({theme:"light", codec:"h264-aac-mp4", zoom:100, dateFormat:"dmy-ss", streamChunkSize:10000, defaultThumbImage:"mountains", defaultThumbVideo:"mountains", defaultThumbFolder:"mountains", language:"auto"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2020-08-21T12:34:56Z"}}
  ], chain: []});
  mockApi.updateMediaDetails.mockImplementation(async (id:number|string, input:{name:string; gps:string|null; takenAt:string|null}) => ({
    id:Number(id), folderId:20, relativePath:"one.jpg", name:input.name,
    kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:input.gps ?? "", takenAt:input.takenAt ?? ""
  }));
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Show info panel"}));
  const date = new Date("2020-08-21T12:34:56Z");
  const pad2 = (value:number) => String(value).padStart(2, "0");
  const expected = `${pad2(date.getDate())}.${pad2(date.getMonth() + 1)}.${date.getFullYear()} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  expect(await screen.findByLabelText("Date")).toHaveValue(expected);
  const pasted = new Date(2020, 7, 21, 14, 30, 15);
  fireEvent.change(screen.getByLabelText("Date"), {target:{value:`${pad2(pasted.getDate())}.${pad2(pasted.getMonth() + 1)}.${pasted.getFullYear()} ${pad2(pasted.getHours())}:${pad2(pasted.getMinutes())}:${pad2(pasted.getSeconds())}`}});
  fireEvent.click(screen.getByRole("button", {name:"Save"}));
  await waitFor(() => expect(mockApi.updateMediaDetails).toHaveBeenCalledWith(100, {name:"one.jpg", gps:"", takenAt:pasted.toISOString(), notes:""}));
});

test("the date picker opens a themed calendar right-aligned to the pick button and writes the new date back into the text input", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.userSettings.mockResolvedValue({theme:"dark", codec:"h264-aac-mp4", zoom:100, dateFormat:"dmy", language:"auto", streamChunkSize:10000, defaultThumbImage:"mountains", defaultThumbVideo:"mountains", defaultThumbFolder:"mountains", mapTileProviderLight:"osm", mapTileProviderDark:"osm", mapMaxZoom:19, poiProviderLight:"overpass", poiProviderDark:"overpass", poiProviders:{overpass:{endpoint:""}}});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2024-03-15T09:30:00Z"}}
  ], chain: []});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Show info panel"}));
  const pickButton = screen.getByRole("button", {name:"Pick date and time"});
  // Calendar icon button should be the rightmost cell of the row.
  const editor = pickButton.closest(".media-date-editor")!;
  expect(editor.children[editor.children.length - 1]).toBe(pickButton);
  fireEvent.click(pickButton);
  const dialog = await screen.findByRole("dialog", {name:"Pick date"});
  expect(dialog).toHaveClass("media-date-calendar");
  expect(dialog.style.top).not.toBe("");
  expect(dialog.style.right).not.toBe("");
  // Pick the 22nd day of the displayed month — keeps the existing time-of-day.
  const day22 = within(dialog).getByRole("button", {name:"22"});
  fireEvent.click(day22);
  expect(screen.queryByRole("dialog", {name:"Pick date"})).not.toBeInTheDocument();
  const dateInput = screen.getByLabelText("Date") as HTMLInputElement;
  expect(dateInput.value).toMatch(/^22\.03\.2024 /);
});

test("clearing gps in the info panel sends an empty string so the backend can NULL it", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"50.45,30.52", takenAt:""}}
  ], chain: []});
  mockApi.updateMediaDetails.mockResolvedValue({id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Show info panel"}));
  const gps = await screen.findByLabelText("GPS");
  expect(gps).toHaveValue("50.45,30.52");
  fireEvent.change(gps, {target:{value:""}});
  fireEvent.click(screen.getByRole("button", {name:"Save"}));
  await waitFor(() => expect(mockApi.updateMediaDetails).toHaveBeenCalledWith(100, {name:"one.jpg", gps:"", takenAt:"", notes:""}));
});

test("media info groups metadata into one subtab per source (exif, ffprobe)", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.folderEntries.mockResolvedValue({entries:[{id:100, name:"DSC_5743.jpg", relativePath:"DSC_5743.jpg", type:"media", media:{id:100, folderId:20, relativePath:"DSC_5743.jpg", name:"DSC_5743.jpg", kind:"image", mimeType:"image/jpeg", size:10, gps:"", takenAt:"2010-08-23T17:54:08Z", metadata:{exif:{Make:"NIKON CORPORATION", Model:"NIKON D50", DateTimeOriginal:"2010:08:23 17:54:08", FNumber:3.5, ExposureTime:0.03333333333, ISO:"0 1600", FocalLength:18, HistoryParams:"darktable-noise", BlueTRC:"(Binary data)", FileModifyDate:"2026:07:29 06:12:16+00:00", MIMEType:"image/jpeg"}, ffprobe:{streams:[{codec_type:"video", codec_name:"mjpeg"}]}}}}], chain: []});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("Show info panel"));
  fireEvent.click(await screen.findByRole("tab", {name:"Metadata"}));
  const subtabs = screen.getAllByRole("tab", {hidden:false}).filter(tab => tab.id?.startsWith("metadata-tab-"));
  expect(subtabs).toHaveLength(2);
  expect(subtabs.map(tab => tab.textContent).sort()).toEqual(["exif","ffprobe"]);
  // exif is the alphabetically first source and starts active; the subtab
  // names the section, so no extra caption repeats it.
  expect(screen.getByRole("tab", {name:"exif"})).toHaveAttribute("aria-selected", "true");
  expect(screen.queryByRole("heading", {name:"exif"})).toBeNull();
  expect(screen.queryByRole("heading", {name:"Metadata"})).toBeNull();
  expect(screen.getByText(/"Make": "NIKON CORPORATION"/)).toBeInTheDocument();
  expect(screen.getByText(/"HistoryParams": "darktable-noise"/)).toBeInTheDocument();
  expect(screen.getByText(new RegExp('"BlueTRC": "\\(Binary data\\)"'))).toBeInTheDocument();
  expect(screen.getByText(new RegExp('"FileModifyDate": "2026:07:29 06:12:16\\+00:00"'))).toBeInTheDocument();
  expect(screen.getByText(new RegExp('"MIMEType": "image/jpeg"'))).toBeInTheDocument();
  // ffprobe content should not be visible until the user switches to it.
  expect(screen.queryByText(/"codec_name": "mjpeg"/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("tab", {name:"ffprobe"}));
  expect(screen.getByRole("tab", {name:"ffprobe"})).toHaveAttribute("aria-selected", "true");
  expect(screen.getByText(/"codec_name": "mjpeg"/)).toBeInTheDocument();
  expect(screen.queryByText(/"Make"/)).not.toBeInTheDocument();
});

test("media viewer uses side arrows and keyboard shortcuts for previous and next", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}},
    {id:101, name:"two.jpg", relativePath:"two.jpg", type:"media", media:{id:101, folderId:20, relativePath:"two.jpg", name:"two.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}
  ], chain: [{id:20, parentId:-1, relativePath:"Photos", name:"Photos"}]});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  expect(await screen.findByRole("link", {name:"Photos"})).toHaveAttribute("href", "/library/1/folder/20");
  expect(screen.getByRole("button", {name:"Show main menu"})).toHaveTextContent("vv");
  fireEvent.click(screen.getByRole("button", {name:"Show main menu"}));
  expect(screen.getByRole("button", {name:"Hide main menu"})).toHaveTextContent("^^");
  expect(await screen.findByRole("img", {name:"one.jpg"})).toBeInTheDocument();
  expect(screen.getByRole("button", {name:"Previous media"})).toHaveTextContent("<");
  expect(screen.getByRole("button", {name:"Previous media"})).toBeDisabled();
  expect(screen.getByRole("button", {name:"Next media"})).toHaveTextContent(">");
  expect(screen.getByRole("button", {name:"Zoom out"})).not.toBeDisabled();
  expect(screen.getByRole("button", {name:"Reset zoom"})).toHaveTextContent("100%");
  fireEvent.click(screen.getByRole("button", {name:"Zoom in"}));
  expect(screen.getByRole("button", {name:"Reset zoom"})).toHaveTextContent("125%");
  const image = screen.getByRole("img", {name:"one.jpg"});
  expect(image).toHaveClass("zoomed-image");
  fireEvent.click(screen.getByRole("button", {name:"Reset zoom"}));
  expect(screen.getByRole("button", {name:"Reset zoom"})).toHaveTextContent("100%");
  expect(image).toHaveStyle({transform:"translate(0px, 0px) rotate(0deg) scale(1)"});
  fireEvent.click(screen.getByRole("button", {name:"Next media"}));
  expect(await screen.findByRole("img", {name:"two.jpg"})).toBeInTheDocument();
  expect(screen.getByRole("button", {name:"Reset zoom"})).toHaveTextContent("100%");
  fireEvent.keyDown(document.body, {key:"ArrowLeft"});
  expect(await screen.findByRole("img", {name:"one.jpg"})).toBeInTheDocument();
  fireEvent.keyDown(document.body, {key:"ArrowRight"});
  expect(await screen.findByRole("img", {name:"two.jpg"})).toBeInTheDocument();
});

test("media viewer renders documents in an iframe without zoom controls", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"notes.txt", relativePath:"notes.txt", type:"media", media:{id:100, folderId:20, relativePath:"notes.txt", name:"notes.txt", kind:"document", mimeType:"text/plain", size:10, metadata:{}, gps:"", takenAt:""}}
  ], chain: [{id:20, parentId:-1, relativePath:"Photos", name:"Photos"}]});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  const frame = await screen.findByTitle("notes.txt");
  expect(frame).toHaveClass("viewer-document");
  await waitFor(() => expect(mockApi.documentContent).toHaveBeenCalledWith(100));
  expect(frame).not.toHaveAttribute("hidden");
  expect(screen.queryByRole("button", {name:"Zoom in"})).not.toBeInTheDocument();
  expect(screen.queryByRole("img", {name:"notes.txt"})).not.toBeInTheDocument();
});

test("native app opens documents through the MLSafeInsets bridge instead of an iframe", async () => {
  const openDocument = vi.fn();
  (window as unknown as {MLSafeInsets:unknown}).MLSafeInsets = {
    getTop: () => 0, getBottom: () => 0, getLeft: () => 0, getRight: () => 0,
    setDarkSystemIcons: () => void 0, setImmersive: () => void 0, openDocument,
  };
  try {
    mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
    mockApi.folderEntries.mockResolvedValue({entries:[
      {id:100, name:"notes.pdf", relativePath:"notes.pdf", type:"media", media:{id:100, folderId:20, relativePath:"notes.pdf", name:"notes.pdf", kind:"document", mimeType:"application/pdf", size:10, metadata:{}, gps:"", takenAt:""}}
    ], chain: [{id:20, parentId:-1, relativePath:"Photos", name:"Photos"}]});
    render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
    await waitFor(() => expect(openDocument).toHaveBeenCalledTimes(1));
    expect(openDocument).toHaveBeenCalledWith(expect.stringMatching(/\/api\/v1\/media\/100\/content$/));
    expect(screen.queryByTitle("notes.pdf")).not.toBeInTheDocument();
    expect(mockApi.documentContent).not.toHaveBeenCalled();
  } finally {
    delete (window as unknown as {MLSafeInsets?:unknown}).MLSafeInsets;
  }
});

function playCacheFolder(count:number, videoIds:number[] = []) {
  return {entries:Array.from({length:count}, (_, offset) => {
    const id = 200 + offset;
    const video = videoIds.includes(id);
    const name = `p${id}.${video ? "mp4" : "jpg"}`;
    return {id, name, relativePath:name, type:"media", media:{id, folderId:20, relativePath:name, name, kind:video ? "video" : "image", mimeType:video ? "video/mp4" : "image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}};
  }), chain:[]};
}

async function renderPlayCache(forward:number, backward:number, anchor:number, videoIds:number[] = [], keep = 0) {
  const fetched:string[] = [];
  const fetchStub = vi.fn(async (url:string) => { fetched.push(String(url)); return new Response(new Blob(["x"])); });
  vi.stubGlobal("fetch", fetchStub);
  const urls = URL as unknown as {createObjectURL?:unknown; revokeObjectURL?:unknown};
  const saved = {create:urls.createObjectURL, revoke:urls.revokeObjectURL};
  let blobs = 0;
  urls.createObjectURL = vi.fn(() => `blob:test-${++blobs}`);
  const revoke = vi.fn();
  urls.revokeObjectURL = revoke;
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.userSettings.mockResolvedValue({...(await mockApi.userSettings()), playCacheForward:forward, playCacheBackward:backward, playCacheKeep:keep});
  mockApi.folderEntries.mockResolvedValue(playCacheFolder(10, videoIds));
  const view = render(<MemoryRouter initialEntries={[`/library/1/view/20?item=${anchor}`]}><App/></MemoryRouter>);
  await screen.findByRole("img", {name:`p${anchor}.jpg`});
  const contentIds = () => fetched.map(url => Number(url.match(/media\/(\d+)\/content/)?.[1])).filter(Number.isFinite).sort((a, b) => a - b);
  const restore = () => { view.unmount(); urls.createObjectURL = saved.create; urls.revokeObjectURL = saved.revoke; vi.unstubAllGlobals(); };
  return {contentIds, restore, revoked:() => revoke.mock.calls.length};
}

test.each([
  ["releases the passed photo with keep 0", 0, 1],
  ["keeps the passed photo within keep 2", 2, 0],
  ["keeps everything with unlimited keep", -1, 0],
])("play mode cache %s", async (_name, keep, released) => {
  const {contentIds, restore, revoked} = await renderPlayCache(1, 0, 204, [], keep);
  try {
    await waitFor(() => expect(contentIds()).toEqual([204, 205]));
    fireEvent.keyDown(document.body, {key:"ArrowRight"});
    await screen.findByRole("img", {name:"p205.jpg"});
    await waitFor(() => expect(contentIds()).toEqual([204, 205, 206]));
    expect(revoked()).toBe(released);
  } finally {
    restore();
  }
});

test.each([
  ["3 ahead and 1 behind by default", 3, 1, 204, [203, 204, 205, 206, 207]],
  ["typed counts", 2, 3, 204, [201, 202, 203, 204, 205, 206]],
  ["nothing either way", 0, 0, 204, [204]],
  ["forward only", 4, 0, 204, [204, 205, 206, 207, 208]],
  ["counts beyond the folder", 1000, 1000, 204, [200, 201, 202, 203, 204, 205, 206, 207, 208, 209]],
  ["unlimited both ways", -1, -1, 204, [200, 201, 202, 203, 204, 205, 206, 207, 208, 209]],
  ["unlimited ahead, 1 behind", -1, 1, 206, [205, 206, 207, 208, 209]],
  ["1 ahead, unlimited behind", 1, -1, 203, [200, 201, 202, 203, 204]],
])("play mode caches %s", async (_name, forward, backward, anchor, expected) => {
  const {contentIds, restore} = await renderPlayCache(forward, backward, anchor);
  try {
    await waitFor(() => expect(contentIds()).toEqual(expected));
    // Nothing outside the window is requested later either.
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(contentIds()).toEqual(expected);
  } finally {
    restore();
  }
});

test("play mode cache warms video covers instead of downloading clips", async () => {
  const {contentIds, restore} = await renderPlayCache(2, 0, 204, [205]);
  try {
    await waitFor(() => expect(contentIds()).toEqual([204, 206]));
    expect(mockApi.thumbnailUrl).toHaveBeenCalledWith(205, 0);
  } finally {
    restore();
  }
});

test("media viewer does not refetch items already present in folder entries", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}},
    {id:101, name:"two.jpg", relativePath:"two.jpg", type:"media", media:{id:101, folderId:20, relativePath:"two.jpg", name:"two.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}
  ], chain: []});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  await screen.findByRole("img", {name:"one.jpg"});
  mockApi.media.mockClear();
  fireEvent.click(screen.getByRole("button", {name:"Next media"}));
  await screen.findByRole("img", {name:"two.jpg"});
  expect(mockApi.media).not.toHaveBeenCalled();
});

test("media viewer shows a recovery screen instead of an eternal spinner when the requested media no longer exists", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderMedia.mockResolvedValue([]);
  mockApi.media.mockRejectedValue(new Error("media not found"));
  render(<MemoryRouter initialEntries={["/library/7/view/38?item=999999&sort=date-asc&root=37"]}><App/></MemoryRouter>);
  expect(await screen.findByRole("heading", {name:"Media not found"})).toBeInTheDocument();
  expect(screen.queryByText("Loading media…")).not.toBeInTheDocument();
  expect(screen.getByRole("link", {name:"All libraries"})).toHaveAttribute("href", "/");
});

test("media viewer previous/next follows the requested date sort instead of the name order", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"a.jpg", relativePath:"a.jpg", type:"media", media:{id:100, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2020-01-01T00:00:00Z"}},
    {id:101, name:"b.jpg", relativePath:"b.jpg", type:"media", media:{id:101, folderId:20, relativePath:"b.jpg", name:"b.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2020-03-01T00:00:00Z"}},
    {id:102, name:"c.jpg", relativePath:"c.jpg", type:"media", media:{id:102, folderId:20, relativePath:"c.jpg", name:"c.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2020-02-01T00:00:00Z"}}
  ], chain: []});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100&sort=date"]}><App/></MemoryRouter>);
  await screen.findByRole("img", {name:"a.jpg"});
  expect(screen.getByRole("button", {name:"Previous media"})).toBeEnabled();
  expect(screen.getByRole("button", {name:"Next media"})).toBeDisabled();
  fireEvent.click(screen.getByRole("button", {name:"Previous media"}));
  expect(await screen.findByRole("img", {name:"c.jpg"})).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Previous media"}));
  expect(await screen.findByRole("img", {name:"b.jpg"})).toBeInTheDocument();
  fireEvent.keyDown(document.body, {key:"ArrowRight"});
  expect(await screen.findByRole("img", {name:"c.jpg"})).toBeInTheDocument();
});

test("media viewer previous/next uses the folder name order without a sort param", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"a.jpg", relativePath:"a.jpg", type:"media", media:{id:100, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2020-01-01T00:00:00Z"}},
    {id:101, name:"b.jpg", relativePath:"b.jpg", type:"media", media:{id:101, folderId:20, relativePath:"b.jpg", name:"b.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2020-03-01T00:00:00Z"}}
  ], chain: []});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  expect(await screen.findByRole("img", {name:"a.jpg"})).toBeInTheDocument();
  expect(screen.getByRole("button", {name:"Previous media"})).toBeDisabled();
  expect(screen.getByRole("button", {name:"Next media"})).toBeEnabled();
  fireEvent.click(screen.getByRole("button", {name:"Next media"}));
  expect(await screen.findByRole("img", {name:"b.jpg"})).toBeInTheDocument();
});

test("media viewer fetches an item that is not in folder entries", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}
  ], chain: []});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=999"]}><App/></MemoryRouter>);
  await waitFor(() => expect(mockApi.media).toHaveBeenCalledWith(999));
  expect(await screen.findByRole("img", {name:"one.jpg"})).toBeInTheDocument();
});

test("media viewer offers a download link for the current item where sharing is unavailable", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[{id:100, name:"one.jpg", relativePath:"Trips/Day1/one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"Trips/Day1/one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}], chain:[{id:20, parentId:-1, relativePath:"Photos", name:"Photos"}]});
  mockApi.contentUrl.mockReturnValue("/api/v1/media/100/content?download=1");
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  await waitFor(() => expect(screen.getByRole("img", {name:"one.jpg"})).toBeInTheDocument());
  expect(screen.getByRole("link", {name:"Download"})).toHaveAttribute("href", "/api/v1/media/100/content?download=1");
});

function shareFolder() {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[{id:100, name:"one.jpg", relativePath:"Trips/Day1/one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"Trips/Day1/one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}], chain:[{id:20, parentId:-1, relativePath:"Photos", name:"Photos"}]});
  mockApi.contentUrl.mockReturnValue("/api/v1/media/100/content?download=1");
}

test("in the Android app the viewer's Share button hands the original to the native share sheet", async () => {
  const shareMedia = vi.fn();
  (window as unknown as {MLSafeInsets:unknown}).MLSafeInsets = {
    getTop: () => 0, getBottom: () => 0, getLeft: () => 0, getRight: () => 0,
    setDarkSystemIcons: () => void 0, setImmersive: () => void 0, shareMedia,
  };
  try {
    shareFolder();
    render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
    await waitFor(() => expect(screen.getByRole("img", {name:"one.jpg"})).toBeInTheDocument());
    expect(screen.queryByRole("link", {name:"Download"})).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name:"Share"}));
    expect(shareMedia).toHaveBeenCalledWith(expect.stringMatching(/^https?:\/\/[^/]+\/api\/v1\/media\/100\/content\?download=1$/), "one.jpg", "image/jpeg");
  } finally {
    delete (window as unknown as {MLSafeInsets?:unknown}).MLSafeInsets;
  }
});

test("in a browser that shares files the viewer's Share button shares the original file", async () => {
  const nav = navigator as unknown as {share?:unknown; canShare?:unknown};
  const share = vi.fn(async () => undefined);
  nav.share = share;
  nav.canShare = () => true;
  try {
    shareFolder();
    render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
    await waitFor(() => expect(screen.getByRole("img", {name:"one.jpg"})).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", {name:"Share"}));
    await waitFor(() => expect(share).toHaveBeenCalledTimes(1));
    expect(mockApi.mediaFile).toHaveBeenCalledWith(100, "one.jpg", "image/jpeg");
    const [{files}] = share.mock.calls[0] as unknown as [{files:File[]}];
    expect(files[0].name).toBe("one.jpg");
  } finally {
    delete nav.share;
    delete nav.canShare;
  }
});

test("the info panel's map link next to the GPS field uses the 📍 pictogram, only for an item with GPS", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"50.45,30.52", takenAt:""}},
    {id:101, name:"two.jpg", relativePath:"two.jpg", type:"media", media:{id:101, folderId:20, relativePath:"two.jpg", name:"two.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}
  ], chain: []});
  const first = render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Show info panel"}));
  const link = await screen.findByRole("link", {name:"Open on map"});
  expect(link).toHaveTextContent("📍");
  expect(link).toHaveClass("joined-action");
  // Only the info panel's link: no extra map button over the media.
  expect(screen.getAllByRole("link", {name:"Open on map"})).toHaveLength(1);
  expect(link).toHaveAttribute("href", "/map?item=100&inLibrary=1&inFolder=20");
  first.unmount();
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=101"]}><App/></MemoryRouter>);
  await screen.findByRole("img", {name:"two.jpg"});
  fireEvent.click(await screen.findByRole("button", {name:"Show info panel"}));
  await screen.findByLabelText("GPS");
  expect(screen.queryByRole("link", {name:"Open on map"})).not.toBeInTheDocument();
});

test("media viewer up link goes to containing folder", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[{id:100, name:"one.jpg", relativePath:"Trips/Day1/one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"Trips/Day1/one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}], chain:[{id:20, parentId:-1, relativePath:"Photos", name:"Photos"}]});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("link", {name:"Photos"}));
  await waitFor(() => expect(mockApi.folderEntries).toHaveBeenCalledWith(1, 20, {offset:0, limit:1}));
});

test("folder breadcrumb links go through the folder chain to the library root", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[], chain:[
    {id:20, parentId:-1, relativePath:"Photos", name:"Photos"},
    {id:21, parentId:20, relativePath:"Photos/Nested", name:"Nested"}
  ]});
  render(<MemoryRouter initialEntries={["/library/1/folder/21"]}><App/></MemoryRouter>);
  await waitFor(() => expect(screen.getByText("Nested")).toBeInTheDocument());
  expect(screen.getByRole("link", {name:"Photos"})).toHaveAttribute("href", "/library/1/folder/20");
  expect(screen.getByRole("link", {name:"Family"})).toHaveAttribute("href", "/library/1");
  expect(screen.getByRole("link", {name:"Libraries"})).toHaveAttribute("href", "/");
});

test("breadcrumb back to a parent folder selects and reveals the folder you came from", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  const scrollIntoView = vi.fn();
  (HTMLElement.prototype as unknown as {scrollIntoView:unknown}).scrollIntoView = scrollIntoView;
  mockApi.folderEntries.mockImplementation((_libraryId:number, folderId:number) => Promise.resolve(folderId === 21
    ? {entries:[], chain:[
        {id:20, parentId:-1, relativePath:"Photos", name:"Photos"},
        {id:21, parentId:20, relativePath:"Photos/Nested", name:"Nested"}
      ]}
    : {entries:[{id:21, name:"Nested", relativePath:"Photos/Nested", type:"folder"}], chain:[
        {id:20, parentId:-1, relativePath:"Photos", name:"Photos"}
      ]}));
  render(<MemoryRouter initialEntries={["/library/1/folder/21"]}><App/></MemoryRouter>);
  await screen.findByText("Nested");
  fireEvent.click(screen.getByRole("link", {name:"Photos"}));
  const card = await waitFor(() => {
    const el = document.querySelector('.folder-entry[data-kb-id="f21"]');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  // The folder opened from is highlighted and scrolled into view so the user
  // sees where they came back to without scrolling.
  await waitFor(() => expect(card).toHaveClass("kb-focus"));
  expect(scrollIntoView).toHaveBeenCalledWith({block:"center", inline:"nearest"});
  delete (HTMLElement.prototype as unknown as {scrollIntoView?:unknown}).scrollIntoView;
});

test("browser Back from a subfolder focuses that subfolder in the parent", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  const scrollIntoView = vi.fn();
  (HTMLElement.prototype as unknown as {scrollIntoView:unknown}).scrollIntoView = scrollIntoView;
  mockApi.folderEntries.mockImplementation((_libraryId:number, folderId:number) => Promise.resolve(folderId === 21
    ? {entries:[], chain:[{id:20, parentId:-1, relativePath:"Photos", name:"Photos"}, {id:21, parentId:20, relativePath:"Photos/Nested", name:"Nested"}]}
    : {entries:[
        {id:22, name:"Other", relativePath:"Photos/Other", type:"folder"},
        {id:21, name:"Nested", relativePath:"Photos/Nested", type:"folder"}
      ], chain:[{id:20, parentId:-1, relativePath:"Photos", name:"Photos"}]}));
  function HistoryBack() {
    const navigate = useNavigate();
    return <button type="button" onClick={() => navigate(-1)}>History back</button>;
  }
  try {
    render(<MemoryRouter initialEntries={["/library/1/folder/20", "/library/1/folder/21"]} initialIndex={1}><App/><HistoryBack/></MemoryRouter>);
    await waitFor(() => expect(mockApi.folderEntries).toHaveBeenCalledWith(1, 21, expect.anything()));
    fireEvent.click(screen.getByRole("button", {name:"History back"}));
    await waitFor(() => expect(document.querySelector('.folder-entry[data-kb-id="f21"]')).toHaveClass("kb-focus"));
    expect(document.querySelector('.folder-entry[data-kb-id="f22"]')).not.toHaveClass("kb-focus");
    expect(scrollIntoView).toHaveBeenCalledWith({block:"center", inline:"nearest"});
  } finally {
    delete (HTMLElement.prototype as unknown as {scrollIntoView?:unknown}).scrollIntoView;
  }
});

test("a breadcrumb return target beyond the first loaded page is paged in and focused", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.userSettings.mockResolvedValue({theme:"light", language:"auto", codec:"h264-aac-mp4", zoom:100, dateFormat:"auto", streamChunkSize:2, defaultThumbImage:"mountains", defaultThumbVideo:"mountains", defaultThumbFolder:"mountains", mapTileProviderLight:"osm", mapTileProviderDark:"osm", mapMaxZoom:19, mapTileProviders:{}});
  const media = Array.from({length:7}, (_, i) => ({id:100 + i, name:`${i}.jpg`, relativePath:`Photos/${i}.jpg`, type:"media", media:{id:100 + i, folderId:20, relativePath:`Photos/${i}.jpg`, name:`${i}.jpg`, kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}));
  mockApi.folderEntries.mockImplementation((_libraryId:number, _folderId:number, options?:{offset?:number; limit?:number}) => {
    const offset = options?.offset ?? 0;
    const limit = options?.limit ?? media.length;
    return Promise.resolve({entries:media.slice(offset, offset + limit), chain:[{id:20, parentId:-1, relativePath:"Photos", name:"Photos"}]});
  });
  // As a viewer breadcrumb hands it over: the item sits on the 4th page of 2.
  function GoWithTarget() {
    const navigate = useNavigate();
    return <button type="button" onClick={() => navigate("/library/1/folder/20", {state:{returnToMediaId:106}})}>Go with target</button>;
  }
  render(<MemoryRouter initialEntries={["/favorites"]}><App/><GoWithTarget/></MemoryRouter>);
  await waitFor(() => expect(mockApi.userSettings).toHaveBeenCalled());
  await act(async () => { await Promise.resolve(); });
  fireEvent.click(screen.getByRole("button", {name:"Go with target"}));
  await waitFor(() => expect(document.querySelector('[data-kb-id="m106"]')).toHaveClass("kb-focus"), {timeout:4000});
  expect((mockApi.folderEntries.mock.calls as unknown[][]).filter(call => call[1] === 20 && (call[2] as {limit?:number}|undefined)?.limit === 2).length).toBeGreaterThanOrEqual(4);
});

test("breadcrumb uses the real folder name even when relativePath is empty", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[], chain:[{id:7, parentId:-1, relativePath:"", name:"Trip Photos"}]});
  render(<MemoryRouter initialEntries={["/library/1/folder/7"]}><App/></MemoryRouter>);
  await waitFor(() => expect(screen.getByText("Trip Photos")).toBeInTheDocument());
  expect(screen.queryByText("Folder 7")).not.toBeInTheDocument();
});

test("browser map button scopes to the library or current folder", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.entries.mockResolvedValue([]);
  const first = render(<MemoryRouter initialEntries={["/library/1"]}><App/></MemoryRouter>);
  await waitFor(() => { fireEvent.click(screen.getAllByRole("combobox", {name:/^Folders/})[0]); });
  fireEvent.click(await screen.findByRole("option", {name:"Map"}));
  const firstBar = await screen.findByLabelText("Breadcrumb");
  await waitFor(() => expect(firstBar).toHaveTextContent("Map of Family"));
  first.unmount();
  mockApi.folderEntries.mockResolvedValue({entries:[], chain:[
    {id:20, parentId:-1, relativePath:"Photos", name:"Photos"}
  ]});
  render(<MemoryRouter initialEntries={["/library/1/folder/20"]}><App/></MemoryRouter>);
  await waitFor(() => { fireEvent.click(screen.getAllByRole("combobox", {name:/^Folders/})[0]); });
  fireEvent.click(await screen.findByRole("option", {name:"Map"}));
  const secondBar = await screen.findByLabelText("Breadcrumb");
  await waitFor(() => expect(secondBar).toHaveTextContent("Map of Family / Photos"));
});

test("map breadcrumb shows Map of the library and folder when scoped", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[], chain:[
    {id:20, parentId:-1, relativePath:"Photos", name:"Photos"},
    {id:21, parentId:20, relativePath:"Photos/Nested", name:"Nested"}
  ]});
  render(<MemoryRouter initialEntries={["/map?library=1&folder=21"]}><App/></MemoryRouter>);
  const breadcrumb = await screen.findByLabelText("Breadcrumb");
  expect(breadcrumb).toHaveTextContent("Map of Family / Photos / Nested");
  expect(screen.getByRole("link", {name:"Map of Family"})).toHaveAttribute("href", "/map?library=1");
  expect(screen.getByRole("link", {name:"Photos"})).toHaveAttribute("href", "/map?library=1&folder=20&from=21");
  expect(screen.getByText("Nested")).toBeInTheDocument();
});

test("scoped timeline viewer breadcrumb walks the subfolder chain to the item", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.libraries.mockResolvedValue([{id:1, name:"Family", roots:[]}]);
  mockApi.folderEntries.mockResolvedValue({entries:[], chain:[
    {id:20, parentId:-1, relativePath:"Photos", name:"Photos"},
    {id:21, parentId:20, relativePath:"Photos/Nested", name:"Nested"}
  ]});
  mockApi.folderMedia.mockResolvedValue([]);
  mockApi.media.mockResolvedValue({id:100, folderId:21, relativePath:"Nested/one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2020-10-30T13:44:47Z"});
  render(<MemoryRouter initialEntries={["/library/1/view/21?item=100&sort=date-asc&root=20"]}><App/></MemoryRouter>);
  const breadcrumb = await screen.findByLabelText("Breadcrumb");
  expect(breadcrumb).toHaveTextContent("Timeline of Libraries / Family / Photos / Nested / one.jpg");
  expect(screen.getByRole("link", {name:"Family"})).toHaveAttribute("href", "/library/1/timeline/20");
  expect(screen.getByRole("link", {name:"Nested"})).toHaveAttribute("href", "/library/1/timeline/21");
  expect(screen.getByText("one.jpg")).toBeInTheDocument();
});

test("any timeline crumb of the viewer returns focused on the item that was open", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.libraries.mockResolvedValue([{id:1, name:"Family", roots:[]}]);
  mockApi.folderEntries.mockResolvedValue({entries:[], chain:[
    {id:20, parentId:-1, relativePath:"Photos", name:"Photos"},
    {id:21, parentId:20, relativePath:"Photos/Nested", name:"Nested"}
  ]});
  const one = {id:100, folderId:21, relativePath:"Nested/one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2020-10-30T13:44:47Z"};
  const two = {...one, id:101, relativePath:"Nested/two.jpg", name:"two.jpg", takenAt:"2020-10-31T13:44:47Z"};
  mockApi.folderMedia.mockResolvedValue([one, two]);
  mockApi.media.mockResolvedValue(two);
  const scrolled:string[] = [];
  (HTMLElement.prototype as unknown as {scrollIntoView:unknown}).scrollIntoView = function(this:HTMLElement, options:ScrollIntoViewOptions) {
    if (options?.block === "center") scrolled.push(this.dataset.kbId ?? "");
  };
  try {
    render(<MemoryRouter initialEntries={["/library/1/view/21?item=101&sort=date-asc&root=20"]}><App/></MemoryRouter>);
    await screen.findByText("two.jpg");
    // "Photos" is the timeline root, not the item's own folder.
    fireEvent.click(screen.getByRole("link", {name:"Photos"}));
    await waitFor(() => expect(document.querySelector('[data-kb-id="m101"]')).toHaveClass("kb-focus"));
    // The earlier date group is prepended after the target's group.
    await waitFor(() => expect(document.querySelector('[data-kb-id="m100"]')).not.toBeNull());
    expect(document.querySelector('[data-kb-id="m100"]')).not.toHaveClass("kb-focus");
    expect(document.querySelector('[data-kb-id="m101"]')).toHaveClass("kb-focus");
    // The grid scrolls so the row of the focused item is centred on screen.
    await waitFor(() => expect(scrolled).toContain("m101"));
    expect(scrolled).not.toContain("m100");
  } finally {
    delete (HTMLElement.prototype as unknown as {scrollIntoView?:unknown}).scrollIntoView;
  }
});

test("scoped map viewer breadcrumb walks the subfolder chain to the item", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.libraries.mockResolvedValue([{id:1, name:"Family", roots:[]}]);
  mockApi.folderEntries.mockResolvedValue({entries:[], chain:[
    {id:20, parentId:-1, relativePath:"Photos", name:"Photos"},
    {id:21, parentId:20, relativePath:"Photos/Nested", name:"Nested"}
  ]});
  mockApi.map.mockResolvedValue([]);
  mockApi.media.mockResolvedValue({id:100, folderId:21, relativePath:"Nested/one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2020-10-30T13:44:47Z"});
  render(<MemoryRouter initialEntries={["/library/1/view/21?item=100&w=1&s=2&e=3&n=4"]}><App/></MemoryRouter>);
  const breadcrumb = await screen.findByLabelText("Breadcrumb");
  expect(breadcrumb).toHaveTextContent("Map of Family / Photos / Nested / one.jpg");
  expect(screen.getByRole("link", {name:"Map of Family"})).toHaveAttribute("href", "/map?library=1&w=1&s=2&e=3&n=4");
  expect(screen.getByRole("link", {name:"Photos"})).toHaveAttribute("href", "/map?library=1&folder=20&focus=100");
  expect(screen.getByRole("link", {name:"Nested"})).toHaveAttribute("href", "/map?library=1&folder=21&focus=100");
  expect(screen.getByText("one.jpg")).toBeInTheDocument();
});

test("breadcrumb keeps favorite origin in subfolders opened from a favorite view", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.favoriteViews.mockResolvedValue([{id:30, name:"Best", count:2}]);
  mockApi.folderEntries.mockResolvedValue({entries:[], chain:[
    {id:20, parentId:-1, relativePath:"Photos", name:"Photos"},
    {id:21, parentId:20, relativePath:"Photos/Nested", name:"Nested"}
  ]});
  render(<MemoryRouter initialEntries={["/library/1/folder/21?fav=30"]}><App/></MemoryRouter>);
  await waitFor(() => expect(screen.getByText("Nested")).toBeInTheDocument());
  expect(await screen.findByText("Best")).toBeInTheDocument();
  expect(screen.getByRole("link", {name:"Best"})).toHaveAttribute("href", "/favorites/30");
  expect(screen.getByRole("link", {name:"Family"})).toHaveAttribute("href", "/library/1?fav=30");
  expect(screen.getByRole("link", {name:"Photos"})).toHaveAttribute("href", "/library/1/folder/20?fav=30");
});

test("viewer opened from a favorite view shows the view and item in breadcrumbs", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.favoriteViews.mockResolvedValue([{id:30, name:"Best", count:2}]);
  mockApi.media.mockResolvedValue({id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""});
  render(<MemoryRouter initialEntries={["/favorites/view/100?viewId=30"]}><App/></MemoryRouter>);
  const breadcrumb = await screen.findByLabelText("Breadcrumb");
  await waitFor(() => expect(breadcrumb).toHaveTextContent("Favorites"));
  await waitFor(() => expect(breadcrumb).toHaveTextContent("one.jpg"));
  expect(breadcrumb).toHaveTextContent("Best");
});

test("unscoped map keeps the Media Library brand in the header", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/map"]}><App/></MemoryRouter>);
  await waitFor(() => expect(mockApi.map).toHaveBeenCalled());
  expect(screen.getByRole("link", {name:"Media Library"})).toHaveAttribute("href", "/");
});

test("media viewer without item query redirects to library root", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.entries.mockResolvedValue([]);
  render(<MemoryRouter initialEntries={["/library/1/view/20"]}><App/></MemoryRouter>);
  await waitFor(() => expect(screen.getByLabelText("Breadcrumb")).toHaveTextContent("Libraries / Family"));
  await waitFor(() => expect(mockApi.entries).toHaveBeenCalledWith(1, {offset:0, limit:10000}));
});

test("image zoom is preserved when navigating between neighboring files", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"DSC06360.JPG", relativePath:"DSC06360.JPG", type:"media", media:{id:100, folderId:20, relativePath:"DSC06360.JPG", name:"DSC06360.JPG", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}},
    {id:101, name:"DSC06361.JPG", relativePath:"DSC06361.JPG", type:"media", media:{id:101, folderId:20, relativePath:"DSC06361.JPG", name:"DSC06361.JPG", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}
  ], chain: []});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  await waitFor(() => expect(screen.getByRole("img", {name:"DSC06360.JPG"})).toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", {name:"Zoom in"}));
  fireEvent.click(screen.getByRole("button", {name:"Zoom in"}));
  expect(screen.getByRole("button", {name:"Reset zoom"})).toHaveTextContent("150%");
  fireEvent.click(screen.getByRole("button", {name:"Next media"}));
  await waitFor(() => expect(screen.getByRole("img", {name:"DSC06361.JPG"})).toBeInTheDocument());
  expect(screen.getByRole("button", {name:"Reset zoom"})).toHaveTextContent("150%");
});

test("image zoom is preserved when navigating between neighboring files in a root subtree view", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[], chain:[]});
  const a = {id:85943, folderId:5946, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""};
  const b = {id:85944, folderId:5946, relativePath:"b.jpg", name:"b.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""};
  mockApi.mediaNeighbors.mockImplementation(async (_libraryId:number, _folder:number|"all", anchorId:number) =>
    anchorId === a.id ? {anchor:a, before:[], after:[b]} : {anchor:b, before:[a], after:[]});
  mockApi.media.mockImplementation(async (id:number) => id === a.id ? a : b);
  render(<MemoryRouter initialEntries={["/library/3/view/5946?item=85943&sort=date-asc&root=1859"]}><App/></MemoryRouter>);
  await screen.findByRole("img", {name:"a.jpg"});
  fireEvent.click(screen.getByRole("button", {name:"Zoom in"}));
  fireEvent.click(screen.getByRole("button", {name:"Zoom in"}));
  expect(screen.getByRole("button", {name:"Reset zoom"})).toHaveTextContent("150%");
  fireEvent.click(screen.getByRole("button", {name:"Next media"}));
  await screen.findByRole("img", {name:"b.jpg"});
  expect(screen.getByRole("button", {name:"Reset zoom"})).toHaveTextContent("150%");
});

test("media with a saved rotation is not painted unrotated before adjustments load", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"DSC06360.JPG", relativePath:"DSC06360.JPG", type:"media", media:{id:100, folderId:20, relativePath:"DSC06360.JPG", name:"DSC06360.JPG", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}
  ], chain: []});
  let resolveAdjust:(value:{brightness:number; hue:number; saturation:number; gamma:number; contrast:number; rotation:number}) => void = () => {};
  mockApi.getAdjust.mockReturnValue(new Promise(resolve => { resolveAdjust = resolve; }));
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  const img = await screen.findByRole("img", {name:"DSC06360.JPG"});
  expect(img).toHaveStyle({opacity:"0", transform:"translate(0px, 0px) rotate(0deg) scale(1)"});
  await act(async () => { resolveAdjust({brightness:1, hue:0, saturation:1, gamma:1, contrast:1, rotation:270}); });
  await waitFor(() => expect(img).toHaveStyle({opacity:"1"}));
  expect(img).toHaveStyle({transform:"translate(0px, 0px) rotate(270deg) scale(1)"});
});

test("rotate applies immediately but persists only when the panel's Save is pressed", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"DSC06360.JPG", relativePath:"DSC06360.JPG", type:"media", media:{id:100, folderId:20, relativePath:"DSC06360.JPG", name:"DSC06360.JPG", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}
  ], chain: []});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  const img = await screen.findByRole("img", {name:"DSC06360.JPG"});
  await waitFor(() => expect(img).toHaveStyle({opacity:"1"}));
  fireEvent.click(screen.getByRole("button", {name:"Rotate media"}));
  expect(img).toHaveStyle({transform:"translate(0px, 0px) rotate(90deg) scale(1)"});
  expect(mockApi.saveAdjust).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByLabelText("Show info panel"));
  expect(screen.queryByRole("button", {name:"Save adjustments"})).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Save"}));
  await waitFor(() => expect(mockApi.saveAdjust).toHaveBeenCalledWith(100, {brightness:1, hue:0, saturation:1, gamma:1, contrast:1, rotation:90, flipH:false, flipV:false}));
  expect(mockApi.updateMediaDetails).not.toHaveBeenCalled();
});

test("the panel's main Save also saves moved colour sliders", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"DSC06360.JPG", relativePath:"DSC06360.JPG", type:"media", media:{id:100, folderId:20, relativePath:"DSC06360.JPG", name:"DSC06360.JPG", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}
  ], chain: []});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  const img = await screen.findByRole("img", {name:"DSC06360.JPG"});
  await waitFor(() => expect(img).toHaveStyle({opacity:"1"}));
  fireEvent.click(await screen.findByLabelText("Show info panel"));
  const save = screen.getByRole("button", {name:"Save"});
  await waitFor(() => expect(save).toBeDisabled());
  fireEvent.change(screen.getByLabelText("Media brightness"), {target:{value:"150"}});
  expect(save).toBeEnabled();
  fireEvent.click(save);
  await waitFor(() => expect(mockApi.saveAdjust).toHaveBeenCalledWith(100, {brightness:1.5, hue:0, saturation:1, gamma:1, contrast:1, rotation:0, flipH:false, flipV:false}));
  // Only the sliders changed, so the details are not re-sent.
  expect(mockApi.updateMediaDetails).not.toHaveBeenCalled();
  await waitFor(() => expect(save).toBeDisabled());
});

test("mirror buttons and H/V keys flip the media as seen on screen and save with the panel", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"DSC06360.JPG", relativePath:"DSC06360.JPG", type:"media", media:{id:100, folderId:20, relativePath:"DSC06360.JPG", name:"DSC06360.JPG", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}
  ], chain: []});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  const img = await screen.findByRole("img", {name:"DSC06360.JPG"});
  await waitFor(() => expect(img).toHaveStyle({opacity:"1"}));
  const mirrorH = screen.getByRole("button", {name:"Mirror horizontally"});
  fireEvent.click(mirrorH);
  expect(img).toHaveStyle({transform:"translate(0px, 0px) rotate(0deg) scale(1) scale(-1, 1)"});
  expect(mirrorH).toHaveAttribute("aria-pressed", "true");
  fireEvent.keyDown(document.body, {key:"h"});
  expect(img).toHaveStyle({transform:"translate(0px, 0px) rotate(0deg) scale(1)"});
  // After a quarter turn a left-right mirror flips the media's own top-bottom.
  fireEvent.click(screen.getByRole("button", {name:"Rotate media"}));
  fireEvent.click(mirrorH);
  expect(img).toHaveStyle({transform:"translate(0px, 0px) rotate(90deg) scale(1) scale(1, -1)"});
  expect(mirrorH).toHaveAttribute("aria-pressed", "true");
  fireEvent.keyDown(document.body, {key:"v"});
  expect(img).toHaveStyle({transform:"translate(0px, 0px) rotate(90deg) scale(1) scale(-1, -1)"});
  expect(mockApi.saveAdjust).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByLabelText("Show info panel"));
  fireEvent.click(screen.getByRole("button", {name:"Save"}));
  await waitFor(() => expect(mockApi.saveAdjust).toHaveBeenCalledWith(100, {brightness:1, hue:0, saturation:1, gamma:1, contrast:1, rotation:90, flipH:true, flipV:true}));
});

test("a saved mirror is applied when the media opens", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"DSC06360.JPG", relativePath:"DSC06360.JPG", type:"media", media:{id:100, folderId:20, relativePath:"DSC06360.JPG", name:"DSC06360.JPG", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}
  ], chain: []});
  mockApi.getAdjust.mockResolvedValue({brightness:1, hue:0, saturation:1, gamma:1, contrast:1, rotation:0, flipH:false, flipV:true});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  const img = await screen.findByRole("img", {name:"DSC06360.JPG"});
  await waitFor(() => expect(img).toHaveStyle({transform:"translate(0px, 0px) rotate(0deg) scale(1) scale(1, -1)"}));
  expect(screen.getByRole("button", {name:"Mirror vertically"})).toHaveAttribute("aria-pressed", "true");
});

test("ctrl+click and the L/R keys rotate counter-clockwise or clockwise", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"DSC06360.JPG", relativePath:"DSC06360.JPG", type:"media", media:{id:100, folderId:20, relativePath:"DSC06360.JPG", name:"DSC06360.JPG", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}
  ], chain: []});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  const img = await screen.findByRole("img", {name:"DSC06360.JPG"});
  await waitFor(() => expect(img).toHaveStyle({opacity:"1"}));
  fireEvent.click(screen.getByRole("button", {name:"Rotate media"}), {ctrlKey:true});
  expect(img).toHaveStyle({transform:"translate(0px, 0px) rotate(270deg) scale(1)"});
  fireEvent.keyDown(document.body, {key:"r"});
  expect(img).toHaveStyle({transform:"translate(0px, 0px) rotate(0deg) scale(1)"});
  fireEvent.keyDown(document.body, {key:"l"});
  expect(img).toHaveStyle({transform:"translate(0px, 0px) rotate(270deg) scale(1)"});
});

test("media info remounts metadata when navigating between neighboring files", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"DSC06360.JPG", relativePath:"DSC06360.JPG", type:"media", media:{id:100, folderId:20, relativePath:"DSC06360.JPG", name:"DSC06360.JPG", kind:"image", mimeType:"image/jpeg", size:10, metadata:{exif:{FileName:"DSC06360.JPG"}}, gps:"", takenAt:""}},
    {id:101, name:"DSC06361.JPG", relativePath:"DSC06361.JPG", type:"media", media:{id:101, folderId:20, relativePath:"DSC06361.JPG", name:"DSC06361.JPG", kind:"image", mimeType:"image/jpeg", size:10, metadata:{exif:{FileName:"DSC06361.JPG"}}, gps:"", takenAt:""}}
  ], chain: []});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("Show info panel"));
  fireEvent.click(await screen.findByRole("tab", {name:"Metadata"}));
  expect(await screen.findByRole("heading", {name:"DSC06360.JPG"})).toBeInTheDocument();
  expect(screen.getByText(/"FileName": "DSC06360.JPG"/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Next media"}));
  expect(await screen.findByRole("heading", {name:"DSC06361.JPG"})).toBeInTheDocument();
  fireEvent.click(screen.getByRole("tab", {name:"Metadata"}));
  expect(screen.queryByText(/"FileName": "DSC06360.JPG"/)).not.toBeInTheDocument();
  expect(screen.getByText(/"FileName": "DSC06361.JPG"/)).toBeInTheDocument();
});

test("old admin settings route redirects to the admin panel", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin/settings"]}><App/></MemoryRouter>);
  await waitFor(() => expect(screen.getByRole("heading", {name:"Admin panel"})).toBeInTheDocument());
});

test("video player shows the real duration from ffprobe metadata for transcoded streams", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"Part1.avi", relativePath:"Part1.avi", type:"media", media:{id:100, folderId:20, relativePath:"Part1.avi", name:"Part1.avi", kind:"video", mimeType:"video/x-msvideo", size:713616156, metadata:{ffprobe:{format:{duration:"4033.88"}}}, gps:"", takenAt:""}}
  ], chain: []});
  mockApi.videoThumbnails.mockResolvedValue([
    {index:0, timeSeconds:1, url:"/thumb0.jpg"},
    {index:1, timeSeconds:404, url:"/thumb1.jpg"},
    {index:2, timeSeconds:808, url:"/thumb2.jpg"}
  ]);
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  const slider = await screen.findByLabelText("Seek video");
  expect(slider).toHaveAttribute("max", "4033.88");
  expect(screen.getByText("67:13")).toBeInTheDocument();
  expect(mockApi.playbackUrl).toHaveBeenCalledWith(100, expect.anything(), 0);
  expect(screen.getByRole("button", {name:/Transcoded/})).toBeInTheDocument();
});

test("seeking a transcoded video requests a server-side start offset instead of relying on browser seeking", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"Part1.avi", relativePath:"Part1.avi", type:"media", media:{id:100, folderId:20, relativePath:"Part1.avi", name:"Part1.avi", kind:"video", mimeType:"video/x-msvideo", size:713616156, metadata:{ffprobe:{format:{duration:"4033.88"}}}, gps:"", takenAt:""}}
  ], chain: []});
  mockApi.videoThumbnails.mockResolvedValue([{index:0, timeSeconds:1, url:"/thumb0.jpg"}]);
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  const slider = await screen.findByLabelText("Seek video");
  expect(document.querySelector('.video-controls button[aria-label="Full screen"]')).toBeInTheDocument();
  fireEvent.change(slider, {target:{value:"1234"}});
  await waitFor(() => expect(mockApi.playbackUrl).toHaveBeenLastCalledWith(100, expect.anything(), 1234));
});

test("arrow keys on the focused video timeline seek instead of opening another video", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"clip-a.mp4", relativePath:"clip-a.mp4", type:"media", media:{id:100, folderId:20, relativePath:"clip-a.mp4", name:"clip-a.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{ffprobe:{format:{duration:"61.5"}}}, gps:"", takenAt:""}},
    {id:101, name:"clip-b.mp4", relativePath:"clip-b.mp4", type:"media", media:{id:101, folderId:20, relativePath:"clip-b.mp4", name:"clip-b.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{ffprobe:{format:{duration:"60"}}}, gps:"", takenAt:""}}
  ], chain: []});
  mockApi.videoThumbnails.mockResolvedValue([{index:0, timeSeconds:1, url:"/thumb0.jpg"}]);
  mockApi.playbackUrl.mockClear();
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  const slider = await screen.findByLabelText("Seek video");
  expect(document.querySelector(".viewer-stage")).toHaveAttribute("aria-label", "clip-a.mp4");
  const stage = ():HTMLElement|null => document.querySelector(".viewer-stage");
  // ArrowRight while the timeline slider is focused must not move to the next video.
  slider.focus();
  fireEvent.keyDown(slider, {key:"ArrowRight"});
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(stage()).toHaveAttribute("aria-label", "clip-a.mp4");
  expect(mockApi.playbackUrl).not.toHaveBeenCalledWith(101, expect.anything(), expect.any(Number));
  // While the clip is playing, ArrowRight on the document scrubs through the
  // video instead of moving to the adjacent item...
  fireEvent.keyDown(document.body, {key:"ArrowRight"});
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(stage()).toHaveAttribute("aria-label", "clip-a.mp4");
  expect(mockApi.playbackUrl).not.toHaveBeenCalledWith(101, expect.anything(), expect.any(Number));
  // ...but once playback is paused the arrow falls through to prev/next navigation.
  fireEvent.pause(document.querySelector(".video-stack video") as HTMLVideoElement);
  fireEvent.keyDown(document.body, {key:"ArrowRight"});
  await waitFor(() => expect(stage()).toHaveAttribute("aria-label", "clip-b.mp4"));
});

test("transcoded video keeps showing the absolute position after a server-side seek", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"Part1.avi", relativePath:"Part1.avi", type:"media", media:{id:100, folderId:20, relativePath:"Part1.avi", name:"Part1.avi", kind:"video", mimeType:"video/x-msvideo", size:713616156, metadata:{ffprobe:{format:{duration:"4033.88"}}}, gps:"", takenAt:""}}
  ], chain: []});
  mockApi.videoThumbnails.mockResolvedValue([{index:0, timeSeconds:1, url:"/thumb0.jpg"}]);
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  const slider = await screen.findByLabelText("Seek video");
  fireEvent.change(slider, {target:{value:"1234"}});
  await waitFor(() => expect(mockApi.playbackUrl).toHaveBeenLastCalledWith(100, expect.anything(), 1234));
  const preload = document.querySelectorAll(".video-stack video")[1] as HTMLVideoElement;
  fireEvent.canPlay(preload);
  fireEvent.timeUpdate(preload, {target:{currentTime:5}});
  expect(slider).toHaveValue("1239");
  expect(screen.getByText("20:39")).toBeInTheDocument();
});

test("a video the codec probes reject is still tried as the original file and falls back to a transcode when it fails", async () => {
  const originalCanPlayType = HTMLVideoElement.prototype.canPlayType;
  // The browser opens MP4 but denies every HEVC probe string.
  HTMLVideoElement.prototype.canPlayType = (type:string) => type === "video/mp4" || type.includes("avc1") ? "maybe" : "";
  try {
    mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
    const hevc = {codec_type:"video", codec_name:"hevc", profile:"Main", pix_fmt:"yuvj420p"};
    mockApi.folderEntries.mockResolvedValue({entries:[
      {id:100, name:"PXL.TS.mp4", relativePath:"PXL.TS.mp4", type:"media", media:{id:100, folderId:20, relativePath:"PXL.TS.mp4", name:"PXL.TS.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{ffprobe:{format:{duration:"30"}, streams:[hevc, {codec_type:"audio", codec_name:"aac"}]}}, gps:"", takenAt:""}},
      {id:101, name:"PXL2.TS.mp4", relativePath:"PXL2.TS.mp4", type:"media", media:{id:101, folderId:20, relativePath:"PXL2.TS.mp4", name:"PXL2.TS.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{ffprobe:{format:{duration:"30"}, streams:[hevc, {codec_type:"audio", codec_name:"aac"}]}}, gps:"", takenAt:""}}
    ], chain: []});
    mockApi.videoThumbnails.mockResolvedValue([]);
    render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
    const video = () => document.querySelector(".video-stack video") as HTMLVideoElement;
    await waitFor(() => expect(video().getAttribute("src")).toBe("/api/v1/media/100/play?codecs=h264&direct=1"));
    expect(screen.getByText("Direct play")).toBeInTheDocument();
    fireEvent.error(video());
    await waitFor(() => expect(video().getAttribute("src")).toBe("/api/v1/media/100/play?codecs=h264&transcode=1"));
    expect(screen.getByRole("button", {name:/Transcoded/})).toBeInTheDocument();
    // The next file of the same format goes to the transcode at once.
    fireEvent.click(screen.getByRole("button", {name:"Next media"}));
    await waitFor(() => expect(video().getAttribute("src")).toBe("/api/v1/media/101/play?codecs=h264&transcode=1"));
  } finally {
    sessionStorage.removeItem("media-library-direct-play-failures-v2");
    HTMLVideoElement.prototype.canPlayType = originalCanPlayType;
  }
});

test("transcode badge dropdown explains which parts are incompatible", async () => {
  const originalCanPlayType = HTMLVideoElement.prototype.canPlayType;
  HTMLVideoElement.prototype.canPlayType = (type:string) => type.startsWith("video/webm") ? "maybe" : "";
  try {
    mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
    mockApi.folderEntries.mockResolvedValue({entries:[
      {id:100, name:"clip.mkv", relativePath:"clip.mkv", type:"media", media:{id:100, folderId:20, relativePath:"clip.mkv", name:"clip.mkv", kind:"video", mimeType:"video/x-matroska", size:20, metadata:{ffprobe:{format:{duration:"12.34"}, streams:[{codec_type:"video", codec_name:"vp9"},{codec_type:"audio", codec_name:"mp3"}]}}, gps:"", takenAt:""}}
    ], chain: []});
    mockApi.videoThumbnails.mockResolvedValue([]);
    render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
    // Matroska is tried as it is first; the decode error falls back.
    await screen.findByText("Direct play");
    fireEvent.error(document.querySelector(".video-stack video") as HTMLVideoElement);
    const badge = await screen.findByRole("button", {name:/Transcoded/});
    expect(screen.queryByText("Why transcoded?")).not.toBeInTheDocument();
    fireEvent.click(badge);
    expect(screen.getByText("Why transcoded?")).toBeInTheDocument();
    expect(screen.getByText("Your browser could not play the original file.")).toBeInTheDocument();
    expect(screen.queryByText(/Video codec/)).not.toBeInTheDocument();
    expect(screen.getByText(/Audio track is MP3, but VP9 video needs Opus or Vorbis audio to play without transcoding\./)).toBeInTheDocument();
    expect(screen.getByText(/File container is video\/x-matroska, but VP9 video needs a WebM container\./)).toBeInTheDocument();
    fireEvent.click(badge);
    expect(screen.queryByText("Why transcoded?")).not.toBeInTheDocument();
  } finally {
    sessionStorage.removeItem("media-library-direct-play-failures-v2");
    HTMLVideoElement.prototype.canPlayType = originalCanPlayType;
  }
});

async function renderDirectPlayVideo() {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"clip.mp4", relativePath:"clip.mp4", type:"media", media:{id:100, folderId:20, relativePath:"clip.mp4", name:"clip.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{ffprobe:{format:{duration:"12.34"}, streams:[{codec_type:"video", codec_name:"h264"},{codec_type:"audio", codec_name:"aac"}]}}, gps:"", takenAt:""}}
  ], chain: []});
  mockApi.videoThumbnails.mockResolvedValue([]);
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  await screen.findByLabelText("Seek video");
}

test("a video whose file is unavailable shows the server's error and is not taken for an undecodable format", async () => {
  const originalCanPlayType = HTMLVideoElement.prototype.canPlayType;
  HTMLVideoElement.prototype.canPlayType = () => "maybe";
  mockApi.originalVideoProblem.mockResolvedValueOnce("media file unavailable");
  try {
    await renderDirectPlayVideo();
    const video = document.querySelector(".video-stack video") as HTMLVideoElement;
    fireEvent.error(video);
    expect(await screen.findByText("media file unavailable")).toBeInTheDocument();
    expect(screen.getByText("Direct play")).toBeInTheDocument();
    expect(video.getAttribute("src")).toContain("&direct=1");
    expect(screen.getByRole("button", {name:"Play"})).toBeInTheDocument();
    expect(sessionStorage.getItem("media-library-direct-play-failures-v2")).toBeNull();
  } finally {
    HTMLVideoElement.prototype.canPlayType = originalCanPlayType;
  }
});

test("an H.264 file the browser cannot decode is transcoded with H.264 still advertised", async () => {
  const originalCanPlayType = HTMLVideoElement.prototype.canPlayType;
  HTMLVideoElement.prototype.canPlayType = () => "maybe";
  try {
    await renderDirectPlayVideo();
    fireEvent.error(document.querySelector(".video-stack video") as HTMLVideoElement);
    await screen.findByRole("button", {name:/Transcoded/});
    const src = document.querySelector(".video-stack video")!.getAttribute("src")!;
    expect(src).toContain("codecs=h264");
    expect(src).toContain("&transcode=1");
  } finally {
    sessionStorage.removeItem("media-library-direct-play-failures-v2");
    HTMLVideoElement.prototype.canPlayType = originalCanPlayType;
  }
});

test("video player shows a green direct play badge when the video can be direct-played", async () => {
  const originalCanPlayType = HTMLVideoElement.prototype.canPlayType;
  HTMLVideoElement.prototype.canPlayType = () => "maybe";
  try {
    await renderDirectPlayVideo();
    expect(screen.queryByRole("button", {name:/Transcoded/})).not.toBeInTheDocument();
    const badge = await screen.findByText("Direct play");
    expect(badge).toHaveClass("video-badge-direct");
    // In the same layer as the top-left buttons, not inside the video box.
    expect(badge.closest(".video-badge-wrap")?.parentElement).toBe(screen.getByRole("link", {name:"Download"}).parentElement);
    expect(badge.closest(".video-box")).toBeNull();
    expect(screen.queryByRole("button", {name:/Direct play/})).not.toBeInTheDocument();
  } finally {
    HTMLVideoElement.prototype.canPlayType = originalCanPlayType;
  }
});

test("video player hides the playback badge when the user turned off the transcoded reason", async () => {
  const originalCanPlayType = HTMLVideoElement.prototype.canPlayType;
  HTMLVideoElement.prototype.canPlayType = () => "maybe";
  mockApi.userSettings.mockResolvedValue({...(await mockApi.userSettings()), showTranscodeReason:false});
  try {
    await renderDirectPlayVideo();
    await waitFor(() => expect(screen.queryByText("Direct play")).not.toBeInTheDocument());
    expect(screen.queryByRole("button", {name:/Transcoded/})).not.toBeInTheDocument();
  } finally {
    HTMLVideoElement.prototype.canPlayType = originalCanPlayType;
  }
});

test("user settings saves the show transcoded reason choice from the playback tab", async () => {
  const dialog = await openPlayCacheSettings();
  const toggle = within(dialog).getByRole("checkbox", {name:"Show transcoded reason"});
  expect(toggle).toBeChecked();
  fireEvent.click(toggle);
  fireEvent.click(within(dialog).getByRole("button", {name:"Save settings"}));
  await waitFor(() => expect(mockApi.updateUserSettings).toHaveBeenCalledWith(expect.objectContaining({showTranscodeReason:false})));
});

test("user settings groups the options into tabs", async () => {
  const dialog = await openPlayCacheSettings();
  expect(within(dialog).getAllByRole("tab").map(tab => tab.textContent)).toEqual(["Appearance", "Browsing", "Playback", "Map", "Account"]);
  expect(within(dialog).getByRole("tab", {name:"Playback"})).toHaveAttribute("aria-selected", "true");
  expect(within(dialog).queryByRole("combobox", {name:"Theme"})).not.toBeInTheDocument();
  settingsTab(dialog, "Appearance");
  expect(within(dialog).getByRole("combobox", {name:"Theme"})).toBeInTheDocument();
  expect(within(dialog).queryByRole("spinbutton", {name:"Items ahead"})).not.toBeInTheDocument();
});

test("map area selection fetches media inside the rectangle from the server and shows a right-side timeline panel", async () => {
  const L = (await import("leaflet")).default;
  (L.Browser as Record<string, unknown>).svg = true;
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  const all = [
    {id:100, libraryId:1, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"10,20", takenAt:"2020-08-21T12:34:00Z"},
    {id:101, libraryId:1, folderId:20, relativePath:"b.jpg", name:"b.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""},
    {id:102, libraryId:1, folderId:20, relativePath:"c.jpg", name:"c.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}
  ];
  mockApi.map.mockImplementation(async (_libraryId:number, _folderId:number|undefined, bounds?:{west:number;south:number;east:number;north:number}) => {
    if (bounds) return [all[0]];
    return all;
  });
  render(<MemoryRouter initialEntries={["/map"]}><App/></MemoryRouter>);
  const button = await screen.findByRole("button", {name:"Select area"});
  fireEvent.click(button);
  const container = document.querySelector(".leaflet-container");
  expect(container).not.toBeNull();
  fireEvent.mouseDown(container!, {clientX:-200, clientY:-200});
  fireEvent.mouseMove(container!, {clientX:200, clientY:200});
  fireEvent.mouseUp(container!, {clientX:200, clientY:200});
  expect(await screen.findByRole("complementary", {name:"Selected area"})).toBeInTheDocument();
  expect(mockApi.map).toHaveBeenCalledWith(undefined, undefined, expect.objectContaining({
    west: expect.any(Number), south: expect.any(Number), east: expect.any(Number), north: expect.any(Number)
  }), undefined);
  expect(screen.getByText("a.jpg")).toBeInTheDocument();
  expect(screen.queryByText("b.jpg")).not.toBeInTheDocument();
  expect(screen.queryByText("c.jpg")).not.toBeInTheDocument();
  expect(document.querySelector(".map-timeline-panel .timeline-grid")).not.toBeNull();
  fireEvent.click(screen.getByRole("button", {name:"Clear"}));
  expect(screen.queryByRole("complementary", {name:"Selected area"})).not.toBeInTheDocument();
});

test("map panel item links carry the exact selection for the viewer range", async () => {
  const L = (await import("leaflet")).default;
  (L.Browser as Record<string, unknown>).svg = true;
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  const all = [
    {id:100, libraryId:1, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"10,20", takenAt:"2020-08-21T12:34:00Z"},
    {id:101, libraryId:1, folderId:20, relativePath:"b.jpg", name:"b.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"10.001,20.001", takenAt:"2020-08-22T12:34:00Z"}
  ];
  mockApi.map.mockImplementation(async (_libraryId:number, _folderId:number|undefined, bounds?:{west:number;south:number;east:number;north:number}) => bounds ? all : all);
  render(<MemoryRouter initialEntries={["/map"]}><App/></MemoryRouter>);
  const button = await screen.findByRole("button", {name:"Select area"});
  fireEvent.click(button);
  const container = document.querySelector(".leaflet-container");
  fireEvent.mouseDown(container!, {clientX:-200, clientY:-200});
  fireEvent.mouseMove(container!, {clientX:200, clientY:200});
  fireEvent.mouseUp(container!, {clientX:200, clientY:200});
  const links = await screen.findAllByRole("link", {name:/Open .* in folder/});
  expect(links.length).toBe(2);
  const href = links[0].getAttribute("href") ?? "";
  expect(href).toContain("/library/1/view/20?");
  // The `list` param carries the exact ordered selection as comma-separated ids,
  // and the full objects are cached in sessionStorage under that same key.
  const listVal = new URL(href, "http://x").searchParams.get("list") ?? "";
  expect(listVal.split(",").map(Number).sort()).toEqual([100, 101]);
  const stored = JSON.parse(sessionStorage.getItem(listVal) ?? "[]") as Array<{id:number}>;
  expect(stored.map(entry => entry.id).sort()).toEqual([100, 101]);
});

test("map place search geocodes and orders results nearest first", async () => {
  const L = (await import("leaflet")).default;
  (L.Browser as Record<string, unknown>).svg = true;
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.map.mockResolvedValue([]);
  mockApi.geocode.mockResolvedValue([
    {place_id:1, display_name:"Far Street, City", lat:"21.0000", lon:"0.0000", boundingbox:["21.1","20.9","0.1","-0.1"]},
    {place_id:2, display_name:"Near Street, City", lat:"20.1000", lon:"0.0000", boundingbox:["20.2","20.0","0.1","-0.1"]}
  ]);
  render(<MemoryRouter initialEntries={["/map"]}><App/></MemoryRouter>);
  await waitFor(() => expect(mockApi.map).toHaveBeenCalled());
  fireEvent.change(screen.getByLabelText("Place search query"), {target:{value:"street"}});
  fireEvent.click(screen.getByRole("button", {name:"Search"}));
  await waitFor(() => expect(mockApi.geocode).toHaveBeenCalledWith("street"));
  const results = within(screen.getByRole("listbox", {name:"Search results"})).getAllByRole("option");
  expect(results.length).toBe(2);
  expect(results[0]).toHaveTextContent(/Nearest: .*Near Street, City/);
  expect(results[1]).toHaveTextContent(/Far Street, City/);
  expect(results[1]).not.toHaveTextContent("Nearest");
  fireEvent.click(results[0]);
  await waitFor(() => expect(document.querySelector(".searched-point-marker")).toBeInTheDocument());
  fireEvent.change(screen.getByLabelText("Place search query"), {target:{value:""}});
  await waitFor(() => expect(screen.queryByRole("listbox", {name:"Search results"})).not.toBeInTheDocument());
  expect(document.querySelector(".searched-point-marker")).not.toBeInTheDocument();
});

test("a wrong coordinate shows an error popup that closes instead of a fixed notice over the map", async () => {
  const L = (await import("leaflet")).default;
  (L.Browser as Record<string, unknown>).svg = true;
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.map.mockResolvedValue([]);
  render(<MemoryRouter initialEntries={["/map?library=1&folder=20"]}><App/></MemoryRouter>);
  const input = await screen.findByLabelText("Set point by coordinates");
  const message = /Enter coordinates like 50.45,30.52/;
  fireEvent.change(input, {target:{value:"not a place"}});
  fireEvent.click(screen.getByRole("button", {name:"Set point"}));
  const popup = (await screen.findByText(message)).closest(".error-popup") as HTMLElement;
  expect(popup).not.toBeNull();
  expect(document.querySelector(".map-notice")).toBeNull();
  fireEvent.click(within(popup).getByRole("button", {name:"Dismiss"}));
  await waitFor(() => expect(screen.queryByText(message)).not.toBeInTheDocument());
  // The same mistake again shows it again.
  fireEvent.click(screen.getByRole("button", {name:"Set point"}));
  expect(await screen.findByText(message)).toBeInTheDocument();
});

test("a map that fails to load shows its error in a popup that can be dismissed", async () => {
  const L = (await import("leaflet")).default;
  (L.Browser as Record<string, unknown>).svg = true;
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.map.mockRejectedValue(new Error("map is down"));
  render(<MemoryRouter initialEntries={["/map?library=1&folder=20"]}><App/></MemoryRouter>);
  const popup = (await screen.findByText("map is down")).closest(".error-popup") as HTMLElement;
  expect(popup).not.toBeNull();
  expect(document.querySelector(".map-notice")).toBeNull();
  fireEvent.click(within(popup).getByRole("button", {name:"Dismiss"}));
  await waitFor(() => expect(screen.queryByText("map is down")).not.toBeInTheDocument());
});

test("map renders many markers progressively instead of all at once", async () => {
  const L = (await import("leaflet")).default;
  (L.Browser as Record<string, unknown>).svg = true;
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  const many = Array.from({length:300}, (_, i) => ({
    id:1000+i, libraryId:1, folderId:20, relativePath:`m${i}.jpg`, name:`m${i}.jpg`, kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:`${-87 + (i % 30) * 6},${-170 + Math.floor(i / 30) * 30}`, takenAt:"2020-08-21T12:34:00Z"
  }));
  mockApi.map.mockResolvedValue(many);
  vi.useFakeTimers();
  try {
    render(<MemoryRouter initialEntries={["/map"]}><App/></MemoryRouter>);
    await act(async () => { await Promise.resolve(); });
    expect(document.querySelectorAll(".media-point-marker").length).toBe(200);
    expect(screen.getByRole("status")).toHaveTextContent("Rendering markers…");
    await act(async () => { vi.advanceTimersByTime(100); });
    expect(document.querySelectorAll(".media-point-marker").length).toBe(many.length);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

test("map opened with ?item= shows only that item instead of every marker", async () => {
  const L = (await import("leaflet")).default;
  (L.Browser as Record<string, unknown>).svg = true;
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.map.mockResolvedValue([
    {id:100, libraryId:1, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"10,20", takenAt:"2020-08-21T12:34:00Z"},
    {id:101, libraryId:1, folderId:20, relativePath:"b.jpg", name:"b.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"15,25", takenAt:"2020-08-21T13:00:00Z"},
    {id:102, libraryId:1, folderId:20, relativePath:"c.jpg", name:"c.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"20,30", takenAt:"2020-08-21T14:00:00Z"}
  ]);
  render(<MemoryRouter initialEntries={["/map?item=100"]}><App/></MemoryRouter>);
  await waitFor(() => expect(mockApi.map).toHaveBeenCalledWith(undefined, undefined, undefined, undefined));
  await waitFor(() => expect(document.querySelectorAll(".media-point-marker, .cluster-marker").length).toBe(1));
  fireEvent.click(document.querySelector(".media-point-marker")!);
  const panel = screen.getByRole("complementary", {name:"Selected area"});
  expect(panel).toBeInTheDocument();
  expect(within(panel).getByText("a.jpg")).toBeInTheDocument();
  expect(screen.queryByText("b.jpg")).not.toBeInTheDocument();
  expect(screen.queryByText("c.jpg")).not.toBeInTheDocument();
});

test("map opened for an item played in a library loads only that item", async () => {
  const L = (await import("leaflet")).default;
  (L.Browser as Record<string, unknown>).svg = true;
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.media.mockResolvedValue({id:100, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"10,20", takenAt:"2020-08-21T12:34:00Z"});
  render(<MemoryRouter initialEntries={["/map?item=100&inLibrary=1&inFolder=20"]}><App/></MemoryRouter>);
  await waitFor(() => expect(document.querySelectorAll(".media-point-marker").length).toBe(1));
  expect(mockApi.map).not.toHaveBeenCalled();
  fireEvent.click(document.querySelector(".media-point-marker")!);
  const panel = screen.getByRole("complementary", {name:"Selected area"});
  expect(within(panel).getByRole("link", {name:"Open a.jpg in folder"})).toHaveAttribute("href", expect.stringMatching(/^\/library\/1\/view\/20\?/));
});

test("library map loads only the viewport clusters and lists a cluster's media on click", async () => {
  const L = (await import("leaflet")).default;
  (L.Browser as Record<string, unknown>).svg = true;
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.map.mockResolvedValue([
    {id:100, libraryId:1, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"10,20", takenAt:"2020-08-21T12:34:00Z"},
    {id:101, libraryId:1, folderId:20, relativePath:"b.jpg", name:"b.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"10,20", takenAt:"2020-08-21T13:00:00Z"}
  ]);
  render(<MemoryRouter initialEntries={["/map?library=1"]}><App/></MemoryRouter>);
  await waitFor(() => expect(mockApi.mapView).toHaveBeenCalledWith({libraryId:1, favoriteViewId:undefined}, expect.objectContaining({west:expect.any(Number)}), expect.any(Number), expect.anything()));
  // The full point list is never requested: only the clusters of the view.
  expect(mockApi.map.mock.calls.filter((call:unknown[]) => call[2] === undefined && call[1] === undefined).length).toBe(mockApi.mapView.mock.calls.length);
  fireEvent.click(await screen.findByText("2"));
  await waitFor(() => expect(mockApi.map).toHaveBeenCalledWith(1, undefined, expect.objectContaining({south:expect.any(Number)}), undefined));
  const panel = await screen.findByRole("complementary", {name:"Selected area"});
  expect(within(panel).getByText("a.jpg")).toBeInTheDocument();
  expect(within(panel).getByText("b.jpg")).toBeInTheDocument();
});

test("clicking a map cluster opens the same timeline panel instead of a popup", async () => {
  const L = (await import("leaflet")).default;
  (L.Browser as Record<string, unknown>).svg = true;
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.map.mockResolvedValue([
    {id:100, libraryId:1, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"10,20", takenAt:"2020-08-21T12:34:00Z"},
    {id:101, libraryId:1, folderId:20, relativePath:"b.jpg", name:"b.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"10,20", takenAt:"2020-08-21T13:00:00Z"}
  ]);
  render(<MemoryRouter initialEntries={["/map"]}><App/></MemoryRouter>);
  await screen.findByText("2");
  await waitFor(() => {
    const cluster = document.querySelector(".cluster-marker");
    if (!cluster) throw new Error("cluster marker not rendered");
    fireEvent.click(cluster);
    expect(screen.getByRole("complementary", {name:"Selected area"})).toBeInTheDocument();
  });
  expect(screen.getByText("a.jpg")).toBeInTheDocument();
  expect(screen.getByText("b.jpg")).toBeInTheDocument();
  expect(document.querySelectorAll(".map-timeline-panel .timeline-group").length).toBe(1);
  expect(document.querySelectorAll(".map-timeline-panel .timeline-group-caption").length).toBe(1);
  fireEvent.click(screen.getByRole("button", {name:"Clear"}));
  expect(screen.queryByRole("complementary", {name:"Selected area"})).not.toBeInTheDocument();
});

test("map selection panel sorts items by time within a date and is resizable", async () => {
  const L = (await import("leaflet")).default;
  (L.Browser as Record<string, unknown>).svg = true;
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.map.mockResolvedValue([
    {id:100, libraryId:1, folderId:20, relativePath:"b.jpg", name:"b.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"10,20", takenAt:"2020-08-21T13:00:00Z"},
    {id:101, libraryId:1, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"10,20", takenAt:"2020-08-21T12:00:00Z"}
  ]);
  render(<MemoryRouter initialEntries={["/map"]}><App/></MemoryRouter>);
  await screen.findByText("2");
  await waitFor(() => {
    const cluster = document.querySelector(".cluster-marker");
    if (!cluster) throw new Error("cluster marker not rendered");
    fireEvent.click(cluster);
    expect(screen.getByRole("complementary", {name:"Selected area"})).toBeInTheDocument();
  });
  const panel = screen.getByRole("complementary", {name:"Selected area"});
  const itemNames = () => Array.from(panel.querySelectorAll(".map-area-item")).map(node => node.textContent ?? "");
  // Newest first (default): the later 13:00 item precedes the 12:00 item.
  expect(itemNames()[0]).toContain("b.jpg");
  expect(itemNames()[1]).toContain("a.jpg");
  // Oldest first: chronological order flips within the same date.
  fireEvent.click(screen.getByRole("button", {name:"Newest first"}));
  expect(itemNames()[0]).toContain("a.jpg");
  expect(itemNames()[1]).toContain("b.jpg");
  // Dragging the left-edge resize handle changes the panel width.
  const handle = panel.querySelector(".map-resize-handle") as HTMLElement;
  await act(async () => {
    handle.dispatchEvent(new MouseEvent("pointerdown", {clientX: 400, bubbles: true}));
    window.dispatchEvent(new MouseEvent("pointermove", {clientX: 200, bubbles: true}));
    window.dispatchEvent(new MouseEvent("pointerup", {bubbles: true}));
  });
  await waitFor(() => expect(panel.getAttribute("style")).toContain("width:"));
});

test("POI overlay uses a checkbox dropdown to pick categories and renders POIs near the screen centre", async () => {
  const L = (await import("leaflet")).default;
  (L.Browser as Record<string, unknown>).svg = true;
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.map.mockResolvedValue([]);
  // Place one POI inside the focus area around the default GeoMap centre
  // [20, 0] zoom 2 (cap is ~0.5°) and another far outside so the focus filter
  // can show it keeps distant markers off-screen.
  mockApi.poi.mockResolvedValue([
    {id:"node/1", name:"Test Cafe", category:"food", lat:20.01, lon:0.01},
    {id:"node/2", name:"Test Fuel", category:"fuel_parking", lat:20.02, lon:0.02},
    {id:"node/far", name:"Far Away", category:"food", lat:55.5, lon:-25.0}
  ]);
  render(<MemoryRouter initialEntries={["/map"]}><App/></MemoryRouter>);
  await screen.findByRole("button", {name:"Select area"});
  expect(document.querySelectorAll(".poi-icon").length).toBe(0);
  fireEvent.click(mapLayer("POI"));
  const trigger = await screen.findByRole("button", {name: /^Categories/});
  expect(trigger).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(trigger);
  const panel = await screen.findByRole("dialog", {name:"POI categories"});
  expect(panel).toHaveClass("poi-cat-panel");
  expect(panel.style.top).not.toBe("");
  expect(panel.style.left).not.toBe("");
  expect(panel.querySelectorAll('input[type="checkbox"]').length).toBe(6);
  // Select all categories so we get every food/fuel_parking marker back; the
  // focus-area filter should still keep the 55.5/-25.0 marker off-screen.
  fireEvent.click(panel.querySelector('.poi-cat-actions button')!);
  expect(trigger).toHaveTextContent("all");
  // Render two near-centre markers (Test Cafe at 20.01/0.01, Test Fuel at
  // 20.02/0.02); the 55.5/-25.0 marker is excluded by the focus filter.
  await waitFor(() => expect(document.querySelectorAll(".poi-icon").length).toBe(2), {timeout:3000});
  // Dropping every category clears the markers.
  fireEvent.click(panel.querySelectorAll('.poi-cat-actions button')[1]!);
  expect(trigger).toHaveTextContent("none");
  await waitFor(() => expect(document.querySelectorAll(".poi-icon").length).toBe(0), {timeout:3000});
  // Toggling the master POI switch off hides the dropdown control too.
  fireEvent.click(mapLayer("POI"));
  await waitFor(() => expect(screen.queryByRole("button", {name: /^Categories/})).not.toBeInTheDocument());
});

test("POI popup loads Wikipedia/Wikidata photos for the active marker (stubbed helpers)", async () => {
  // The full Leaflet popup click path can't be reproduced reliably in jsdom,
  // so exercise the underlying helpers directly to verify the popup branches.
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.poi.mockResolvedValue([
    {id:"node/7", name:"Famous Cafe", category:"attraction", lat:10.1, lon:20.1, wikipediaTitle:"Famous_Cafe", website:"https://example.com"}
  ]);
  const fetchStub = vi.fn(async (url:string) => {
    if (url.startsWith("https://en.wikipedia.org")) {
      return {ok:true, json: async () => ({thumbnail:{source:"https://example.com/thumb.jpg"}, extract:"A very famous cafe.", content_urls:{desktop:{page:"https://en.wikipedia.org/wiki/Famous_Cafe"}}})};
    }
    return {ok:false, json: async () => ({})};
  });
  vi.stubGlobal("fetch", fetchStub);
  try {
    const result = await (await import("./App")).wikipediaSummary("Famous_Cafe");
    expect(result.thumbnail).toBe("https://example.com/thumb.jpg");
    expect(result.url).toBe("https://en.wikipedia.org/wiki/Famous_Cafe");
    expect(result.extract).toContain("A very famous cafe");
    expect(fetchStub).toHaveBeenCalledWith("https://en.wikipedia.org/api/rest_v1/page/summary/Famous%20Cafe");
  } finally {
    vi.unstubAllGlobals();
  }
});

test("folder-scoped map isolates a named trajectory and can show only the map", async () => {
  const L = (await import("leaflet")).default;
  (L.Browser as Record<string, unknown>).svg = true;
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.map.mockResolvedValue([
    {id:100, libraryId:1, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"10,20", takenAt:"2020-08-21T12:00:00Z", trajectoryStart:true, trajectoryName:"Morning loop"},
    {id:101, libraryId:1, folderId:20, relativePath:"b.jpg", name:"b.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"40,50", takenAt:"2020-08-21T12:05:00Z"},
    {id:102, libraryId:1, folderId:20, relativePath:"c.jpg", name:"c.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"60,70", takenAt:"2020-08-21T13:00:00Z", trajectoryStart:true}
  ]);
  render(<MemoryRouter initialEntries={["/map?library=1&folder=20"]}><App/></MemoryRouter>);
  // Trajectories default to none selected: every marker is a plain point.
  await waitFor(() => expect(document.querySelectorAll(".media-point-marker").length).toBe(3));
  const trigger = await screen.findByRole("button", {name:/Trajectories · none/});
  fireEvent.click(trigger);
  const filter = await screen.findByRole("dialog", {name:"Trajectories"});
  expect(within(filter).getAllByRole("checkbox")).toHaveLength(2);
  const morning = within(filter).getByRole("checkbox", {name:"Morning loop"});
  // Numbers stay hidden until at least one trajectory is picked.
  expect(screen.queryByRole("checkbox", {name:"Numbers"})).not.toBeInTheDocument();
  fireEvent.click(morning);
  // Selecting the segment keeps its two markers, hides the other trajectory.
  await waitFor(() => expect(document.querySelectorAll(".media-point-marker").length).toBe(2));
  // The single edge 100 → 101 carries one arrow pointing toward the later item.
  expect(document.querySelectorAll(".trajectory-arrow-marker").length).toBe(1);
  // Travel-order numbers are hidden by default; they must be switched on.
  expect(document.querySelectorAll(".trajectory-number-marker").length).toBe(0);
  fireEvent.click(await within(filter).findByRole("checkbox", {name:"Numbers"}));
  // Segment 0 spans (100,101) => a single edge => 1 number.
  await waitFor(() => expect(document.querySelectorAll(".trajectory-number-marker").length).toBe(1));
  fireEvent.click(mapLayer("Map only"));
  await waitFor(() => expect(document.querySelectorAll(".media-point-marker, .cluster-marker").length).toBe(0));
  expect(document.querySelectorAll(".trajectory-number-marker").length).toBe(1);
  fireEvent.click(mapLayer("Map only"));
  await waitFor(() => expect(document.querySelectorAll(".media-point-marker").length).toBe(2));
});

test("opening a media from a map cluster crosses only the clustered items", async () => {
  const L = (await import("leaflet")).default;
  (L.Browser as Record<string, unknown>).svg = true;
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.map.mockResolvedValue([
    {id:100, libraryId:1, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"10,20", takenAt:"2020-01-01T00:00:00Z"},
    {id:101, libraryId:1, folderId:21, relativePath:"b.jpg", name:"b.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"10,20", takenAt:"2020-02-01T00:00:00Z"},
    {id:102, libraryId:1, folderId:20, relativePath:"d.jpg", name:"d.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"30,40", takenAt:"2020-03-01T00:00:00Z"}
  ]);
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:102, name:"d.jpg", relativePath:"d.jpg", type:"media", media:{id:102, folderId:20, relativePath:"d.jpg", name:"d.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}
  ], chain: []});
  render(<MemoryRouter initialEntries={["/map"]}><App/></MemoryRouter>);
  await screen.findByText("2");
  await waitFor(() => {
    const cluster = document.querySelector(".cluster-marker");
    if (!cluster) throw new Error("cluster marker not rendered");
    fireEvent.click(cluster);
    expect(screen.getByRole("complementary", {name:"Selected area"})).toBeInTheDocument();
  });
  fireEvent.click(await screen.findByRole("link", {name:"Open a.jpg in folder"}));
  expect(await screen.findByRole("img", {name:"a.jpg"})).toBeInTheDocument();
  expect(screen.getByRole("button", {name:"Previous media"})).toBeEnabled();
  expect(screen.getByRole("button", {name:"Next media"})).toBeDisabled();
  fireEvent.click(screen.getByRole("button", {name:"Previous media"}));
  expect(await screen.findByRole("img", {name:"b.jpg"})).toBeInTheDocument();
  expect(screen.getByRole("button", {name:"Next media"})).toBeEnabled();
  expect(screen.queryByRole("img", {name:"d.jpg"})).not.toBeInTheDocument();
});

test("first startup offers admin creation and rejects mismatched passwords", async () => {
  mockApi.setupStatus.mockResolvedValue({required:true});
  render(<MemoryRouter><App/></MemoryRouter>);
  expect(await screen.findByRole("heading", {name:"Create administrator"})).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText("Login"), {target:{value:"root"}});
  fireEvent.change(screen.getByLabelText("Password", {selector:"input"}), {target:{value:"verylongpass1"}});
  fireEvent.change(screen.getByLabelText("Confirm password"), {target:{value:"different123"}});
  fireEvent.click(screen.getByRole("button", {name:"Create administrator"}));
  expect(await screen.findByText("Passwords do not match")).toBeInTheDocument();
  expect(mockApi.setup).not.toHaveBeenCalled();

  fireEvent.change(screen.getByLabelText("Confirm password"), {target:{value:"verylongpass1"}});
  fireEvent.click(screen.getByRole("button", {name:"Create administrator"}));
  await waitFor(() => expect(mockApi.setup).toHaveBeenCalledWith("root", "verylongpass1"));
  await screen.findByText("Your libraries");
});

test("admins manage per-user library access from the users section", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin?section=users"]}><App/></MemoryRouter>);
  const accessButtons = await screen.findAllByRole("button", {name:/Manage access/});
  fireEvent.click(accessButtons[accessButtons.length - 1]);
  const dialog = await screen.findByRole("dialog", {name:"Manage access for alice"});
  fireEvent.click(within(dialog).getByRole("checkbox"));
  await waitFor(() => expect(mockApi.setLibraryAccess).toHaveBeenCalledWith(1, 2, true));
});

test("scheduled tasks can be created toggled and deleted", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.seed(state => {
    state.tasks = [{id:5, name:"Nightly scan", taskType:"scan", libraryId:1, cron:"0 3 * * *", enabled:true}];
  });
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  render(<MemoryRouter initialEntries={["/admin?section=jobs"]}><App/></MemoryRouter>);

  // Libraries must be loaded first so the task form can default to one.
  await screen.findByText("Nightly scan");
  fireEvent.click(await screen.findByRole("button", {name:"Add"}));
  const dialog = await screen.findByRole("dialog", {name:"Add scheduled task"});
  fireEvent.change(within(dialog).getByLabelText("Name"), {target:{value:"Weekly thumbs"}});
  fireEvent.click(within(dialog).getByRole("button", {name:"Create task"}));
  await waitFor(() => expect(mockApi.createScheduledTask).toHaveBeenCalledWith(
    expect.objectContaining({name:"Weekly thumbs", taskType:"scan", libraryId:1})));

  const nightlyRow = screen.getByText("Nightly scan").closest(".library-row") as HTMLElement;
  fireEvent.click(within(nightlyRow).getByLabelText("Enabled"));
  await waitFor(() => expect(mockApi.updateScheduledTask).toHaveBeenCalledWith(5,
    expect.objectContaining({enabled:false})));

  fireEvent.click(within(nightlyRow).getByRole("button", {name:"Delete"}));
  await waitFor(() => expect(mockApi.deleteScheduledTask).toHaveBeenCalledWith(5));
  expect(confirm).toHaveBeenCalled();
});

test("folder card menu opens metadata renewal with option checkboxes", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.seed(state => {
    state.entries.set(1, [{id:20, name:"Photos", relativePath:"Photos", type:"folder"}]);
  });
  render(<MemoryRouter initialEntries={["/library/1"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("Folder menu Photos"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"Refresh metadata…"}));
  const dialog = await screen.findByRole("dialog", {name:"Refresh metadata Photos"});
  expect(within(dialog).getByText(/does not recreate thumbnail files/i)).toBeInTheDocument();
  fireEvent.click(within(dialog).getByLabelText("Update GPS coordinates"));
  fireEvent.click(within(dialog).getByRole("button", {name:"Refresh"}));
  await waitFor(() => expect(mockApi.metadataRenew).toHaveBeenCalledWith(1, {recreateExisting:false, updateGps:true, updateTakenAt:false, rootId:20}));
});

test("bulk time shift validates input and applies the offset to selected items", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.seed(state => {
    state.entries.set(1, [
      {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}},
      {id:101, name:"two.jpg", relativePath:"two.jpg", type:"media", media:{id:101, folderId:20, relativePath:"two.jpg", name:"two.jpg", kind:"image", mimeType:"image/jpeg", size:20, metadata:{}, gps:"", takenAt:""}}
    ]);
  });
  render(<MemoryRouter initialEntries={["/library/1"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("Select one.jpg"));

  // Zero offset is rejected before hitting the API.
  fireEvent.change(screen.getByPlaceholderText("h"), {target:{value:"0"}});
  fireEvent.click(screen.getByRole("button", {name:"Apply"}));
  expect(await screen.findByText("Fill in GPS, time shift or notes")).toBeInTheDocument();
  expect(mockApi.bulkUpdateMedia).not.toHaveBeenCalledWith(expect.objectContaining({shiftMinutes:expect.any(Number)}));

  fireEvent.change(screen.getByPlaceholderText("h"), {target:{value:"1"}});
  fireEvent.change(screen.getByPlaceholderText("m"), {target:{value:"30"}});
  fireEvent.click(await screen.findByLabelText("Select two.jpg"));
  fireEvent.click(screen.getByRole("button", {name:"Apply"}));
  await waitFor(() => expect(mockApi.bulkUpdateMedia).toHaveBeenCalledWith({selectedIds:[100, 101], shiftMinutes:90}));
});

test("favorite views can be created renamed and deleted from the index", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.seed(state => { state.favoriteViews = [{id:30, name:"Best", count:2}]; });
  vi.spyOn(window, "confirm").mockReturnValue(true);
  render(<MemoryRouter initialEntries={["/favorites"]}><App/></MemoryRouter>);

  fireEvent.change(await screen.findByLabelText("New view"), {target:{value:"Travel"}});
  fireEvent.click(screen.getByRole("button", {name:"Create"}));
  await waitFor(() => expect(mockApi.createFavoriteView).toHaveBeenCalledWith("Travel"));
  expect(await screen.findByText("Travel")).toBeInTheDocument();

  fireEvent.click(await screen.findByLabelText("Favorite view menu Best"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"Rename"}));
  const input = screen.getByDisplayValue("Best");
  fireEvent.change(input, {target:{value:"Top shots"}});
  fireEvent.click(screen.getByRole("button", {name:"Save"}));
  await waitFor(() => expect(mockApi.updateFavoriteView).toHaveBeenCalledWith(30, "Top shots"));

  fireEvent.click(await screen.findByLabelText("Favorite view menu Top shots"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"Delete"}));
  await waitFor(() => expect(mockApi.deleteFavoriteView).toHaveBeenCalledWith(30));
});

test("favorite folder cards unshare from the view and open via library probe", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.favoriteViewMedia.mockResolvedValue([{id:20, name:"Photos", isFolder:true}]);
  render(<MemoryRouter initialEntries={["/favorites/30"]}><App/></MemoryRouter>);
  const card = await screen.findByText("Photos");
  fireEvent.click(card.closest("article") as HTMLElement);
  await waitFor(() => expect(document.querySelector(".crumb-current")?.textContent).toBe("Photos"));
});

test("video viewer exposes pause stop and replay transport controls", async () => {
  // jsdom never plays media nor fires its events, so the stubs track a paused
  // flag and emit exactly the events React listens to.
  Object.defineProperty(HTMLMediaElement.prototype, "paused", {
    get(this:HTMLMediaElement) { return (this as unknown as {_paused?:boolean})._paused !== false; },
    set(this:HTMLMediaElement, value:boolean) { (this as unknown as {_paused?:boolean})._paused = value; },
    configurable:true
  });
  HTMLMediaElement.prototype.play = vi.fn(async function(this:HTMLMediaElement) {
    (this as unknown as {_paused?:boolean})._paused = false;
    this.dispatchEvent(new Event("play"));
  }) as any;
  HTMLMediaElement.prototype.pause = vi.fn(function(this:HTMLMediaElement) {
    (this as unknown as {_paused?:boolean})._paused = true;
    this.dispatchEvent(new Event("pause"));
  }) as any;
  HTMLMediaElement.prototype.load = vi.fn() as any;
  Object.defineProperty(HTMLMediaElement.prototype, "currentTime", {value:0, writable:true, configurable:true});
  Object.defineProperty(HTMLMediaElement.prototype, "duration", {value:120, writable:true, configurable:true});
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:103, name:"two.mp4", relativePath:"two.mp4", type:"media", media:{id:103, folderId:20, relativePath:"two.mp4", name:"two.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{ffprobe:{format:{duration:"61.5"}}}, gps:"", takenAt:""}}
  ], chain: []});
  mockApi.videoThumbnails.mockResolvedValue([{index:0, timeSeconds:1, url:"/thumb0.jpg"}]);
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=103"]}><App/></MemoryRouter>);
  await screen.findByLabelText("Seek video");
  // Autoplayed video reports paused=false; jsdom needs that primed by hand.
  document.querySelectorAll("video").forEach(video => { (video as unknown as {_paused?:boolean})._paused = false; });
  expect(await screen.findByRole("button", {name:"Pause"})).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Pause"}));
  expect(screen.getByRole("button", {name:"Play"})).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Stop"}));
  expect(screen.getByRole("button", {name:"Play"})).toBeInTheDocument();
  // Stopped video: tapping the play pictogram acts as replay and resumes.
  fireEvent.click(screen.getByRole("button", {name:"Play"}));
  expect(screen.getByRole("button", {name:"Pause"})).toBeInTheDocument();
});

test("space toggles play/pause in the video player", async () => {
  Object.defineProperty(HTMLMediaElement.prototype, "paused", {
    get(this:HTMLMediaElement) { return (this as unknown as {_paused?:boolean})._paused !== false; },
    set(this:HTMLMediaElement, value:boolean) { (this as unknown as {_paused?:boolean})._paused = value; },
    configurable:true
  });
  HTMLMediaElement.prototype.play = vi.fn(async function(this:HTMLMediaElement) {
    (this as unknown as {_paused?:boolean})._paused = false;
    this.dispatchEvent(new Event("play"));
  }) as any;
  HTMLMediaElement.prototype.pause = vi.fn(function(this:HTMLMediaElement) {
    (this as unknown as {_paused?:boolean})._paused = true;
    this.dispatchEvent(new Event("pause"));
  }) as any;
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:103, name:"two.mp4", relativePath:"two.mp4", type:"media", media:{id:103, folderId:20, relativePath:"two.mp4", name:"two.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{ffprobe:{format:{duration:"61.5"}}}, gps:"", takenAt:""}},
    {id:104, name:"three.mp4", relativePath:"three.mp4", type:"media", media:{id:104, folderId:20, relativePath:"three.mp4", name:"three.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{ffprobe:{format:{duration:"30.0"}}}, gps:"", takenAt:""}}
  ], chain: []});
  mockApi.videoThumbnails.mockResolvedValue([{index:0, timeSeconds:1, url:"/thumb0.jpg"}]);
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=103"]}><App/></MemoryRouter>);
  await screen.findByLabelText("Seek video");
  document.querySelectorAll("video").forEach(video => { (video as unknown as {_paused?:boolean})._paused = false; });
  expect(await screen.findByRole("button", {name:"Pause"})).toBeInTheDocument();
  // Space toggles play → pause
  fireEvent.keyDown(window, {key:" ", code:"Space"});
  expect(screen.getByRole("button", {name:"Play"})).toBeInTheDocument();
  // Space toggles pause → play
  fireEvent.keyDown(window, {key:" ", code:"Space"});
  expect(screen.getByRole("button", {name:"Pause"})).toBeInTheDocument();
  expect(document.querySelector(".viewer-stage")).toHaveAttribute("aria-label", "two.mp4");
});

test("up and down arrow keys navigate previous and next media in the viewer", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}},
    {id:101, name:"two.jpg", relativePath:"two.jpg", type:"media", media:{id:101, folderId:20, relativePath:"two.jpg", name:"two.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}
  ], chain: []});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  await screen.findByLabelText("one.jpg");
  fireEvent.keyDown(window, {key:"ArrowDown"});
  await waitFor(() => expect(screen.getByLabelText("two.jpg")).toBeInTheDocument());
  fireEvent.keyDown(window, {key:"ArrowUp"});
  await waitFor(() => expect(screen.getByLabelText("one.jpg")).toBeInTheDocument());
});

test("swipes navigate the viewer in both axes", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}},
    {id:101, name:"two.jpg", relativePath:"two.jpg", type:"media", media:{id:101, folderId:20, relativePath:"two.jpg", name:"two.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}
  ], chain: []});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  await screen.findByLabelText("one.jpg");
  const stage = document.querySelector(".viewer-media") as HTMLElement;
  // Left swipe → next.
  fireEvent.touchStart(stage, {touches:[{clientX:200, clientY:150}]});
  fireEvent.touchEnd(stage, {changedTouches:[{clientX:100, clientY:150}]});
  await waitFor(() => expect(screen.getByLabelText("two.jpg")).toBeInTheDocument());
  // Right swipe → previous.
  fireEvent.touchStart(stage, {touches:[{clientX:100, clientY:150}]});
  fireEvent.touchEnd(stage, {changedTouches:[{clientX:200, clientY:150}]});
  await waitFor(() => expect(screen.getByLabelText("one.jpg")).toBeInTheDocument());
  // Up swipe → next.
  fireEvent.touchStart(stage, {touches:[{clientX:150, clientY:200}]});
  fireEvent.touchEnd(stage, {changedTouches:[{clientX:150, clientY:100}]});
  await waitFor(() => expect(screen.getByLabelText("two.jpg")).toBeInTheDocument());
  // Down swipe → previous.
  fireEvent.touchStart(stage, {touches:[{clientX:150, clientY:100}]});
  fireEvent.touchEnd(stage, {changedTouches:[{clientX:150, clientY:200}]});
  await waitFor(() => expect(screen.getByLabelText("one.jpg")).toBeInTheDocument());
  // Short taps/swipes below threshold do not navigate.
  fireEvent.touchStart(stage, {touches:[{clientX:150, clientY:150}]});
  fireEvent.touchEnd(stage, {changedTouches:[{clientX:170, clientY:150}]});
  expect(screen.getByLabelText("one.jpg")).toBeInTheDocument();
});

test("two-finger pinch zooms the image and never navigates", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}},
    {id:101, name:"two.jpg", relativePath:"two.jpg", type:"media", media:{id:101, folderId:20, relativePath:"two.jpg", name:"two.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}
  ], chain: []});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  await screen.findByLabelText("one.jpg");
  const stage = document.querySelector(".viewer-media") as HTMLElement;
  const resetZoom = screen.getByLabelText("Reset zoom");
  // Two-finger start never counts as a swipe.
  fireEvent.touchStart(stage, {touches:[{clientX:100, clientY:100}, {clientX:180, clientY:140}]});
  // First move only records the pinch baseline; zoom stays at 100%.
  fireEvent.touchMove(stage, {touches:[{clientX:100, clientY:100}, {clientX:180, clientY:140}]});
  expect(resetZoom.textContent).toBe("100%");
  // Doubling the finger spread doubles the zoom.
  fireEvent.touchMove(stage, {touches:[{clientX:80, clientY:80}, {clientX:240, clientY:160}]});
  expect(resetZoom.textContent).toBe("200%");
  // Lifting one finger ends the pinch without falling through to prev/next.
  fireEvent.touchMove(stage, {touches:[{clientX:80, clientY:80}]});
  fireEvent.touchEnd(stage, {changedTouches:[{clientX:10, clientY:10}]});
  expect(screen.getByLabelText("one.jpg")).toBeInTheDocument();
  expect(screen.queryByLabelText("two.jpg")).not.toBeInTheDocument();
  // Reset zoom restores 100%.
  fireEvent.click(resetZoom);
  expect(resetZoom.textContent).toBe("100%");
  // A single finger still swipes between items once zoom is reset.
  fireEvent.touchStart(stage, {touches:[{clientX:200, clientY:150}]});
  fireEvent.touchEnd(stage, {changedTouches:[{clientX:100, clientY:150}]});
  await waitFor(() => expect(screen.getByLabelText("two.jpg")).toBeInTheDocument());
});

test("double clicking the right half of the video seeks forward and the left half back ten seconds", async () => {
  Object.defineProperty(HTMLMediaElement.prototype, "paused", {
    get(this:HTMLMediaElement) { return (this as unknown as {_paused?:boolean})._paused !== false; },
    set(this:HTMLMediaElement, value:boolean) { (this as unknown as {_paused?:boolean})._paused = value; },
    configurable:true
  });
  HTMLMediaElement.prototype.play = vi.fn(async function(this:HTMLMediaElement) {
    (this as unknown as {_paused?:boolean})._paused = false;
    this.dispatchEvent(new Event("play"));
  }) as any;
  HTMLMediaElement.prototype.pause = vi.fn(function(this:HTMLMediaElement) {
    (this as unknown as {_paused?:boolean})._paused = true;
    this.dispatchEvent(new Event("pause"));
  }) as any;
  HTMLMediaElement.prototype.load = vi.fn() as any;
  Object.defineProperty(HTMLMediaElement.prototype, "currentTime", {value:0, writable:true, configurable:true});
  Object.defineProperty(HTMLMediaElement.prototype, "duration", {value:120, writable:true, configurable:true});
  const originalRect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = (() => ({left:0, top:0, width:600, height:400, right:600, bottom:400, x:0, y:0})) as any;
  try {
    mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
    mockApi.folderEntries.mockResolvedValue({entries:[
      {id:103, name:"two.mp4", relativePath:"two.mp4", type:"media", media:{id:103, folderId:20, relativePath:"two.mp4", name:"two.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{ffprobe:{format:{duration:"61.5"}}}, gps:"", takenAt:""}}
    ], chain: []});
    mockApi.videoThumbnails.mockResolvedValue([{index:0, timeSeconds:1, url:"/thumb0.jpg"}]);
    render(<MemoryRouter initialEntries={["/library/1/view/20?item=103"]}><App/></MemoryRouter>);
    await screen.findByLabelText("Seek video");
    const stack = document.querySelector(".video-stack") as HTMLElement;
    fireEvent.dblClick(stack, {clientX:500});
    await waitFor(() => expect(screen.getByText("0:10")).toBeInTheDocument());
    expect(screen.getByText("+10 seconds")).toBeInTheDocument();
    fireEvent.dblClick(stack, {clientX:100});
    await waitFor(() => expect(screen.getByText("0:00")).toBeInTheDocument());
    expect(screen.getByText("−10 seconds")).toBeInTheDocument();
    fireEvent.dblClick(stack, {clientX:500});
    expect(screen.getByText("+10 seconds")).toBeInTheDocument();
  } finally {
    Element.prototype.getBoundingClientRect = originalRect;
  }
});

test("fullscreen targets the video box and locks orientation to the media aspect", async () => {
  const lock = vi.fn().mockResolvedValue(undefined);
  const unlock = vi.fn();
  const originalScreenOrientation = Object.getOwnPropertyDescriptor(window.screen, "orientation");
  Object.defineProperty(window.screen, "orientation", {value:{lock, unlock}, configurable:true});
  const originalRequestFullscreen = Element.prototype.requestFullscreen;
  const originalExitFullscreen = document.exitFullscreen;
  const originalFullscreenElement = Object.getOwnPropertyDescriptor(document, "fullscreenElement");
  Object.defineProperty(document, "fullscreenElement", {
    get() { return null; },
    configurable:true
  });
  Element.prototype.requestFullscreen = vi.fn(async function(this:Element) {
    Object.defineProperty(document, "fullscreenElement", {get:() => this, configurable:true});
    document.dispatchEvent(new Event("fullscreenchange"));
    return undefined;
  }) as any;
  document.exitFullscreen = vi.fn(async () => {
    Object.defineProperty(document, "fullscreenElement", {get:() => null, configurable:true});
    document.dispatchEvent(new Event("fullscreenchange"));
  }) as any;
  try {
    mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
    mockApi.folderEntries.mockResolvedValue({entries:[
      {id:103, name:"two.mp4", relativePath:"two.mp4", type:"media", media:{id:103, folderId:20, relativePath:"two.mp4", name:"two.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{ffprobe:{format:{duration:"61.5"}, streams:[{codec_type:"video", codec_name:"h264", width:1920, height:1080}]}}, gps:"", takenAt:""}}
    ], chain: []});
    mockApi.videoThumbnails.mockResolvedValue([{index:0, timeSeconds:1, url:"/thumb0.jpg"}]);
    render(<MemoryRouter initialEntries={["/library/1/view/20?item=103"]}><App/></MemoryRouter>);
    await screen.findByLabelText("Seek video");
    fireEvent.click(document.querySelector('.video-controls button[aria-label="Full screen"]')!);
    await waitFor(() => expect(lock).toHaveBeenCalledWith("landscape"));
    expect(Element.prototype.requestFullscreen).toHaveBeenCalledTimes(1);
    expect((Element.prototype.requestFullscreen as ReturnType<typeof vi.fn>).mock.instances[0]).toHaveClass("viewer-media");
    // waitFor(lock) resolves before the fullscreenchange re-render swaps the
    // button label; wait for the label itself so this is not order-dependent.
    const exitButton = () => document.querySelector('.video-controls button[aria-label="Exit full screen"]');
    await waitFor(() => expect(exitButton()).toBeTruthy());
    fireEvent.click(exitButton()!);
    await waitFor(() => expect(unlock).toHaveBeenCalled());
    fireEvent.keyDown(window, {key:"f"});
    await waitFor(() => expect(Element.prototype.requestFullscreen).toHaveBeenCalledTimes(2));
    expect(lock).toHaveBeenCalledTimes(2);
    expect(unlock).toHaveBeenCalledTimes(1);
  } finally {
    if (originalScreenOrientation) Object.defineProperty(window.screen, "orientation", originalScreenOrientation);
    else Object.defineProperty(window.screen, "orientation", {value:undefined, configurable:true});
    Element.prototype.requestFullscreen = originalRequestFullscreen;
    document.exitFullscreen = originalExitFullscreen;
    if (originalFullscreenElement) Object.defineProperty(document, "fullscreenElement", originalFullscreenElement);
    else Object.defineProperty(document, "fullscreenElement", {value:undefined, configurable:true});
  }
});

test("native app fullscreen pins the media edge-to-edge and toggles immersive mode", async () => {
  const setImmersive = vi.fn();
  (window as unknown as {MLSafeInsets:unknown}).MLSafeInsets = {
    getTop: () => 0, getBottom: () => 0, getLeft: () => 0, getRight: () => 0,
    setDarkSystemIcons: () => void 0, setImmersive,
  };
  try {
    mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
    mockApi.folderEntries.mockResolvedValue({entries:[
      {id:104, name:"three.jpg", relativePath:"three.jpg", type:"media", media:{id:104, folderId:20, relativePath:"three.jpg", name:"three.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{exif:{ImageWidth:600, ImageHeight:900}}, gps:"", takenAt:""}}
    ], chain: []});
    render(<MemoryRouter initialEntries={["/library/1/view/20?item=104"]}><App/></MemoryRouter>);
    await screen.findByAltText("three.jpg");
    const media = document.querySelector(".viewer-media") as HTMLElement;
    expect(media).not.toHaveClass("ml-fullscreen");
    fireEvent.click(screen.getByRole("button", {name:"Full screen"}));
    await waitFor(() => expect(media).toHaveClass("ml-fullscreen"));
    expect(setImmersive).toHaveBeenLastCalledWith(true);
    // System back leaves fullscreen before navigating anywhere else.
    act(() => { window.dispatchEvent(new PopStateEvent("popstate")); });
    await waitFor(() => expect(media).not.toHaveClass("ml-fullscreen"));
    expect(setImmersive).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByRole("button", {name:"Full screen"}));
    await waitFor(() => expect(media).toHaveClass("ml-fullscreen"));
    fireEvent.click(await screen.findByRole("button", {name:"Exit full screen"}));
    await waitFor(() => expect(media).not.toHaveClass("ml-fullscreen"));
    expect(setImmersive).toHaveBeenLastCalledWith(false);
  } finally {
    delete (window as unknown as {MLSafeInsets?:unknown}).MLSafeInsets;
  }
});

test("navigating between media while fullscreen does not re-lock orientation", async () => {
  const lock = vi.fn().mockResolvedValue(undefined);
  const unlock = vi.fn();
  const originalScreenOrientation = Object.getOwnPropertyDescriptor(window.screen, "orientation");
  Object.defineProperty(window.screen, "orientation", {value:{lock, unlock}, configurable:true});
  const originalRequestFullscreen = Element.prototype.requestFullscreen;
  const originalExitFullscreen = document.exitFullscreen;
  const originalFullscreenElement = Object.getOwnPropertyDescriptor(document, "fullscreenElement");
  Object.defineProperty(document, "fullscreenElement", {
    get() { return null; },
    configurable:true
  });
  Element.prototype.requestFullscreen = vi.fn(async function(this:Element) {
    Object.defineProperty(document, "fullscreenElement", {get:() => this, configurable:true});
    document.dispatchEvent(new Event("fullscreenchange"));
    return undefined;
  }) as any;
  document.exitFullscreen = vi.fn(async () => {
    Object.defineProperty(document, "fullscreenElement", {get:() => null, configurable:true});
    document.dispatchEvent(new Event("fullscreenchange"));
  }) as any;
  try {
    mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
    mockApi.folderEntries.mockResolvedValue({entries:[
      {id:103, name:"two.mp4", relativePath:"two.mp4", type:"media", media:{id:103, folderId:20, relativePath:"two.mp4", name:"two.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{ffprobe:{format:{duration:"61.5"}, streams:[{codec_type:"video", codec_name:"h264", width:1920, height:1080}]}}, gps:"", takenAt:""}},
      {id:104, name:"three.jpg", relativePath:"three.jpg", type:"media", media:{id:104, folderId:20, relativePath:"three.jpg", name:"three.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{exif:{ImageWidth:600, ImageHeight:900}}, gps:"", takenAt:""}}
    ], chain: []});
    mockApi.videoThumbnails.mockResolvedValue([{index:0, timeSeconds:1, url:"/thumb0.jpg"}]);
    render(<MemoryRouter initialEntries={["/library/1/view/20?item=103"]}><App/></MemoryRouter>);
    await screen.findByLabelText("Seek video");
    fireEvent.click(document.querySelector('.video-controls button[aria-label="Full screen"]')!);
    await waitFor(() => expect(lock).toHaveBeenCalledTimes(1));
    expect(lock).toHaveBeenCalledWith("landscape");
    fireEvent.pause(document.querySelector(".video-stack video") as HTMLVideoElement);
    fireEvent.keyDown(window, {key:"ArrowRight"});
    await waitFor(() => expect(screen.getByLabelText("three.jpg")).toBeInTheDocument());
    await waitFor(() => expect(lock).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(window, {key:"f"});
    await waitFor(() => expect(unlock).toHaveBeenCalledTimes(1));
  } finally {
    if (originalScreenOrientation) Object.defineProperty(window.screen, "orientation", originalScreenOrientation);
    else Object.defineProperty(window.screen, "orientation", {value:undefined, configurable:true});
    Element.prototype.requestFullscreen = originalRequestFullscreen;
    document.exitFullscreen = originalExitFullscreen;
    if (originalFullscreenElement) Object.defineProperty(document, "fullscreenElement", originalFullscreenElement);
    else Object.defineProperty(document, "fullscreenElement", {value:undefined, configurable:true});
  }
});

test("video mode shows fullscreen like image mode plus sound controls after play", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:103, name:"two.mp4", relativePath:"two.mp4", type:"media", media:{id:103, folderId:20, relativePath:"two.mp4", name:"two.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{ffprobe:{format:{duration:"61.5"}, streams:[{codec_type:"video", codec_name:"h264", width:1920, height:1080}]}}, gps:"", takenAt:""}}
  ], chain: []});
  mockApi.videoThumbnails.mockResolvedValue([{index:0, timeSeconds:1, url:"/thumb0.jpg"}]);
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=103"]}><App/></MemoryRouter>);
  await screen.findByLabelText("Seek video");
  // The overlay fullscreen button is available in video mode too (same spot as
  // for images) while the one in the time panel stays.
  expect(document.querySelector(".viewer-media > .viewer-fullscreen")).toBeInTheDocument();
  expect(document.querySelector('.video-controls button[aria-label="Full screen"]')).toBeInTheDocument();
  // Sound controls sit directly after the play button in the control bar.
  const play = screen.getByRole("button", {name:"Pause"});
  const volumeControl = screen.getByRole("button", {name:"Volume control"});
  expect(play.compareDocumentPosition(volumeControl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  // The volume slider and mute live in a vertical drop-up that only appears
  // after the audio button is pressed; the slider is no longer in the bar.
  fireEvent.click(volumeControl);
  const popover = document.querySelector(".video-volume-popover") as HTMLElement;
  expect(popover).toBeInTheDocument();
  const volume = within(popover).getByLabelText("Volume");
  const video = document.querySelector(".video-stack video") as HTMLVideoElement;
  fireEvent.change(volume, {target:{value:"0.5"}});
  await waitFor(() => expect(video.volume).toBeCloseTo(0.5));
  fireEvent.click(within(popover).getByRole("button", {name:"Mute"}));
  await waitFor(() => expect(video.muted).toBe(true));
  expect(within(popover).getByRole("button", {name:"Unmute"})).toBeInTheDocument();
  fireEvent.click(within(popover).getByRole("button", {name:"Unmute"}));
  await waitFor(() => expect(video.muted).toBe(false));
  expect(within(popover).getByRole("button", {name:"Mute"})).toBeInTheDocument();
  // The drop-up closes on outside clicks.
  fireEvent.pointerDown(document.body);
  expect(document.querySelector(".video-volume-popover")).not.toBeInTheDocument();
});

test("video volume and mute carry over to the next video and the next visit", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  const clip = (id:number) => ({id, name:`v${id}.mp4`, relativePath:`v${id}.mp4`, type:"media", media:{id, folderId:20, relativePath:`v${id}.mp4`, name:`v${id}.mp4`, kind:"video", mimeType:"video/mp4", size:20, metadata:{ffprobe:{format:{duration:"61.5"}, streams:[{codec_type:"video", codec_name:"h264", width:1920, height:1080}]}}, gps:"", takenAt:""}});
  mockApi.folderEntries.mockResolvedValue({entries:[clip(103), clip(104)], chain: []});
  mockApi.videoThumbnails.mockResolvedValue([]);
  const view = render(<MemoryRouter initialEntries={["/library/1/view/20?item=103"]}><App/></MemoryRouter>);
  await screen.findByLabelText("Seek video");
  fireEvent.click(screen.getByRole("button", {name:"Volume control"}));
  const popover = document.querySelector(".video-volume-popover") as HTMLElement;
  fireEvent.change(within(popover).getByLabelText("Volume"), {target:{value:"0.3"}});
  fireEvent.click(within(popover).getByRole("button", {name:"Mute"}));
  fireEvent.click(screen.getByRole("button", {name:"Next media"}));
  await waitFor(() => expect(document.querySelector(".viewer-stage")).toHaveAttribute("aria-label", "v104.mp4"));
  await waitFor(() => {
    const video = document.querySelector(".video-stack video") as HTMLVideoElement;
    expect(video.volume).toBeCloseTo(0.3);
    expect(video.muted).toBe(true);
  });
  view.unmount();
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=104"]}><App/></MemoryRouter>);
  await screen.findByLabelText("Seek video");
  await waitFor(() => {
    const video = document.querySelector(".video-stack video") as HTMLVideoElement;
    expect(video.volume).toBeCloseTo(0.3);
    expect(video.muted).toBe(true);
  });
});

test("library editor supports adding and browsing root folders", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin?section=libraries"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Add"}));
  const dialog = await screen.findByRole("dialog", {name:"Add library"});
  fireEvent.click(within(dialog).getByRole("button", {name:"Add root folder"}));
  fireEvent.click(within(dialog).getAllByRole("button", {name:"Browse"})[1]);
  fireEvent.click(await within(dialog).findByRole("button", {name:"Select"}));
  expect(within(dialog).getAllByLabelText("Root path")[1]).toHaveValue("/media/photos");
});

test("going up from a subfolder timeline focuses that subfolder's first item in the parent timeline", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.libraries.mockResolvedValue([{id:1, name:"Family", roots:[]}]);
  mockApi.folderEntries.mockImplementation((_libraryId:number, folderId:number) => Promise.resolve({entries:[], chain:folderId === 21
    ? [{id:20, parentId:-1, relativePath:"Photos", name:"Photos"}, {id:21, parentId:20, relativePath:"Photos/Trip", name:"Trip"}]
    : [{id:20, parentId:-1, relativePath:"Photos", name:"Photos"}]}));
  const item = (id:number, folderId:number, day:number) => ({id, folderId, relativePath:`${id}.jpg`, name:`${id}.jpg`, kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:`2020-01-${String(day).padStart(2, "0")}T10:00:00Z`});
  const parentOnly = [item(100, 20, 1), item(101, 20, 2)];
  const trip = [item(201, 21, 5), item(200, 21, 3)];
  // The parent's list arrives late (a big folder), after the page already moved.
  let parentLoaded = false;
  mockApi.folderMedia.mockImplementation((_libraryId:number, folderId:number) => folderId === 21
    ? Promise.resolve(trip)
    : new Promise(resolve => setTimeout(() => { parentLoaded = true; resolve([...parentOnly, ...trip]); }, 300)));
  // Centring must happen on the parent's card, once the parent's media are on screen.
  const centred:string[] = [];
  (HTMLElement.prototype as unknown as {scrollIntoView:unknown}).scrollIntoView = function(this:HTMLElement, options:ScrollIntoViewOptions) {
    if (options?.block === "center") centred.push(`${this.dataset.kbId}:${parentLoaded ? "parent" : "child"}`);
  };
  function HistoryBack() {
    const navigate = useNavigate();
    return <button type="button" onClick={() => navigate(-1)}>History back</button>;
  }
  const first = render(<MemoryRouter initialEntries={["/library/1/timeline/21"]}><App/><HistoryBack/></MemoryRouter>);
  first.unmount();
  centred.length = 0;
  const second = render(<MemoryRouter initialEntries={["/library/1/timeline/20", "/library/1/timeline/21"]} initialIndex={1}><App/><HistoryBack/></MemoryRouter>);
  await waitFor(() => expect(document.querySelector('[data-kb-id="m200"]')).not.toBeNull());
  centred.length = 0;
  parentLoaded = false;
  fireEvent.click(screen.getByRole("button", {name:"History back"}));
  // Oldest first: 200 (Jan 3) is the trip's first item in the parent's order.
  await waitFor(() => expect(document.querySelector('[data-kb-id="m200"]')).toHaveClass("kb-focus"));
  await waitFor(() => expect(document.querySelector('[data-kb-id="m100"]')).not.toBeNull());
  expect(document.querySelector('[data-kb-id="m100"]')).not.toHaveClass("kb-focus");
  expect(centred[0]).toBe("m200:parent");
  second.unmount();
  // The breadcrumb up to the parent timeline does the same.
  render(<MemoryRouter initialEntries={["/library/1/timeline/21"]}><App/></MemoryRouter>);
  await waitFor(() => expect(document.querySelector('[data-kb-id="m201"]')).not.toBeNull());
  fireEvent.click(within(screen.getByLabelText("Breadcrumb")).getByRole("link", {name:"Photos"}));
  await waitFor(() => expect(document.querySelector('[data-kb-id="m100"]')).not.toBeNull());
  await waitFor(() => expect(document.querySelector('[data-kb-id="m200"]')).toHaveClass("kb-focus"));
  delete (HTMLElement.prototype as unknown as {scrollIntoView?:unknown}).scrollIntoView;
});

test("Back to a timeline seen a moment ago shows its cached media and focuses at once, then refreshes quietly", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.libraries.mockResolvedValue([{id:1, name:"Family", roots:[]}]);
  mockApi.folderEntries.mockImplementation((_libraryId:number, folderId:number) => Promise.resolve({entries:[], chain:folderId === 21
    ? [{id:20, parentId:-1, relativePath:"Photos", name:"Photos"}, {id:21, parentId:20, relativePath:"Photos/Trip", name:"Trip"}]
    : [{id:20, parentId:-1, relativePath:"Photos", name:"Photos"}]}));
  const item = (id:number, folderId:number, day:number) => ({id, folderId, relativePath:`${id}.jpg`, name:`${id}.jpg`, kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:`2020-01-${String(day).padStart(2, "0")}T10:00:00Z`});
  const trip = [item(200, 21, 3)];
  const parent = [item(100, 20, 1), ...trip];
  let parentCalls = 0;
  let releaseRefresh:(() => void)|null = null;
  mockApi.folderMedia.mockImplementation((_libraryId:number, folderId:number) => {
    if (folderId === 21) return Promise.resolve(trip);
    parentCalls++;
    if (parentCalls === 1) return Promise.resolve(parent);
    return new Promise(resolve => { releaseRefresh = () => resolve(parent); });
  });
  function Nav() {
    const navigate = useNavigate();
    return <><button type="button" onClick={() => navigate("/library/1/timeline/21")}>To trip</button><button type="button" onClick={() => navigate(-1)}>History back</button></>;
  }
  render(<MemoryRouter initialEntries={["/library/1/timeline/20"]}><App/><Nav/></MemoryRouter>);
  await waitFor(() => expect(document.querySelector('[data-kb-id="m100"]')).not.toBeNull());
  fireEvent.click(screen.getByRole("button", {name:"To trip"}));
  await waitFor(() => expect(document.querySelector('[data-kb-id="m100"]')).toBeNull());
  fireEvent.click(screen.getByRole("button", {name:"History back"}));
  // Focused from the cached list while the refresh is still outstanding.
  await waitFor(() => expect(document.querySelector('[data-kb-id="m200"]')).toHaveClass("kb-focus"));
  expect(parentCalls).toBe(2);
  expect(releaseRefresh).not.toBeNull();
  await act(async () => { releaseRefresh!(); await Promise.resolve(); });
  expect(document.querySelector('[data-kb-id="m200"]')).toHaveClass("kb-focus");
  expect(document.querySelector('[data-kb-id="m100"]')).not.toBeNull();
});

test("timeline route renders the folder timeline with breadcrumb trail", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  render(<MemoryRouter initialEntries={["/library/1/timeline/20"]}><App/></MemoryRouter>);
  await waitFor(() => expect(document.querySelector(".crumb-current")?.textContent).toBeTruthy());
  expect(screen.getAllByLabelText("Breadcrumb")[0]).toHaveTextContent("Family");
});

test("admins can edit an existing user from the users section", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin?section=users"]}><App/></MemoryRouter>);
  const aliceRow = (await screen.findByText("alice")).closest(".library-row") as HTMLElement;
  fireEvent.click(within(aliceRow).getByRole("button", {name:"Edit"}));
  const dialog = await screen.findByRole("dialog", {name:/Edit user/});
  fireEvent.change(within(dialog).getByLabelText("Login"), {target:{value:"alicia"}});
  fireEvent.click(within(dialog).getByRole("button", {name:"Save user"}));
  await waitFor(() => expect(mockApi.updateUser).toHaveBeenCalledWith(2, {login:"alicia", role:"regular", password:undefined}));
});

test("jobs section lists categories and supports pause resume and cancel", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.seed(state => {
    state.jobs = [
      {id:"j1", category:"scan", status:"running", cancelable:true},
      {id:"j2", category:"vacuum", status:"running"},
      {id:"j3", category:"thumbnail-create", status:"paused", paused:true, cancelable:true}
    ];
  });
  render(<MemoryRouter initialEntries={["/admin?section=jobs"]}><App/></MemoryRouter>);
  expect(await screen.findByText("Scan")).toBeInTheDocument();
  expect(screen.getByText("Vacuum")).toBeInTheDocument();
  expect(screen.getByText("Thumbnail create")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", {name:"Pause"}));
  await waitFor(() => expect(mockApi.pauseJob).toHaveBeenCalledWith("j1"));
  await waitFor(() => expect(mockApi.pauseJob).toHaveBeenCalledWith("j1"));
  // Every paused job offers Resume; clicking them all must reach j3.
  for (const resume of await screen.findAllByRole("button", {name:"Resume"})) {
    fireEvent.click(resume);
  }
  await waitFor(() => expect(mockApi.resumeJob).toHaveBeenCalledWith("j3"));
  for (const cancel of screen.getAllByRole("button", {name:"Cancel"})) {
    if ((cancel as HTMLButtonElement).disabled) continue;
    fireEvent.click(cancel);
  }
  await waitFor(() => expect(mockApi.cancelJob).toHaveBeenCalledWith("j1"));
});

test("login shows errors for bad credentials and can request a reset link", async () => {
  render(<MemoryRouter><App/></MemoryRouter>);
  fireEvent.change(await screen.findByLabelText("Login"), {target:{value:"alice"}});
  fireEvent.change(screen.getByLabelText("Password"), {target:{value:"wrong"}});
  fireEvent.click(screen.getByRole("button", {name:"Sign in"}));
  await waitFor(() => expect(document.querySelector("#popup-stack .error-popup")).not.toBeNull());

  fireEvent.click(screen.getByRole("button", {name:"Forgot password?"}));
  fireEvent.change(await screen.findByLabelText("Email"), {target:{value:"a@b.c"}});
  fireEvent.click(screen.getByRole("button", {name:"Send reset link"}));
  expect(await screen.findByText(/reset link has been sent/)).toBeInTheDocument();
});

test("library editor can remove extra root rows and close the picker", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin?section=libraries"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Add"}));
  const dialog = await screen.findByRole("dialog", {name:"Add library"});
  fireEvent.click(within(dialog).getByRole("button", {name:"Add root folder"}));
  expect(within(dialog).getAllByLabelText("Root path")).toHaveLength(2);
  fireEvent.click(within(dialog).getAllByRole("button", {name:"Remove"})[0]);
  expect(within(dialog).getAllByLabelText("Root path")).toHaveLength(1);

  fireEvent.click(within(dialog).getByRole("button", {name:"Browse"}));
  const picker = await within(dialog).findByRole("dialog", {name:"Choose root folder"});
  fireEvent.click(within(picker).getByRole("button", {name:"Close"}));
  await waitFor(() => expect(within(dialog).queryByText("Folders visible to the api process user")).toBeNull());
});

test("image viewer offers zoom fullscreen and info controls", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  expect(await screen.findByRole("img", {name:"one.jpg"})).toBeInTheDocument();
  fireEvent.click(screen.getByLabelText("Zoom out"));
  const zoomIn = screen.getByLabelText("Zoom in");
  fireEvent.click(zoomIn);
  fireEvent.click(zoomIn);
  expect(zoomIn).not.toBeDisabled();
  fireEvent.click(screen.getByLabelText("Reset zoom"));
  fireEvent.click(screen.getByRole("button", {name:"Show info panel"}));
  expect(await screen.findByText("image · 10 B")).toBeInTheDocument();
});

test("user settings modal persists the selected language on save", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  render(<MemoryRouter initialEntries={["/"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("menuitem", {name:"User settings"}));
  const dialog = await screen.findByRole("dialog", {name:"User settings"});
  pickOption(within(dialog).getByRole("combobox", {name:"Language"}), "Português");
  fireEvent.click(within(dialog).getByRole("button", {name:"Save settings"}));
  await waitFor(() => expect(mockApi.updateUserSettings).toHaveBeenCalledWith(expect.objectContaining({language:"pt"})));
});

test("transcoded viewer stop replay and jump controls drive the transport state", async () => {
  HTMLMediaElement.prototype.play = vi.fn(async function(this:HTMLMediaElement) {
    (this as unknown as {_paused?:boolean})._paused = false;
    this.dispatchEvent(new Event("play"));
  }) as any;
  HTMLMediaElement.prototype.pause = vi.fn(function(this:HTMLMediaElement) {
    (this as unknown as {_paused?:boolean})._paused = true;
    this.dispatchEvent(new Event("pause"));
  }) as any;
  Object.defineProperty(HTMLMediaElement.prototype, "paused", {
    get(this:HTMLMediaElement) { return (this as unknown as {_paused?:boolean})._paused !== false; },
    set(this:HTMLMediaElement, value:boolean) { (this as unknown as {_paused?:boolean})._paused = value; },
    configurable:true
  });
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:104, name:"clip.avi", relativePath:"clip.avi", type:"media", media:{id:104, folderId:20, relativePath:"clip.avi", name:"clip.avi", kind:"video", mimeType:"video/x-msvideo", size:713616156, metadata:{ffprobe:{format:{duration:"120"}}}, gps:"", takenAt:""}}
  ], chain: []});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=104"]}><App/></MemoryRouter>);
  await screen.findByLabelText("Seek video");
  document.querySelectorAll("video").forEach(video => { (video as unknown as {_paused?:boolean})._paused = false; });

  fireEvent.dblClick(document.querySelector(".video-stack") as HTMLElement, {clientX:200});
  fireEvent.click(document.querySelector('.video-controls button[aria-label="Full screen"]')!);
  fireEvent.click(screen.getByRole("button", {name:"Stop"}));
  expect(screen.getByRole("button", {name:"Play"})).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Play"}));
  expect(await screen.findByRole("button", {name:"Pause"})).toBeInTheDocument();
});

test("map place search sorts geocode results and flies to the pick", async () => {
  const L = (await import("leaflet")).default;
  (L.Browser as Record<string, unknown>).svg = true;
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.geocode.mockResolvedValue([
    {place_id:2, display_name:"Far Street", lat:"55.0", lon:"30.0"},
    {place_id:1, display_name:"Near Street", lat:"50.4", lon:"30.5"}
  ] as Awaited<ReturnType<typeof mockApi.geocode>>);
  render(<MemoryRouter initialEntries={["/map"]}><App/></MemoryRouter>);
  fireEvent.change(await screen.findByLabelText("Place search query"), {target:{value:"Street"}});
  fireEvent.click(screen.getAllByRole("button", {name:"Search"})[0]);
  const listbox = await screen.findByRole("listbox", {name:"Search results"});
  expect(listbox.textContent).toContain("Nearest: Near Street");
  fireEvent.click(within(listbox).getAllByRole("option")[0]);
  await waitFor(() => expect(listbox).not.toBeInTheDocument());
});

test("clicking the empty map drops a pin; clicking the pin opens nothing and its right-click menu copies the point", async () => {
  const L = (await import("leaflet")).default;
  (L.Browser as Record<string, unknown>).svg = true;
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {value:{writeText}, configurable:true});
  // jsdom reports zero-sized rects; give leaflet a real viewport so clicks
  // resolve to finite geographic coordinates.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    left:0, top:0, right:800, bottom:600, width:800, height:600, x:0, y:0,
    toJSON:() => ({})
  } as DOMRect);
  render(<MemoryRouter initialEntries={["/map"]}><App/></MemoryRouter>);
  await screen.findByRole("button", {name:"Select area"});
  const container = document.querySelector(".leaflet-container")!;
  fireEvent.mouseDown(container, {clientX:400, clientY:300});
  fireEvent.mouseUp(container, {clientX:400, clientY:300});
  fireEvent.click(container, {clientX:400, clientY:300});
  await waitFor(() => expect(document.querySelector(".picked-point-marker")).not.toBeNull(), {timeout:3000});
  const pin = () => document.querySelector(".picked-point-marker") as HTMLElement;
  const placed = pin().style.transform;
  fireEvent.click(pin(), {clientX:410, clientY:310});
  expect(document.querySelector(".leaflet-popup")).toBeNull();
  expect(pin().style.transform).toBe(placed);
  fireEvent.contextMenu(pin(), {clientX:400, clientY:300});
  fireEvent.click(await screen.findByRole("menuitem", {name:"Copy coordinates"}));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/^-?[\d.]+,-?[\d.]+$/)));
});

test("right-clicking the map offers Street View at that point and on a marker at the marker's position", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.map.mockResolvedValue([
    {id:100, libraryId:1, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"50.450000,30.520000", takenAt:"2021-01-01T01:01:01Z"}
  ]);
  render(<MemoryRouter initialEntries={["/map?library=1&folder=20"]}><App/></MemoryRouter>);
  await waitFor(() => expect(document.querySelector(".leaflet-marker-icon")).not.toBeNull(), {timeout:3000});
  const container = document.querySelector(".leaflet-container")!;
  expect(screen.queryByRole("menuitem", {name:"Open in Google Maps Street View"})).not.toBeInTheDocument();
  fireEvent.contextMenu(container, {clientX:40, clientY:30});
  const link = await screen.findByRole("menuitem", {name:"Open in Google Maps Street View"});
  expect(link.getAttribute("href")).toMatch(/^https:\/\/www\.google\.com\/maps\/@\?api=1&map_action=pano&viewpoint=-?[\d.]+%2C-?[\d.]+$/);
  expect(link).toHaveAttribute("target", "_blank");
  fireEvent.keyDown(document, {key:"Escape"});
  await waitFor(() => expect(screen.queryByRole("menuitem", {name:"Open in Google Maps Street View"})).not.toBeInTheDocument());
  fireEvent.contextMenu(document.querySelector(".leaflet-marker-icon")!, {clientX:45, clientY:35});
  expect(await screen.findByRole("menuitem", {name:"Open in Google Maps Street View"})).toHaveAttribute("href", "https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=50.450000%2C30.520000");
  expect(screen.getByText(/^If it opens black the first time, reload that tab\./)).toHaveClass("map-point-hint");
  expect(screen.getByRole("link", {name:"Google Maps issue"})).toHaveAttribute("href", "https://issuetracker.google.com/issues/593548110");
  expect(screen.getByRole("menuitem", {name:"Open in OpenStreetMap"})).toHaveAttribute("href", "https://www.openstreetmap.org/?mlat=50.450000&mlon=30.520000#map=18/50.450000/30.520000");
  fireEvent.mouseDown(document.body);
  await waitFor(() => expect(screen.queryByRole("menuitem", {name:"Open in Google Maps Street View"})).not.toBeInTheDocument());
});

test("clicking a map marker only opens its media; its coordinates are copied from the right-click menu", async () => {
  const L = (await import("leaflet")).default;
  (L.Browser as Record<string, unknown>).svg = true;
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {value:{writeText}, configurable:true});
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    left:0, top:0, right:800, bottom:600, width:800, height:600, x:0, y:0,
    toJSON:() => ({})
  } as DOMRect);
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.map.mockResolvedValue([
    {id:100, libraryId:1, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"10,20", takenAt:""},
    {id:101, libraryId:1, folderId:20, relativePath:"b.jpg", name:"b.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"10,20", takenAt:""},
    {id:102, libraryId:1, folderId:20, relativePath:"c.jpg", name:"c.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"50.45,30.52", takenAt:""}
  ]);
  render(<MemoryRouter initialEntries={["/map"]}><App/></MemoryRouter>);
  await screen.findByText("2");

  fireEvent.click(document.querySelector(".cluster-marker")!);
  expect(await screen.findByRole("link", {name:"Open a.jpg in folder"})).toBeInTheDocument();
  expect(document.querySelector(".leaflet-popup")).toBeNull();
  expect(document.querySelector(".picked-point-marker")).toBeNull();
  fireEvent.contextMenu(document.querySelector(".cluster-marker")!, {clientX:40, clientY:30});
  await screen.findByRole("menuitem", {name:"Copy coordinates"});
  expect(Array.from(document.querySelectorAll(".map-point-menu [role=menuitem]")).map(entry => entry.textContent)).toEqual(["Copy coordinates", "Open in OpenStreetMap", "Open in Google Maps Street View"]);
  fireEvent.click(screen.getByRole("menuitem", {name:"Copy coordinates"}));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith("10,20"));
  expect(await screen.findByText("Copied.")).toBeInTheDocument();
  await waitFor(() => expect(document.querySelector(".map-point-menu")).toBeNull(), {timeout:3000});
  fireEvent.contextMenu(document.querySelector(".media-point-marker")!, {clientX:40, clientY:30});
  fireEvent.click(await screen.findByRole("menuitem", {name:"Copy coordinates"}));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith("50.45,30.52"));
});

test("map menu coordinate input drops a point marker at the entered lat/lng", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", {value:() => ({left:0, top:0, width:800, height:600, x:0, y:0, right:800, bottom:600, toJSON:() => ({})}) as DOMRect});
  render(<MemoryRouter initialEntries={["/map?library=1"]}><App/></MemoryRouter>);
  await screen.findByRole("button", {name:"Select area"});
  const input = screen.getByLabelText("Set point by coordinates");
  fireEvent.change(input, {target:{value:"50.45,30.52"}});
  fireEvent.click(screen.getByRole("button", {name:"Set point"}));
  await waitFor(() => expect(document.querySelector(".picked-point-marker")).not.toBeNull(), {timeout:3000});
});

test("map coordinate input accepts Google Maps degree+decimal-minutes format", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  render(<MemoryRouter initialEntries={["/map?library=1"]}><App/></MemoryRouter>);
  await screen.findByRole("button", {name:"Select area"});
  const input = screen.getByLabelText("Set point by coordinates");
  fireEvent.change(input, {target:{value:"N 050° 4.035, E 19° 56.614"}});
  fireEvent.click(screen.getByRole("button", {name:"Set point"}));
  await waitFor(() => expect((input as HTMLInputElement).value).toBe("50.06725,19.943567"));
  fireEvent.change(input, {target:{value:"https://www.google.com/maps/@50.06725,19.9435667,15z"}});
  fireEvent.click(screen.getByRole("button", {name:"Set point"}));
  await waitFor(() => expect((input as HTMLInputElement).value).toBe("50.06725,19.943567"));
});

test("viewer keyboard navigation and info-panel editing persist details", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.seed(state => {
    state.userSettings.dateFormat = "dmy";
    state.entries.set(1, [
      {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2020-08-21T12:34:00Z"}},
      {id:101, name:"two.jpg", relativePath:"two.jpg", type:"media", media:{id:101, folderId:20, relativePath:"two.jpg", name:"two.jpg", kind:"image", mimeType:"image/jpeg", size:20, metadata:{}, gps:"", takenAt:""}}
    ]);
  });
  mockApi.map.mockResolvedValue([
    {id:100, libraryId:1, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2020-08-21T12:34:00Z"},
    {id:101, libraryId:1, folderId:20, relativePath:"two.jpg", name:"two.jpg", kind:"image", mimeType:"image/jpeg", size:20, metadata:{}, gps:"", takenAt:""}
  ]);
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100&w=1&s=2&e=3&n=4"]}><App/></MemoryRouter>);
  expect(await screen.findByRole("img", {name:"one.jpg"})).toBeInTheDocument();
  // Bounds in the URL scope the viewer playlist through the map endpoint.
  await waitFor(() => expect(mockApi.map).toHaveBeenCalledWith(1, undefined,
    expect.objectContaining({west:1, south:2, east:3, north:4})));

  fireEvent.click(screen.getByRole("button", {name:"Show info panel"}));
  expect(await screen.findByLabelText("Date")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Hide info panel"}));

  fireEvent.keyDown(document.body, {key:"ArrowRight"});
  expect(await screen.findByRole("img", {name:"two.jpg"})).toBeInTheDocument();
  fireEvent.keyDown(document.body, {key:"ArrowLeft"});
  expect(await screen.findByRole("img", {name:"one.jpg"})).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", {name:"Show info panel"}));
  const nameInput = await screen.findByLabelText("Name");
  fireEvent.change(nameInput, {target:{value:"  "}});
  fireEvent.click(screen.getByRole("button", {name:"Save"}));
  expect(await screen.findByText("name is required")).toBeInTheDocument();

  fireEvent.change(nameInput, {target:{value:"renamed.jpg"}});
  fireEvent.change(screen.getByPlaceholderText("50.45,30.52"), {target:{value:"50.45,30.52"}});
  fireEvent.click(screen.getByRole("button", {name:"Save"}));
  await waitFor(() => expect(mockApi.updateMediaDetails).toHaveBeenCalledWith(100,
    expect.objectContaining({name:"renamed.jpg", gps:"50.45,30.52"})));
});

test("bulk GPS apply validates selection and supports whole folders", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.seed(state => {
    state.entries.set(1, [
      {id:20, name:"Photos", relativePath:"Photos", type:"folder"},
      {id:100, name:"one.jpg", relativePath:"Photos/one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"Photos/one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}}
    ]);
  });
  render(<MemoryRouter initialEntries={["/library/1"]}><App/></MemoryRouter>);

  // Empty GPS is rejected.
  fireEvent.click(await screen.findByLabelText("Select one.jpg"));
  fireEvent.click(screen.getByRole("button", {name:"Apply"}));
  expect(await screen.findByText("Fill in GPS, time shift or notes")).toBeInTheDocument();
  expect(mockApi.bulkUpdateMedia).not.toHaveBeenCalled();

  // Selecting the folder targets it instead of individual items.
  fireEvent.click(await screen.findByLabelText("Select Photos"));
  fireEvent.change(screen.getByLabelText("GPS"), {target:{value:"10,20"}});
  fireEvent.click(screen.getByRole("button", {name:"Apply"}));
  await waitFor(() => expect(mockApi.bulkUpdateMedia).toHaveBeenCalledWith(expect.objectContaining({gps:"10,20"})));
  const lastCall = mockApi.bulkUpdateMedia.mock.calls.at(-1)![0];
  expect(lastCall.selectedFolders ?? lastCall.selectedIds).toBeTruthy();
});


test("bulk bar has one Apply that sends every filled field, notes included", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.seed(state => {
    state.entries.set(1, [
      {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}},
      {id:101, name:"two.jpg", relativePath:"two.jpg", type:"media", media:{id:101, folderId:20, relativePath:"two.jpg", name:"two.jpg", kind:"image", mimeType:"image/jpeg", size:20, metadata:{}, gps:"", takenAt:""}}
    ]);
  });
  render(<MemoryRouter initialEntries={["/library/1"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("Select one.jpg"));
  fireEvent.click(await screen.findByLabelText("Select two.jpg"));
  expect(screen.getAllByRole("button", {name:"Apply"})).toHaveLength(1);
  fireEvent.change(screen.getByLabelText("GPS"), {target:{value:"50.45,30.52"}});
  fireEvent.change(screen.getByPlaceholderText("m"), {target:{value:"15"}});
  fireEvent.change(screen.getByLabelText("Notes for all selected"), {target:{value:"  zoo  "}});
  fireEvent.click(screen.getByRole("button", {name:"Apply"}));
  await waitFor(() => expect(mockApi.bulkUpdateMedia).toHaveBeenCalledWith({selectedIds:[100, 101], gps:"50.45,30.52", shiftMinutes:15, notes:"zoo"}));
});

test("bulk notes are multi-line: Enter adds lines, the field grows, Ctrl+Enter applies them", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.seed(state => {
    state.entries.set(1, [
      {id:100, name:"one.jpg", relativePath:"one.jpg", type:"media", media:{id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:""}},
    ]);
  });
  render(<MemoryRouter initialEntries={["/library/1"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("Select one.jpg"));
  const field = screen.getByLabelText("Notes for all selected");
  expect(field.tagName).toBe("TEXTAREA");
  expect(field).toHaveAttribute("rows", "1");
  fireEvent.change(field, {target:{value:"Day one\nLake walk\n"}});
  expect(field).toHaveAttribute("rows", "3");
  // Plain Enter is a new line, not Apply.
  fireEvent.keyDown(field, {key:"Enter"});
  expect(mockApi.bulkUpdateMedia).not.toHaveBeenCalled();
  fireEvent.keyDown(field, {key:"Enter", ctrlKey:true});
  await waitFor(() => expect(mockApi.bulkUpdateMedia).toHaveBeenCalledWith({selectedIds:[100], notes:"Day one\nLake walk"}));
});

test("folder card favorite chooser toggles membership and creates views inline", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.seed(state => {
    state.entries.set(1, [{id:20, name:"Photos", relativePath:"Photos", type:"folder"}]);
    state.favoriteViews = [{id:30, name:"Best", count:0}];
  });
  mockApi.folderFavoriteViews.mockResolvedValue([{id:30, name:"Best", contains:false}] as Awaited<ReturnType<typeof mockApi.folderFavoriteViews>>);
  render(<MemoryRouter initialEntries={["/library/1"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("Folder menu Photos"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"Add to favorites…"}));
  const dialog = await screen.findByRole("dialog", {name:"Favorite views for Photos"});

  fireEvent.click(within(dialog).getByRole("checkbox"));
  await waitFor(() => expect(mockApi.favoriteFolder).toHaveBeenCalledWith(30, 20));

  fireEvent.change(within(dialog).getByLabelText("New favorite view"), {target:{value:"Trips"}});
  fireEvent.click(within(dialog).getByRole("button", {name:"Create and add"}));
  await waitFor(() => expect(mockApi.createFavoriteView).toHaveBeenCalledWith("Trips"));
  await waitFor(() => expect(mockApi.favoriteFolder).toHaveBeenCalledWith(expect.any(Number), 20));
});

test("map area selection then item link carries bounds in the viewer URL", async () => {
  const L = (await import("leaflet")).default;
  (L.Browser as Record<string, unknown>).svg = true;
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  const all = [
    {id:100, libraryId:1, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"10,20", takenAt:""}
  ];
  mockApi.map.mockImplementation(async () => all);
  render(<MemoryRouter initialEntries={["/map"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Select area"}));
  const container = document.querySelector(".leaflet-container")!;
  fireEvent.mouseDown(container, {clientX:-200, clientY:-200});
  fireEvent.mouseMove(container, {clientX:200, clientY:200});
  fireEvent.mouseUp(container, {clientX:200, clientY:200});
  const link = await screen.findByRole("link", {name:/a\.jpg/});
  expect(link.getAttribute("href")).toContain("list=");
  expect(link.getAttribute("href")).toContain("item=100");
});

test("viewer opened on a map selection fetches the full row of the shown item", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  const lean = [
    {id:100, libraryId:1, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"10,20", takenAt:""},
    {id:101, libraryId:1, folderId:20, relativePath:"b.jpg", name:"b.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"10,21", takenAt:""}
  ];
  sessionStorage.setItem("100,101", JSON.stringify(lean));
  mockApi.media.mockResolvedValue({...lean[0], metadata:{exif:{Model:"X100"}}});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100&list=100,101"]}><App/></MemoryRouter>);
  await waitFor(() => expect(mockApi.media).toHaveBeenCalledWith(100));
  sessionStorage.removeItem("100,101");
});

test("viewer opened in a new tab on a map selection reads items of other folders by id", async () => {
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  // A Ctrl/⌘-click tab has no sessionStorage cache: the three selected items
  // live in three folders, yet the viewer must still page through all three.
  const rows = [300, 301, 302].map((id, index) => ({id, libraryId:1, folderId:20 + index, relativePath:`p${id}.jpg`, name:`p${id}.jpg`, kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"10,20", takenAt:`2024-01-0${3 - index}T10:00:00Z`}));
  sessionStorage.removeItem("300,301,302");
  mockApi.media.mockImplementation(async (id:number) => JSON.parse(JSON.stringify(rows.find(row => row.id === id)!)));
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=300&list=300,301,302&sort=date"]}><App/></MemoryRouter>);
  const shown = () => screen.getByRole("link", {name:"Download"}).getAttribute("href");
  await waitFor(() => expect(shown()).toBe("/api/v1/media/300/content?download=1"));
  for (const id of [301, 302]) {
    await waitFor(() => expect(screen.getByRole("button", {name:"Next media"})).toBeEnabled());
    fireEvent.click(screen.getByRole("button", {name:"Next media"}));
    await waitFor(() => expect(shown()).toBe(`/api/v1/media/${id}/content?download=1`));
  }
  expect(screen.getByRole("button", {name:"Next media"})).toBeDisabled();
  expect(mockApi.media).toHaveBeenCalledWith(301);
  expect(mockApi.media).toHaveBeenCalledWith(302);
  sessionStorage.removeItem("300,301,302");
});

test("admin settings sections accept edits across network mail thumbnails and logs", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin?section=network"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByLabelText("Enable HTTPS with Let’s Encrypt"));
  fireEvent.change(await screen.findByLabelText("Public DNS name"), {target:{value:"media.example.com"}});
  fireEvent.change(screen.getByLabelText(/Let.s Encrypt email/), {target:{value:"acme@example.com"}});

  fireEvent.click(await screen.findByRole("button", {name:"Mail"}));
  fireEvent.change(await screen.findByLabelText("SMTP host"), {target:{value:"smtp.example.com"}});
  fireEvent.change(screen.getByLabelText("SMTP port"), {target:{value:"465"}});
  fireEvent.change(screen.getByLabelText("SMTP username"), {target:{value:"user"}});
  fireEvent.change(screen.getByLabelText("SMTP password"), {target:{value:"verylongpass1"}});
  fireEvent.change(screen.getByLabelText("From address"), {target:{value:"from@example.com"}});

  fireEvent.click(screen.getByRole("button", {name:"Thumbnails"}));
  fireEvent.change(await screen.findByLabelText("Width"), {target:{value:"512"}});
  fireEvent.change(screen.getByLabelText("Height"), {target:{value:"384"}});
  fireEvent.change(screen.getByLabelText("First thumbnail, seconds"), {target:{value:"3"}});
  fireEvent.change(screen.getByLabelText("Max thumbnails"), {target:{value:"20"}});
  fireEvent.change(screen.getByLabelText("Minimum interval, seconds"), {target:{value:"60"}});

  fireEvent.click(screen.getByRole("button", {name:"Logs"}));
  fireEvent.change(await screen.findByLabelText("Logging level"), {target:{value:"D"}});
  fireEvent.change(await screen.findByLabelText("Rotate after, MB"), {target:{value:"5"}});
  fireEvent.change(await screen.findByLabelText("Keep rotated files"), {target:{value:"7"}});
  fireEvent.change(await screen.findByLabelText("Keep logs, days"), {target:{value:"14"}});

  fireEvent.click(screen.getByRole("button", {name:"Jobs"}));
  fireEvent.change(await screen.findByLabelText("Remove inactive jobs after, minutes"), {target:{value:"30"}});
  fireEvent.change(await screen.findByLabelText("Worker pool size"), {target:{value:"2"}});
  await waitFor(() => expect(mockApi.updateSettings).toHaveBeenCalled());
});

test("scheduled task dialog exposes every field for editing an existing task", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.seed(state => {
    state.tasks = [{id:5, name:"Nightly scan", taskType:"scan", libraryId:1, cron:"0 3 * * *", enabled:true}];
  });
  render(<MemoryRouter initialEntries={["/admin?section=jobs"]}><App/></MemoryRouter>);
  const row = (await screen.findByText("Nightly scan")).closest(".library-row") as HTMLElement;
  fireEvent.click(within(row).getByRole("button", {name:"Edit"}));
  const dialog = await screen.findByRole("dialog", {name:"Edit scheduled task"});
  fireEvent.change(within(dialog).getByLabelText("Name"), {target:{value:"Renamed task"}});
  pickOption(within(dialog).getByRole("combobox", {name:"Task type"}), "Vacuum database");
  fireEvent.change(within(dialog).getByLabelText("Cron expression"), {target:{value:"30 4 * * 1"}});
  fireEvent.click(within(dialog).getByLabelText("Enabled"));
  fireEvent.click(within(dialog).getByRole("button", {name:"Save task"}));
  await waitFor(() => expect(mockApi.updateScheduledTask).toHaveBeenCalledWith(5,
    expect.objectContaining({name:"Renamed task", taskType:"vacuum", cron:"30 4 * * 1", enabled:false})));
});

test("image viewer supports wheel zoom pointer panning and copy date", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {value:{writeText}, configurable:true});
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.media.mockResolvedValue({id:100, folderId:20, relativePath:"one.jpg", name:"one.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"", takenAt:"2020-08-21T12:34:00Z"});
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  const img = await screen.findByRole("img", {name:"one.jpg"}) as HTMLImageElement & {setPointerCapture?:unknown};
  img.setPointerCapture = vi.fn();
  img.releasePointerCapture = vi.fn();

  fireEvent.wheel(img, {deltaY:-120});
  expect(screen.getByLabelText("Reset zoom").textContent).not.toBe("100%");
  fireEvent.wheel(img, {deltaY:120});

  fireEvent.pointerDown(img, {pointerId:1, clientX:10, clientY:10, button:0});
  fireEvent.pointerMove(img, {pointerId:1, clientX:40, clientY:30});
  fireEvent.pointerUp(img, {pointerId:1, clientY:30, clientX:40});

  fireEvent.click(screen.getByRole("button", {name:"Show info panel"}));
  fireEvent.click(await screen.findByLabelText("Copy date"));
  await waitFor(() => expect(writeText).toHaveBeenCalled());
});

test("folder card supports middle-click opening and zip download", async () => {
  const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.seed(state => {
    state.entries.set(1, [{id:20, name:"Photos", relativePath:"Photos", type:"folder"}]);
  });
  render(<MemoryRouter initialEntries={["/library/1"]}><App/></MemoryRouter>);
  await screen.findByText("Photos");

  // ZIP download from the folder menu.
  fireEvent.click(await screen.findByLabelText("Folder menu Photos"));
  fireEvent.click(await screen.findByRole("menuitem", {name:"Download as ZIP"}));
  await waitFor(() => expect(mockApi.downloadArchive).toHaveBeenCalledWith([], [20]));

  // Middle click on the folder title opens it in a new tab via window.open.
  const titleButton = screen.getByText("Photos").closest("button") as HTMLElement;
  fireEvent.mouseDown(titleButton, {button:1});
  fireEvent(titleButton, new MouseEvent("auxclick", {button:1, bubbles:true}));
  await waitFor(() => expect(openSpy).toHaveBeenCalledWith("/library/1/folder/20", "_blank"));
});

test("map cluster popup and picked point interactions work together", async () => {
  const L = (await import("leaflet")).default;
  (L.Browser as Record<string, unknown>).svg = true;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    left:0, top:0, right:800, bottom:600, width:800, height:600, x:0, y:0, toJSON:() => ({})
  } as DOMRect);
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  mockApi.map.mockResolvedValue([
    {id:100, libraryId:1, folderId:20, relativePath:"a.jpg", name:"a.jpg", kind:"image", mimeType:"image/jpeg", size:10, metadata:{}, gps:"50.0001,30.0001", takenAt:""},
    {id:101, libraryId:1, folderId:20, relativePath:"b.jpg", name:"b.jpg", kind:"video", mimeType:"video/mp4", size:20, metadata:{}, gps:"50.0002,30.0002", takenAt:""}
  ]);
  render(<MemoryRouter initialEntries={["/map"]}><App/></MemoryRouter>);
  await screen.findByRole("button", {name:"Select area"});

  // Clicking a cluster marker opens the selection panel listing its media.
  await waitFor(() => expect(document.querySelectorAll(".leaflet-marker-icon").length).toBeGreaterThan(0), {timeout:4000});
  const icons = [...document.querySelectorAll(".leaflet-marker-icon")] as HTMLElement[];
  fireEvent.click(icons[0]);
  expect(await screen.findByText("a.jpg")).toBeInTheDocument();
});

test("user settings modal covers codec listbox thumbnail pickers and password change", async () => {
  const writeText = vi.fn().mockRejectedValue(new Error("no clipboard"));
  Object.defineProperty(navigator, "clipboard", {value:{writeText}, configurable:true});
  mockApi.me.mockResolvedValue({id:1, login:"alice", role:"regular"});
  render(<MemoryRouter initialEntries={["/"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("menuitem", {name:"User settings"}));
  const dialog = await screen.findByRole("dialog", {name:"User settings"});

  settingsTab(dialog, "Playback");
  // Codec dropdown listbox selection.
  fireEvent.click(within(dialog).getByLabelText("Transcode schema"));
  const codecList = await within(dialog).findByRole("listbox", {name:"Transcode schema"});
  const vp9Option = within(codecList).getAllByRole("option").find(option => /VP9/.test(option.textContent ?? ""));
  expect(vp9Option).toBeDefined();
  fireEvent.click(vp9Option!);

  settingsTab(dialog, "Browsing");
  // Default thumbnail picture pickers (images, videos, folders): each is a
  // custom select whose trigger sits next to its visible group label.
  for (const groupLabel of ["Images", "Videos", "Folders"]) {
    const labelSpan = within(dialog).getByText(groupLabel, {selector:".thumb-picker-label"});
    const pickerButton = labelSpan.parentElement!.querySelector("button")!;
    fireEvent.click(pickerButton);
    const list = await within(dialog).findByRole("listbox");
    fireEvent.click(within(list).getAllByRole("option")[1]);
    fireEvent.click(pickerButton); // close
  }

  settingsTab(dialog, "Appearance");
  // Theme and zoom selects.
  pickOption(within(dialog).getByRole("combobox", {name:"Theme"}), "System — match device");
  pickOption(within(dialog).getByRole("combobox", {name:"Zoom"}), "120%");

  settingsTab(dialog, "Account");
  // Change-password sub-dialog: failure then success.
  fireEvent.click(within(dialog).getByRole("button", {name:"Change password…"}));
  const pw = await screen.findByRole("dialog", {name:"Change password"});
  fireEvent.change(within(pw).getByLabelText("Current password"), {target:{value:"bad"}});
  fireEvent.change(within(pw).getByLabelText("New password"), {target:{value:"verylongpass9"}});
  fireEvent.change(within(pw).getByLabelText("Confirm new password"), {target:{value:"verylongpass9"}});
  fireEvent.click(within(pw).getByRole("button", {name:"Update password"}));
  expect((await screen.findByText("wrong password")).closest("#popup-stack .error-popup")).not.toBeNull();
  fireEvent.change(within(pw).getByLabelText("Current password"), {target:{value:"good"}});
  fireEvent.click(within(pw).getByRole("button", {name:"Update password"}));
  await waitFor(() => expect(mockApi.changePassword).toHaveBeenCalledWith("good", "verylongpass9"));
  fireEvent.click(within(pw).getByRole("button", {name:"Close"}));

  fireEvent.click(within(dialog).getByText("Save settings"));
  await waitFor(() => expect(mockApi.updateUserSettings).toHaveBeenCalledWith(expect.objectContaining({theme:"system", zoom:120})));
});

test("logs panel refreshes clears and links the download endpoint", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin?section=logs"]}><App/></MemoryRouter>);
  expect(await screen.findByText(/media API listening/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", {name:"Refresh"}));
  await waitFor(() => expect(mockApi.logs).toHaveBeenCalledTimes(2));
  const clearButton = await screen.findByRole("button", {name:"Clear logs"});
  await waitFor(() => expect(clearButton).toBeEnabled());
  fireEvent.click(clearButton);
  await waitFor(() => expect(mockApi.clearLogs).toHaveBeenCalled());
  expect(screen.getByRole("button", {name:"Download logs"})).toBeEnabled();
});

test("library editor scan-now checkbox drives the post-save notice variants", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  render(<MemoryRouter initialEntries={["/admin?section=libraries"]}><App/></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", {name:"Add"}));
  const dialog = await screen.findByRole("dialog", {name:"Add library"});
  fireEvent.change(within(dialog).getByLabelText("Library name"), {target:{value:"Trips"}});
  fireEvent.change(within(dialog).getAllByLabelText("Root path")[0], {target:{value:"/media/trips"}});
  // scanNow defaults to true, so saving must kick off a background scan.
  expect(within(dialog).getByLabelText("Scan after saving")).toBeChecked();
  fireEvent.click(within(dialog).getByRole("button", {name:"Create library"}));
  await waitFor(() => expect(mockApi.scanLibrary).toHaveBeenCalledWith(expect.any(Number)));
  expect(await screen.findByText(/Scan started in background/)).toBeInTheDocument();

  // The library-level watch toggle round-trips through the library dialog.
  const tripsRow = (await screen.findByText("Trips")).closest(".library-row") as HTMLElement;
  fireEvent.click(within(tripsRow).getByLabelText("Edit library Trips"));
  const editDialog = await screen.findByRole("dialog", {name:"Library actions Trips"});
  expect(within(editDialog).getByLabelText("Watch for changes")).not.toBeChecked();
  fireEvent.click(within(editDialog).getByLabelText("Watch for changes"));
  fireEvent.click(within(editDialog).getByRole("button", {name:"Save changes"}));
  await waitFor(() => expect(mockApi.updateLibrary).toHaveBeenCalledWith(expect.any(Number),
    expect.objectContaining({watch:true})));
});

test("native server gate asks for the address when none is saved", async () => {
  setNativePlatformForTests(true);
  render(<MemoryRouter><App/></MemoryRouter>);
  expect(await screen.findByRole("heading", {name:"Media Library"})).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Server address"), {target:{value:"localhost:18080"}});
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  fireEvent.click(screen.getByRole("button", {name:"Connect"}));
  expect(await screen.findByText(/Cannot reach server/)).toBeInTheDocument();
  setNativePlatformForTests(null);
});

test("native server gate reconnects to the remembered server", async () => {
  localStorage.setItem("ml.server.url", "https://media.example.com");
  const replace = vi.fn();
  const originalLocation = window.location;
  Object.defineProperty(window, "location", {value:{...originalLocation, origin: originalLocation.origin, replace}, configurable:true});
  // Hold the reachability probe open so the connecting screen stays visible.
  vi.stubGlobal("fetch", vi.fn(() => new Promise<void>(() => {})));
  setNativePlatformForTests(true);
  render(<MemoryRouter><App/></MemoryRouter>);
  expect(await screen.findByText(/Connecting to/)).toBeInTheDocument();
  vi.unstubAllGlobals();
  expect(screen.getByText("media.example.com")).toBeInTheDocument();
  // While the probe is pending the user may bail out to the picker.
  fireEvent.click(screen.getByRole("button", {name:"Change server"}));
  expect(await screen.findByLabelText("Server address")).toHaveValue("https://media.example.com");
  void replace;
  setNativePlatformForTests(null);
  Object.defineProperty(window, "location", {value:originalLocation, configurable:true});
});

test("native server gate remembers the list of connected servers", async () => {
  const replace = vi.fn();
  const originalLocation = window.location;
  Object.defineProperty(window, "location", {value:{...originalLocation, origin: originalLocation.origin, replace}, configurable:true});
  const fetchMock = vi.fn().mockResolvedValue({ok:true} as Response);
  vi.stubGlobal("fetch", fetchMock);
  setNativePlatformForTests(true);
  try {
    // First connection records the server in the list as well as the default.
    render(<MemoryRouter><App/></MemoryRouter>);
    fireEvent.change(await screen.findByLabelText("Server address"), {target:{value:"https://media.example.com"}});
    fireEvent.click(screen.getByRole("button", {name:"Connect"}));
    await waitFor(() => expect(replace).toHaveBeenLastCalledWith("https://media.example.com"));
    expect(JSON.parse(localStorage.getItem("ml.server.list") ?? "[]")).toEqual([{url:"https://media.example.com", name:""}]);
    cleanup();

    // A second server joins; the most recent stays first. The gate
    // auto-connects to the remembered default, so the picker is reached via
    // "Change server" on the connecting screen.
    render(<MemoryRouter><App/></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", {name:"Change server"}));
    fireEvent.change(await screen.findByLabelText("Server address"), {target:{value:"https://nas.example.com"}});
    fireEvent.click(screen.getByRole("button", {name:"Connect"}));
    await waitFor(() => expect(replace).toHaveBeenLastCalledWith("https://nas.example.com"));
    expect(JSON.parse(localStorage.getItem("ml.server.list") ?? "[]")).toEqual([{url:"https://nas.example.com", name:""}, {url:"https://media.example.com", name:""}]);
    cleanup();

    // Back at the picker both saved servers are one tap away; ✎ renames and
    // ✕ forgets.
    localStorage.removeItem("ml.server.url");
    render(<MemoryRouter><App/></MemoryRouter>);
    expect(await screen.findByRole("button", {name:"nas.example.com"})).toBeInTheDocument();
    expect(screen.getByRole("button", {name:"media.example.com"})).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name:"Rename media.example.com"}));
    fireEvent.change(await screen.findByLabelText("Server name"), {target:{value:"House NAS"}});
    fireEvent.click(screen.getByRole("button", {name:"Save name for media.example.com"}));
    // The server row's pick button shows the custom name with the host as a hint.
    const pickWith = (text:string) => screen.getByRole("button", {name:(accessible, element) =>
      !!element?.classList.contains("server-pick") && accessible.includes(text)});
    await waitFor(() => expect(pickWith("House NAS")).toBeInTheDocument());
    expect(JSON.parse(localStorage.getItem("ml.server.list") ?? "[]")).toEqual(
      [{url:"https://nas.example.com", name:""}, {url:"https://media.example.com", name:"House NAS"}]);
    // The name survives a new render (and would show on the connecting screen).
    cleanup();
    render(<MemoryRouter><App/></MemoryRouter>);
    await waitFor(() => expect(pickWith("House NAS")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", {name:"Forget nas.example.com"}));
    await waitFor(() => expect(screen.queryByRole("button", {name:"nas.example.com"})).not.toBeInTheDocument());
    expect(JSON.parse(localStorage.getItem("ml.server.list") ?? "[]")).toEqual([{url:"https://media.example.com", name:"House NAS"}]);
    // Tapping a remembered server connects straight away.
    fireEvent.click(pickWith("House NAS"));
    await waitFor(() => expect(replace).toHaveBeenLastCalledWith("https://media.example.com"));
  } finally {
    vi.unstubAllGlobals();
    setNativePlatformForTests(null);
    Object.defineProperty(window, "location", {value:originalLocation, configurable:true});
  }
});

test.each([
  // width, height, rotation, box → element size before its rotate transform
  ["landscape photo on a portrait screen", 4000, 3000, 0, 412, 860, {width:412, height:309}],
  ["portrait photo on a landscape screen", 3000, 4000, 0, 860, 412, {width:309, height:412}],
  ["landscape photo turned 90° on a portrait screen", 4000, 3000, 90, 412, 860, {width:549, height:412}],
  ["portrait photo turned 270° on a landscape screen", 3000, 4000, 270, 860, 412, {width:412, height:549}],
  ["half turn keeps the proportions", 4000, 3000, 180, 412, 860, {width:412, height:309}],
  ["negative quarter turn", 4000, 3000, -90, 412, 860, {width:549, height:412}],
  ["small clip is scaled up to the screen", 640, 480, 0, 1600, 900, {width:1200, height:900}],
])("fitTurned sizes a %s", (_name, width, height, rotation, boxWidth, boxHeight, expected) => {
  const fitted = fitTurned(width, height, rotation, boxWidth, boxHeight);
  expect(fitted).toEqual(expected);
  // The picture as seen (after the turn) never exceeds the box.
  const quarter = Math.abs(rotation) % 180 === 90;
  expect(quarter ? fitted.height : fitted.width).toBeLessThanOrEqual(boxWidth);
  expect(quarter ? fitted.width : fitted.height).toBeLessThanOrEqual(boxHeight);
});

test("ErrorPopup shows in the shared popup stack and closes itself after the timeout or on dismiss", () => {
  vi.useFakeTimers();
  try {
    const onClose = vi.fn();
    const {rerender} = render(<ErrorPopup message="GPS is required" onClose={onClose}/>);
    const popup = screen.getByRole("alert");
    expect(popup).toHaveTextContent("GPS is required");
    expect(popup.closest("#popup-stack")).not.toBeNull();
    act(() => { vi.advanceTimersByTime(POPUP_TIMEOUT_MS - 1); });
    expect(screen.queryByRole("alert")).not.toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(<ErrorPopup message="Select at least one item" onClose={onClose}/>);
    fireEvent.click(screen.getByRole("button", {name:"Dismiss"}));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

test("stopVideoDownload drops the source and resets the element so the stream is aborted", () => {
  {
    const video = document.createElement("video");
    video.setAttribute("src", "/api/v1/media/1/play");
    const pause = vi.spyOn(video, "pause").mockImplementation(() => undefined);
    const load = vi.spyOn(video, "load").mockImplementation(() => undefined);
    stopVideoDownload(video);
    expect(video.hasAttribute("src")).toBe(false);
    expect(pause).toHaveBeenCalled();
    expect(load).toHaveBeenCalled();
  }
});

test("only the latest map view is remembered, so a refresh of that page reopens it where it was", () => {
  sessionStorage.removeItem("media-library-map-view");
  expect(loadMapView("abc")).toBeNull();
  saveMapView("abc", {lat:50.45, lng:30.52, zoom:14});
  expect(loadMapView("abc")).toEqual({lat:50.45, lng:30.52, zoom:14});
  saveMapView("def", {lat:1, lng:2, zoom:3});
  expect(loadMapView("abc")).toBeNull();
  expect(loadMapView("def")).toEqual({lat:1, lng:2, zoom:3});
  sessionStorage.setItem("media-library-map-view", "not json");
  expect(loadMapView("def")).toBeNull();
});

test("going up to a parent's map centres on the subfolder's oldest geotagged item", () => {
  const base = {folderId:21, kind:"image" as const, mimeType:"image/jpeg", size:1, metadata:{}, libraryId:1, name:"x"};
  expect(firstGeotaggedItem([])).toBeNull();
  expect(firstGeotaggedItem([
    {...base, id:1, relativePath:"a.jpg", gps:"", takenAt:"2019-01-01T00:00:00Z"},
    {...base, id:2, relativePath:"c.jpg", gps:"50.1,30.1", takenAt:"2020-05-01T00:00:00Z"},
    {...base, id:3, relativePath:"b.jpg", gps:"50.2,30.2", takenAt:"2020-05-01T00:00:00Z"},
    {...base, id:4, relativePath:"d.jpg", gps:"50.3,30.3", takenAt:"2021-01-01T00:00:00Z"},
  ])).toBe(3);
});

test("ancestor crumbs of a subfolder map hand over the child folder", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[], chain:[
    {id:20, parentId:-1, relativePath:"Photos", name:"Photos"},
    {id:21, parentId:20, relativePath:"Photos/Nested", name:"Nested"}
  ]});
  render(<MemoryRouter initialEntries={["/map?library=1&folder=21"]}><App/></MemoryRouter>);
  const link = await screen.findByRole("link", {name:"Photos"});
  expect(link).toHaveAttribute("href", "/map?library=1&folder=20&from=21");
});

test("map marker icons are reused, so re-rendering a map does not rebuild its markers", () => {
  expect(clusterIcon(7)).toBe(clusterIcon(7));
  expect(clusterIcon(7)).not.toBe(clusterIcon(8));
  expect(mediaPointIcon("start")).toBe(mediaPointIcon("start"));
  expect(mediaPointIcon()).toBe(mediaPointIcon("none"));
  expect(mediaPointIcon("end")).not.toBe(mediaPointIcon("none"));
});

test("only markers near the view are kept: the view is padded by its own size each way", () => {
  const sized = {getSize: () => ({x:800, y:600}), getBounds: () => L.latLngBounds([10, 20], [12, 24])} as unknown as L.Map;
  expect(paddedMapBox(sized)).toEqual({south:8, north:14, west:16, east:28});
  const unsized = {getSize: () => ({x:0, y:0}), getBounds: () => L.latLngBounds([10, 20], [12, 24])} as unknown as L.Map;
  expect(paddedMapBox(unsized)).toBeNull();
});

test("hovering a video's time bar labels the preview with the time pointed at, not the nearest frame's", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  mockApi.folderEntries.mockResolvedValue({entries:[
    {id:100, name:"clip.mp4", relativePath:"clip.mp4", type:"media", media:{id:100, folderId:20, relativePath:"clip.mp4", name:"clip.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{ffprobe:{format:{duration:"20"}, streams:[{codec_type:"video", codec_name:"h264"}]}}, gps:"", takenAt:""}}
  ], chain: []});
  mockApi.videoThumbnails.mockResolvedValue([{index:0, timeSeconds:2, url:"/api/v1/media/100/thumbnail?index=0"}]);
  render(<MemoryRouter initialEntries={["/library/1/view/20?item=100"]}><App/></MemoryRouter>);
  const bar = (await screen.findByLabelText("Seek video")).closest(".timeline") as HTMLElement;
  await waitFor(() => expect(mockApi.videoThumbnails).toHaveBeenCalledWith(100));
  bar.getBoundingClientRect = () => ({left:0, width:200, top:0, height:10, right:200, bottom:10, x:0, y:0, toJSON:() => ({})}) as DOMRect;
  await waitFor(() => {
    fireEvent.mouseMove(bar, {clientX:150});
    expect(document.querySelector(".timeline-preview small")?.textContent).toBe("0:15");
  });
  expect(document.querySelector(".timeline-preview img")).toHaveAttribute("src", expect.stringContaining("100"));
});

test("a video's total time comes from the full record when the folder list had no metadata", async () => {
  mockApi.me.mockResolvedValue({id:0, login:"admin", role:"admin"});
  const light = {id:100, folderId:20, relativePath:"clip.mp4", name:"clip.mp4", kind:"video", mimeType:"video/mp4", size:20, metadata:{}, gps:"", takenAt:""};
  mockApi.folderEntries.mockResolvedValue({entries:[{id:100, name:"clip.mp4", relativePath:"clip.mp4", type:"media", media:light}], chain: []});
  mockApi.media.mockResolvedValue({...light, metadata:{ffprobe:{format:{duration:"21.423422"}, streams:[{codec_type:"video", codec_name:"h264"}]}}});
  // A selection opened from the map: its cached rows are lean map rows.
  sessionStorage.setItem("100", JSON.stringify([light]));
  try {
    render(<MemoryRouter initialEntries={["/library/1/view/20?item=100&list=100"]}><App/></MemoryRouter>);
    await screen.findByLabelText("Seek video");
    await waitFor(() => expect(mockApi.media).toHaveBeenCalledWith(100));
    await waitFor(() => expect(document.querySelector(".video-time-total")?.textContent).toBe("0:21"));
  } finally {
    sessionStorage.removeItem("100");
  }
});
