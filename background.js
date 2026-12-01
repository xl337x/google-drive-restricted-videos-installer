// Coordinator: finds the streams for the video on screen, starts the job, saves the
// result. All state lives in session storage because this worker can be stopped.
import {
  playbackId, parsePlayback, parseSniffed, infoFromSniffed, makePlans, safeName, pickVideo,
} from './lib/streams.js';

const store = chrome.storage.session;
const read = async (key) => (await store.get(key))[key];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FRESH_MS = 60 * 60 * 1000;
const WORKER_URL = chrome.runtime.getURL('offscreen.html');

/** A queue that runs tasks one at a time, so concurrent events cannot overlap. */
function queue() {
  let tail = Promise.resolve();
  return (task) => {
    const result = tail.then(task);
    tail = result.catch((error) => console.error(error));
    return result;
  };
}
const tabState = queue(); // captured streams
const jobState = queue(); // everything that creates, changes or ends a job

const update = (key, change) =>
  tabState(async () => store.set({ [key]: change(await read(key)) }));

// ------------------------------------------------------------ collecting streams

const toTab = (tabId, message, options = { frameId: 0 }) =>
  chrome.tabs.sendMessage(tabId, message, options).catch(() => undefined);

const emptyTab = () => ({ videos: {}, sniffed: {} });

async function remember(tabId, id, info) {
  await update(`tab:${tabId}`, (tab = emptyTab()) => {
    tab.videos[id] = { info, at: Date.now() };
    tab.latest = id;
    return tab;
  });
  toTab(tabId, { type: 'available' });
}

// The player asking for a stream list tells us which video is on screen.
chrome.webRequest.onBeforeRequest.addListener(
  ({ tabId, url, method }) => {
    const id = playbackId(url);
    if (tabId < 0 || !id || method === 'OPTIONS') return;
    update(`tab:${tabId}`, (tab = emptyTab()) => ({ ...tab, latest: id }));
  },
  { urls: ['https://*.googleapis.com/*', 'https://*.google.com/*'] }
);

// Fallback source: the media requests themselves.
chrome.webRequest.onBeforeRequest.addListener(
  ({ tabId, url }) => {
    if (tabId < 0) return;
    const found = parseSniffed(url);
    if (!found) return;
    const key = `${found.stream.itag}:${found.stream.mime}`;
    let isNew = false;
    update(`tab:${tabId}`, (tab = emptyTab()) => {
      const id = found.driveId || tab.latest || 'unknown';
      const group = (tab.sniffed[id] ??= {});
      isNew = !group[key];
      group[key] = { ...found.stream, at: Date.now() };
      return tab;
    }).then(() => isNew && toTab(tabId, { type: 'available' }));
  },
  { urls: ['https://*.google.com/*', 'https://*.googlevideo.com/*'] }
);

chrome.tabs.onRemoved.addListener((tabId) => store.remove(`tab:${tabId}`));

const currentId = (page, tab) => page.id ?? pickVideo(page.title, tab);

async function askDrive(tabId, id, user) {
  const answer = await toTab(tabId, { type: 'fetchPlayback', id, user });
  const info = answer?.body && parsePlayback(answer.body);
  if (info) await remember(tabId, id, info);
  return info || null;
}

/** Get a stream list, trying the cheapest and most reliable sources first. */
async function findStreams(tabId, page) {
  let tab = await read(`tab:${tabId}`);
  let id = currentId(page, tab);
  const captured = () => {
    const entry = tab?.videos?.[id];
    return entry && Date.now() - entry.at < FRESH_MS ? entry.info : null;
  };

  if (id) {
    // A direct request gives brand-new links; the captured copy is the backup.
    const info = (await askDrive(tabId, id, page.user)) ?? captured();
    if (info) return { id, info };
  }

  // Nudge the player so it loads its streams, then watch for them.
  toTab(tabId, { type: 'play' }, {});
  for (let i = 0; i < 16; i++) {
    await sleep(500);
    tab = await read(`tab:${tabId}`);
    id = currentId(page, tab);
    if (captured()) return { id, info: captured() };
  }

  const group = tab?.sniffed?.[id] ?? (id ? tab?.sniffed?.unknown : null);
  const streams = Object.values(group ?? {}).filter((s) => Date.now() - s.at < FRESH_MS);
  const info = infoFromSniffed(streams);
  return info ? { id, info } : null;
}

