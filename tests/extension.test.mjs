// Offline, no npm dependencies or browser profile. Run with node --test tests/extension.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import { DEFAULT_OPTIONS, deepMerge, selectStreams, diagnostic, t } from "../extension/common.js";

const extension = "chrome-extension://yt-grabber/";
const popup = { url: extension + "popup.html" };
const watch = "https://www.youtube.com/watch?v=";
const tabA = { id: 1, title: "Video A", url: watch + "video_A" };
const tabB = { id: 2, title: "Video B", url: watch + "video_B" };
const playlist = "https://www.youtube.com/playlist?list=PL12345";
const media = "C:\\Videos\\clip.mp4";
const content = tab => ({ tab, url: tab.url, frameId: 0 });
let sequence = 0;

function event() {
  const listeners = new Set();
  return {
    addListener: fn => listeners.add(fn),
    removeListener: fn => listeners.delete(fn),
    fire: (...args) => Promise.all([...listeners].map(fn => fn(...args)))
  };
}

function globals(ctx, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    ctx.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }
}

async function worker(ctx, { jobs = [], history = [], settings = {}, tabs = [tabA, tabB] } = {}) {
  ctx.mock.timers.enable({ apis: ["setTimeout"] });
  const local = { history, settings: { language: "en", ...settings } };
  const session = { jobs };
  const changed = event();
  function area(data, name) {
    return {
      async get(keys) {
        return structuredClone(Object.fromEntries([keys].flat().map(k => [k, data[k]])));
      },
      async set(patch) {
        const snapshot = structuredClone(patch);
        await this.beforeWrite?.(snapshot);
        const changes = {};
        for (const [k, value] of Object.entries(snapshot)) {
          changes[k] = { oldValue: data[k], newValue: value };
          data[k] = value;
        }
        await changed.fire(changes, name);
      },
      async setAccessLevel({ accessLevel }) { this.accessLevel = accessLevel; }
    };
  }
  const messages = [], notifications = [], requests = [], alarms = [];
  const port = {
    onMessage: event(), onDisconnect: event(),
    async postMessage(payload) {
      requests.push(structuredClone(payload));
      const response = await this.reply?.(payload);
      const fallback = {
        download: { type: "started", jobId: "job" + requests.length },
        open_file: { type: "ok" }, reveal: { type: "ok" },
        ping: { type: "pong", hostVersion: "1.1.3", ffmpeg: true, ytdlpVersion: payload.fast ? "" : "2026" },
        info: { type: "info", data: { title: "Clip", formats: [] } }
      };
      await this.onMessage.fire({ id: payload.id, ...(response || fallback[payload.cmd]) });
    }
  };
  const chrome = {
    storage: { local: area(local, "local"), session: area(session, "session"), onChanged: changed },
    runtime: {
      id: "yt-grabber", getURL: path => extension + path, getManifest: () => ({ version: "1.1.3" }),
      connectNative: () => port, onMessage: event(), onStartup: event(), onInstalled: event(),
      sendMessage: msg => msg.event ? chrome.runtime.onMessage.fire(structuredClone(msg), popup) : send(msg)
    },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    notifications: { onClicked: event(), create: (...args) => notifications.push(args.at(-1)) },
    alarms: { onAlarm: event(), create: name => alarms.push(name) },
    commands: { onCommand: event() },
    contextMenus: { onClicked: event(), removeAll: cb => cb(), create() {} },
    tabs: {
      query: async query => structuredClone(query.active ? tabs.slice(0, 1) : tabs),
      sendMessage: async (id, msg) => messages.push({ id, msg: structuredClone(msg) })
    }
  };
  const send = (msg, sender = popup) => new Promise(resolve => {
    chrome.runtime.onMessage.fire(structuredClone(msg), sender, r => resolve(structuredClone(r)));
  });
  async function call(msg, sender) {
    const r = await send(msg, sender);
    assert.equal(r.ok, true, r.error);
    return r.data;
  }
  const state = () => call({ action: "state" });
  async function tick(ms = 0) {
    await flush();
    ctx.mock.timers.tick(ms);
    await flush();
  }
  globals(ctx, { chrome, fetch: () => assert.fail("Unexpected network request") });
  await import("../extension/background.js?worker=" + ++sequence);
  return { chrome, local, session, port, requests, messages, notifications, alarms, call, send, state, tick };
}

