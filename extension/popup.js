import {
  DEFAULT_OPTIONS, QUALITIES, SUB_LANGS, SPONSOR_CATS, getSettings, parseYouTube,
  fmtDuration, fmtBytes, fmtDate, describeOptions, deepMerge, sendBg, t, I18N,
  diagnostic, isMediaPath, selectStreams
} from "./common.js";

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

let settings, opts;          // opts = current working options (persisted as settings.options)
let target = null;           // parseYouTube result
let info = null;             // host info.data
let hostInfo = null;         // pong
let activeTab = null;
let history = [];
let starting = false;
let infoFailed = false;
let infoRequest = 0, infoCookies = "", targetTitle = "";
let sessionJobs = [];

// ------------------------------------------------------------ messaging
async function bg(msg) {
  const r = await sendBg(msg);
  if (!r) throw new Error(t("noReply"));
  if (!r.ok) throw new Error(r.error);
  return r.data;
}
const host = payload => bg({ action: "host", payload });
const saveSettings = patch => bg({ action: "saveSettings", patch });

function toast(text, ms = 2400) {
  const t = $("#toast");
  t.textContent = text; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), ms);
}

// ------------------------------------------------------------ init
init();

async function init() {
  settings = await getSettings();
  opts = deepMerge(DEFAULT_OPTIONS, settings.options);
  I18N.apply(document);
  buildStaticControls();
  bindControls();
  renderControls();

  const state = await bg({ action: "state" }).catch(() => ({ jobs: [], history: [] }));
  history = state.history || [];
  renderJobs(state.jobs || []);

  [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const yt = activeTab?.url && parseYouTube(activeTab.url);
  if (yt) setTarget(yt, activeTab.title);
  else {
    $("#noVideo").hidden = false;
  }
  checkHost();
  renderUpdate();
}

async function checkHost() {
  try {
    hostInfo = await host({ cmd: "ping", fast: true });
    $("#hostDot").className = "dot ok";
    $("#hostDot").title = t("hostTooltip", hostInfo.hostVersion) +
      (hostInfo.ytdlpVersion ? " · yt-dlp " + hostInfo.ytdlpVersion : "") + t(hostInfo.ffmpeg ? "ffmpegOk" : "ffmpegMissing");
    const warnings = [];
    if (hostInfo.configWarning) warnings.push(escapeHtml(diagnostic(hostInfo.configWarning)));
    if (!hostInfo.ffmpeg) warnings.push(t("bannerFfmpeg"));
    if (hostInfo.ytdlpError) warnings.push(escapeHtml(diagnostic(hostInfo.ytdlpError)));
    if (warnings.length) showBanner(warnings.join("<br>"));
    fillFolders();
    updateDownloadBtn();
  } catch (e) {
    $("#hostDot").className = "dot err";
    $("#hostDot").title = e.message;
    showBanner(t("bannerHost", escapeHtml(e.message)));
    updateDownloadBtn();
  }
}

function showBanner(html) { const b = $("#hostBanner"); b.innerHTML = html; b.hidden = false; }

// ------------------------------------------------------------ target video
async function setTarget(yt, pageTitle) {
  const request = ++infoRequest;
  infoCookies = opts.cookiesFromBrowser;
  targetTitle = pageTitle;
  target = yt; info = null; infoFailed = false;
  $("#noVideo").hidden = true;
  $("#videoCard").hidden = false;
  const title = pageTitle?.replace(/ - YouTube$/, "").replace(/^\(\d+\)\s*/, "");
  $("#vTitle").textContent = (yt.kind === "playlist" ? t("playlist") : title) || t("loading");
  $("#vTitle").classList.toggle("skeleton", !title);
  $("#vChannel").textContent = "";
  $("#vStatus").textContent = t("fetchingFormats");
  $("#vThumb").src = yt.id ? `https://i.ytimg.com/vi/${yt.id}/mqdefault.jpg` : "icons/icon128.png";
  $("#vDur").textContent = "";
  $("#playlistRow").hidden = !yt.playlistId;
  $("#plCount").textContent = "";
  renderControls();
  updateDownloadBtn();

  try {
    const r = await host({ cmd: "info", url: yt.url, playlist: yt.kind === "playlist", cookiesFromBrowser: infoCookies });
    if (request !== infoRequest) return;
    info = r.data;
    $("#vTitle").classList.remove("skeleton");
    $("#vTitle").textContent = info.playlist && yt.kind === "playlist" ? info.playlist.title : info.title;
    $("#vChannel").textContent = info.channel || info.uploader || "";
    $("#vDur").textContent = info.is_live ? "LIVE" : fmtDuration(info.duration);
    $("#vStatus").textContent = info.heights?.length ? t("upTo", info.heights[0]) + (info.chapters ? t("chapters", info.chapters) : "") : "";
    if (info.thumbnail && !yt.id) $("#vThumb").src = info.thumbnail;
    if (info.playlist) $("#plCount").textContent = `(${info.playlist.count})`;
    renderControls();
  } catch (e) {
    if (request !== infoRequest) return;
    $("#vTitle").classList.remove("skeleton");
    infoFailed = true;
    if (!title) $("#vTitle").textContent = yt.url;
    $("#vStatus").textContent = t("formatsFailed", e.message);
  }
  updateDownloadBtn();
}

// ------------------------------------------------------------ controls
function buildStaticControls() {
  $("#qualityChips").innerHTML = QUALITIES.map(q => `<button data-v="${q.v}">${q.v === "best" ? t(q.label) : q.label}</button>`).join("");
  $("#sponsorList").innerHTML = SPONSOR_CATS.map(([v, l]) =>
    `<label class="check"><input type="checkbox" value="${v}"> ${escapeHtml(t(l))}</label>`).join("");
}

const bindings = [
  // [selector, path, kind]
  ["#optCompat", "preferCompat", "check"], ["#optFps60", "fps60", "check"],
  ["#optFormatId", "formatId", "value"], ["#optAudioQuality", "audioQuality", "value"],
  ["#optSubAuto", "subtitles.auto", "check"], ["#optSubEmbed", "subtitles.embed", "check"],
  ["#optSubFormat", "subtitles.format", "value"],
  ["#optStart", "section.start", "value"], ["#optEnd", "section.end", "value"],
  ["#optEmbedThumb", "embedThumbnail", "check"], ["#optEmbedMeta", "embedMetadata", "check"],
  ["#optEmbedChapters", "embedChapters", "check"], ["#optSplitChapters", "splitChapters", "check"],
  ["#optWriteThumb", "writeThumbnail", "check"], ["#optWriteDesc", "writeDescription", "check"],
  ["#optWriteInfo", "writeInfoJson", "check"], ["#optTemplate", "filenameTemplate", "value"],
  ["#optRestrict", "restrictFilenames", "check"], ["#optNoOverwrite", "noOverwrites", "check"],
  ["#optItems", "playlistItems", "value"], ["#optRate", "rateLimit", "value"],
  ["#optFragments", "concurrentFragments", "number"], ["#optCookies", "cookiesFromBrowser", "value"],
  ["#optExtra", "extraArgs", "value"], ["#optSubs", "subtitles.enabled", "check"],
  ["#optPlaylist", "playlist", "check"]
];
const getPath = (o, p) => p.split(".").reduce((a, k) => a?.[k], o);
const setPath = (o, p, v) => { const ks = p.split("."); const last = ks.pop(); ks.reduce((a, k) => (a[k] ??= {}), o)[last] = v; };

function bindControls() {
  $$(".tab").forEach(b => b.onclick = () => switchTab(b.dataset.tab));
  $("#openOptions").onclick = () => chrome.runtime.openOptionsPage();

  $("#urlForm").onsubmit = e => {
    e.preventDefault();
    const yt = parseYouTube($("#urlInput").value.trim());
    if (!yt) return toast(t("notYouTube"));
    setTarget(yt, "");
  };

  $$("#modeSeg button").forEach(b => b.onclick = () => {
    opts.mode = b.dataset.mode === "audio" ? "audio" : ($("#optVideoOnly").checked ? "video_only" : "video");
    opts.formatId = "";
    commit();
  });
  $("#optVideoOnly").onchange = e => { if (opts.mode !== "audio") opts.mode = e.target.checked ? "video_only" : "video"; commit(); };
  $("#qualityChips").onclick = e => {
    const b = e.target.closest("button"); if (!b || b.disabled) return;
    opts.quality = b.dataset.v === "best" ? "best" : Number(b.dataset.v); opts.formatId = ""; commit();
  };
  $("#containerChips").onclick = e => { const b = e.target.closest("button"); if (b) { opts.container = b.dataset.v; commit(); } };
  $("#audioChips").onclick = e => { const b = e.target.closest("button"); if (b) { opts.audioFormat = b.dataset.v; commit(); } };
  $("#subLangChips").onclick = e => {
    const b = e.target.closest("button"); if (!b) return;
    const set = new Set(opts.subtitles.langs);
    set.has(b.dataset.v) ? set.delete(b.dataset.v) : set.add(b.dataset.v);
    opts.subtitles.langs = [...set];
    if (opts.subtitles.langs.length) opts.subtitles.enabled = true;
    commit();
  };
  $("#optSubLangs").onchange = e => {
    opts.subtitles.langs = e.target.value.split(/[,\s]+/).filter(Boolean); commit();
  };
  $("#sponsorList").onchange = () => {
    opts.sponsorblock = $$("#sponsorList input:checked").map(i => i.value); commit();
  };

  for (const [sel, path, kind] of bindings) {
    const el = $(sel);
    el.addEventListener("change", () => {
      setPath(opts, path, kind === "check" ? el.checked : kind === "number" ? Number(el.value) : el.value.trim());
      commit();
    });
  }

  $("#folderSelect").onchange = e => { opts.outputDir = e.target.value; commit(); };
  $("#pickFolder").onclick = pickFolder;
  $("#useCurrentTime").onclick = useCurrentTime;
  $("#resetAdvanced").onclick = () => {
    const dir = opts.outputDir;
    opts = structuredClone(DEFAULT_OPTIONS);
    opts.outputDir = dir;
    commit(); toast(t("settingsReset"));
  };
  $("#downloadBtn").onclick = download;

  $("#historySearch").oninput = () => renderJobs(sessionJobs);

  chrome.runtime.onMessage.addListener(msg => {
    if (msg.event === "jobs") renderJobs(msg.jobs);
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.history) { history = changes.history.newValue || []; renderJobs(sessionJobs); }
    if (area === "local" && (changes.update || changes.updateState)) renderUpdate();
    // The helper was blocked while an update installed; recheck once the install gate clears.
    const st = changes.updateState?.newValue?.status;
    if (area === "local" && changes.updateState && !hostInfo && !["downloading", "installing", "reloading"].includes(st)) {
      $("#hostBanner").hidden = true;
      checkHost();
      if (target && !info) setTarget(target, "");   // formats request was blocked by the update gate
    }
  });
}

