import { getSettings, DEFAULT_SETTINGS, QUALITIES, sendBg, t, I18N, fmtDate, diagnostic } from "./common.js";

const $ = s => document.querySelector(s);
async function bg(message) {
  const r = await sendBg(message);
  if (!r?.ok) throw new Error(r?.error || t("noReply"));
  return r.data;
}
const host = payload => bg({ action: "host", payload });
const saveSettings = (patch, replace = false) => bg({ action: "saveSettings", patch, replace });

function validSettings(value, defaults) {
  if (Array.isArray(defaults)) return Array.isArray(value) && value.every(item => typeof item === "string");
  if (typeof defaults !== "object") return typeof value === typeof defaults;
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.entries(value).every(([key, entry]) => Object.hasOwn(defaults, key) &&
      (key === "quality" ? QUALITIES.some(q => q.v === entry) : validSettings(entry, defaults[key])));
}

const s = await getSettings();
I18N.apply(document);
document.title = t("optionsTitle");
$("#extId").textContent = chrome.runtime.id;
$("#extVersion").textContent = "v" + chrome.runtime.getManifest().version;

function showWarning(warning) {
  $("#configWarning").hidden = !warning;
  $("#configWarning").textContent = diagnostic(warning);
}

async function check(refresh = false) {
  $("#recheck").disabled = true;
  $("#stHost").textContent = t("checking"); $("#stHost").className = "";
  $("#stYtdlp").textContent = t("checking"); $("#stYtdlp").className = "";
  $("#stFfmpeg").textContent = "—"; $("#stFfmpeg").className = "";
  let connected = false;
  try {
    const { config, configWarning } = await host({ cmd: "get_config" });
    connected = true;
    $("#installHelp").hidden = true;
    $("#stHost").textContent = t("reachable"); $("#stHost").className = "ok";
    showWarning(configWarning);
    $("#cfgDir").value = config.defaultDir || "";
    $("#cfgYtdlp").value = config.ytdlpPath || "";
    $("#cfgFfmpeg").value = config.ffmpegPath || "";
    $("#cfgConcurrent").value = String(config.maxConcurrent || 2);
    const p = await host({ cmd: "ping", fast: true });
    showWarning(p.configWarning || configWarning);
    $("#stHost").textContent = t("working", p.hostVersion); $("#stHost").className = "ok";
    $("#stFfmpeg").textContent = p.ffmpeg ? t("found") : t("ffmpegNotFound");
    $("#stFfmpeg").className = p.ffmpeg ? "ok" : "bad";
    const full = await host({ cmd: "ping", refresh });
    $("#stYtdlp").textContent = full.ytdlpVersion || diagnostic(full.ytdlpError) || t("versionUnknown");
    $("#stYtdlp").className = full.ytdlpVersion ? "ok" : "bad";
  } catch (e) {
    if (connected) {
      $("#stYtdlp").textContent = e.message; $("#stYtdlp").className = "bad";
    } else {
      $("#stHost").textContent = e.message; $("#stHost").className = "bad";
      $("#stYtdlp").textContent = "—";
      $("#installHelp").hidden = e.message !== t("errNotInstalled");
    }
  } finally { $("#recheck").disabled = false; }
}

$("#recheck").onclick = () => check(true);
$("#updateYtdlp").onclick = async () => {
  const out = $("#updateOut"); out.hidden = false; out.textContent = t("updatingYtdlp");
  const button = $("#updateYtdlp");
  button.disabled = true;
  try { const r = await host({ cmd: "update_ytdlp" }); out.textContent = diagnostic(r.output) || t("done"); await check(); }
  catch (e) { out.textContent = t("errorPrefix", e.message); }
  finally { button.disabled = false; }
};
$("#pickDir").onclick = async () => {
  try { const r = await host({ cmd: "pick_folder", initial: $("#cfgDir").value }); if (r.path) $("#cfgDir").value = r.path; }
  catch (e) { $("#cfgMsg").textContent = e.message; }
};
$("#saveCfg").onclick = async () => {
  try {
    const defaultDir = $("#cfgDir").value.trim();
    // An empty value asks the host to restore its Downloads folder.
    if (defaultDir && !/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(defaultDir))
      throw new Error(t("absoluteDir"));
    await host({ cmd: "set_config", config: {
      defaultDir, ytdlpPath: $("#cfgYtdlp").value.trim(),
      ffmpegPath: $("#cfgFfmpeg").value.trim(), maxConcurrent: Number($("#cfgConcurrent").value)
    } });
    $("#cfgMsg").textContent = t("saved"); await check(true);
  } catch (e) { $("#cfgMsg").textContent = t("errorPrefix", e.message); }
};