test("recovery prefers local results, retries session-only results and ignores deleted entries", async ctx => {
  const done = { key: "a", status: "done", files: [media], date: 42, existing: true, existingFiles: [media] };
  const w = await worker(ctx, {
    history: [done],
    jobs: [
      { jobId: "a", status: "running" }, { jobId: "b", status: "queued" },
      { jobId: "c", status: "done", files: [media], finishedAt: 33 },
      { jobId: "removed", status: "done", archived: true }
    ]
  });
  await w.state();
  await w.tick();
  assert.deepEqual(w.local.history.find(h => h.key === "a"), done);
  assert.deepEqual(w.session.jobs.find(j => j.jobId === "a").files, [media]);
  assert.equal(w.local.history.find(h => h.key === "b").status, "error");
  assert.deepEqual(w.local.history.find(h => h.key === "c").files, [media]);
  assert.equal(w.local.history.length, 3);
  assert.equal(w.session.jobs.length, 3);
});

test("slow history and session writes cannot hide done or restore stale progress", async ctx => {
  const w = await worker(ctx);
  const session = Promise.withResolvers(), history = Promise.withResolvers();
  let writes = 0;
  w.chrome.storage.session.beforeWrite = async () => { if (++writes === 1) await session.promise; };
  w.chrome.storage.local.beforeWrite = () => history.promise;
  const { jobId } = await w.call({ action: "download", url: tabA.url });
  await w.tick();
  await w.port.onMessage.fire({ type: "done", jobId, files: [media], existing: true, existingFiles: [media] });
  await w.tick();
  const pending = await w.state();
  assert.equal(pending.jobs[0].status, "done");
  assert.equal(pending.history.length, 0);
  assert.equal(writes, 1);
  history.resolve();
  await w.tick();
  session.resolve();
  await w.tick();
  assert.equal(writes, 2);
  assert.equal(w.session.jobs[0].archived, true);
  assert.equal(w.local.history[0].existing, true);
  assert.deepEqual(w.local.history[0].existingFiles, [media]);
  assert.equal(w.notifications[0].title, t("alreadyExists"));
});

test("failed history writes retain the result, retry, and never resurrect removed jobs", async ctx => {
  const w = await worker(ctx);
  let offline = true;
  w.chrome.storage.local.beforeWrite = () => { if (offline) throw Error("quota"); };
  for (const tab of [tabA, tabB]) {
    const { jobId } = await w.call({ action: "download", url: tab.url });
    await w.port.onMessage.fire({ type: "done", jobId, files: [media] });
  }
  await w.tick();
  assert.equal(w.session.jobs.length, 2);
  assert.ok(w.session.jobs.every(j => !j.archived && j.historyError && j.files[0] === media));
  assert.ok(w.alarms.includes("ytg-history-retry"));
  assert.equal((await w.send({ action: "clearHistory" })).ok, false);
  assert.equal((await w.state()).jobs.length, 2);
  offline = false;
  await w.call({ action: "removeHistory", key: "job1" });
  await w.tick(2000);
  await w.tick();
  assert.deepEqual(w.local.history.map(h => h.key), ["job2"]);
  assert.equal(w.session.jobs[0].archived, true);
  assert.ok(!w.session.jobs[0].historyError);
});

test("a failed session write retries without replacing confirmed history", async ctx => {
  const w = await worker(ctx);
  let attempts = 0;
  w.chrome.storage.session.beforeWrite = () => { if (!attempts++) throw Error("offline"); };
  const { jobId } = await w.call({ action: "download", url: tabA.url });
  await w.port.onMessage.fire({ type: "done", jobId, files: [media] });
  await w.tick();
  assert.equal(w.local.history[0].status, "done");
  assert.equal(w.session.jobs.length, 0);
  await w.tick(2000);
  assert.equal(w.session.jobs[0].status, "done");
  assert.equal(w.local.history.length, 1);
});