function commit() {
  if (target && infoCookies !== opts.cookiesFromBrowser) setTarget(target, targetTitle);
  else renderControls();
  saveSettings({ options: opts }).catch(e => toast(e.message));
}

function renderControls() {
  const audio = opts.mode === "audio";
  $$("#modeSeg button").forEach(b => b.classList.toggle("active", (b.dataset.mode === "audio") === audio));
  $("#videoOpts").hidden = audio;
  $("#audioOpts").hidden = !audio;
  $("#audioQualityRow").hidden = !audio;
  $("#optVideoOnly").checked = opts.mode === "video_only";

  const heights = info?.heights || [];
  const maxH = heights[0] || 0;
  $$("#qualityChips button").forEach(b => {
    const v = b.dataset.v;
    b.classList.toggle("active", String(opts.quality) === v && !opts.formatId);
    b.disabled = !!info && v !== "best" && maxH > 0 && Number(v) > maxH && String(opts.quality) !== v;
  });
  $$("#containerChips button").forEach(b => b.classList.toggle("active", b.dataset.v === opts.container));
  $$("#audioChips button").forEach(b => b.classList.toggle("active", b.dataset.v === opts.audioFormat));

  // subtitle languages: show available ones if known, otherwise defaults
  // The visible set and its order depend only on the video (and on the UI language), never on
  // the current selection, so toggling a chip doesn't move it. Selected languages that don't fit
  // into the first slots are appended at the end in the same stable order.
  const avail = availableLanguages();
  const selected = opts.subtitles.langs;
  const preferred = I18N.lang === "ru" ? ["ru", "en"] : ["en", "ru"];
  const known = [...new Set([...preferred, ...SUB_LANGS.map(([c]) => c)])];
  let base = avail
    ? [...new Set([...known.filter(c => avail.has(c)), ...(info.subtitles || []).map(s => s.lang)])]
    : preferred;
  base = base.slice(0, 6);
  // Extras stay rendered (in the order they first appeared) until the video changes, so
  // deselecting one doesn't shift its neighbours.
  const extrasKey = (target?.url || "") + "|" + base.join(",");
  if (renderControls.extrasKey !== extrasKey) { renderControls.extrasKey = extrasKey; renderControls.extras = []; }
  const extras = renderControls.extras;
  for (const c of [...known, ...selected]) if (selected.includes(c) && !base.includes(c) && !extras.includes(c)) extras.push(c);
  const langs = [...base, ...extras].filter(code => !avail || avail.has(code));
  $("#subLangChips").replaceChildren(...langs.map(l => {
    const manual = avail && info?.subtitles?.some(s => s.lang === l);
    const chip = document.createElement("button");
    chip.dataset.v = l;
    chip.classList.toggle("active", opts.subtitles.langs.includes(l));
    chip.title = avail ? t(manual ? "subManual" : "subAuto") : "";
    chip.textContent = l + (!manual && avail?.has(l) ? "*" : "");
    return chip;
  }));
  $("#subLangChips").style.visibility = opts.subtitles.enabled ? "visible" : "hidden";

  for (const [sel, path, kind] of bindings) {
    const el = $(sel), v = getPath(opts, path);
    if (kind === "check") el.checked = !!v; else if (document.activeElement !== el) el.value = v ?? "";
  }
  $("#optPlaylist").disabled = target?.kind === "playlist";
  $("#optPlaylist").checked = target?.kind === "playlist" || opts.playlist;
  if (document.activeElement !== $("#optSubLangs")) $("#optSubLangs").value = opts.subtitles.langs.join(",");
  $$("#sponsorList input").forEach(i => (i.checked = opts.sponsorblock.includes(i.value)));

  // explicit formats from info
  const sel = $("#optFormatId");
  if (sel.formats !== info?.formats) {
    sel.formats = info?.formats;
    const fmts = (info?.formats || []).filter(f => f.vcodec !== "none" || f.acodec !== "none");
    sel.replaceChildren(new Option(t("formatAuto"), ""), ...fmts.map(f => {
      const kind = f.vcodec === "none" ? "🎵" : f.acodec === "none" ? "🎞" : "🎬";
      const res = f.height ? `${f.height}p${f.fps > 30 ? f.fps : ""}` : (f.abr ? Math.round(f.abr) + "k" : "");
      const codec = (f.vcodec !== "none" ? f.vcodec : f.acodec || "").split(".")[0];
      const size = fmtBytes(f.filesize);
      return new Option(`${kind} ${f.format_id} · ${res} · ${f.ext} · ${codec}${size ? " · " + size : ""}${f.dynamic_range && f.dynamic_range !== "SDR" ? " · " + f.dynamic_range : ""}`,
        f.format_id + (f.acodec === "none" ? "+bestaudio" : ""));
    }));
  }
  if (info && opts.formatId && ![...sel.options].some(o => o.value === opts.formatId)) opts.formatId = "";
  sel.value = opts.formatId || "";

  $("#advanced").querySelector("summary").textContent = t("advanced") + (advancedCount() ? ` (${advancedCount()})` : "");
  updateDownloadBtn();
}

