// M3U playlists as a source of channels. A playlist (a link that is fetched again now and then, or a file) lists
// live channels; the ones picked become ordinary channel rows whose options.live = { playlist, key } says which
// entry they carry. The stream URLs stay in the playlist's own table: they often hold a user name and password,
// and a provider that changes them only needs the playlist refreshed.
//
// The guide comes from the playlist's XMLTV file when it has one; hours it doesn't cover read just "Live".
import { createGunzip } from 'node:zlib';
import { Readable } from 'node:stream';
import { DateTime } from 'luxon';
import { store } from './db.js';
import { config, log, redact, VERSION } from './config.js';
import { decodeText } from './news.js';

const UA = `BasicCable/${VERSION}`;
const HOUR = 3600e3;
const PLAYLIST_TTL = 12 * HOUR;
const GUIDE_TTL = 6 * HOUR;
const RETRY_MS = 30 * 60000; // after a failed refresh
const FETCH_TIMEOUT_MS = 30000;
const GUIDE_TIMEOUT_MS = 5 * 60000;
const PLAYLIST_MAX_BYTES = 50 * 1048576;
const GUIDE_MAX_BYTES = 1024 * 1048576; // unpacked; it is read as a stream and only the picked channels are kept
const ELEMENT_MAX_CHARS = 1048576; // one <programme>; anything longer isn't XMLTV

const fail = (message, status = 400) => Object.assign(new Error(message), { status });

// ---------------------------------------------------------------------------
// the M3U file

const FILE_RE = /\.(mp4|mkv|avi|m4v|mov|wmv|webm|mp3|flac)$/i;

/** Films and episodes, which many playlists carry beside their channels: they are files, not live streams. */
function isFile(url) {
  const { pathname } = new URL(url);
  return FILE_RE.test(pathname) || /^\/(movie|series)\//.test(pathname);
}

/** "http://host/x|User-Agent=A&Referer=B" (Kodi's way to add headers) -> { url, headers }. */
function splitHeaders(line) {
  const at = line.indexOf('|');
  if (at < 0) return { url: line, headers: {} };
  return { url: line.slice(0, at), headers: Object.fromEntries(new URLSearchParams(line.slice(at + 1))) };
}

/**
 * Parse an M3U playlist into { entries: [{ key, name, url, logo, grp, tvg_id, headers }], guideUrl, skipped }.
 * `base` is the playlist's own URL, for relative links; a link straight to one HLS stream is a playlist of one.
 * `skipped` counts entries that can't be channels: files, DRM-protected streams and non-HTTP links.
 */