test("cancellation preserves completed items and playback is restricted to known media", async ctx => {
  const w = await worker(ctx);
  const { jobId } = await w.call({ action: "download", url: playlist });
  const files = [media, "C:\\Videos\\clip.txt"];
  await w.port.onMessage.fire({ type: "cancelled", jobId, files });
  await w.tick();
  assert.deepEqual(w.local.history[0].files, files);
  assert.equal(w.local.history[0].status, "cancelled");
  const open = path => w.send({ action: "host", payload: { cmd: "open_file", path } });
  assert.equal((await open(media)).ok, true);
  assert.equal((await open(files[1])).ok, false);
  assert.equal((await open("C:\\Videos\\unknown.mp4")).ok, false);
  assert.equal(w.requests.length, 2);
});

test("link menu does not fall back to the page, explicit video overrides MP3, hotkey keeps it", async ctx => {
  const w = await worker(ctx, { settings: { options: { mode: "audio", formatId: "140" } } });
  const click = (menuItemId, linkUrl) => w.chrome.contextMenus.onClicked.fire({ menuItemId, linkUrl, pageUrl: tabA.url }, tabA);
  await click("ytg-link-video", "https://www.youtube.com/@channel");
  assert.equal(w.requests.length, 0);
  assert.equal(w.notifications[0].message, t("noLink"));
  await click("ytg-link-video", tabB.url);
  await click("ytg-page-video", tabB.url);
  await w.chrome.commands.onCommand.fire("quick-download");
  assert.deepEqual(w.requests.map(r => [r.url, r.options.mode, r.options.formatId]), [
    [tabB.url, "video", ""], [tabA.url, "video", ""], [tabA.url, "audio", "140"]
  ]);
});

test("YouTube tabs get only their current video and display preferences, including after navigation", async ctx => {
  const tabs = structuredClone([tabA, tabB]);
  const w = await worker(ctx, { tabs, settings: { options: { outputDir: "C:\\Private", cookiesFromBrowser: "firefox" } } });
  assert.equal(w.chrome.storage.local.accessLevel, "TRUSTED_CONTEXTS");
  for (const tab of tabs) {
    const response = await w.call({ action: "quick", kind: "video", url: tab.url }, content(tab));
    assert.deepEqual(Object.keys(response).sort(), ["existing", "percent", "stage", "status", "videoId"]);
  }
  await w.tick();
  assert.equal(w.messages.length, 2);
  for (const { id, msg } of w.messages) {
    assert.deepEqual(msg.jobs.map(j => j.videoId), [id === 1 ? "video_A" : "video_B"]);
    assert.doesNotMatch(JSON.stringify(msg), /Private|firefox|jobId/);
  }
  const mine = () => w.call({ action: "jobsForTab", videoId: "video_B" }, content(tabs[0]));
  const page = await mine();
  assert.deepEqual(Object.keys(page).sort(), ["jobs", "language", "pageButton"]);
  assert.equal(page.jobs[0].videoId, "video_A");
  assert.equal((await w.send({ action: "quick", url: tabB.url }, content(tabA))).ok, false);
  assert.equal((await w.send({ action: "host", payload: { cmd: "get_config" } }, content(tabA))).ok, false);
  tabs[0].url = tabB.url;
  assert.equal((await mine()).jobs[0].videoId, "video_B");
  await w.call({ action: "saveSettings", patch: { language: "ru", pageButton: false } });
  await w.tick();
  assert.deepEqual(w.messages.at(-1).msg, { event: "pageSettings", language: "ru", pageButton: false });
  assert.deepEqual((await mine()).jobs, []);
  assert.equal((await w.send({ action: "quick", url: tabB.url }, content(tabB))).ok, false);
});

