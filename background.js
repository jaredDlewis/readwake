/* ReadWake service worker — relays the keyboard command to the active tab,
 * injecting the content script first if the tab predates the extension load. */

chrome.commands.onCommand.addListener((command) => {
  if (command !== "toggle-reading") return;
  chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
    const tab = tabs && tabs[0];
    if (!tab || !tab.id) return;

    const toggle = () =>
      chrome.tabs.sendMessage(tab.id, { type: "toggle" }, () => void chrome.runtime.lastError);

    try {
      await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ["content.css"] });
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
    } catch (e) {
      // Restricted page (chrome://, web store, etc.) — nothing we can do.
      return;
    }
    toggle();
  });
});