$("#shortcuts").onclick = e => { e.preventDefault(); chrome.tabs.create({ url: "chrome://extensions/shortcuts" }); };

// ---------------------------------------------------------------- language & behavior
$("#language").value = s.language;
$("#language").onchange = async e => { await saveSettings({ language: e.target.value }); location.reload(); };
$("#setNotify").checked = s.notifications;
$("#setButton").checked = s.pageButton;
$("#setAutoUpdate").checked = s.autoUpdate;
$("#setAutoYtdlp").checked = s.autoUpdateYtdlp;
$("#setNotify").onchange = e => saveSettings({ notifications: e.target.checked });
$("#setButton").onchange = e => saveSettings({ pageButton: e.target.checked });
$("#setAutoUpdate").onchange = e => saveSettings({ autoUpdate: e.target.checked });
$("#setAutoYtdlp").onchange = e => saveSettings({ autoUpdateYtdlp: e.target.checked });

// ---------------------------------------------------------------- updates
async function renderUpdate(error) {
  const { update, updateState, lastInstall } = await chrome.storage.local.get(["update", "updateState", "lastInstall"]);
  const msg = $("#updateMsg"), btn = $("#installUpdate");
  const status = $("#stUpdate");
  status.className = "";
  if (updateState?.status === "error") {
    status.textContent = t("updateError", diagnostic(updateState.error));
    status.className = "bad";
  } else if (updateState) status.textContent = t("updating", updateState.version);
  else if (lastInstall) {
    status.textContent = `v${lastInstall.version} · ${fmtDate(lastInstall.at)}`;
    status.className = "ok";
  } else status.textContent = "—";
  btn.hidden = !update?.available;
  if (update?.available) btn.textContent = t("installUpdate", "v" + update.latest);
  if (error) msg.textContent = t("checkFailed", error);
  else if (updateState?.status === "installing" && Date.now() - updateState.at < 5 * 60000) msg.textContent = t("updating", updateState.version);
  else if (updateState?.status === "error") msg.textContent = t("updateError", diagnostic(updateState.error));
  else if (update && !update.available) msg.textContent = t("upToDate") + " " + t("lastChecked", fmtDate(update.checkedAt));
  else msg.textContent = update ? t("lastChecked", fmtDate(update.checkedAt)) : "";
}
$("#checkUpdates").onclick = async () => {
  const b = $("#checkUpdates"); b.disabled = true;
  try { await bg({ action: "checkUpdate" }); await renderUpdate(); }
  catch (e) { await renderUpdate(e.message); }
  finally { b.disabled = false; }
};
$("#installUpdate").onclick = async () => {
  $("#installUpdate").disabled = true;
  try { await bg({ action: "installUpdate" }); }
  catch (e) { $("#updateMsg").textContent = t("updateError", e.message); $("#installUpdate").disabled = false; }
};
chrome.storage.onChanged.addListener((ch, area) => { if (area === "local" && (ch.update || ch.updateState)) renderUpdate(); });
renderUpdate();

// ---------------------------------------------------------------- data
$("#exportBtn").onclick = async () => {
  const data = { settings: await getSettings() };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: "yt-grabber-settings.json" });
  a.click(); URL.revokeObjectURL(a.href);
};
$("#importBtn").onclick = () => $("#importFile").click();
$("#importFile").onchange = async e => {
  try {
    if (!e.target.files.length) return;
    const data = JSON.parse(await e.target.files[0].text());
    if (!validSettings(data?.settings, DEFAULT_SETTINGS)) throw new Error(t("badSettingsFile"));
    await saveSettings(data.settings, true);
    $("#dataMsg").textContent = t("imported"); setTimeout(() => location.reload(), 600);
  } catch (err) { $("#dataMsg").textContent = t("errorPrefix", err.message); }
  finally { e.target.value = ""; }
};
$("#clearHistory").onclick = async () => {
  if (!confirm(t("confirmClear"))) return;
  try { await bg({ action: "clearHistory" }); $("#dataMsg").textContent = t("historyCleared"); }
  catch (e) { $("#dataMsg").textContent = t("errorPrefix", e.message); }
};
$("#resetAll").onclick = async () => {
  if (!confirm(t("confirmReset"))) return;
  await saveSettings(DEFAULT_SETTINGS, true); location.reload();
};

check();
