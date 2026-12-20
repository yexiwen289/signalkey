#!/usr/bin/env node
/**
 * 网易云音乐搜索 / 歌曲信息 / 下载 —— 独立脚本，无 Electron 依赖。
 *
 * 从 VibePhi (rpe-next) desktop/netease.cjs 提取，改为 Node 原生 fetch。
 * 用法：
 *   node netease.mjs search "关键词" [--limit 30] [--offset 0]
 *   node netease.mjs song <id> [--name 歌名] [--artist 歌手]
 *   node netease.mjs download <id> [--out 文件.mp3] [--name 歌名] [--artist 歌手]
 *   node netease.mjs auto "关键词" [--out 目录] [--index 0] [--no-lyric]
 *
 * 版权说明：本脚本仅从公开接口获取音频，供用户下载自己有权获取的内容用于本地娱乐。
 * 不内置、不分发任何音频或谱面。
 */
import { isIP } from 'node:net';
import { writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const TIMEOUT_MS = 30000;
const MAX_DOWNLOAD = 32 * 1024 * 1024;

const MUSIC_HEADERS = {
  Referer: 'https://music.163.com',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Cookie: 'appver=2.0.2; os=pc; osver=Windows%2010',
  Accept: 'application/json, text/plain, */*',
};
const DOWNLOAD_HEADERS = { Referer: 'https://music.163.com', 'User-Agent': MUSIC_HEADERS['User-Agent'] };
const GD_API = 'https://music-api.gdstudio.xyz/api.php';
const GD_SOURCES = ['netease'];
const GD_SOURCE_NAMES = { netease: '网易云备用库' };
const DEFAULT_COVER_TOKENS = ['6y-UleORITEDbvrOLV0Q8A==', '5639395138885805.jpg'];

const httpsify = value => typeof value === 'string' && value ? value.replace(/^http:\/\//i, 'https://') : null;
const text = (value, max = 300) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const isDefaultCover = value => typeof value === 'string' && DEFAULT_COVER_TOKENS.some(token => value.includes(token));
const clampInt = (value, min, max, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback;
};

function isPrivateHost(host) {
  const value = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
  const version = isIP(value);
  if (version === 4) {
    const parts = value.split('.').map(Number);
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168 || a === 192 && b === 0) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    return false;
  }
  if (version === 6) {
    const mapped = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateHost(mapped[1]);
    return value === '::1' || value === '::' || /^(fc|fd|fe[89ab])/.test(value);
  }
  return false;
}

function isAllowedNeteaseUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) return false;
  const host = url.hostname.toLowerCase();
  if (isPrivateHost(host)) return false;
  if (host === 'music.163.com') return true;
  return host.endsWith('.126.net') || host.endsWith('.netease.net');
}

const normalizeName = value => String(value || '').toLowerCase().replace(/[\s·・:：,，.。()（）\-_'"]/g, '');
const artistOverlap = (a, b) => {
  const setA = String(a || '').toLowerCase().split(/[\/、,，&]|feat\.?/i).map(s => normalizeName(s)).filter(Boolean);
  const setB = String(b || '').toLowerCase().split(/[\/、,，&]|feat\.?/i).map(s => normalizeName(s)).filter(Boolean);
  return setA.some(x => setB.some(y => x === y || x.includes(y) || y.includes(x)));
};

async function withFetch(url, options, use) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal, redirect: 'follow' });
    return await use(response);
  } catch (error) {
    if (controller.signal.aborted) throw Object.assign(Error('请求超时或已取消'), { timeout: true });
    throw error;
  } finally { clearTimeout(timer); }
}

async function parseJson(response, maxBytes) {
  const raw = await response.text();
  if (raw.length > maxBytes) throw Error('响应数据过大');
  try { return JSON.parse(raw); } catch { throw Error('接口返回格式无效'); }
}

function normalizeSong(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = Number(raw.id);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const artists = Array.isArray(raw.artists) ? raw.artists : [];
  const artist = artists.map(entry => text(entry?.name)).filter(Boolean).join(' / ') || text(raw.artist?.name) || '未知歌手';
  const album = raw.album && typeof raw.album === 'object' ? raw.album : {};
  const picUrl = httpsify(album.picUrl);
  const image = picUrl && !isDefaultCover(picUrl) ? picUrl : null;
  const albumId = Number(album.id);
  return {
    id, name: text(raw.name) || '未知歌曲', artist,
    album: text(album.name),
    albumId: Number.isSafeInteger(albumId) && albumId > 0 ? albumId : null,
    image, duration: Number(raw.duration) || 0,
  };
}