export function parseM3u(text, { base = '', name = '' } = {}) {
  const doc = String(text || '').replace(/^\uFEFF/, '');
  if (!/^\s*#EXT(M3U|INF)/.test(doc)) throw fail("That isn't an M3U playlist");
  const skipped = { files: 0, drm: 0, other: 0 };
  if (/^#EXT-X-(STREAM-INF|TARGETDURATION|MEDIA-SEQUENCE)/m.test(doc)) {
    if (!base) throw fail('That file is a single video stream, not a list of channels. Add its link instead.');
    const only = name || new URL(base).hostname;
    return { entries: [{ key: 'stream', name: only, url: base, logo: '', grp: '', tvg_id: '', headers: {} }], guideUrl: '', skipped };
  }
  const entries = [];
  const keys = new Map(); // key -> times seen
  let guideUrl = '';
  let cur = null;
  let headers = {};
  let grp = '';
  let drm = false;
  for (const raw of doc.split(/\r?\n|\r/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      if (/^#EXTM3U/i.test(line)) guideUrl ||= (line.match(/(?:x-tvg-url|url-tvg|tvg-url)="([^"]*)"/i)?.[1] || '').split(',')[0].trim();
      else if (/^#EXTINF:/i.test(line)) {
        const attrs = {};
        // Attributes go first, so a comma inside one ("News, Local") isn't taken for the start of the name.
        const rest = line.slice(8).replace(/([\w-]+)="([^"]*)"/g, (_m, k, v) => { attrs[k.toLowerCase()] = v.trim(); return ''; });
        const comma = rest.indexOf(',');
        cur = { attrs, title: comma >= 0 ? rest.slice(comma + 1).trim() : '' };
      } else if (/^#EXTGRP:/i.test(line)) grp = line.slice(8).trim();
      else if (/^#EXTVLCOPT:/i.test(line)) {
        const m = line.slice(11).match(/^http-(user-agent|referrer|origin)=(.*)$/i);
        if (m) headers[{ 'user-agent': 'User-Agent', referrer: 'Referer', origin: 'Origin' }[m[1].toLowerCase()]] = m[2].trim();
      } else if (/^#KODIPROP:.*license_(type|key)/i.test(line)) drm = true;
      continue;
    }
    const a = cur?.attrs || {};
    const link = splitHeaders(line);
    let url = null;
    try { url = new URL(link.url, base || undefined); } catch { /* not a link */ }
    if (!url || !/^https?:$/.test(url.protocol)) skipped.other++;
    else if (drm) skipped.drm++;
    else if (isFile(url)) skipped.files++;
    else {
      const title = decodeText(cur?.title || a['tvg-name'] || '') || url.hostname;
      const id = (a['tvg-id'] || '').trim();
      let key = `${id}|${title}`.toLowerCase();
      const seen = (keys.get(key) || 0) + 1; // the same channel twice, usually a backup feed
      keys.set(key, seen);
      if (seen > 1) key += `|${seen}`;
      entries.push({
        key, name: title, url: url.href, logo: /^https?:\/\//i.test(a['tvg-logo'] || '') ? a['tvg-logo'] : '',
        grp: decodeText(a['group-title'] || grp), tvg_id: id, headers: { ...headers, ...link.headers },
      });
    }
    cur = null;
    headers = {};
    grp = '';
    drm = false;
  }
  return { entries, guideUrl, skipped };
}

// ---------------------------------------------------------------------------
// the XMLTV guide

/** "20261223190000 -0600" -> epoch ms; no offset means UTC. Null when it isn't a time. */
export function xmltvTime(s) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*(?:([+-])(\d{2}):?(\d{2}))?/.exec(String(s || '').trim());
  if (!m) return null;
  const utc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  return m[7] ? utc - (m[7] === '-' ? -1 : 1) * (+m[8] * 60 + +m[9]) * 60000 : utc;
}

const attr = (tag, name) => decodeText(tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`))?.slice(1).find((v) => v != null) || '');
const element = (body, name) => decodeText(body.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`))?.[1] || '');
const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Read an XMLTV document from an (async) iterable of text, keeping the programmes of the `wanted` entries
 * ([{ key, tvg_id, name }]) that overlap [from, to). An entry matches by its tvg-id, or without a match by the name the
 * guide gives the channel. Resolves to [{ key, start, end, title, subtitle, description, icon }].
 */
export async function readXmltv(chunks, wanted, { from, to }) {
  const byId = new Map(); // XMLTV channel id -> entry keys
  const add = (id, key) => { if (!byId.has(id)) byId.set(id, new Set()); byId.get(id).add(key); };
  for (const w of wanted) if (w.tvg_id) add(w.tvg_id.toLowerCase(), w.key);
  const byName = new Map(wanted.map((w) => [norm(w.name), w]));
  const named = new Map(); // entry key -> id found through its name
  const out = [];
  const seen = new Set(); // keys with programmes
  const take = (tag, kind, body) => {
    if (kind === 'channel') {
      const id = attr(tag, 'id').toLowerCase();
      for (const [, n] of body.matchAll(/<display-name(?:\s[^>]*)?>([\s\S]*?)<\/display-name>/g)) {
        const w = byName.get(norm(decodeText(n)));
        if (w && id !== w.tvg_id?.toLowerCase() && !named.has(w.key)) { named.set(w.key, id); add(id, w.key); }
      }
      return;
    }
    const id = attr(tag, 'channel').toLowerCase();
    const keys = byId.get(id);
    if (!keys) return;
    const start = xmltvTime(attr(tag, 'start'));
    const end = xmltvTime(attr(tag, 'stop'));
    if (start == null || (end != null && end <= start) || start >= to || (end ?? start + 24 * HOUR) <= from) return;
    const p = {
      start, end, title: element(body, 'title') || 'Live', subtitle: element(body, 'sub-title'), description: element(body, 'desc').slice(0, 2000),
      icon: attr(body.match(/<icon\b[^>]*>/)?.[0] || '', 'src'),
    };
    for (const key of keys) {
      const byTvgId = named.get(key) !== id;
      if (byTvgId) seen.add(key);
      out.push({ key, byTvgId, ...p });
    }
  };
  let buf = '';
  for await (const chunk of chunks) {
    buf += chunk;
    for (;;) {
      const at = buf.search(/<(?:channel|programme)[\s>]/);
      if (at < 0) { buf = buf.slice(-12); break; } // room for a tag cut in two
      const kind = buf[at + 1] === 'c' ? 'channel' : 'programme';
      const close = `</${kind}>`;
      const end = buf.indexOf(close, at);
      if (end < 0) {
        buf = buf.slice(at);
        if (buf.length > ELEMENT_MAX_CHARS) throw new Error('not an XMLTV guide');
        break;
      }
      const open = buf.indexOf('>', at);
      take(buf.slice(at, open + 1), kind, buf.slice(open + 1, end));
      buf = buf.slice(end + close.length);
    }
  }
  // The name only stands in when the tvg-id led nowhere. A programme without an end runs until the next one.
  const kept = out.filter((p) => p.byTvgId || !seen.has(p.key)).sort((a, b) => a.start - b.start);
  const open = new Map();
  for (const p of kept) {
    const prev = open.get(p.key);
    if (prev && prev.end == null) prev.end = p.start;
    open.set(p.key, p);
  }
  return kept.map(({ byTvgId, ...p }) => ({ ...p, end: p.end ?? p.start + HOUR })).filter((p) => p.end > p.start);
}