/** A link stopped working mid-download: find a new one for the very same stream. */
async function freshLink({ key, run, itag, mime }) {
  const job = await read(`job:${key}`);
  if (!job || job.run !== run || !job.videoId) return null;
  const since = Date.now() - 5000;
  const drive = await chrome.tabs.query({ url: 'https://drive.google.com/*' });
  // The original tab may be gone; any open Drive tab can ask.
  for (const tabId of new Set([...job.tabs, ...drive.map((t) => t.id)])) {
    let info = await askDrive(tabId, job.videoId, job.user);
    if (!info) {
      const entry = (await read(`tab:${tabId}`))?.videos?.[job.videoId];
      if (entry && entry.at > Math.max(job.created, since - FRESH_MS)) info = entry.info;
    }
    const match = info && [...info.progressive, ...info.adaptive].find((s) => s.itag === itag && s.mime === mime);
    if (match) return match.url;
  }
  return null;
}

// ----------------------------------------------------------------------- status

function badge(tabId, text, color = '#e8622c') {
  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => {});
  chrome.action.setBadgeTextColor({ tabId, color: color === '#e8622c' ? '#151313' : '#ffffff' }).catch(() => {});
}

/** Tell a tab about one job. `info`: {state, text, name, percent, detail, action, downloadId} */
function show(tabId, key, info) {
  if (info.state === 'working') badge(tabId, info.percent == null ? '…' : `${info.percent}%`);
  else if (info.state === 'done') badge(tabId, '✓', '#146c2e');
  else if (info.state === 'error') badge(tabId, '!', '#b3261e');
  else badge(tabId, '');
  toTab(tabId, { type: 'status', key, ...info });
}

const broadcast = (job, key, info) =>
  job.tabs.forEach((tabId) => show(tabId, key, { name: job.name, ...info }));

// ------------------------------------------------------------------------- jobs

const hasWorker = async () =>
  (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length > 0;

async function ensureWorker() {
  if (await hasWorker()) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['BLOBS'],
    justification: 'Download and join video and audio, then save the file.',
  });
}

const toWorker = (message) =>
  chrome.runtime.sendMessage({ target: 'offscreen', ...message }).catch(() => undefined);

// Call only from inside jobState.
async function endJob(key) {
  const job = await read(`job:${key}`);
  await store.remove(`job:${key}`);
  if (!(await hasWorker())) return;
  if (job) await toWorker({ type: 'release', run: job.run });
  const all = await store.get(null);
  if (!Object.keys(all).some((k) => k.startsWith('job:'))) {
    await chrome.offscreen.closeDocument().catch(() => {});
  }
}

async function isRunning(job) {
  if (!job) return false;
  if (job.downloads?.length) return true;
  return (await hasWorker()) && (await toWorker({ type: 'has', run: job.run })) === true;
}

const searching = new Set();
const cancelled = new Set(); // searches the user cancelled