async function fetchCoverUrls(songs) {
  const pending = songs.filter(song => song && !song.image && Number.isSafeInteger(song.id) && song.id > 0);
  if (!pending.length) return;
  for (let i = 0; i < pending.length; i += 50) {
    const batch = pending.slice(i, i + 50);
    const ids = encodeURIComponent(JSON.stringify(batch.map(song => song.id)));
    try {
      const json = await withFetch('https://music.163.com/api/song/detail?ids=' + ids,
        { headers: MUSIC_HEADERS }, async response => response.ok ? parseJson(response, 4 * 1024 * 1024) : null);
      if (json?.code !== 200 || !Array.isArray(json.songs)) continue;
      const byId = new Map(json.songs.map(detail => [Number(detail?.id), detail]));
      for (const song of batch) {
        const detail = byId.get(song.id);
        const picUrl = httpsify(detail?.album?.picUrl);
        if (picUrl && !isDefaultCover(picUrl)) song.image = picUrl;
      }
    } catch { /* 单批失败不影响整体 */ }
  }
}

export async function search(payload = {}) {
  const keyword = text(payload.keyword, 200);
  if (!keyword) throw Error('搜索关键词无效');
  const limit = clampInt(payload.limit, 1, 100, 30);
  const offset = clampInt(payload.offset, 0, 100000, 0);
  const url = 'https://music.163.com/api/search/get/web?s=' + encodeURIComponent(keyword) +
    '&type=1&offset=' + offset + '&limit=' + limit + '&csrf_token=';
  const json = await withFetch(url, { headers: MUSIC_HEADERS }, async response => {
    if (!response.ok) throw Error('搜索失败（HTTP ' + response.status + '）');
    return parseJson(response, 4 * 1024 * 1024);
  });
  if (json.code !== 200) throw Error(text(json.msg, 100) || '搜索失败');
  const songs = (Array.isArray(json.result?.songs) ? json.result.songs : []).map(normalizeSong).filter(Boolean);
  await fetchCoverUrls(songs);
  return { ok: true, songs };
}

async function getUrl(id) {
  const endpoints = [
    'https://music.163.com/api/song/enhance/player/url?id=' + id + '&ids=%5B' + id + '%5D&br=320000&csrf_token=',
    'https://music.163.com/api/song/enhance/player/url/v1?id=' + id + '&ids=%5B' + id + '%5D&level=excellent&csrf_token=',
  ];
  for (const endpoint of endpoints) {
    try {
      const json = await withFetch(endpoint, { headers: MUSIC_HEADERS }, async response => {
        if (!response.ok) return null;
        return parseJson(response, 2 * 1024 * 1024);
      });
      if (!json || json.code !== 200 || !Array.isArray(json.data)) continue;
      const detail = json.data.find(entry => Number(entry?.id) === id) || json.data[0];
      const url = httpsify(detail?.url);
      if (url && isAllowedNeteaseUrl(url)) return url;
    } catch { /* 尝试下一个端点 */ }
  }
  return null;
}

const fallbackIssued = new Map();
const FALLBACK_TTL = 10 * 60 * 1000;
function rememberFallbackUrl(url) {
  const now = Date.now();
  for (const [key, at] of fallbackIssued) if (now - at > FALLBACK_TTL) fallbackIssued.delete(key);
  while (fallbackIssued.size >= 50) fallbackIssued.delete(fallbackIssued.keys().next().value);
  fallbackIssued.set(url, now);
}

function gdUrl(source, params) {
  const query = new URLSearchParams({ source, types: params.types, br: '320' });
  if (params.types === 'search') {
    query.set('name', params.name);
    query.set('count', String(params.count ?? 20));
    query.set('pages', '1');
  } else {
    query.set('id', params.id);
    query.set('br', params.br ?? '320');
  }
  return GD_API + '?' + query.toString();
}

async function gdJson(source, params) {
  return withFetch(gdUrl(source, params), {
    headers: { Accept: 'application/json', Referer: 'https://music.gdstudio.xyz', 'User-Agent': MUSIC_HEADERS['User-Agent'] },
  }, async response => response.ok ? parseJson(response, 2 * 1024 * 1024) : null);
}