// ---------------------------------------------------------------------------
// fetching

/** A link the user typed: http(s) only. Returns it normalised, or throws. */
function httpUrl(input, what) {
  let u;
  try { u = new URL(String(input || '').trim()); } catch { throw fail(`${what} isn't a valid link`); }
  if (!/^https?:$/.test(u.protocol)) throw fail(`${what} must start with http:// or https://`);
  return u.href;
}

async function get(url, timeoutMs) {
  const u = new URL(url);
  const headers = { 'user-agent': UA };
  if (u.username || u.password) { // fetch refuses links with a login in them
    headers.authorization = `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}`;
    u.username = u.password = '';
  }
  const res = await fetch(u, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`the server answered HTTP ${res.status}`);
  return res;
}

const reason = (e) => redact(e.name === 'TimeoutError' ? "the server didn't answer in time" : e.cause?.code ? `couldn't connect (${e.cause.code})` : e.message);

async function fetchPlaylist(url) {
  try {
    const res = await get(url, FETCH_TIMEOUT_MS);
    const parts = [];
    let size = 0;
    for await (const part of res.body) {
      size += part.length;
      // A link straight to a video stream never ends: look at the first bytes before reading on.
      if (!parts.length && !/^(\uFEFF)?\s*#EXT/.test(Buffer.from(part).toString('utf8'))) throw new Error("that link isn't an M3U playlist");
      if (size > PLAYLIST_MAX_BYTES) throw new Error('the playlist is larger than 50 MB');
      parts.push(part);
    }
    return { text: Buffer.concat(parts).toString('utf8'), base: res.url || url };
  } catch (e) {
    throw fail(`Couldn't load the playlist: ${reason(e)}`);
  }
}

/** The text of an XMLTV file, unpacked when it's gzipped (whatever its name or content type says). */
async function* guideText(res) {
  const body = Readable.fromWeb(res.body);
  const it = body[Symbol.asyncIterator]();
  const first = await it.next();
  if (first.done) return;
  const all = (async function* rest() { yield first.value; yield* { [Symbol.asyncIterator]: () => it }; })();
  const gz = first.value[0] === 0x1f && first.value[1] === 0x8b;
  const src = Readable.from(all);
  const bytes = gz ? src.compose(createGunzip()) : src;
  const decoder = new TextDecoder();
  let size = 0;
  for await (const chunk of bytes) {
    size += chunk.length;
    if (size > GUIDE_MAX_BYTES) throw new Error('the guide is too large');
    yield decoder.decode(chunk, { stream: true });
  }
}

// ---------------------------------------------------------------------------
// stored playlists

const getRow = (id) => store.get('SELECT * FROM playlists WHERE id = ?', Number(id));

export function requirePlaylist(id) {
  const p = getRow(id);
  if (!p) throw fail('No such playlist', 404);
  return p;
}

/** options.live of a channel that carries a playlist entry: { playlist, key }; null for any other channel. */
export const liveOf = (channel) => channel?.options?.live || null;

const channelsOf = (playlistId) => store.listChannels().filter((c) => liveOf(c)?.playlist === Number(playlistId));

/** The playlist entry a channel plays, or null when its playlist is gone. */
export function liveEntry(channel) {
  const l = liveOf(channel);
  return (l && store.get('SELECT * FROM playlist_entries WHERE playlist_id = ? AND key = ?', l.playlist, l.key)) || null;
}

/** A starting channel as typed: a number, or null when left empty. */
function startNumber(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 99999) throw fail('The starting channel must be a whole number from 1 to 99999');
  return n;
}

