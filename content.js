// Top Drive page: the one-click button, one card per download, and a direct request
// for the stream list (made from here so it carries the user's Drive session).
(() => {
  const API_KEY = 'AIzaSyDVQw45DwoYh632gvsP5vPDqEKvb-Ywnb8'; // Drive web player's public key
  const VIDEO_NAME = /\.(mp4|m4v|mkv|mov|avi|webm|flv|wmv|mpe?g|3gp|ts)\b/i;

  function fileId() {
    const path = location.pathname.match(/\/file\/(?:u\/\d+\/)?d\/([\w-]{10,})/);
    if (path) return path[1];
    const query = new URLSearchParams(location.search).get('id');
    return query && /^[\w-]{10,}$/.test(query) ? query : null;
  }

  // Which signed-in Google account this page uses.
  const account = () =>
    location.pathname.match(/\/u\/(\d+)\//)?.[1] ??
    new URLSearchParams(location.search).get('authuser') ??
    '0';

  const pageInfo = () => ({ id: fileId(), title: document.title, user: account() });

  // ---------------------------------------------------------------- stream list

  const cookie = (name) => document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]+)`))?.[1];

  async function authHeader() {
    const sid = cookie('SAPISID') || cookie('__Secure-3PAPISID');
    if (!sid) return null;
    const time = Math.floor(Date.now() / 1000);
    const digest = await crypto.subtle.digest(
      'SHA-1',
      new TextEncoder().encode(`${time} ${sid} ${location.origin}`)
    );
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    return `SAPISIDHASH ${time}_${hex}`;
  }

  async function fetchPlayback(id, user = account()) {
    const path = `/v1/drive/media/${encodeURIComponent(id)}/playback?key=${API_KEY}`;
    const attempts = [];
    const auth = await authHeader();
    if (auth) {
      attempts.push([
        `https://workspacevideo-pa.clients6.google.com${path}`,
        { credentials: 'include', headers: { Authorization: auth, 'X-Goog-AuthUser': user } },
      ]);
    }
    attempts.push([`https://content-workspacevideo-pa.googleapis.com${path}`, {}]);

    let error = 'unreachable';
    for (const [url, options] of attempts) {
      try {
        const res = await fetch(url, { ...options, signal: AbortSignal.timeout(15000) });
        if (res.ok) return { body: await res.text() };
        error = `HTTP ${res.status}`;
      } catch (e) {
        error = e.message;
      }
    }
    return { error };
  }

  // ------------------------------------------------------------------------- UI

  const make = (tag, className, text) => {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text) el.textContent = text;
    return el;
  };

  const host = make('div');
  const shadow = host.attachShadow({ mode: 'closed' });
  const style = make('style');
  style.textContent = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .wrap { position: fixed; top: 76px; right: 16px; z-index: 2147483647;
      display: flex; flex-direction: column; align-items: flex-end; gap: 10px;
      font: 500 14px/1.4 system-ui, sans-serif; color: #151313; }
    .start, .card { background: #f8f4ea; border: 2px solid #151313; box-shadow: 4px 4px 0 #e8622c; }
    .start { display: flex; align-items: center; gap: 10px; height: 48px; padding: 0 18px 0 10px;
      border-radius: 12px; cursor: pointer; font: 700 14px system-ui, sans-serif; color: inherit; }
    .start:hover { background: #fff; }
    .start:active { transform: translate(2px, 2px); box-shadow: 2px 2px 0 #e8622c; }
    img { width: 30px; height: 30px; }
    .card { width: 312px; padding: 12px 14px; border-radius: 12px; }
    .card.error { border-left: 8px solid #8c1d18; }
    .card.done { box-shadow: 4px 4px 0 #4f8187; }
    .head { display: flex; align-items: center; gap: 10px; }
    .titles { flex: 1; min-width: 0; }
    .state { font-weight: 700; }
    .name, .detail { font-size: 12px; color: #55504a; }
    .name { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .close { width: 32px; height: 32px; border: 0; border-radius: 8px; background: transparent;
      color: inherit; cursor: pointer; font: 700 18px/1 system-ui, sans-serif; }
    .close:hover { background: #e7e0d0; }
    .track { height: 10px; margin-top: 10px; border: 2px solid #151313; border-radius: 6px;
      background: #fff; overflow: hidden; }
    .fill { height: 100%; width: 0; background: #e8622c; transition: width .3s; }
    .track.busy .fill { width: 40% !important; animation: slide 1.2s ease-in-out infinite alternate; }
    @keyframes slide { from { margin-left: 0; } to { margin-left: 60%; } }
    .detail { margin-top: 6px; }
    .action { margin-top: 10px; width: 100%; height: 36px; border: 2px solid #151313;
      border-radius: 8px; background: #e8622c; color: #151313; cursor: pointer;
      font: 700 13px system-ui, sans-serif; }
    button:focus-visible { outline: 3px solid #4f8187; outline-offset: 2px; }
    .live { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
    [hidden] { display: none !important; }
    @media (prefers-reduced-motion: reduce) { .fill { transition: none; animation: none !important; } }
  `;

  // Read once: this is unavailable after the extension is updated.
  const ROBOT = chrome.runtime.getURL('icons/icon128.png');
  const robot = () => {
    const img = make('img');
    img.src = ROBOT;
    img.alt = '';
    return img;
  };

  const wrap = make('div', 'wrap');
  const startButton = make('button', 'start');
  startButton.type = 'button';
  startButton.append(robot(), make('span', '', 'Download video'));
  const list = make('div', 'wrap-list');
  list.style.cssText = 'display:flex;flex-direction:column;gap:10px';
  const live = make('div', 'live');
  live.setAttribute('role', 'status');
  wrap.append(startButton, list, live);
  shadow.append(style, wrap);

  const cards = new Map(); // job key -> card
  let hasCapture = false;

  const announce = (text) => {
    if (live.textContent !== text) live.textContent = text;
  };

  function removeCard(key) {
    const card = cards.get(key);
    if (!card) return;
    clearTimeout(card.timer);
    card.root.remove();
    cards.delete(key);
    render();
  }

  function createCard(key) {
    const root = make('div', 'card');
    const head = make('div', 'head');
    const titles = make('div', 'titles');
    const state = make('div', 'state');
    const name = make('div', 'name');
    titles.append(state, name);
    const close = make('button', 'close', '✕');
    close.type = 'button';
    head.append(robot(), titles, close);
    const track = make('div', 'track');
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-label', 'Download progress');
    const fill = make('div', 'fill');
    track.append(fill);
    const detail = make('div', 'detail');
    const action = make('button', 'action');
    action.type = 'button';
    root.append(head, track, detail, action);
    list.append(root);
    const card = { root, state, name, close, track, fill, detail, action, working: true };
    cards.set(key, card);

    close.addEventListener('click', () => {
      if (card.working) send({ type: 'cancel', key });
      removeCard(key);
    });
    action.addEventListener('click', () => {
      if (card.kind === 'folder') send({ type: 'show', downloadId: card.downloadId });
      else if (card.kind === 'reload') location.reload();
      else {
        removeCard(key);
        // Retry the same file even if another one is now on screen.
        download(key.startsWith('search-') ? pageInfo() : { ...pageInfo(), id: key });
      }
    });
    return card;
  }

  function onStatus(message) {
    const { key, state, text, percent } = message;
    if (state === 'idle') {
      removeCard(key);
      if (text) announce(text);
      return;
    }
    const card = cards.get(key) ?? createCard(key);
    card.working = state === 'working';
    card.kind = message.action;
    card.downloadId = message.downloadId;
    card.root.className = `card ${state}`;
    const heading =
      state === 'error' ? 'Download failed'
      : state === 'done' ? '✓ Saved'
      : percent != null && text === 'Downloading' ? `Downloading ${percent}%`
      : text;
    card.state.textContent = heading;
    if (message.name) card.name.textContent = card.name.title = message.name;
    card.close.setAttribute('aria-label', card.working ? 'Cancel download' : 'Dismiss');
    card.close.title = card.working ? 'Cancel download' : 'Dismiss';
    card.track.hidden = !card.working;
    card.track.classList.toggle('busy', card.working && percent == null);
    if (percent != null) {
      card.fill.style.width = `${percent}%`;
      card.track.setAttribute('aria-valuenow', percent);
    }
    const extra = state === 'working' ? message.detail
      : state === 'done' ? [text === 'Saved' ? '' : text, message.detail].filter(Boolean).join(' ')
      : text;
    card.detail.textContent = extra || '';
    card.detail.hidden = !extra;
    const labels = { retry: 'Try again', reload: 'Reload page', folder: 'Show in folder' };
    card.action.textContent = labels[message.action] ?? '';
    card.action.hidden = !labels[message.action];
    // Say what changed, not every percent.
    if (state === 'working') announce(`Downloading ${card.name.textContent}`);
    else announce(state === 'done' ? `Saved ${card.name.textContent}` : `Download failed. ${text}`);
    render();
  }

  function send(message) {
    try {
      return chrome.runtime.sendMessage(message).catch(() => {});
    } catch {
      // The extension was updated or removed while this page stayed open.
      onStatus({ key: 'stale', state: 'error', text: 'The extension was updated. Reload this page.', action: 'reload' });
    }
  }

  function download(page) {
    const key = page.id ?? null;
    if (key && cards.get(key)?.working) return;
    if (key) removeCard(key);
    send({ type: 'download', page });
  }

  startButton.addEventListener('click', () => download(pageInfo()));

  function playerVisible() {
    return [...document.querySelectorAll('video, iframe')].some((el) => {
      const box = el.getBoundingClientRect();
      return box.width > 300 && box.height > 150 && el.checkVisibility({ visibilityProperty: true });
    });
  }

  function render() {
    const id = fileId();
    const onVideoFile = id && (hasCapture || VIDEO_NAME.test(document.title));
    const inViewer = !id && hasCapture && playerVisible();
    // Hide the button while this very video has a card.
    startButton.hidden = !(onVideoFile || inViewer) || (id && cards.has(id));
    const show = !startButton.hidden || cards.size > 0;
    if (show && !host.isConnected) document.documentElement.append(host);
    wrap.hidden = !show;
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message.type === 'pageInfo') reply(pageInfo());
    else if (message.type === 'fetchPlayback') {
      fetchPlayback(message.id, message.user).then(reply);
      return true;
    } else if (message.type === 'available') {
      hasCapture = true;
      render();
    } else if (message.type === 'status') onStatus(message);
  });

  render();
  setInterval(render, 1000);
  chrome.runtime
    .sendMessage({ type: 'hasCapture' })
    .then((yes) => (hasCapture ||= yes === true))
    .catch(() => {});
})();