function advancedCount() {
  const d = DEFAULT_OPTIONS; let n = 0;
  if (opts.formatId) n++;
  if (opts.sponsorblock.length) n++;
  if (opts.section.start || opts.section.end) n++;
  if (opts.rateLimit || opts.cookiesFromBrowser || opts.extraArgs) n++;
  if (opts.splitChapters || opts.writeDescription || opts.writeInfoJson || opts.writeThumbnail) n++;
  if (opts.filenameTemplate !== d.filenameTemplate || opts.restrictFilenames) n++;
  return n;
}

function estimateSize(streams) {
  if (!info?.formats || info.is_live || opts.section.start || opts.section.end) return null;
  if (!opts.formatId && opts.mode === "audio" && opts.audioFormat !== "best") {
    const bitrate = /^(\d+)K$/i.exec(opts.audioQuality);
    return bitrate && info.duration ? Number(bitrate[1]) * 125 * info.duration : null;
  }
  const sizes = streams.map(f => f.filesize || info.duration * (f.tbr || (f.vcodec === "none" ? f.abr : f.vbr)) * 125);
  return sizes.length && sizes.every(Boolean) ? sizes.reduce((a, b) => a + b) : null;
}

function availableLanguages() {
  if (!info || target?.kind === "playlist" || (opts.playlist && target?.playlistId)) return null;
  const codes = key => info[key + "Codes"] || (info[key] || []).map(track => track.lang);
  return new Set([...codes("subtitles"), ...(opts.subtitles.auto ? codes("autoCaptions") : [])]);
}