test("logs, errors, history, notifications and quick failures omit private diagnostics", async ctx => {
  const w = await worker(ctx);
  const secret = "failed https://example.com/media?token=SECRET#frag at C:\\Users\\PRIVATE NAME\\clip.webm";
  assert.equal(diagnostic(secret), "failed https://example.com/media at […]");
  assert.doesNotMatch(diagnostic("Cookie: SID=SECRET\nAuthorization: Bearer SECRET"), /SECRET/);
  const { jobId } = await w.call({ action: "download", url: tabA.url });
  await w.port.onMessage.fire({ type: "log", jobId, line: secret });
  await w.port.onMessage.fire({ type: "error", jobId, message: secret });
  await w.tick();
  const logs = await w.call({ action: "logs", jobId });
  assert.doesNotMatch(JSON.stringify([logs, w.notifications, w.local.history, w.session]), /SECRET|PRIVATE/);
  w.port.reply = () => ({ type: "error", message: secret });
  const error = await w.send({ action: "quick", url: tabA.url }, content(tabA));
  assert.deepEqual(error, { ok: false, error: t("cQuickFailed") });
});

test("defaults survive nested changes and MP4 selects AVC before height within the cap", () => {
  const options = deepMerge(DEFAULT_OPTIONS, {});
  options.section.start = "1:23";
  options.subtitles.enabled = true;
  options.subtitles.langs.pop();
  assert.deepEqual(DEFAULT_OPTIONS.section, { start: "", end: "" });
  assert.equal(DEFAULT_OPTIONS.subtitles.enabled, false);
  assert.deepEqual(DEFAULT_OPTIONS.subtitles.langs, ["ru", "en"]);
  const aac = { vcodec: "none", acodec: "mp4a.40.2" };
  const opus = { vcodec: "none", acodec: "opus" };
  const avc = { height: 1080, vcodec: "avc1.4d", acodec: "none", fps: 30 };
  const av1 = { height: 2160, vcodec: "av01.08", acodec: "none" };
  const low = { height: 720, vcodec: "vp9", acodec: "none" };
  const formats = [aac, opus, avc, { ...avc, fps: 60 }, av1, low];
  assert.deepEqual(selectStreams(formats, { ...options, fps60: false }), [avc, aac]);
  assert.deepEqual(selectStreams(formats, { ...options, quality: 720 }), [low, aac]);
  assert.deepEqual(selectStreams(formats, { ...options, preferCompat: false }), [av1, opus]);
  const combined = { ...avc, acodec: aac.acodec };
  assert.deepEqual(selectStreams([av1, aac, combined], options), [combined]);
});

test("WebM validates both streams, including explicit video + bestaudio, and permits silent video", () => {
  const options = { ...DEFAULT_OPTIONS, container: "webm" };
  const avc = { format_id: "1", height: 1080, vcodec: "h264", acodec: "none" };
  const vp9 = { ...avc, format_id: "2", vcodec: "vp09.00" };
  const opus = { acodec: "opus", vcodec: "none" };
  const aac = { acodec: "aac", vcodec: "none" };
  assert.deepEqual(selectStreams([avc, aac], options), []);
  assert.deepEqual(selectStreams([vp9, aac], options), []);
  assert.deepEqual(selectStreams([vp9, aac], { ...options, mode: "video_only" }), [vp9]);
  const formats = [vp9, avc, opus, aac];
  assert.deepEqual(selectStreams(formats, { ...options, formatId: "1+bestaudio" }), []);
  assert.deepEqual(selectStreams(formats, { ...options, formatId: "2+bestaudio" }), [vp9, opus]);
  for (const vcodec of ["vp8", "vp08", "vp9", "vp09", "av01", "av1"]) {
    const combined = { ...vp9, vcodec, acodec: "vorbis" };
    assert.deepEqual(selectStreams([combined], options), [combined]);
  }
});

