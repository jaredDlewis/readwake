# ReadWake

A deliberately unobtrusive Chrome extension for keeping your place while reading.

Click where you want to start, then walk a "read cursor" forward with the arrow
keys. Everything you've read gets a subtle underline, and a thin caret marks the
exact spot — so if you tab away to research something and come back, or just lose
focus, you can see precisely where you left off.

## How it works

- **Click** a word to start a read section. Clicking somewhere else starts a
  **new** section without erasing the ones you already marked — so you can keep
  several stretches of "already read" on the same page. The arrow keys always
  extend the section you most recently clicked into.
- **→ / ←** mark the next word as read / unread.
- **↓ / ↑** jump a whole line forward / back (for faster catch-up).
- **Drag-select** across underlined text to **erase** those underlines. Selecting
  text that isn't underlined does nothing (so normal select-to-copy still works).
- **Esc** exits reading mode (your underline stays so you can still see your place).
- **Alt+Shift+R** toggles reading mode without opening the popup.

Sections that grow into each other automatically merge into one. Each section is
saved and restored independently.

Read text is shown with an **underline** (color and thickness are configurable in
the popup). Your position is **saved per page** and restored automatically when you
return — even after a reload.

### PDFs

Chrome's built-in PDF viewer is a closed plugin — no extension can underline
inside it. So ReadWake ships its own PDF reader (powered by Mozilla's pdf.js). When
you're on a PDF, open the ReadWake popup and click **"Open this PDF in ReadWake."**
It re-opens the same file in ReadWake's reader, where clicking, the arrow keys, the
caret, and saved progress all work just like on a web page. Each PDF's progress is
saved under its own file URL.

- **PDFs without a `.pdf` extension** (e.g. `https://arxiv.org/pdf/2303.18223`) are
  detected by their content type, so the popup still offers to open them.
- **Local PDFs (`file://`)** require **"Allow access to file URLs"** to be enabled
  for ReadWake on `chrome://extensions`.
- All pages' text is loaded up front so the word list is stable; page images render
  lazily as you scroll. Very large PDFs will therefore take a moment to open.

It stays out of the way by design:

- The underline is drawn with the **CSS Custom Highlight API**, so the page's DOM
  is never modified — no wrapping words in `<span>`s, no layout shifts, no broken
  pages.
- Arrow keys are only captured while reading mode is **on**. Turn it off and the
  page behaves completely normally.
- Nothing is sent anywhere; progress lives in your browser's local storage.

## Install (unpacked)

1. Run `node generate-icons.js` once (the PNGs are already committed, but this
   regenerates them if needed).
2. Open `chrome://extensions`.
3. Enable **Developer mode** (top right).
4. Click **Load unpacked** and select this folder.
5. Pin the ReadWake icon, open any article, click the icon → **Start reading**,
   then click where you want to begin.

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | MV3 manifest |
| `content.js` | Tokenizes text, tracks the read cursor, draws the highlight + caret |
| `content.css` | Styles for the caret and the corner status pill |
| `background.js` | Relays the `Alt+Shift+R` keyboard command |
| `popup.html/.css/.js` | Toggle, appearance settings, clear-progress, "Open PDF in ReadWake" |
| `generate-icons.js` | Builds the PNG icons (no dependencies) |
| `pdf/viewer.html/.css/.js` | ReadWake's own PDF reader (renders a text layer for underlining) |
| `pdf/pdf.min.js`, `pdf/pdf.worker.min.js` | Bundled Mozilla pdf.js (v3.11.174) |

## Notes & limits

- Requires a Chromium browser with the CSS Custom Highlight API (Chrome 105+).
  The popup warns if it's unavailable.
- Works on normal article-style pages. Heavily dynamic pages that rebuild their
  text after load may shift word positions; ReadWake first tries to re-locate your
  spot using a short text snippet around the cursor. If the page changed too much
  to find it, it clears the highlight and prompts you to click a new start point —
  clicking always rebuilds against the current page, so you can just continue.
- Doesn't run on `chrome://` pages, the Web Store, or other restricted URLs.