function subtitleProblem(playlist) {
  if (!opts.subtitles.enabled) return "";
  if (!opts.subtitles.langs.length) return t("subPick");
  if (playlist) return "";
  const available = availableLanguages();
  if (!available) return t(infoFailed ? "subUnknown" : "subChecking");
  const missing = opts.subtitles.langs.filter(code => code === "all" ? !available.size :
    /^[\w-]+$/.test(code) && !code.startsWith("-") && !available.has(code));
  return missing.length ? t("subMissing", missing.join(", ")) : "";
}

function formatProblem(playlist, streams) {
  if (!playlist && opts.container === "webm" && (opts.mode !== "audio" || opts.formatId)
      && info?.formats?.length && !streams.length) return t("webmUnavailable");
  return "";
}

function updateDownloadBtn() {
  const btn = $("#downloadBtn");
  const playlist = target?.kind === "playlist" || !!(opts.playlist && target?.playlistId);
  const problem = target ? subtitleProblem(playlist) : "";
  const streams = selectStreams(info?.formats || [], opts);
  const incompatible = formatProblem(playlist, streams);
  $("#formatStatus").hidden = !incompatible;
  $("#formatStatus").textContent = incompatible;
  $("#subStatus").hidden = !problem;
  $("#subStatus").textContent = problem;
  btn.disabled = !target || !hostInfo || starting || !!problem || !!incompatible || (!!opts.formatId && !info && !playlist);
  $("#dlMain").textContent = t(playlist ? "downloadPlaylistBtn" : "download");
  const size = estimateSize(streams);
  $("#dlSub").textContent = describeOptions({ ...opts, playlist, subtitles: problem ? { enabled: false } : opts.subtitles })
    + (!playlist && size ? " · ≈" + fmtBytes(size) : "");
}