async function start(tabId, page) {
  // While the video is still unknown, the card is identified by this key.
  const pending = page.id ?? `search-${tabId}`;
  const lock = `${tabId}:${pending}`;
  if (searching.has(lock)) return;
  searching.add(lock);
  cancelled.delete(lock);
  let key = pending;
  const title = String(page.title || '').replace(/\s*-\s*Google Drive\s*$/i, '');
  const fail = (text, action) => show(tabId, key, { state: 'error', name: title, text, action });
  try {
    show(tabId, key, { state: 'working', name: title, text: 'Finding video…' });
    const found = await findStreams(tabId, page);
    if (cancelled.has(lock)) return show(tabId, pending, { state: 'idle' });
    if (!found) {
      return fail('No video found yet. Open the video, press play for a few seconds, then try again.', 'retry');
    }
    const plans = makePlans(found.info);
    key = found.id ?? pending;
    if (key !== pending) show(tabId, pending, { state: 'idle' });
    if (!plans.length) return fail('Drive is still processing this video. Try again later.');

    await jobState(async () => {
      if (cancelled.has(lock)) return show(tabId, key, { state: 'idle' });
      const existing = await read(`job:${key}`);
      if (await isRunning(existing)) {
        existing.tabs = [...new Set([...existing.tabs, tabId])];
        await store.set({ [`job:${key}`]: existing });
        return show(tabId, key, { state: 'working', name: existing.name, text: 'Already downloading…' });
      }
      if (existing) await endJob(key);
      const name = safeName(found.info.title || page.title);
      const job = {
        run: crypto.randomUUID(), tabs: [tabId], videoId: found.id, user: page.user,
        name: `${name}.mp4`, created: Date.now(),
      };
      await store.set({ [`job:${key}`]: job });
      await ensureWorker();
      broadcast(job, key, { state: 'working', text: 'Starting download…', percent: 0 });
      if ((await toWorker({ type: 'start', job: { key, run: job.run, name, plans } })) !== true) {
        await endJob(key);
        fail('The download could not start.', 'retry');
      }
    });
  } catch (error) {
    console.error(error);
    await jobState(() => endJob(key));
    fail('Something went wrong while starting the download.', 'retry');
  } finally {
    searching.delete(lock);
  }
}

async function cancel(tabId, key) {
  const lock = `${tabId}:${key}`;
  if (searching.has(lock)) cancelled.add(lock);
  await jobState(async () => {
    const job = await read(`job:${key}`);
    // Remove the job first so the downloads' "interrupted" event is not reported as an error.
    await endJob(key);
    for (const id of job?.downloads ?? []) chrome.downloads.cancel(id).catch(() => {});
    for (const id of new Set([...(job?.tabs ?? []), tabId])) show(id, key, { state: 'idle', text: 'Download cancelled.' });
  });
}