async function fallbackUrl(name, artist) {
  const songName = text(name, 120);
  if (!songName) return null;
  const keyword = [songName, text(artist, 120)].filter(Boolean).join(' ');
  const wantName = normalizeName(songName);
  for (const source of GD_SOURCES) {
    try {
      const list = await gdJson(source, { types: 'search', name: keyword, count: 20 });
      if (!Array.isArray(list) || !list.length) continue;
      const items = list.map(item => ({
        id: String(item?.id ?? ''), name: text(item?.name, 200),
        artist: Array.isArray(item?.artist) ? item.artist.join(' / ') : text(item?.artist, 200),
      })).filter(item => item.id && item.name);
      const matched = items.find(item => normalizeName(item.name) === wantName && artistOverlap(item.artist, artist))
        || items.find(item => normalizeName(item.name) === wantName || normalizeName(item.name).includes(wantName) || wantName.includes(normalizeName(item.name)));
      if (!matched) continue;
      const detail = await gdJson(source, { types: 'url', id: matched.id, br: '320' });
      const rawUrl = httpsify(detail?.url);
      if (!rawUrl) continue;
      let parsed;
      try { parsed = new URL(rawUrl); } catch { continue; }
      if (parsed.protocol !== 'https:' || isPrivateHost(parsed.hostname.toLowerCase())) continue;
      rememberFallbackUrl(rawUrl);
      return { url: rawUrl, source, name: matched.name, artist: matched.artist };
    } catch { /* 该源失败，尝试下一个 */ }
  }
  return null;
}

export async function song(payload = {}) {
  const id = Number(payload.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw Error('歌曲 ID 无效');
  let url = await getUrl(id);
  let source = 'netease';
  let sourceNote = null;
  if (!url) {
    const fallback = await fallbackUrl(payload.name, payload.artist);
    if (!fallback) throw Error('无法获取播放地址（官方接口受限，备用音源也未找到可下载版本）');
    url = fallback.url;
    source = fallback.source;
    sourceNote = `官方音源受限，已改用备用音源（${GD_SOURCE_NAMES[fallback.source] || fallback.source}）`;
  }
  let image = httpsify(payload.image);
  if (!image || isDefaultCover(image)) {
    try {
      const json = await withFetch('https://music.163.com/api/song/detail?ids=%5B' + id + '%5D',
        { headers: MUSIC_HEADERS }, async response => response.ok ? parseJson(response, 2 * 1024 * 1024) : null);
      const picUrl = httpsify(json?.songs?.[0]?.album?.picUrl);
      if (picUrl && !isDefaultCover(picUrl)) image = picUrl;
    } catch { /* 封面补全失败不影响主流程 */ }
  }
  let lyric = null;
  try {
    const json = await withFetch('https://music.163.com/api/song/lyric?id=' + id + '&lv=1&kv=1&tv=-1',
      { headers: MUSIC_HEADERS }, async response => response.ok ? parseJson(response, 4 * 1024 * 1024) : null);
    if (typeof json?.lrc?.lyric === 'string') lyric = json.lrc.lyric.slice(0, 200000);
  } catch { /* 歌词失败不影响主流程 */ }
  return {
    ok: true, id,
    name: text(payload.name) || '', artist: text(payload.artist) || '', album: text(payload.album) || '',
    image: image || null, url, source,
    ...(sourceNote ? { sourceNote } : {}),
    ...(lyric ? { lyric } : {}),
  };
}

/** 下载音频到内存，返回 { name, mime, bytes }。 */
export async function download(payload = {}, onProgress = () => {}) {
  const rawUrl = payload.url;
  const fallbackIssuedAt = typeof rawUrl === 'string' ? fallbackIssued.get(rawUrl) : undefined;
  if (!isAllowedNeteaseUrl(rawUrl) && fallbackIssuedAt === undefined) throw Error('下载链接无效或不安全');
  if (fallbackIssuedAt !== undefined && Date.now() - fallbackIssuedAt > FALLBACK_TTL) throw Error('备用音源下载链接已过期，请重新点歌');
  const name = text(payload.name, 200) || 'download';
  return withFetch(rawUrl, { headers: DOWNLOAD_HEADERS }, async response => {
    const finalUrl = response.url || rawUrl;
    if (isAllowedNeteaseUrl(finalUrl || rawUrl)) { /* 网易白名单 */ }
    else if (fallbackIssued.has(rawUrl) && fallbackIssuedAt !== undefined) {
      let parsed;
      try { parsed = new URL(String(finalUrl || rawUrl)); } catch { throw Error('下载链接被重定向到无效地址'); }
      if (parsed.protocol !== 'https:' || isPrivateHost(parsed.hostname.toLowerCase())) throw Error('下载链接被重定向到不安全地址');
    } else throw Error('下载链接被重定向到不安全地址');
    if (!response.ok) throw Error('下载失败（HTTP ' + response.status + '）');
    const mime = text((response.headers.get('content-type') || '').split(';')[0], 100) || 'application/octet-stream';
    if (!response.body?.getReader) throw Error('下载失败：无法读取文件内容');
    const lengthHeader = Number(response.headers.get('content-length'));
    const known = Number.isFinite(lengthHeader) && lengthHeader > 0 ? lengthHeader : 0;
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0, lastReport = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_DOWNLOAD) throw Error('文件过大（超过 32MB）');
        chunks.push(value);
        if (total - lastReport >= 65536 || !lastReport) { lastReport = total; onProgress(total, known || total); }
      }
    } finally { reader.releaseLock(); }
    onProgress(total, known || total);
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return { ok: true, name, mime, bytes };
  });
}

