/* ReadWake popup. Talks to the content script in the active tab. */

const SETTINGS_KEY = "rw:settings";
const DEFAULTS = {
  color: "rgba(37, 99, 235, 0.55)",
  thickness: 2,
  offset: 2,
  dim: false,
  dimColor: "rgba(100, 116, 139, 0.85)",
  caret: true,
};

const els = {
  toggle: document.getElementById("toggle"),
  toggleState: document.getElementById("toggleState"),
  warn: document.getElementById("warn"),
  nohl: document.getElementById("nohl"),
  clear: document.getElementById("clear"),
  color: document.getElementById("color"),
  thickness: document.getElementById("thickness"),
  thicknessOut: document.getElementById("thicknessOut"),
  caret: document.getElementById("caret"),
  dim: document.getElementById("dim"),
  pdf: document.getElementById("pdf"),
  openPdf: document.getElementById("openPdf"),
};

let tabId = null;
let reachable = false;
let useRuntime = false; // talk to the in-page viewer via runtime messaging
const VIEWER_PREFIX = chrome.runtime.getURL("pdf/viewer.html");

// ---- helpers ---------------------------------------------------------------
function send(msg) {
  return new Promise((resolve) => {
    const cb = (resp) => {
      if (chrome.runtime.lastError) return resolve(null);
      resolve(resp);
    };
    // The bundled PDF viewer is an extension page, not a content script, so it
    // receives runtime messages rather than tab messages.
    if (useRuntime) chrome.runtime.sendMessage(msg, cb);
    else if (tabId) chrome.tabs.sendMessage(tabId, msg, cb);
    else resolve(null);
  });
}

function hexToRgba(hex, alpha) {
  const h = hex.replace("#", "");
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function rgbaToHex(rgba) {
  const m = /rgba?\(([^)]+)\)/.exec(rgba);
  if (!m) return "#2563eb";
  const p = m[1].split(",").map((s) => parseInt(s.trim(), 10));
  const to = (n) => n.toString(16).padStart(2, "0");
  return "#" + to(p[0]) + to(p[1]) + to(p[2]);
}

function setToggleUI(active) {
  els.toggle.classList.toggle("on", !!active);
  els.toggleState.textContent = active ? "ON" : "OFF";
  els.toggle.querySelector(".toggle-label").textContent = active
    ? "Reading on this page"
    : "Start reading on this page";
}

// ---- settings --------------------------------------------------------------
function loadSettings() {
  chrome.storage.sync.get(SETTINGS_KEY, (obj) => {
    const s = { ...DEFAULTS, ...(obj[SETTINGS_KEY] || {}) };
    els.color.value = rgbaToHex(s.color);
    els.thickness.value = s.thickness;
    els.thicknessOut.textContent = s.thickness + "px";
    els.caret.checked = s.caret;
    els.dim.checked = s.dim;
  });
}

function saveSettings() {
  const s = {
    color: hexToRgba(els.color.value, 0.55),
    thickness: parseInt(els.thickness.value, 10),
    offset: 2,
    dim: els.dim.checked,
    dimColor: DEFAULTS.dimColor,
    caret: els.caret.checked,
  };
  els.thicknessOut.textContent = s.thickness + "px";
  chrome.storage.sync.set({ [SETTINGS_KEY]: s });
}

// ---- wire up ---------------------------------------------------------------
els.toggle.addEventListener("click", async () => {
  if (!reachable) return;
  const resp = await send({ type: "toggle" });
  if (resp) {
    setToggleUI(resp.active);
    els.nohl.hidden = resp.supportsHighlight !== false;
    if (resp.active) window.close(); // get out of the way so they can click the page
  }
});

els.clear.addEventListener("click", async () => {
  if (!reachable) return;
  await send({ type: "clear" });
  els.clear.textContent = "Cleared ✓";
  setTimeout(() => (els.clear.textContent = "Clear all sections on this page"), 1200);
});

