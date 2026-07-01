/* ReadWake PDF viewer.
 *
 * Renders a PDF with pdf.js into a real (invisible) text layer, then hands off
 * to the ReadWake core (content.js, exposed as window.__readwake) which does the
 * click-to-start / arrow-key underlining exactly as on a normal web page.
 *
 * Text layers for ALL pages are built up front so the word list is complete and
 * stable; page bitmaps (canvases) are rendered lazily as you scroll, to keep
 * memory reasonable on long documents.
 */

(() => {
  "use strict";

  const pdfjsLib = window.pdfjsLib;
  const pagesEl = document.getElementById("pages");
  const statusEl = document.getElementById("rw-status");
  const toggleBtn = document.getElementById("rw-toggle");
  const exitBtn = document.getElementById("rw-exit");

  pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL("pdf/pdf.worker.min.js");

  const params = new URLSearchParams(location.search);
  const fileUrl = params.get("file");

  const setStatus = (t) => { if (statusEl) statusEl.textContent = t || ""; };

  function fileName(url) {
    try { return decodeURIComponent(url.split("/").pop().split("?")[0]) || "PDF"; }
    catch (e) { return "PDF"; }
  }

  function showError(message, detail) {
    pagesEl.innerHTML = "";
    const box = document.createElement("div");
    box.className = "rw-error readwake-ui";
    box.innerHTML =
      "<h2>Couldn't open this PDF</h2>" +
      "<div>" + message + "</div>" +
      (fileUrl ? "<code>" + fileUrl.replace(/</g, "&lt;") + "</code>" : "") +
      "<div>If it's a local file (<b>file://</b>), enable " +
      "<b>Allow access to file URLs</b> for ReadWake on " +
      "<b>chrome://extensions</b> and reload.</div>" +
      (detail ? "<code>" + String(detail).replace(/</g, "&lt;") + "</code>" : "");
    pagesEl.appendChild(box);
  }

  // ---- ReadWake toggle button ----------------------------------------------
  function syncToggle() {
    const on = window.__readwake && window.__readwake.isActive();
    toggleBtn.classList.toggle("on", !!on);
    toggleBtn.textContent = on ? "Reading: ON" : "Reading: OFF";
  }
  toggleBtn.addEventListener("click", () => {
    if (window.__readwake) window.__readwake.toggle();
    syncToggle();
  });

  // Leave the reader and return to Chrome's normal PDF view of the same file.
  exitBtn.addEventListener("click", () => {
    if (fileUrl) window.location.href = fileUrl;
    else window.history.back();
  });
  // Keep the button in sync if reading mode is toggled by Esc / shortcut.
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") setTimeout(syncToggle, 0);
  }, true);

  // ---- render ---------------------------------------------------------------
  async function main() {
    if (!fileUrl) { showError("No PDF was specified."); setStatus(""); return; }
    document.title = "ReadWake — " + fileName(fileUrl);
    setStatus("Loading…");

    // Fetch the bytes ourselves: the extension page's host permissions apply
    // here, so this works cross-origin (and on file:// with file access on).
    let data;
    try {
      const resp = await fetch(fileUrl);
      if (!resp.ok) throw new Error("HTTP " + resp.status + " " + resp.statusText);
      data = await resp.arrayBuffer();
    } catch (err) {
      console.error("[ReadWake] fetch failed", err);
      showError("The file couldn't be loaded. It may be blocked, require a login, or be a local file without file access enabled.", err && err.message);
      setStatus("");
      return;
    }

    let pdf;
    try {
      pdf = await pdfjsLib.getDocument({
        data,
        isEvalSupported: false, // comply with the extension page CSP
      }).promise;
    } catch (err) {
      console.error("[ReadWake] getDocument failed", err);
      showError("This doesn't look like a readable PDF.", err && err.message);
      setStatus("");
      return;
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const first = await pdf.getPage(1);
    const targetWidth = Math.min(900, Math.max(320, window.innerWidth - 56));
    const scale = targetWidth / first.getViewport({ scale: 1 }).width;

    const items = []; // { page, canvas, viewport, rendered }

    // Lazily paint a page's canvas when it scrolls near the viewport.
    const io = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const i = Number(entry.target.dataset.idx);
        renderCanvas(items[i]);
        io.unobserve(entry.target);
      }
    }, { root: null, rootMargin: "600px 0px" });

    async function renderCanvas(item) {
      if (!item || item.rendered) return;
      item.rendered = true;
      try {
        const ctx = item.canvas.getContext("2d", { alpha: false });
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        await item.page.render({ canvasContext: ctx, viewport: item.viewport }).promise;
      } catch (e) {
        item.rendered = false;
      }
    }

    for (let n = 1; n <= pdf.numPages; n++) {
      const page = n === 1 ? first : await pdf.getPage(n);
      const viewport = page.getViewport({ scale });

      const pageEl = document.createElement("div");
      pageEl.className = "rw-page";
      pageEl.dataset.idx = String(n - 1);
      pageEl.style.width = viewport.width + "px";
      pageEl.style.height = viewport.height + "px";

      const canvas = document.createElement("canvas");
      canvas.className = "rw-canvas";
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      canvas.style.width = viewport.width + "px";
      canvas.style.height = viewport.height + "px";
      pageEl.appendChild(canvas);

      const textLayer = document.createElement("div");
      textLayer.className = "textLayer";
      textLayer.style.setProperty("--scale-factor", String(scale));
      pageEl.appendChild(textLayer);

      pagesEl.appendChild(pageEl);

      // Build the text layer now and wait for it, so the word list is complete.
      const textContent = await page.getTextContent();
      await pdfjsLib.renderTextLayer({
        textContentSource: textContent,
        container: textLayer,
        viewport,
        textDivs: [],
      }).promise;

      items.push({ page, canvas, viewport, rendered: false });
      io.observe(pageEl);
      setStatus("Rendering " + n + "/" + pdf.numPages);
    }

    setStatus("");

    // Hand off to ReadWake: rebuild the word list against the finished text
    // layers, then turn reading mode on so the user can click and go.
    if (window.__readwake) {
      window.__readwake.rebuild();
      window.__readwake.start();
      syncToggle();
    }
  }

  main().catch((err) => {
    console.error("[ReadWake] viewer error", err);
    showError("Something went wrong rendering this PDF.", err && err.message);
    setStatus("");
  });
})();