/** 一键：搜索 → 选曲 → 下载音频到目录。 */
export async function auto(keyword, options = {}) {
  const { songs } = await search({ keyword, limit: options.limit ?? 30 });
  if (!songs.length) throw Error('未找到歌曲');
  const index = clampInt(options.index, 0, songs.length - 1, 0);
  const picked = songs[index];
  const info = await song({ id: picked.id, name: picked.name, artist: picked.artist, image: picked.image });
  const outDir = options.out ?? process.cwd();
  await mkdir(outDir, { recursive: true });
  const safeName = (picked.name || String(picked.id)).replace(/[\\/:*?"<>|]/g, '_').slice(0, 120);
  const result = await download(info, (loaded, total) => {
    if (options.quiet) return;
    process.stderr.write(`\r下载 ${safeName}: ${(loaded / 1024 / 1024).toFixed(2)}MB / ${(total / 1024 / 1024).toFixed(2)}MB`);
  });
  if (!options.quiet) process.stderr.write('\n');
  const ext = result.mime.includes('mpeg') ? 'mp3' : result.mime.includes('mp4') ? 'm4a' : 'bin';
  const audioPath = join(outDir, `${safeName}.${ext}`);
  await writeFile(audioPath, result.bytes);
  return { song: { id: picked.id, name: picked.name, artist: picked.artist }, source: info.source, files: [audioPath] };
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      const next = rest[i + 1];
      if (next && !next.startsWith('--')) { options[key] = next; i++; }
      else options[key] = true;
    } else positional.push(arg);
  }
  return { command, positional, options };
}

function print(value, pretty = true) {
  const clone = { ...value };
  if (clone.bytes instanceof Uint8Array) clone.bytes = `[${clone.bytes.length} bytes]`;
  console.log(JSON.stringify(clone, null, pretty ? 2 : 0));
}

async function cli() {
  const { command, positional, options } = parseArgs(process.argv.slice(2));
  if (!command || ['-h', '--help', 'help'].includes(command)) {
    console.log(`用法：
  node netease.mjs search "关键词" [--limit 30] [--offset 0]
  node netease.mjs song <id> [--name 歌名] [--artist 歌手]
  node netease.mjs download <id> [--out 文件.mp3] [--name 歌名] [--artist 歌手]
  node netease.mjs auto "关键词" [--out 目录] [--index 0]`);
    return;
  }
  if (command === 'search') {
    const result = await search({ keyword: positional.join(' '), limit: options.limit, offset: options.offset });
    print({ ...result, songs: result.songs.map(s => ({ ...s, image: s.image ? '有封面' : null })) });
  } else if (command === 'song') {
    print(await song({ id: positional[0], name: options.name, artist: options.artist }));
  } else if (command === 'download') {
    const info = await song({ id: positional[0], name: options.name, artist: options.artist });
    const result = await download(info, (loaded, total) => {
      process.stderr.write(`\r下载: ${(loaded / 1024 / 1024).toFixed(2)}MB / ${(total / 1024 / 1024).toFixed(2)}MB`);
    });
    process.stderr.write('\n');
    const out = options.out || `${result.name}.${result.mime.includes('mpeg') ? 'mp3' : 'm4a'}`;
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, result.bytes);
    let cover = null;
    if (options.cover && info.image) {
      try {
        const buf = await withFetch(info.image, { headers: DOWNLOAD_HEADERS }, async (res) =>
          res.ok ? new Uint8Array(await res.arrayBuffer()) : null);
        if (buf) { await writeFile(options.cover, buf); cover = options.cover; }
      } catch { /* 封面失败不影响音频 */ }
    }
    print({ ok: true, out, bytes: result.bytes.length, source: info.source, cover,
      ...(info.sourceNote ? { sourceNote: info.sourceNote } : {}) });
  } else if (command === 'auto') {
    print(await auto(positional.join(' '), options));
  } else throw Error('未知命令：' + command);
}

if (process.argv[1] && import.meta.url === new URL('file://' + process.argv[1].replace(/\\/g, '/')).href) {
  cli().catch(error => { console.error('错误：' + error.message); process.exitCode = 1; });
}