function switchTab(name) {
  $$(".tab").forEach(t => t.classList.toggle("active", t.dataset.tab === name));
  $("#tab-grab").hidden = name !== "grab";
  $("#tab-jobs").hidden = name !== "jobs";
}

// ------------------------------------------------------------ folders
function fillFolders() {
  const def = hostInfo?.defaultDir || "";
  const dirs = [...new Set([opts.outputDir, def, ...(settings.recentDirs || [])].filter(Boolean))];
  $("#folderSelect").innerHTML = dirs.map(d =>
    `<option value="${escapeHtml(d === def ? "" : d)}" title="${escapeHtml(d)}">${escapeHtml(shortPath(d))}${d === def ? " " + escapeHtml(t("defaultMark")) : ""}</option>`).join("");
  $("#folderSelect").value = opts.outputDir && opts.outputDir !== def ? opts.outputDir : "";
}
function shortPath(p) { return p.length > 46 ? p.slice(0, 3) + "…" + p.slice(-40) : p; }

async function pickFolder() {
  toast(t("openingFolder"));
  try {
    const r = await host({ cmd: "pick_folder", initial: opts.outputDir || hostInfo?.defaultDir || "" });
    if (r.path) {
      opts.outputDir = r.path;
      settings.recentDirs = [r.path, ...(settings.recentDirs || []).filter(d => d !== r.path)].slice(0, 5);
      await saveSettings({ options: opts, recentDirs: settings.recentDirs });
      fillFolders(); updateDownloadBtn();
    }
  } catch (e) { toast(e.message); }
}