/** Number a playlist's channels again from `start`, in the order they are in, around the numbers others have. */
function renumber(id, start) {
  const own = channelsOf(id);
  const ids = new Set(own.map((c) => c.id));
  const taken = new Set(store.listChannels().filter((c) => !ids.has(c.id)).map((c) => c.number));
  let n = start;
  for (const c of own) {
    while (taken.has(n)) n++;
    store.updateChannel(c.id, { number: n++ });
  }
}

/** What the web UI shows. Links stay on the server (they may hold a password), so only the host is named. */
export function publicPlaylist(p) {
  const host = (u) => { try { return new URL(u).host; } catch { return ''; } };
  return {
    id: p.id, name: p.name, host: host(p.url), guideHost: host(p.guide_url || p.own_guide_url), customGuide: !!p.guide_url,
    entries: store.get('SELECT COUNT(*) AS n FROM playlist_entries WHERE playlist_id = ? AND missing = 0', p.id).n,
    channels: channelsOf(p.id).map((c) => ({ id: c.id, number: c.number, name: c.name, missing: !!liveEntry(c)?.missing })),
    startNumber: p.start_number, skipped: p.skipped, fetchedAt: p.fetched_at, error: p.error, guideAt: p.guide_at, guideError: p.guide_error,
  };
}

export const listPlaylists = () => store.all('SELECT * FROM playlists ORDER BY name COLLATE NOCASE, id').map(publicPlaylist);

/** A page of a playlist's entries: { total, groups, entries: [{ key, name, group, logo, channel }] }. */
export function browsePlaylist(id, { q = '', group = '', skip = 0, limit = 100 } = {}) {
  const p = requirePlaylist(id);
  const where = ['playlist_id = ?', 'missing = 0'];
  const args = [p.id];
  for (const word of String(q).trim().split(/\s+/).filter(Boolean).slice(0, 8)) {
    where.push("name LIKE ? ESCAPE '\\'");
    args.push(`%${word.replace(/[\\%_]/g, '\\$&')}%`);
  }
  if (group) { where.push('grp = ?'); args.push(String(group)); }
  const used = new Map(channelsOf(p.id).map((c) => [liveOf(c).key, c.number]));
  const sql = `FROM playlist_entries WHERE ${where.join(' AND ')}`;
  return {
    total: store.get(`SELECT COUNT(*) AS n ${sql}`, ...args).n,
    groups: store.all("SELECT grp AS name, COUNT(*) AS count FROM playlist_entries WHERE playlist_id = ? AND missing = 0 AND grp != '' GROUP BY grp ORDER BY MIN(pos)", p.id),
    entries: store.all(`SELECT key, name, grp, logo ${sql} ORDER BY pos LIMIT ? OFFSET ?`, ...args, Math.min(500, Math.max(1, Number(limit) || 100)), Math.max(0, Number(skip) || 0))
      .map((e) => ({ key: e.key, name: e.name, group: e.grp, logo: e.logo, channel: used.get(e.key) ?? null })),
  };
}