// Minimal form controls. The real popup/options modules bind their own handlers
// to IDs from their HTML and send messages through the real worker listener.
class Control extends EventTarget {
  constructor() {
    super();
    this.value = "";
    this.options = [];
    this.dataset = {};
    this.style = {};
    this.classList = { toggle() {}, remove() {} };
  }
  replaceChildren(...children) { this.options = children; }
  querySelector() { return this.summary ||= new Control(); }
  change(value) {
    if (typeof value === "boolean") this.checked = value;
    else this.value = value;
    this.dispatchEvent(new Event("change"));
  }
}

async function loadPage(ctx, w, page = "popup") {
  const html = await readFile(new URL("../extension/" + page + ".html", import.meta.url), "utf8");
  const controls = Object.fromEntries([...html.matchAll(/id="(\w+)"/g)].map(([, id]) => [id, new Control()]));
  const document = {
    querySelector: selector => controls[selector.slice(1)], querySelectorAll: () => [],
    createElement: () => new Control()
  };
  globals(ctx, { document, Option: class { constructor(text, value) { Object.assign(this, { text, value }); } } });
  await import("../extension/" + page + ".js?ui=" + ++sequence);
  await w.tick();
  return controls;
}

test("popup uses fast ping, retries metadata with the selected browser and ignores stale responses", async ctx => {
  const w = await worker(ctx, { settings: { options: { subtitles: { enabled: true, langs: ["en"] } } } });
  const slow = Promise.withResolvers();
  w.port.reply = req => {
    if (req.cmd === "ping") return { type: "pong", ffmpeg: true, ytdlpVersion: "", configWarning: "Recovered config" };
    if (req.cmd !== "info") return;
    if (!req.cookiesFromBrowser) return { type: "error", message: "private" };
    if (req.cookiesFromBrowser === "chrome") return slow.promise;
    return { type: "info", data: { title: "Unlocked", subtitlesCodes: ["en"], formats: [] } };
  };
  const ui = await loadPage(ctx, w);
  assert.deepEqual(w.requests.filter(r => r.cmd === "ping").map(r => r.fast), [true]);
  assert.match(ui.hostBanner.innerHTML, /Recovered config/);
  assert.equal(ui.downloadBtn.disabled, true);
  assert.equal(ui.subStatus.textContent, t("subUnknown"));
  ui.optCookies.change("chrome");
  await w.tick();
  ui.optCookies.change("firefox");
  await w.tick();
  slow.resolve({ type: "error", message: "outdated" });
  await w.tick();
  assert.equal(ui.vTitle.textContent, "Unlocked");
  assert.equal(ui.downloadBtn.disabled, false);
  assert.deepEqual(w.requests.filter(r => r.cmd === "info").map(r => r.cookiesFromBrowser), ["", "chrome", "firefox"]);
  await ui.downloadBtn.onclick();
  assert.equal(w.requests.at(-1).options.cookiesFromBrowser, "firefox");
  ui.resetAdvanced.onclick();
  await w.tick();
  assert.equal(w.requests.at(-1).cookiesFromBrowser, "");
});

test("popup reset is repeatable and empty subtitle language lists block even playlists", async ctx => {
  const w = await worker(ctx, { settings: { options: { outputDir: "D:\\Saved" } }, tabs: [{ ...tabA, url: playlist }] });
  const ui = await loadPage(ctx, w);
  ui.resetAdvanced.onclick();
  ui.optStart.change("1:23");
  ui.optSubs.change(true);
  ui.optSubLangs.onchange({ target: { value: "  , " } });
  await w.tick();
  assert.equal(ui.subStatus.textContent, t("subPick"));
  assert.equal(ui.downloadBtn.disabled, true);
  await ui.downloadBtn.onclick();
  assert.ok(!w.requests.some(r => r.cmd === "download"));
  ui.resetAdvanced.onclick();
  await w.tick();
  assert.equal(ui.optStart.value, "");
  assert.equal(ui.optSubs.checked, false);
  assert.equal(ui.optSubLangs.value, "ru,en");
  assert.equal(w.local.settings.options.outputDir, "D:\\Saved");
  assert.equal(ui.downloadBtn.disabled, false);
});

