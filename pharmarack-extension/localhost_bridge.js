(() => {
  if (window.__samarthBridgeLoaded) return;
  window.__samarthBridgeLoaded = true;
  document.documentElement.dataset.samarthPharmarackExt = '1';

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const msg = event.data;
    if (!msg || msg.source !== 'samarth-admin' || !msg.action) return;

    chrome.runtime.sendMessage(
      { action: msg.action, draftId: msg.draftId || '' },
      (resp) => {
        const runtimeErr = chrome.runtime.lastError ? chrome.runtime.lastError.message : '';
        window.postMessage({
          source: 'samarth-ext',
          requestId: msg.requestId || '',
          ok: !runtimeErr && Boolean(resp && resp.ok),
          data: resp || null,
          error: runtimeErr || (resp && resp.error) || '',
        }, window.location.origin);
      }
    );
  });

  window.postMessage({ source: 'samarth-ext', type: 'SAMARTH_EXT_READY' }, window.location.origin);
})();