/** Replace a playlist's entries. One a channel plays that is gone from the list stays, marked missing. */
function saveEntries(id, { entries, guideUrl, skipped }) {
  const used = new Set(channelsOf(id).map((c) => liveOf(c).key));
  const now = new Set(entries.map((e) => e.key));
  // Renamed by the provider: the same tvg-id, when only one entry has it, is still the same channel.
  const byTvg = new Map();
  for (const e of entries) if (e.tvg_id) byTvg.set(e.tvg_id, byTvg.has(e.tvg_id) ? null : e);
  const gone = [...used].filter((k) => !now.has(k)).map((k) => store.get('SELECT * FROM playlist_entries WHERE playlist_id = ? AND key = ?', id, k)).filter(Boolean);
  store.tx(() => {
    store.run('DELETE FROM playlist_entries WHERE playlist_id = ?', id);
    const ins = store.db.prepare('INSERT INTO playlist_entries(playlist_id, key, pos, name, url, logo, grp, tvg_id, headers, missing) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    entries.forEach((e, i) => ins.run(id, e.key, i, e.name, e.url, e.logo, e.grp, e.tvg_id, JSON.stringify(e.headers), 0));
    for (const old of gone) {
      const e = byTvg.get(old.tvg_id);
      if (e && !used.has(e.key)) {
        for (const c of channelsOf(id)) if (liveOf(c).key === old.key) store.updateChannel(c.id, { options: { live: { playlist: id, key: e.key } } });
      } else ins.run(id, old.key, entries.length, old.name, old.url, old.logo, old.grp, old.tvg_id, JSON.stringify(old.headers), 1);
    }
    store.run("UPDATE playlists SET own_guide_url = ?, skipped = ?, fetched_at = ?, error = '' WHERE id = ?", guideUrl, skipped.files + skipped.drm + skipped.other, Date.now(), id);
  });
}

const why = ({ files, drm, other }) => {
  const parts = [files && `${files} files`, drm && `${drm} DRM-protected`, other && `${other} with unsupported links`].filter(Boolean);
  return parts.length ? `No live channels in that playlist (skipped: ${parts.join(', ')})` : 'No channels in that playlist';
};

async function load({ url, body, name }) {
  const src = url ? await fetchPlaylist(url) : { text: body, base: '' };
  const parsed = parseM3u(src.text, { base: src.base, name });
  if (!parsed.entries.length) throw fail(why(parsed.skipped));
  // The link as given, not where it redirected to: that address may be good for a few minutes only.
  if (parsed.entries[0].key === 'stream') parsed.entries[0].url = url;
  return parsed;
}

/** Add a playlist from a link or from the text of an M3U file: { name, url | text, guideUrl, startNumber }. */
export async function addPlaylist(b) {
  const url = b.url ? httpUrl(b.url, 'The playlist link') : '';
  const body = url ? '' : String(b.text || '');
  if (!url && !body.trim()) throw fail('Paste a playlist link or choose an M3U file');
  if (url && store.get('SELECT id FROM playlists WHERE url = ?', url)) throw fail('That playlist is already here', 409);
  const guide = b.guideUrl ? httpUrl(b.guideUrl, 'The guide link') : '';
  const name = String(b.name || '').trim().slice(0, 80) || (url ? new URL(url).hostname : 'Playlist');
  const start = startNumber(b.startNumber);
  const parsed = await load({ url, body, name });
  const { lastInsertRowid } = store.run('INSERT INTO playlists(name, url, body, guide_url, start_number) VALUES (?, ?, ?, ?, ?)', name, url, body, guide, start);
  saveEntries(Number(lastInsertRowid), parsed);
  return getRow(lastInsertRowid);
}

/**
 * Change a playlist's name, link, file, guide link or starting channel; an empty guide link goes back to the
 * playlist's own. A new starting channel moves the channels already made from it there too.
 */
export async function updatePlaylist(id, b) {
  const p = requirePlaylist(id);
  const next = { ...p };
  if (b.name !== undefined) next.name = String(b.name).trim().slice(0, 80) || p.name;
  if (b.url) { next.url = httpUrl(b.url, 'The playlist link'); next.body = ''; }
  else if (b.text) { next.body = String(b.text); next.url = ''; }
  if (b.guideUrl !== undefined) next.guide_url = b.guideUrl ? httpUrl(b.guideUrl, 'The guide link') : '';
  if (b.startNumber !== undefined) next.start_number = startNumber(b.startNumber);
  const parsed = b.url || b.text ? await load(next) : null;
  store.run('UPDATE playlists SET name = ?, url = ?, body = ?, guide_url = ?, start_number = ?, guide_at = 0 WHERE id = ?', next.name, next.url, next.body, next.guide_url, next.start_number, p.id);
  if (parsed) saveEntries(p.id, parsed);
  if (next.start_number && next.start_number !== p.start_number) store.tx(() => renumber(p.id, next.start_number));
  return getRow(p.id);
}

export function deletePlaylist(id) {
  store.run('DELETE FROM playlists WHERE id = ?', requirePlaylist(id).id);
}

export { channelsOf as playlistChannels };

const refreshing = new Map(); // playlist id -> the refresh under way

/** Fetch a playlist's link again. Failing leaves the entries as they were, and says so on the playlist. */
export function refreshPlaylist(id) {
  if (refreshing.has(id)) return refreshing.get(id);
  const job = (async () => {
    const p = requirePlaylist(id);
    if (!p.url) return;
    try {
      const parsed = await load(p);
      if (getRow(id)) saveEntries(id, parsed);
    } catch (e) {
      store.run('UPDATE playlists SET error = ?, tried_at = ? WHERE id = ?', e.message, Date.now(), id);
      throw e;
    }
  })().finally(() => refreshing.delete(id));
  refreshing.set(id, job);
  return job;
}

/** Fetch the playlist's guide again and keep the programmes of the channels in use. */
export async function refreshGuide(id) {
  const p = requirePlaylist(id);
  const url = p.guide_url || p.own_guide_url;
  const wanted = channelsOf(id).map(liveEntry).filter(Boolean);
  if (!url || !wanted.length) return;
  const now = Date.now();
  try {
    const rows = await readXmltv(guideText(await get(url, GUIDE_TIMEOUT_MS)), wanted, { from: now - 6 * HOUR, to: now + (config.horizonHours + 24) * HOUR });
    store.tx(() => {
      store.run('DELETE FROM playlist_programmes WHERE playlist_id = ?', id);
      const ins = store.db.prepare('INSERT INTO playlist_programmes(playlist_id, key, start, end, title, subtitle, description, icon) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      for (const r of rows) ins.run(id, r.key, r.start, r.end, r.title, r.subtitle, r.description, r.icon);
      store.run("UPDATE playlists SET guide_at = ?, guide_error = '' WHERE id = ?", now, id);
    });
    log.info(`playlist ${p.name}: guide loaded, ${rows.length} programs for ${new Set(rows.map((r) => r.key)).size} of ${wanted.length} channels`);
  } catch (e) {
    store.run('UPDATE playlists SET guide_error = ?, guide_at = ? WHERE id = ?', reason(e), now - GUIDE_TTL + RETRY_MS, id);
    log.warn(`playlist ${p.name}: couldn't load the guide: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// the channel's guide

/** Guide rows from `from` to `to`: the playlist's programmes, and "Live" blocks of up to an hour in between. */
export function liveRows(channel, from, to, zone) {
  const l = liveOf(channel);
  const entry = liveEntry(channel);
  const base = { type: 'live', meta_id: 'live', season: null, episode: null, background: '', origin: 'live', truncated: 0 };
  const programmes = store.all('SELECT * FROM playlist_programmes WHERE playlist_id = ? AND key = ? AND end > ? AND start < ? ORDER BY start', l.playlist, l.key, from, to);
  const rows = [];
  const push = (start, end, p) => rows.push({
    ...base, start, end, video_id: `live:${channel.id}:${start}`,
    title: p?.title || channel.name, episode_title: p ? p.subtitle : 'Live', poster: p?.icon || (channel.logo?.startsWith('/') ? '' : channel.logo) || entry?.logo || '', description: p?.description || '',
  });
  let t = from;
  const gap = (until) => {
    while (t < until) {
      const end = Math.min(until, DateTime.fromMillis(t, { zone }).plus({ hours: 1 }).startOf('hour').toMillis());
      push(t, end, null);
      t = end;
    }
  };
  for (const p of programmes) {
    if (p.end <= t) continue; // overlaps the one before
    gap(p.start);
    push(t, p.end, p);
    t = p.end;
  }
  gap(to);
  return rows;
}

/** Where a live channel's guide is written from: the start of what's on now. */
export function liveGuideStart(channel, now, zone) {
  const l = liveOf(channel);
  const cur = store.get('SELECT start FROM playlist_programmes WHERE playlist_id = ? AND key = ? AND start <= ? AND end > ? ORDER BY start LIMIT 1', l.playlist, l.key, now, now);
  return cur?.start ?? DateTime.fromMillis(now, { zone }).startOf('hour').toMillis();
}

// ---------------------------------------------------------------------------

/** Refresh what is due. `rebuild(channelId)` is called for each channel whose guide may have changed. */
export async function refreshDue(rebuild, now = Date.now()) {
  for (const p of store.all('SELECT * FROM playlists ORDER BY id')) {
    if (p.url && now - p.fetched_at > PLAYLIST_TTL && now - p.tried_at > RETRY_MS) {
      await refreshPlaylist(p.id).catch((e) => log.warn(`playlist ${p.name}: ${e.message}`));
    }
    if (!getRow(p.id) || now - p.guide_at < GUIDE_TTL) continue;
    await refreshGuide(p.id);
    for (const c of channelsOf(p.id)) await rebuild(c.id);
  }
}

export function startPlaylists(rebuild) {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try { await refreshDue(rebuild); } catch (e) { log.error('playlist refresh failed:', e); } finally { busy = false; }
  };
  setTimeout(tick, 5000).unref();
  setInterval(tick, 10 * 60000).unref();
}