test("popup shows a saved file during history failure and offers a safe partial playlist resume", async ctx => {
  const w = await worker(ctx);
  const ui = await loadPage(ctx, w);
  w.chrome.storage.local.beforeWrite = patch => { if (patch.history) throw Error("offline"); };
  const a = await w.call({ action: "download", url: tabA.url });
  await w.port.onMessage.fire({ type: "done", jobId: a.jobId, files: ["D:\\old.txt"], existing: true, existingFiles: ["D:\\old.txt"] });
  await w.tick();
  assert.ok(ui.jobsList.innerHTML.includes(t("alreadyExists")));
  assert.ok(ui.jobsList.innerHTML.includes(t("historyFailedSaved")));
  assert.match(ui.jobsList.innerHTML, /data-act="reveal"/);
  assert.doesNotMatch(ui.jobsList.innerHTML, /data-act="open"/);
  const { jobId } = await w.call({ action: "download", url: playlist, options: { playlistItems: "1-3,8", noOverwrites: false } });
  await w.port.onMessage.fire({ type: "cancelled", jobId, files: [media, "C:\\Videos\\two.mp4"] });
  await w.tick();
  assert.ok(ui.jobsList.innerHTML.includes(t("savedCount", 2)));
  assert.match(ui.jobsList.innerHTML, /data-act="resume"/);
  const button = { dataset: { act: "resume" }, closest: () => ({ dataset: { job: jobId } }) };
  await ui.jobsList.onclick({ target: { closest: () => button } });
  const resumed = w.requests.at(-1);
  assert.equal(resumed.url, playlist);
  assert.equal(resumed.options.noOverwrites, true);
  assert.equal(resumed.options.playlistItems, "1-3,8");
  assert.equal(resumed.options.outputDir, "C:\\Videos\\");
});

test("popup estimates the preferred MP4, flags incompatible WebM and labels the actual result", async ctx => {
  const w = await worker(ctx);
  const formats = [
    { format_id: "1", acodec: "none", vcodec: "avc1", height: 1080, filesize: 2048 },
    { format_id: "2", acodec: "none", vcodec: "av01", height: 2160, filesize: 8192 },
    { format_id: "3", acodec: "mp4a", vcodec: "none", filesize: 1024 }
  ];
  w.port.reply = req => req.cmd === "info" ? { type: "info", data: { title: "Test", formats } } : undefined;
  const ui = await loadPage(ctx, w);
  assert.match(ui.dlSub.textContent, /≈3 KB/);
  ui.containerChips.onclick({ target: { closest: () => ({ dataset: { v: "webm" } }) } });
  assert.equal(ui.formatStatus.textContent, t("webmUnavailable"));
  assert.equal(ui.downloadBtn.disabled, true);
  const { jobId } = await w.call({ action: "download", url: tabA.url });
  await w.port.onMessage.fire({ type: "done", jobId, files: ["D:\\2160p demo [1080p 0123456789ab].mp4"] });
  await w.tick();
  assert.match(ui.jobsList.innerHTML, /→ 1080p · MP4/);
});

test("mixed playlists count pre-existing files separately in Russian", async ctx => {
  const w = await worker(ctx, { settings: { language: "ru" } });
  const ui = await loadPage(ctx, w);
  const { jobId } = await w.call({ action: "download", url: playlist });
  await w.port.onMessage.fire({ jobId, type: "done", files: [media, "D:\\second.webm"], existing: false, existingFiles: [media] });
  await w.tick();
  assert.match(ui.jobsList.innerHTML, /Готовых файлов — 2 · Уже было — 1/);
  assert.match(ui.jobsList.innerHTML, /Скачано/);
  assert.deepEqual(w.local.history[0].existingFiles, [media]);
});