async function useCurrentTime() {
  if (!activeTab || !target?.id || parseYouTube(activeTab.url)?.id !== target.id)
    return toast(t("needTab"));
  const r = await chrome.tabs.sendMessage(activeTab.id, { action: "currentTime" }).catch(() => null);
  if (r?.time != null) { opts.section.start = fmtDuration(r.time); commit(); }
  else toast(t("noTime"));
}

// ------------------------------------------------------------ download
async function download() {
  if (!target || starting) return;
  const usePlaylist = target.kind === "playlist" || !!(opts.playlist && target.playlistId);
  const url = usePlaylist ? (target.playlistUrl || target.url) : target.url;
  if (!hostInfo || subtitleProblem(usePlaylist) || formatProblem(usePlaylist, selectStreams(info?.formats || [], opts))
      || (opts.formatId && !info && !usePlaylist)) return;
  const options = structuredClone({ ...opts, playlist: usePlaylist });
  starting = true;
  updateDownloadBtn();
  try {
    await saveSettings({ options: opts });
    await bg({
      action: "download", url, options,
      meta: {
        title: usePlaylist ? info?.playlist?.title : info?.title,
        thumbnail: info?.thumbnail && !target.id ? info.thumbnail : undefined
      }
    });
    toast(t("added"));
    switchTab("jobs");
  } catch (e) { toast(e.message, 4000); }
  finally { starting = false; updateDownloadBtn(); }
}

// ------------------------------------------------------------ jobs
const ICONS = {
  x: '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M6.4 5 12 10.6 17.6 5 19 6.4 13.4 12l5.6 5.6-1.4 1.4-5.6-5.6L6.4 19 5 17.6 10.6 12 5 6.4z"/></svg>',
  folder: '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M3 6.5A2.5 2.5 0 0 1 5.5 4h4l2 2h7A2.5 2.5 0 0 1 21 8.5v9a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"/></svg>',
  play: '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M8 5v14l11-7z"/></svg>',
  retry: '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M12 5V2L7 6l5 4V7a5 5 0 1 1-5 5H5a7 7 0 1 0 7-7z"/></svg>',
  log: '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M4 5h16v2H4zm0 6h16v2H4zm0 6h10v2H4z"/></svg>',
  link: '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M14 3h7v7h-2V6.4l-9.3 9.3-1.4-1.4L17.6 5H14zM5 5h6v2H5v12h12v-6h2v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z"/></svg>'
};
const STAGES = { queued: "stQueued", downloading: "stDownloading", merging: "stMerging", postprocessing: "stPostprocessing" };

function fileActions(path, index) {
  const play = isMediaPath(path) ? `<button data-act="open" data-file="${index}" title="${t("actOpen")}">${ICONS.play}</button>` : "";
  return play + `<button data-act="reveal" data-file="${index}" title="${t("actReveal")}">${ICONS.folder}</button>`;
}

function resultName(path) {
  return escapeHtml(path.split(/[\\/]/).at(-1));
}

// Only report a height from the host's structured variant suffix. An arbitrary
// title may mention a different resolution. Bitrate and codecs aren't probed here.
function resultFormat(path) {
  if (!isMediaPath(path)) return "";
  const name = path.split(/[\\/]/).at(-1);
  const height = /\[(?:[^\[\]]* )?(\d+p) (?:[^\[\]]* )?[a-f\d]{12}\]\.[^.]+$/i.exec(name)?.[1];
  return [height, name.split(".").at(-1).toUpperCase()].filter(Boolean).join(" · ");
}

function renderFiles(j) {
  const files = j.files || [];
  if (!files.length) return "";
  if (files.length === 1 && !j.options?.playlist) {
    const name = resultName(files[0]);
    return `<div class="result-name" title="${name}">${name}</div>`;
  }
  const existing = j.existingFiles?.length;
  const count = t("savedCount", files.length) + (existing && !j.existing ? " · " + t("existingCount", existing) : "");
  return `<details class="results"><summary>${count}</summary></details>`;
}

