/**
 * One-time Pharmarack credential courier.
 *
 * Runs on pharmarack.com pages only. It reads the bearer token the user already has
 * from logging in, and hands it to the background worker, which stores it on the
 * Samarth gateway. From then on the gateway calls Pharmarack's API directly — this
 * script (and any open tab) is no longer needed for syncing.
 *
 * It never reads or sends anything else: no page content, no credentials, no cookies.
 */
(() => {
  if (window.__samarthSessionCapture) return;
  window.__samarthSessionCapture = true;

  const TOKEN_KEY = 'token';
  const POLL_MS = 5000;
  let lastPushed = '';

  function readToken() {
    try {
      return String(window.localStorage.getItem(TOKEN_KEY) || '').trim();
    } catch {
      return '';
    }
  }

  function push(token) {
    if (!token || token === lastPushed) return;
    try {
      chrome.runtime.sendMessage({ action: 'CAPTURE_SESSION', token }, (resp) => {
        // Only latch the value once the gateway has actually accepted it, so a
        // gateway that is offline gets retried on the next poll.
        if (!chrome.runtime.lastError && resp && resp.ok) lastPushed = token;
      });
    } catch {
      /* extension context invalidated (reload in progress) — retried next poll */
    }
  }

  // Immediate attempt in case the session already exists on load.
  push(readToken());

  // Login can happen at any time while the page is open, so keep checking cheaply.
  setInterval(() => push(readToken()), POLL_MS);

  // `storage` fires in sibling tabs of the same origin, catching a login that
  // happens in another Pharmarack tab without waiting for the poll.
  window.addEventListener('storage', (e) => {
    if (e.key === TOKEN_KEY && e.newValue) push(String(e.newValue).trim());
  });
})();