test("options distinguish yt-dlp diagnostics from helper readiness and validate the Downloads reset", async ctx => {
  const w = await worker(ctx);
  let warning = "Recovered config";
  w.port.reply = req => {
    if (req.cmd === "get_config") return { type: "config", config: { defaultDir: "C:\\Downloads" }, configWarning: warning };
    if (req.cmd === "set_config") { warning = ""; return { type: "config", config: req.config }; }
    if (req.cmd === "ping" && req.refresh) return { type: "error", message: "Broken yt-dlp" };
  };
  const ui = await loadPage(ctx, w, "options");
  assert.equal(ui.configWarning.textContent, warning);
  assert.equal(ui.stYtdlp.textContent, "2026");
  await ui.recheck.onclick();
  assert.equal(w.requests.at(-1).refresh, true);
  assert.equal(ui.stHost.className, "ok");
  assert.equal(ui.stFfmpeg.className, "ok");
  assert.equal(ui.stYtdlp.textContent, "Broken yt-dlp");
  ui.cfgDir.value = "relative\\path";
  await ui.saveCfg.onclick();
  assert.equal(w.requests.filter(r => r.cmd === "set_config").length, 0);
  ui.cfgDir.value = " ";
  await ui.saveCfg.onclick();
  assert.equal(w.requests.find(r => r.cmd === "set_config").config.defaultDir, "");
  assert.equal(ui.cfgDir.value, "C:\\Downloads");
  assert.equal(ui.configWarning.hidden, true);
});

test("in-page button has no storage access, refreshes on SPA navigation and distinguishes Video from the preset", async ctx => {
  class Element {
    children = [];
    style = {};
    classList = { toggle() {}, remove() {}, contains() { return false; } };
    addEventListener(type, fn) { this[type] = fn; }
    setAttribute() {}
    append(...items) { this.children.push(...items); }
    prepend(item) { item.parentElement = this; this.children.unshift(item); }
    remove() { this.parentElement = null; }
    getBoundingClientRect() { return { left: 0, top: 0, right: 40, bottom: 40 }; }
    querySelector(selector) {
      if (this.className === selector.slice(1)) return this;
      return this.children.map(item => item.querySelector(selector)).find(Boolean);
    }
  }
  const window = new EventTarget(), body = new Element(), actions = new Element();
  const document = Object.assign(new EventTarget(), {
    body, createElement: () => new Element(), createElementNS: () => new Element(),
    querySelectorAll: () => [], querySelector: selector => selector.includes("#actions-inner") ? actions : null
  });
  const location = new URL(tabA.url);
  const sent = [], onMessage = event();
  const chrome = { runtime: {
    id: "yt-grabber", onMessage,
    sendMessage(msg, reply) {
      sent.push(msg);
      const videoId = location.searchParams.get("v");
      const done = { status: "done", existing: true, videoId };
      reply({ ok: true, data: msg.action === "quick" ? done : {
        language: "en", pageButton: true, jobs: videoId === "video_A" ? [done] : []
      } });
    }
  } };
  globals(ctx, { chrome, document, window, location, innerWidth: 800, innerHeight: 600,
    MutationObserver: class { observe() {} disconnect() {} } });
  await import("../extension/content.js?content=" + ++sequence);
  await flush();
  const label = actions.querySelector(".ytg-label");
  assert.equal(label.textContent, t("cExists"));
  location.href = tabB.url;
  window.dispatchEvent(new Event("yt-navigate-finish"));
  await flush();
  assert.equal(sent.filter(m => m.action === "jobsForTab").length, 2);
  assert.equal(label.textContent, t("download"));
  const click = { isTrusted: true, stopPropagation() {} };
  actions.querySelector(".ytg-main").click(click);
  await flush();
  actions.querySelector(".ytg-more").click(click);
  body.querySelector(".ytg-item").click(click);
  await flush();
  assert.deepEqual(sent.filter(m => m.action === "quick").map(m => m.kind), [null, "video"]);
  window.__ytGrabberDispose();
});
