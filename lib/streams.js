// Pure logic: understand Drive's stream list and decide what to download.

const PLAYBACK = /^https:\/\/(?:content-workspacevideo-pa\.googleapis\.com|workspacevideo-pa\.clients6\.google\.com)\/.*\/media\/([\w-]+)\/playback/;

export const playbackId = (url) => String(url).match(PLAYBACK)?.[1] ?? null;

export function isGoogleUrl(url) {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === 'https:' && /(^|\.)(google\.com|googlevideo\.com|googleapis\.com)$/.test(hostname);
  } catch {
    return false;
  }
}

// Drop the parameters that make a player URL return only a slice (or a wrapped
// format). Edits the string directly so the signed parameters stay byte-identical.
export function cleanUrl(url) {
  const [base, query] = url.split('?');
  if (!query) return url;
  const drop = new Set(['range', 'rn', 'rbuf', 'ump', 'srfvp']);
  return `${base}?${query.split('&').filter((p) => !drop.has(p.split('=')[0])).join('&')}`;
}

function toStream(raw) {
  const meta = raw?.transcodeMetadata ?? {};
  if (!raw?.url || !isGoogleUrl(raw.url)) return null;
  return {
    url: raw.url,
    itag: Number(raw.itag) || 0,
    mime: String(meta.mimeType ?? '').split(';')[0],
    width: Number(meta.width) || 0,
    height: Number(meta.height) || 0,
    fps: Number(meta.videoFps) || 0,
    size: Number(meta.contentLength) || 0,
    videoCodec: meta.videoCodecString || '',
    audioCodec: meta.audioCodecString || '',
  };
}

/** Parse the playback API response body. Returns null if it holds no streams. */
export function parsePlayback(body) {
  let data;
  try {
    data = JSON.parse(String(body).replace(/^\)\]\}'\s*/, ''));
  } catch {
    return null;
  }
  const formats = data?.mediaStreamingData?.formatStreamingData;
  const list = (items) => (Array.isArray(items) ? items.map(toStream).filter(Boolean) : []);
  const progressive = list(formats?.progressiveTranscodes);
  const adaptive = list(formats?.adaptiveTranscodes);
  if (!progressive.length && !adaptive.length) return null;
  return { title: data.mediaMetadata?.title || '', progressive, adaptive };
}

// Standard Google format numbers, for requests that carry no other details.
const COMBINED = { 18: 360, 59: 480, 22: 720, 37: 1080 };
const SPLIT_HEIGHT = {
  160: 144, 133: 240, 134: 360, 135: 480, 136: 720, 298: 720, 137: 1080, 299: 1080,
  264: 1440, 266: 2160,
};

/** Describe a raw videoplayback request seen on the network (last-resort source). */
export function parseSniffed(url) {
  if (!isGoogleUrl(url) || !new URL(url).pathname.endsWith('/videoplayback')) return null;
  const q = new URL(url).searchParams;
  const mime = q.get('mime') ?? '';
  if (!/^(video|audio)\//.test(mime)) return null;
  const itag = Number(q.get('itag')) || 0;
  return {
    driveId: q.get('driveid'),
    stream: {
      url: cleanUrl(url),
      itag,
      mime,
      width: 0,
      height: COMBINED[itag] ?? SPLIT_HEIGHT[itag] ?? 0,
      fps: 0,
      size: Number(q.get('clen')) || 0,
      muxed: itag in COMBINED, // already has picture and sound
      videoCodec: '',
      audioCodec: '',
    },
  };
}

export function infoFromSniffed(streams) {
  const progressive = streams.filter((s) => s.muxed);
  const adaptive = streams.filter((s) => !s.muxed);
  const has = (kind) => adaptive.some((s) => s.mime.startsWith(kind));
  if (!progressive.length && !(has('video/') && has('audio/'))) return null;
  return { title: '', progressive, adaptive };
}

// Higher resolution first, then H.264 (plays everywhere), then more data.
const compatible = (s) => (/^avc/i.test(s.videoCodec) ? 1 : 0);
const byQuality = (a, b) =>
  b.height - a.height || b.fps - a.fps || compatible(b) - compatible(a) || b.size - a.size;

/**
 * Ordered list of ways to get one file, best first. The caller tries each until one works.
 *   single   - already contains picture and sound
 *   merge    - separate picture and sound, joined locally
 *   separate - formats that cannot be joined here; saved as two files
 */
export function makePlans(info) {
  const mp4 = (s, kind) => s.mime === `${kind}/mp4`;
  const progressive = [...info.progressive].sort(byQuality);
  const video = info.adaptive.filter((s) => mp4(s, 'video')).sort(byQuality)[0];
  const audio = info.adaptive.filter((s) => mp4(s, 'audio')).sort((a, b) => b.size - a.size || b.itag - a.itag)[0];

  const plans = progressive.slice(0, 2).map((s) => ({ type: 'single', height: s.height, streams: [s] }));
  if (video && audio) {
    const merge = { type: 'merge', height: video.height, streams: [video, audio] };
    // Merge only when it actually gives a sharper picture than a ready-made file.
    if (!plans.length || video.height > plans[0].height) plans.unshift(merge);
    else plans.push(merge);
  }
  if (!plans.length) {
    const pick = (kind) => info.adaptive.filter((s) => s.mime.startsWith(kind)).sort(byQuality)[0];
    const streams = [pick('video/'), pick('audio/')].filter(Boolean);
    if (streams.length === 2) plans.push({ type: 'separate', height: streams[0].height, streams });
  }
  return plans;
}

/**
 * Which video is on screen in a folder preview (no id in the address)?
 * Returns null rather than guess when the page names a different file.
 */
export function pickVideo(pageTitle, tab) {
  const onScreen = String(pageTitle || '').replace(/\s*-\s*Google Drive\s*$/i, '').trim();
  const videos = Object.entries(tab?.videos ?? {});
  const matches = videos.filter(([, v]) => v.info.title === onScreen).map(([id]) => id);
  if (matches.length) return matches.includes(tab.latest) ? tab.latest : matches.at(-1);
  const latest = tab?.latest ?? null;
  const namesAFile = /\.(mp4|m4v|mkv|mov|avi|webm|flv|wmv|mpe?g|3gp|ts)$/i.test(onScreen);
  if (namesAFile && tab?.videos?.[latest]?.info.title) return null;
  return latest;
}

export function safeName(title) {
  let name = String(title || '')
    .replace(/\s*-\s*Google Drive\s*$/i, '')
    .replace(/\.(mp4|m4v|mkv|mov|avi|webm|flv|wmv|mpe?g|3gp|ts)$/i, '')
    .replace(/\p{Cf}+/gu, '') // invisible formatting characters: Chrome rejects them
    .replace(/[<>:"/\\|?*~\p{Cc}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.~]+|[\s.]+$/g, '');
  // Some systems limit names by bytes, so non-Latin names must be cut earlier.
  const encoder = new TextEncoder();
  const letters = Array.from(name).slice(0, 120);
  while (encoder.encode(letters.join('')).length > 180) letters.pop();
  name = letters.join('').replace(/[\s.]+$/, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = `_${name}`;
  return name || 'drive-video';
}
