// Hidden worker page: downloads streams to private disk storage, joins them, and
// hands the finished file back as a blob URL.
import { download, DownloadError } from './lib/download.js';
import { mux } from './lib/mp4.js';

const jobs = new Map(); // run id -> { abort, files: [], urls: [], done }
const send = (message) => chrome.runtime.sendMessage({ target: 'background', ...message }).catch(() => null);

const root = navigator.storage.getDirectory();
// A fresh page means no job is running, so anything on disk is left over.
const swept = root.then(async (dir) => {
  const names = [];
  for await (const name of dir.keys()) names.push(name);
  await Promise.all(names.map((name) => dir.removeEntry(name).catch(() => {})));
});

const diskError = (error) =>
  error.name === 'QuotaExceededError' ? new DownloadError('Disk is full', 'disk') : error;

async function fetchStream(job, stream, onProgress, onRetry) {
  const dir = await root;
  const name = `${crypto.randomUUID()}.part`;
  job.files.push(name);
  let writable;
  try {
    const handle = await dir.getFileHandle(name, { create: true });
    writable = await handle.createWritable();
    await download(stream.url, writable, {
      size: stream.size,
      signal: job.abort.signal,
      onProgress,
      onRetry,
      refresh: () =>
        send({ type: 'refresh', key: job.key, run: job.run, itag: stream.itag, mime: stream.mime }),
    });
    await writable.close();
    return await handle.getFile();
  } catch (error) {
    await writable?.abort().catch(() => {});
    throw diskError(error);
  }
}

async function checkSpace(plan) {
  const needed = plan.streams.reduce((n, s) => n + s.size, 0);
  const { quota, usage } = await navigator.storage.estimate();
  if (needed && quota && needed * 1.05 > quota - usage) throw new DownloadError('Disk is full', 'disk');
}

async function checkMp4(file) {
  const head = new Uint8Array(await file.slice(4, 8).arrayBuffer());
  if (String.fromCharCode(...head) !== 'ftyp') throw new Error('The downloaded data is not a video file');
}

async function removeFiles(job) {
  const dir = await root;
  await Promise.all(job.files.splice(0).map((name) => dir.removeEntry(name).catch(() => {})));
}

async function runPlan(job, plan) {
  const done = plan.streams.map(() => 0);
  const sizes = plan.streams.map((s) => s.size);
  let reported = 0;
  const report = (text, percent) => {
    const known = sizes.every(Boolean);
    send({
      type: 'progress', key: job.key, run: job.run, text, percent, height: plan.height,
      received: done.reduce((a, b) => a + b, 0),
      total: known ? sizes.reduce((a, b) => a + b, 0) : 0,
    });
  };
  const percent = () => {
    // Until every size is known, weigh unknown streams (usually audio) lightly.
    const largest = Math.max(...sizes);
    const all = sizes.reduce((sum, s) => sum + (s || largest * 0.1), 0);
    return all ? Math.min(99, Math.floor((done.reduce((a, b) => a + b, 0) / all) * 100)) : 0;
  };
  const progress = (i) => (received, total) => {
    done[i] = received;
    sizes[i] = total || sizes[i];
    if (Date.now() - reported < 400) return;
    reported = Date.now();
    report('Downloading', percent());
  };
  const reconnecting = () => {
    if (Date.now() - reported < 400) return;
    reported = Date.now();
    report('Connection problem, reconnecting…', percent());
  };

  await checkSpace(plan);
  const files = [];
  for (let i = 0; i < plan.streams.length; i++) {
    files.push(await fetchStream(job, plan.streams[i], progress(i), reconnecting));
  }

  if (plan.type === 'merge') {
    report('Joining picture and sound…', null);
    const joined = await mux(files);
    return [{ blob: joined, suffix: '.mp4' }];
  }
  if (plan.type === 'single') {
    await checkMp4(files[0]);
    return [{ blob: new Blob([files[0]], { type: 'video/mp4' }), suffix: '.mp4' }];
  }
  return files.map((file, i) => {
    const mime = plan.streams[i].mime;
    const kind = mime.startsWith('video/') ? 'video' : 'audio';
    const extension = mime.endsWith('webm') ? 'webm' : 'mp4';
    return { blob: new Blob([file], { type: mime }), suffix: ` (${kind} only).${extension}` };
  });
}

async function run(job, name, plans) {
  const { key, run: id, abort } = job;
  await swept;
  let lastError;
  for (let i = 0; i < plans.length; i++) {
    try {
      send({
        type: 'progress', key, run: id, percent: 0,
        text: i ? 'Trying another version…' : 'Downloading',
      });
      const outputs = await runPlan(job, plans[i]);
      if (abort.signal.aborted) break;
      const files = outputs.map(({ blob, suffix }) => {
        const url = URL.createObjectURL(blob);
        job.urls.push(url);
        return { url, filename: `${name}${suffix}`, size: blob.size };
      });
      send({
        type: 'ready', key, run: id, files,
        height: plans[i].height,
        separate: plans[i].type === 'separate',
        reducedFrom: i > 0 && plans[0].height > plans[i].height ? plans[0].height : 0,
      });
      return; // files stay until the save is finished
    } catch (error) {
      lastError = error;
      console.warn(`Plan ${i + 1} (${plans[i].type}) failed:`, error);
      await removeFiles(job);
      // A lower quality will not fix a cancel, a full disk or a lost connection.
      if (abort.signal.aborted || error.code === 'disk' || error.code === 'network') break;
    }
  }
  await removeFiles(job);
  if (!abort.signal.aborted) {
    const code = /DRM/.test(lastError?.message) ? 'drm' : (lastError?.code ?? 'failed');
    send({ type: 'failed', key, run: id, code, message: lastError?.message ?? 'Unknown error' });
  }
}

async function release(id) {
  const job = jobs.get(id);
  if (!job) return;
  job.abort.abort();
  await job.done; // let writes stop before deleting what they wrote
  job.urls.forEach((url) => URL.revokeObjectURL(url));
  await removeFiles(job);
  jobs.delete(id);
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.target !== 'offscreen') return;
  if (message.type === 'start') {
    const { key, run: id, name, plans } = message.job;
    const job = { key, run: id, abort: new AbortController(), files: [], urls: [] };
    jobs.set(id, job);
    job.done = run(job, name, plans).catch((error) => {
      console.error(error);
      send({ type: 'failed', key, run: id, code: 'failed', message: error.message });
    });
    reply(true);
  } else if (message.type === 'release') {
    release(message.run).finally(() => reply(true));
    return true;
  } else if (message.type === 'has') {
    reply(jobs.has(message.run));
  }
});