["input", "change"].forEach((ev) => {
  els.color.addEventListener(ev, saveSettings);
  els.thickness.addEventListener(ev, saveSettings);
  els.caret.addEventListener(ev, saveSettings);
  els.dim.addEventListener(ev, saveSettings);
});

// Pages where no extension content script can ever run.
function isRestricted(url) {
  if (!url) return false; // unknown — let injection decide
  return /^(chrome|edge|brave|about|chrome-extension|moz-extension|view-source|devtools):/i.test(url)
    || /^https:\/\/chrome\.google\.com\/webstore/i.test(url)
    || /^https:\/\/chromewebstore\.google\.com/i.test(url);
}

// Reach the content script, injecting it on demand if the tab predates the
// extension being loaded (the usual reason every tab shows "can't be read").
async function ensureContentScript(tab) {
  let resp = await send({ type: "getState" });
  if (resp) return resp;
  try {
    await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ["content.css"] });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
  } catch (e) {
    return null; // genuinely restricted page
  }
  return await send({ type: "getState" });
}

function isPdfUrl(url) {
  return /^(https?|file):\/\/.*\.pdf($|[?#])/i.test(url || "");
}

function isOpenable(url) {
  return /^(https?|file):\/\//i.test(url || "");
}

// Offer to (re)open the given URL inside ReadWake's own PDF reader.
function offerPdf(tab, url) {
  els.toggle.hidden = true;
  els.pdf.hidden = false;
  els.openPdf.addEventListener("click", () => {
    chrome.tabs.update(tab.id, { url: VIEWER_PREFIX + "?file=" + encodeURIComponent(url) });
    window.close();
  });
}

function showUnsupported(tab) {
  // A PDF served without a .pdf extension still lands here — offer the reader.
  if (tab && /^https?:\/\//.test(tab.url || "")) {
    els.pdf.hidden = false;
    els.pdf.querySelector(".pdf-note").textContent =
      "If this page is a PDF, open it in ReadWake's reader to underline it.";
    els.openPdf.addEventListener("click", () => {
      chrome.tabs.update(tab.id, { url: VIEWER_PREFIX + "?file=" + encodeURIComponent(tab.url) });
      window.close();
    });
  }
  els.warn.hidden = false;
  els.toggle.disabled = true;
}

// ---- init ------------------------------------------------------------------
loadSettings();

chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
  const tab = tabs && tabs[0];
  if (!tab || !tab.id) { showUnsupported(); return; }
  tabId = tab.id;
  const url = tab.url || "";

  // Already inside ReadWake's PDF reader: drive it over runtime messaging.
  if (url.startsWith(VIEWER_PREFIX)) {
    useRuntime = true;
    const resp = await send({ type: "getState" });
    if (resp) {
      reachable = true;
      setToggleUI(resp.active);
      els.nohl.hidden = resp.supportsHighlight !== false;
    } else {
      els.warn.hidden = false;
      els.warn.textContent = "Loading the PDF… reopen this menu in a moment.";
    }
    return;
  }

  // A native PDF by extension: Chrome's viewer can't be underlined.
  if (isPdfUrl(url)) { offerPdf(tab, url); return; }

  if (isRestricted(url)) { showUnsupported(tab); return; }

  const resp = await ensureContentScript(tab);

  // Treat as a PDF when: the script loaded but the document is a PDF (rare), OR
  // the script couldn't run at all on a normal http/file URL — which is exactly
  // what a native PDF viewer (arxiv, dropbox, a served-inline PDF) looks like.
  const looksPdf =
    (resp && /pdf/i.test(resp.contentType || "")) ||
    (!resp && isOpenable(url));

  if (looksPdf) { offerPdf(tab, url); return; }
  if (!resp) { showUnsupported(tab); return; }

  reachable = true;
  setToggleUI(resp.active);
  els.nohl.hidden = resp.supportsHighlight !== false;
});