const megabytes = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`);

const FAILURES = {
  expired: ['Google refused the download. Reload the page, then try again.', 'reload'],
  network: ['The connection was lost for too long. Check your internet.', 'retry'],
  disk: ['Not enough disk space. Free some space, then try again.', 'retry'],
  drm: ['This video is protected and cannot be saved.'],
};

async function saveFile(url, filename) {
  const options = { url, conflictAction: 'uniquify' };
  try {
    return await chrome.downloads.download({ ...options, filename });
  } catch (error) {
    if (!/filename/i.test(error.message)) throw error;
    // Never lose a finished download over its name.
    const extension = filename.slice(filename.lastIndexOf('.'));
    return chrome.downloads.download({ ...options, filename: `drive-video${extension}` });
  }
}

// Runs inside jobState.
async function onWorker(message) {
  const { key, type } = message;
  const job = await read(`job:${key}`);
  if (!job || job.run !== message.run) return; // an old or cancelled run

  if (type === 'progress') {
    const detail = message.total
      ? `${megabytes(message.received)} of ${megabytes(message.total)}${message.height ? ` · ${message.height}p` : ''}`
      : '';
    broadcast(job, key, { state: 'working', text: message.text, percent: message.percent, detail });
  } else if (type === 'failed') {
    await endJob(key);
    const [text, action] = FAILURES[message.code] ?? ['Could not create the video.', 'retry'];
    console.warn('Download failed:', message.code, message.message);
    broadcast(job, key, { state: 'error', text, action });
  } else if (type === 'ready') {
    try {
      job.downloads = [];
      for (const file of message.files) {
        if (!file.url.startsWith('blob:')) throw new Error('Unexpected file address');
        job.downloads.push(await saveFile(file.url, file.filename));
        await store.set({ [`job:${key}`]: job });
      }
      const size = megabytes(message.files.reduce((n, f) => n + f.size, 0));
      job.detail = [message.height ? `${message.height}p` : '', size].filter(Boolean).join(' · ');
      job.text = message.separate
        ? 'Saved as two files (video and audio). These formats cannot be joined.'
        : message.reducedFrom
          ? `Saved in ${message.height}p. The ${message.reducedFrom}p version failed.`
          : 'Saved';
      await store.set({ [`job:${key}`]: job });
      broadcast(job, key, { state: 'working', text: 'Saving…' });
      await checkDownloads(key);
    } catch (error) {
      console.warn(error);
      await endJob(key);
      broadcast(job, key, { state: 'error', text: 'Chrome could not save the file.', action: 'retry' });
    }
  }
}

// Runs inside jobState.
async function checkDownloads(key) {
  const job = await read(`job:${key}`);
  if (!job?.downloads?.length) return;
  const items = await Promise.all(job.downloads.map(async (id) => (await chrome.downloads.search({ id }))[0]));
  if (items.some((d) => d?.state === 'in_progress')) return;
  await endJob(key);
  const bad = items.find((d) => d?.state !== 'complete');
  if (items.every((d) => d?.state === 'complete')) {
    // Show the name actually used: Chrome may have added "(1)".
    const name = items[0].filename.split(/[\\/]/).pop() || job.name;
    broadcast(job, key, { state: 'done', name, text: job.text, detail: job.detail, action: 'folder', downloadId: items[0].id });
  } else if (bad?.error === 'USER_CANCELED') {
    broadcast(job, key, { state: 'idle', text: 'Download cancelled.' });
  } else {
    const [text, action] = bad?.error === 'FILE_NO_SPACE' ? FAILURES.disk : ['Saving was interrupted.', 'retry'];
    broadcast(job, key, { state: 'error', text, action });
  }
}

chrome.downloads.onChanged.addListener(({ id, state }) => {
  if (!state) return;
  jobState(async () => {
    const all = await store.get(null);
    for (const [name, job] of Object.entries(all)) {
      if (name.startsWith('job:') && job.downloads?.includes(id)) await checkDownloads(name.slice(4));
    }
  });
});

// ------------------------------------------------------------------- entry points

chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install') chrome.tabs.create({ url: 'welcome.html' });
});

chrome.action.onClicked.addListener(async (tab) => {
  const page = await toTab(tab.id, { type: 'pageInfo' });
  if (page) return start(tab.id, page);
  if (/^https:\/\/(drive\.google\.com\/|docs\.google\.com\/file\/)/.test(tab.url ?? '')) {
    // Tab was open before the extension was installed: load it, then it just works.
    badge(tab.id, '↻');
    chrome.tabs.reload(tab.id);
  } else {
    // Never reload other pages: the user may be editing a document there.
    chrome.tabs.create({ url: 'https://drive.google.com/' });
  }
});

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.target === 'offscreen') return;
  if (message.target === 'background') {
    if (sender.tab || sender.url !== WORKER_URL) return; // only our own worker page
    if (message.type === 'refresh') {
      freshLink(message).then(reply, () => reply(null));
      return true;
    }
    jobState(() => onWorker(message));
    return;
  }
  const tabId = sender.tab?.id;
  if (tabId === undefined) return;

  if (message.type === 'captured') {
    const id = typeof message.url === 'string' && playbackId(message.url);
    const info = id && parsePlayback(message.body);
    if (info) remember(tabId, id, info);
  } else if (message.type === 'download') {
    start(tabId, message.page);
  } else if (message.type === 'cancel') {
    cancel(tabId, String(message.key));
  } else if (message.type === 'show') {
    chrome.downloads.show(message.downloadId);
  } else if (message.type === 'hasCapture') {
    read(`tab:${tabId}`).then((tab) =>
      reply(!!tab && (Object.keys(tab.videos).length > 0 || Object.keys(tab.sniffed).length > 0))
    );
    return true;
  }
});