function expandFiles(el, job) {
  if (!el.open || el.childElementCount > 1) return;
  const existing = new Set(job.existingFiles);
  el.insertAdjacentHTML("beforeend", job.files.map((path, i) =>
    `<div class="result"><span>${resultName(path)}${existing.has(path) ? " · " + t("alreadyExists") : ""}</span>
      <div class="iact">${fileActions(path, i)}</div></div>`).join(""));
}

function renderJobs(live) {
  sessionJobs = live;
  const records = new Map(history.map(h => [h.key, { ...h, jobId: h.key, status: h.status || "done", finishedAt: h.date }]));
  for (const j of live) {
    if (!records.has(j.jobId)) records.set(j.jobId, j);
  }
  const active = [...records.values()].filter(j => ["running", "queued"].includes(j.status)).length;
  $("#jobsCount").hidden = !active; $("#jobsCount").textContent = active;
  const q = $("#historySearch").value.trim().toLowerCase();
  const jobs = [...records.values()].filter(j => !q || (j.title || "").toLowerCase().includes(q))
    .sort((a, b) => (b.finishedAt || b.startedAt) - (a.finishedAt || a.startedAt));
  const expanded = new Map($$("#jobsList details[open]").map(el => [el.closest("[data-job]").dataset.job, el]));
  $("#jobsEmpty").hidden = jobs.length > 0;
  $("#jobsEmpty").textContent = t(q ? "nothingFound" : "historyEmpty");
  $("#jobsList").innerHTML = jobs.map(j => {
    const running = ["running", "queued"].includes(j.status);
    const indet = running && (j.stage !== "downloading" || j.percent == null);
    const resume = j.options?.playlist && j.files?.length && ["cancelled", "error"].includes(j.status);
    const error = escapeHtml(diagnostic(j.error));
    const output = j.files?.length === 1 && resultFormat(j.files[0]);
    let meta;
    if (j.status === "done") meta = `<span class="status-ok">${t(j.existing ? "alreadyExists" : "downloaded")}</span>`;
    else if (j.status === "cancelled") meta = `<span>${t("cancelled")}</span>`;
    else if (j.status === "error") meta = `<span class="status-err">${t(j.files?.length ? "savedWithError" : "error")}</span>`;
    else meta = `<span>${t(STAGES[j.stage] || "stDownloading")}${j.item ? " " + escapeHtml(j.item) : ""}</span>` +
      (j.stage === "downloading" && j.percent != null ? `<span>${j.percent.toFixed(1)}%</span>` : "") +
      (j.speed ? `<span>${escapeHtml(j.speed)}</span>` : "") + (j.eta ? `<span>${escapeHtml(t("left", j.eta))}</span>` : "");
    return `<div class="item ${j.status === "error" ? "error" : ""}" data-job="${escapeHtml(j.jobId)}">
      <img class="ithumb" src="${escapeHtml(j.thumbnail || "icons/icon128.png")}" alt="">
      <div class="ibody">
        <div class="ititle" title="${escapeHtml(j.title)}">${escapeHtml(j.title)}</div>
        <div class="imeta">${meta}${j.finishedAt ? `<span>${fmtDate(j.finishedAt)}</span>` : ""}<span>${escapeHtml(j.options ? describeOptions(j.options) : j.label || "")}</span>
          ${output ? `<span>→ ${escapeHtml(output)}</span>` : ""}</div>
        ${running ? `<div class="bar ${indet ? "indet" : ""}"><i style="width:${j.percent || 0}%"></i></div>` : ""}
        ${renderFiles(j)}
        ${j.status === "error" ? `<div class="ierr" title="${error}">${error}</div>` : ""}
        ${j.historyError ? `<div class="status-err" role="status">${t(j.files?.length ? "historyFailedSaved" : "historyFailed")}</div>` : ""}
        ${resume ? `<button class="link-btn" data-act="resume" title="${t("resumeHint")}">${t("resume")}</button>` : ""}
      </div>
      <div class="iact">
        ${j.files?.length ? fileActions(j.files[0], 0) : ""}
        ${!running ? `<button data-act="retry" title="${t("actRetry")}">${ICONS.retry}</button>` : ""}
        ${!running ? `<button data-act="page" title="${t("actPage")}">${ICONS.link}</button>` : ""}
        ${live.some(item => item.jobId === j.jobId) ? `<button data-act="log" title="${t("actLog")}">${ICONS.log}</button>` : ""}
        <button data-act="${running ? "cancel" : "dismiss"}" title="${t(running ? "actCancel" : "actDismiss")}">${ICONS.x}</button>
      </div></div>`;
  }).join("");
  // Avoid rebuilding large playlists on every progress event from other jobs.
  for (const el of $$("#jobsList details")) {
    const id = el.closest("[data-job]").dataset.job;
    if (expanded.has(id)) el.replaceWith(expanded.get(id));
    else el.ontoggle = () => expandFiles(el, records.get(id));
  }
  $("#jobsList").onclick = async e => {
    const b = e.target.closest("button[data-act]"); if (!b) return;
    const id = b.closest("[data-job]").dataset.job;
    const j = jobs.find(x => x.jobId === id);
    const path = j.files?.[Number(b.dataset.file)];
    try {
      switch (b.dataset.act) {
        case "cancel": await bg({ action: "cancel", jobId: id }); break;
        case "dismiss": await bg({ action: "removeHistory", key: id }); break;
        case "page": await chrome.tabs.create({ url: j.url }); break;
        case "open": if (isMediaPath(path)) await host({ cmd: "open_file", path }); break;
        case "reveal": await host({ cmd: "reveal", path }); break;
        case "resume":
        case "retry": {
          // Reuse the exact selection (including sparse ranges). Skipping by file
          // count could silently miss unavailable or reordered playlist entries.
          let options = j.options;
          if (b.dataset.act === "resume") {
            const folder = j.files[0].match(/^(.+[\\/])[^\\/]+$/)?.[1];
            options = { ...j.options, outputDir: folder || j.options.outputDir, noOverwrites: true };
          }
          await bg({ action: "download", url: j.url, options, meta: { title: j.title, thumbnail: j.thumbnail } });
          break;
        }
        case "log": {
          const { lines } = await bg({ action: "logs", jobId: id });
          const w = window.open("", "_blank", "width=720,height=480");
          if (w) { w.document.title = t("logTitle", j.title); w.document.body.innerHTML = `<pre style="white-space:pre-wrap;font:12px Consolas,monospace">${escapeHtml(lines.join("\n") || t("empty"))}</pre>`; }
          break;
        }
      }
    } catch (err) { toast(err.message, 4000); }
  };
}

