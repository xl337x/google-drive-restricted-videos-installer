// Fast, self-healing download: parallel ranged requests, each verified and retried.

export class DownloadError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code; // 'expired' | 'network' | 'disk' | 'cancelled'
  }
}

async function request(url, range, { signal, fetchImpl, idleMs }, onBytes) {
  const stall = new AbortController();
  let timer;
  const kick = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stall.abort(), idleMs);
  };
  kick();
  try {
    const res = await fetchImpl(url, {
      credentials: 'include',
      cache: 'no-store',
      headers: { Range: `bytes=${range[0]}-${range[1]}` },
      signal: signal ? AbortSignal.any([signal, stall.signal]) : stall.signal,
    });
    if ([401, 403, 404, 410].includes(res.status)) {
      throw new DownloadError(`Google refused the stream (HTTP ${res.status})`, 'expired');
    }
    if (res.status !== 200 && res.status !== 206) {
      throw new DownloadError(`HTTP ${res.status}`, 'network');
    }
    if (/text\/html|yt-ump/.test(res.headers.get('content-type') ?? '')) {
      throw new DownloadError('Google sent a web page instead of video', 'expired');
    }
    const parts = [];
    let length = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      kick();
      parts.push(value);
      length += value.length;
      onBytes?.(value.length);
    }
    const data = new Uint8Array(length);
    let at = 0;
    for (const part of parts) {
      data.set(part, at);
      at += part.length;
    }
    return { res, data };
  } finally {
    clearTimeout(timer);
  }
}

const cancelled = () => new DownloadError('Cancelled', 'cancelled');

/** Wait, but wake at once if cancelled. */
const pause = (ms, signal) =>
  new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish);
  });

/**
 * Connection trouble is waited out for as long as `patienceMs` passes without any
 * chunk arriving, so a dropped Wi-Fi does not throw away what is already saved.
 * An expired link is replaced through `link.renew`, keeping the same progress.
 */
async function retry(task, config, link, health) {
  const { signal, backoffMs, patienceMs, onRetry } = config;
  let refused = 0;
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw cancelled();
    const version = link.version;
    try {
      const result = await task(link.url);
      health.lastSuccess = Date.now();
      return result;
    } catch (error) {
      if (signal?.aborted) throw cancelled();
      if (error.code === 'expired') {
        // One plain retry covers a flaky server; after that ask for a new link.
        if (++refused >= 2) {
          if (!(await link.renew(version))) throw error;
          refused = 0;
        }
      } else if (Date.now() - health.lastSuccess > patienceMs) {
        throw error instanceof DownloadError ? error : new DownloadError(error.message, 'network');
      } else {
        onRetry?.();
      }
      await pause(Math.min(backoffMs * 2 ** attempt, 15000), signal);
    }
  }
}

/**
 * Download `url` into `writable` (anything with write({type, position, data})).
 * Resolves with the exact byte count; rejects rather than leave a partial file.
 */
export async function download(url, writable, options = {}) {
  const config = {
    chunkSize: 8 * 1024 * 1024,
    parallel: 4,
    backoffMs: 800,
    patienceMs: 10 * 60 * 1000,
    idleMs: 30000,
    fetchImpl: (...args) => fetch(...args),
    ...options,
  };
  const { chunkSize, onProgress } = config;

  const write = async (position, data) => {
    try {
      await writable.write({ type: 'write', position, data });
    } catch (error) {
      throw new DownloadError(`Could not write to disk: ${error.message}`, 'disk');
    }
  };

  // Ask for the first chunk and learn the total size from the reply.
  let received = 0;
  let total = config.size || 0;
  let sized = false; // the first reply fixes the size; later ones must agree
  const sameSize = (size) => {
    if (sized && size !== total) throw new DownloadError('The file changed during download', 'network');
    total = size;
    sized = true;
  };
  const health = { lastSuccess: Date.now() };
  let renewing = null;
  let renewedAt = -1;
  const link = {
    url,
    version: 0,
    // Shared by all workers: only one new link is requested at a time, and
    // only while the download is still moving forward.
    async renew(seen) {
      if (seen !== link.version) return true;
      renewing ??= (async () => {
        if (!config.refresh || received <= renewedAt) return false;
        renewedAt = received;
        const fresh = await config.refresh().catch(() => null);
        if (!fresh) return false;
        link.url = fresh;
        link.version++;
        health.lastSuccess = Date.now();
        return true;
      })().finally(() => (renewing = null));
      return renewing;
    },
  };

  const fetchChunk = async (from, start, end) => {
    let counted = 0;
    try {
      const result = await request(from, [start, end], config, (n) => {
        counted += n;
        received += n;
        onProgress?.(received, total);
      });
      const { res, data } = result;
      if (res.status === 200 && start > 0) throw new DownloadError('Server ignored the range', 'network');
      if (res.status === 206) {
        const range = res.headers.get('content-range')?.match(/bytes (\d+)-(\d+)\/(\d+)/);
        if (!range || Number(range[1]) !== start) throw new DownloadError('Wrong range returned', 'network');
        sameSize(Number(range[3]));
        if (data.length !== Math.min(end, total - 1) - start + 1) {
          throw new DownloadError('Incomplete chunk', 'network');
        }
      } else {
        const expected = Number(res.headers.get('content-length')) || total;
        if (expected && data.length !== expected) throw new DownloadError('Incomplete file', 'network');
        sameSize(data.length);
      }
      return data;
    } catch (error) {
      received -= counted;
      throw error;
    }
  };

  const first = await retry((from) => fetchChunk(from, 0, chunkSize - 1), config, link, health);
  if (!first.length) throw new DownloadError('Empty file', 'expired');
  await write(0, first);

  let next = first.length;
  const stop = new AbortController();
  config.signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
  let failure = null;

  const worker = async () => {
    while (!failure && next < total) {
      const start = next;
      const end = Math.min(start + chunkSize, total) - 1;
      next = end + 1;
      try {
        const data = await retry((from) => fetchChunk(from, start, end), config, link, health);
        await write(start, data);
      } catch (error) {
        failure ??= error;
        stop.abort();
      }
    }
  };
  await Promise.all(Array.from({ length: config.parallel }, worker));

  if (options.signal?.aborted) throw new DownloadError('Cancelled', 'cancelled');
  if (failure) throw failure;
  onProgress?.(total, total);
  return total;
}
