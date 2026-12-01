// Runs in the page's own JavaScript world. Watches the Drive player's request for
// its stream list and hands a copy of the response to bridge.js. Changes nothing.
(() => {
  const PLAYBACK = /(workspacevideo-pa\.(googleapis|clients6\.google)\.com)\/.*\/media\/[\w-]+\/playback/;

  const report = (url, body) => {
    window.postMessage({ source: 'gdvd-hook', url, body }, location.origin);
  };

  const originalFetch = window.fetch;
  window.fetch = function (...args) {
    const request = originalFetch.apply(this, args);
    try {
      const url = String(args[0]?.url ?? args[0]);
      if (PLAYBACK.test(url)) {
        request
          .then((res) => (res.ok ? res.clone().text().then((body) => report(url, body)) : null))
          .catch(() => {});
      }
    } catch {}
    return request;
  };

  const originalOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    try {
      const target = String(url);
      if (PLAYBACK.test(target)) {
        this.addEventListener('load', () => {
          if (this.status !== 200) return;
          if (this.responseType === '' || this.responseType === 'text') report(target, this.responseText);
          else if (this.responseType === 'json') report(target, JSON.stringify(this.response));
        });
      }
    } catch {}
    return originalOpen.call(this, method, url, ...rest);
  };
})();