// ------------------------------------------------------------ self-update banner
async function renderUpdate() {
  const { update, updateState } = await chrome.storage.local.get(["update", "updateState"]);
  const b = $("#updateBanner");
  const installing = ["downloading", "installing", "reloading"].includes(updateState?.status) && Date.now() - updateState.at < 30 * 60000;
  if (installing) {
    b.textContent = t("updating", updateState.version);
  } else if (update?.available) {
    b.replaceChildren();
    const text = document.createElement("span");
    text.textContent = t("updateAvailable", update.latest) + " ";
    b.append(text);
    if (updateState?.status === "error") {
      const err = document.createElement("div");
      err.className = "status-err";
      err.textContent = t("updateError", diagnostic(updateState.error));
      b.append(err);
    }
    const actions = document.createElement("div");
    actions.className = "banner-actions";
    const go = Object.assign(document.createElement("button"), { className: "btn primary small", textContent: t("updateNow") });
    go.onclick = async () => {
      go.disabled = true;
      try { await bg({ action: "installUpdate" }); } catch (e) { toast(e.message, 4000); go.disabled = false; }
    };
    const more = Object.assign(document.createElement("button"), { className: "link-btn", textContent: t("updateDetails") });
    more.onclick = () => chrome.tabs.create({ url: update.page });
    actions.append(go, more);
    b.append(actions);
  } else { b.hidden = true; return; }
  b.hidden = false;
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
