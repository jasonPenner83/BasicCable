import fs from 'node:fs';
import { VERSION } from './config.js';
import { store } from './db.js';
import { send, baseUrl, clientIp, HttpError } from './http.js';
import { itemLabel } from './scheduler.js';
import { getRunner, getRendition, peekRunner, tuneIn, mayWatch, skipToNext } from './playout.js';
import { HEIGHTS, bandwidth, parseHeight } from './rendition.js';
import { countSent } from './stats.js';
import { findStreams } from './picker.js';
import { preparedFor } from './prefetch.js';
import { artUrl, artFile, ensureArt } from './art.js';
import { logoFile, logoUrl } from './logos.js';
import { lineup, isFileItem } from './labels.js';
import { liveOf, liveEntry } from './playlists.js';
import { utilityOf, utilityText } from './utilities.js';
import { accessOf, canWatch, channelFromRef, channelRef, checkPin, hasPin, profileFromKey } from './access.js';

const PREFIX = 'basiccable:';
const CATALOG_ID = 'basiccable-channels';
// Searched with the PIN, lists the PIN-restricted channels (Stremio has no other way to ask for one).
const LOCKED_ID = 'basiccable-restricted';

/** A Stremio id ("basiccable:7", or "basiccable:7-<key>" for a restricted channel) -> the channel, if allowed. */
function channelFromId(id) {
  if (!id.startsWith(PREFIX)) return null;
  return channelFromRef(id.slice(PREFIX.length));
}

/** Who is asking: the Nuvio profile whose addon URL this is (/p/<key>/...), and whether a PIN came with it. */
function viewer(req, params = {}) {
  const profile = params.pkey != null ? profileFromKey(params.pkey) : null;
  if (params.pkey != null && profile == null) throw new HttpError(404, 'This addon link is no longer valid');
  const pin = new URL(req.url, 'http://local').searchParams.get('pin');
  return { profile, pin: pin ? checkPin(pin, clientIp(req)) === 'ok' : false };
}

/**
 * The channels a viewer gets. With ctx.start they are numbered from there: the first one gets that number and the
 * rest keep their distance from it (1, 2, 5 -> 200, 201, 204). Only the number changes; ids and links don't.
 */
const visibleChannels = (ctx) => {
  const channels = store.listChannels().filter((c) => c.enabled && canWatch(c, ctx));
  if (ctx.start == null || !channels.length) return channels;
  const shift = ctx.start - Math.min(...channels.map((c) => c.number));
  return channels.map((c) => ({ ...c, number: c.number + shift }));
};

function clock(ms) {
  const zone = store.getSettings().timezone;
  try {
    return new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: zone });
  } catch {
    return new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  }
}

function mmss(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

function nowNext(channel) {
  const now = Date.now();
  const cur = store.epgAt(channel.id, now);
  const next = cur ? store.epgAfter(channel.id, cur.start) : store.epgAfter(channel.id, now);
  return { now, cur, next };
}

/**
 * Stremio keeps catalog rows (and often channel details) for the whole app session, so the tile carries
 * nothing that goes stale: the channel's art and its lineup. What's on now lives in the stream list, which
 * Stremio fetches fresh every time. The details view still gets the current episode's background, which
 * Stremio shows behind the stream list and the loading screen.
 */
/** What a channel is about, for Stremio: its lineup, or what a generated channel shows. */
function channelDescription(channel) {
  if (liveOf(channel)) return ['Live TV', liveEntry(channel)?.grp].filter(Boolean).join(' · ');
  const u = utilityOf(channel);
  return u ? utilityText(u).description : lineup(channel.id);
}

function channelMeta(channel, req, full = false) {
  const art = artUrl(baseUrl(req), channel);
  const logo = logoUrl(baseUrl(req), channel);
  const meta = {
    id: PREFIX + channelRef(channel),
    type: 'tv',
    name: `${channel.number} · ${channel.name}`,
    poster: logo || art,
    posterShape: logo ? 'square' : 'landscape',
    background: art,
    description: channelDescription(channel),
    genres: ['Basic Cable'],
    runtime: 'LIVE',
    // Without videos, Stremio needs defaultVideoId (also on catalog previews) to know which streams to load.
    behaviorHints: { defaultVideoId: PREFIX + channelRef(channel), isLive: true },
  };
  if (full) {
    const cur = store.epgAt(channel.id, Date.now());
    meta.background = cur?.background || cur?.poster || art;
    if (logo) meta.logo = logo;
    meta.releaseInfo = 'Live TV';
  }
  return meta;
}

const NO_CACHE = { 'cache-control': 'no-cache, max-age=0' };

export function registerAddon(router) {
  // The plain addon, and one per Nuvio profile (/p/<key>/...), which also shows that profile's restricted channels.
  for (const pre of ['', '/p/:pkey']) addonRoutes(router, pre);
  liveRoutes(router);
}

function addonRoutes(router, pre) {
  router.get(`${pre}/manifest.json`, (req, res, params) => {
    const ctx = viewer(req, params);
    const profileName = ctx.profile != null ? (store.getSettings().nuvio?.profiles || []).find((p) => p.index === ctx.profile)?.name : null;
    const catalogs = [{ type: 'tv', id: CATALOG_ID, name: 'Basic Cable' }];
    // Only offered while some channel needs the PIN, and there is one.
    if (hasPin() && store.listChannels().some((c) => c.enabled && accessOf(c)?.pin && !canWatch(c, ctx))) {
      catalogs.push({ type: 'tv', id: LOCKED_ID, name: 'Basic Cable · Restricted (search your PIN)', extra: [{ name: 'search', isRequired: true }] });
    }
    send(res, 200, {
      id: ctx.profile != null ? `community.basiccable.livetv.p${ctx.profile}` : 'community.basiccable.livetv',
      version: VERSION,
      name: profileName ? `Basic Cable (${profileName})` : 'Basic Cable',
      description: 'Virtual live TV channels built from your own schedule, streamed through your debrid addons.',
      logo: `${baseUrl(req)}/icon.svg`,
      resources: ['catalog', 'meta', 'stream'],
      types: ['tv'],
      idPrefixes: [PREFIX],
      catalogs,
      behaviorHints: { configurable: true, configurationRequired: false },
    }, NO_CACHE);
  });

  router.get(`${pre}/configure`, (req, res) => send(res, 302, '', { location: `${baseUrl(req)}/` }));

  const catalog = (req, res, params) => {
    const metas = visibleChannels(viewer(req, params)).map((c) => channelMeta(c, req));
    send(res, 200, { metas }, NO_CACHE);
  };
  router.get(`${pre}/catalog/tv/${CATALOG_ID}.json`, catalog);
  router.get(`${pre}/catalog/tv/${CATALOG_ID}/:extra.json`, catalog);
  // Searching the PIN in Stremio lists the channels it unlocks; their ids carry the channel's key from then on.
  router.get(`${pre}/catalog/tv/${LOCKED_ID}/:extra.json`, (req, res, params) => {
    const ctx = viewer(req, params);
    const pin = new URLSearchParams(params.extra).get('search')?.trim();
    if (!pin || checkPin(pin, clientIp(req)) !== 'ok') return send(res, 200, { metas: [] }, NO_CACHE);
    const metas = store.listChannels().filter((c) => c.enabled && accessOf(c)?.pin && !canWatch(c, ctx)).map((c) => channelMeta(c, req));
    send(res, 200, { metas }, NO_CACHE);
  });

  router.get(`${pre}/meta/tv/:id.json`, (req, res, params) => {
    viewer(req, params);
    const channel = channelFromId(params.id);
    if (!channel) return send(res, 200, { meta: null });
    send(res, 200, { meta: channelMeta(channel, req, true) }, NO_CACHE);
  });

  router.get(`${pre}/stream/tv/:id.json`, (req, res, params) => {
    viewer(req, params);
    const channel = channelFromId(params.id);
    if (!channel) return send(res, 200, { streams: [] });
    const base = baseUrl(req);
    const ref = channelRef(channel);
    const { now, cur, next } = nowNext(channel);
    const desc = [
      cur ? `▶ ${itemLabel(cur)} · ${mmss((now - cur.start) / 1000)} / ${mmss((cur.end - cur.start) / 1000)}` : 'Nothing on right now',
      next ? `Next ${clock(next.start)}: ${itemLabel(next)}` : '',
    ].filter(Boolean).join('\n');
    // Only `title`: Stremio treats it as an alias of `description`, and sending both makes it reject the stream.
    const streams = [{
      name: liveOf(channel) ? 'Basic Cable\nLive' : `Basic Cable\nLive ${channel.resolution}p`,
      title: desc,
      url: `${base}/live/${ref}/index.m3u8`,
      behaviorHints: { bingeGroup: `basiccable-${channel.id}` },
    }];
    if (cur && isFileItem(cur)) { // generated and live channels have no file to start over
      streams.push({
        name: 'Basic Cable\nStart over',
        title: `${itemLabel(cur)} from the beginning (direct debrid link)`,
        url: `${base}/direct/${ref}/${cur.id}`,
        behaviorHints: { notWebReady: true, bingeGroup: `basiccable-direct-${channel.id}` },
      });
      // The live stream, after cutting the current program short. The id makes a retried link harmless.
      if (next) {
        streams.push({
          name: 'Basic Cable\nSkip',
          title: `Skip ${itemLabel(cur)}\nand start ${itemLabel(next)} now`,
          url: `${base}/live/${ref}/index.m3u8?skip=${cur.id}`,
        });
      }
    }
    send(res, 200, { streams }, NO_CACHE);
  });

}

/** A resolution from a URL ("720p") as a height; null when none was asked for. */
function wantedHeight(res) {
  if (res == null || res === '') return null;
  const height = parseHeight(res);
  if (!height) throw new HttpError(400, `Resolution must be one of ${HEIGHTS.map((h) => `${h}p`).join(', ')}`);
  return height;
}

function liveRoutes(router) {
  // --- live HLS
  // index.m3u8 is the one "tune in" request: it is always a master playlist, so players refresh video.m3u8
  // afterwards. Everything else checks that this viewer hasn't since tuned in to another channel.
  const M3U8 = { 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-cache, no-store' };
  // A restricted channel's URLs carry its key ("7-<key>"); without it the channel doesn't exist.
  const liveChannel = (ref) => {
    const channel = channelFromRef(ref);
    if (!channel || !channel.enabled) throw new HttpError(404, 'No such channel');
    return channel;
  };
  const watching = (req, ref) => {
    const channel = liveChannel(ref);
    const ip = clientIp(req);
    if (!mayWatch(ip, channel.id)) throw new HttpError(409, 'This device is now watching another channel');
    return { ip, id: channel.id };
  };
  // The timeline to play: the channel's runner, or its rendition at `height`.
  const liveTimeline = async (id, ip, height) => {
    const channel = store.getChannel(id);
    if (!channel || !channel.enabled) throw new HttpError(404, 'No such channel');
    const runner = await getRunner(channel.id);
    runner.touch(ip);
    let ok = await runner.waitReady();
    const timeline = ok && height ? await getRendition(runner, height) : runner;
    if (ok && height) {
      timeline?.touch(ip);
      ok = await timeline?.waitReady();
    }
    if (!ok) throw new HttpError(503, runner.status.message || 'Channel is still tuning, try again');
    return timeline;
  };
  const peekTimeline = (id, height) => {
    const runner = peekRunner(id);
    return height ? runner?.renditions.get(height) : runner;
  };

  const tune = async (req, res, { id, quality: pathRes }) => {
    const channel = liveChannel(id);
    const ip = clientIp(req);
    const query = new URL(req.url, 'http://local').searchParams;
    const height = wantedHeight(pathRes ?? query.get('res'));
    // Players resolve these against this playlist's URL and drop its query.
    const dir = height && pathRes == null ? `${height}p/` : '';
    // The "Skip" stream: cut the program it was offered for short first (only on a real GET; Stremio's server
    // sends a HEAD as well, and that must not skip anything). The player is opening the stream afresh, so the
    // channel's stream starts over too: otherwise it would first play the skipped program's last published video.
    const skip = req.method === 'GET' && query.get('skip');
    if (skip) await skipToNext(channel.id, skip, { restart: true });
    await getRunner(channel.id);
    tuneIn(ip, channel.id);
    await liveTimeline(channel.id, ip, height);
    // With subtitles on, an English caption track (filled whenever the current program has a text subtitle).
    // CLOSED-CAPTIONS=NONE: without it ExoPlayer offers an "Unknown" CEA-608 track that is almost always empty.
    const subs = (channel.options?.subtitles || 'auto') !== 'off';
    send(res, 200, [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      subs ? `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,FORCED=NO,URI="${dir}subs.m3u8"` : null,
      `#EXT-X-STREAM-INF:BANDWIDTH=${height ? bandwidth(height) : 8000000},CLOSED-CAPTIONS=NONE${subs ? ',SUBTITLES="subs"' : ''}`,
      `${dir}video.m3u8`,
      '',
    ].filter((l) => l !== null).join('\n'), M3U8);
  };
  const video = async (req, res, { id: ref, quality: pathRes }) => {
    const { ip, id } = watching(req, ref);
    send(res, 200, (await liveTimeline(id, ip, wantedHeight(pathRes))).playlist('video'), M3U8);
  };
  // Subtitles are the channel's own at every resolution: the timestamps are the same.
  const subtitles = async (req, res, { id: ref }) => {
    const { ip, id } = watching(req, ref);
    send(res, 200, (await liveTimeline(id, ip, null)).playlist('subs'), M3U8);
  };
  const subtitleSegment = async (req, res, { id: ref, name }) => {
    const { ip, id } = watching(req, ref);
    const runner = peekRunner(id);
    if (!runner) throw new HttpError(404, 'Channel not running');
    runner.touch(ip);
    send(res, 200, await runner.subtitleSegment(name), { 'content-type': 'text/vtt; charset=utf-8', 'cache-control': 'max-age=60' });
  };
  const videoSegment = (req, res, { id: ref, quality: pathRes, segment }) => {
    const { ip, id } = watching(req, ref);
    const timeline = peekTimeline(id, wantedHeight(pathRes));
    const file = timeline?.segmentPath(segment);
    if (!file) throw new HttpError(404, 'Segment gone');
    timeline.touch(ip);
    let stat;
    try { stat = fs.statSync(file); } catch { throw new HttpError(404, 'Segment gone'); }
    res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': stat.size, 'access-control-allow-origin': '*', 'cache-control': 'max-age=60' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).on('data', (d) => countSent(d.length)).pipe(res);
  };
  // The channel itself first: /live/3/sub/x.vtt would also match the second set, as resolution "sub".
  for (const pre of ['/live/:id', '/live/:id/:quality']) {
    router.get(`${pre}/index.m3u8`, tune);
    router.get(`${pre}/video.m3u8`, video);
    router.get(`${pre}/subs.m3u8`, subtitles);
    router.get(`${pre}/sub/:name`, subtitleSegment);
    router.get(`${pre}/:segment`, videoSegment);
  }

  // "Start over": redirect straight to the best debrid link for that guide item.
  router.get('/direct/:id/:epgId', async (req, res, { id, epgId }) => {
    const channel = channelFromRef(id);
    const item = channel && store.get('SELECT * FROM epg WHERE id = ? AND channel_id = ?', Number(epgId), channel.id);
    if (!item) throw new HttpError(404, 'That program is no longer in the guide');
    if (!isFileItem(item)) throw new HttpError(404, 'This channel is live; there is no file to start over');
    const best = preparedFor(item, channel)?.cand || (await findStreams(item, channel))[0];
    if (!best) throw new HttpError(404, 'No cached debrid stream found');
    send(res, 302, '', { location: best.url });
  });

  for (const pre of ['', '/p/:pkey']) iptvRoutes(router, pre);
  artRoutes(router);
}

/** viewer() for the playlist and its guide, which can also be numbered from another channel (?start=200). */
function iptvViewer(req, params) {
  const raw = new URL(req.url, 'http://local').searchParams.get('start');
  if (raw && !/^[1-9]\d{0,4}$/.test(raw)) throw new HttpError(400, 'The starting channel must be a number from 1 to 99999');
  return { ...viewer(req, params), start: raw ? Number(raw) : null };
}

function iptvRoutes(router, pre) {
  // --- IPTV-style outputs for other players (VLC, Kodi, TiviMate, Jellyfin...). A profile's own URL (or
  // ?pin=<PIN>) adds the restricted channels it may watch. ?res=720p makes every channel in the playlist 720p.
  router.get(`${pre}/playlist.m3u`, (req, res, params) => {
    const ctx = iptvViewer(req, params);
    const base = baseUrl(req);
    const query = new URL(req.url, 'http://local').searchParams;
    const q = query.get('pin');
    const height = wantedHeight(query.get('res'));
    const label = height ? `${height}p` : '';
    // The guide lists the same channels under the same numbers.
    const guideQuery = new URLSearchParams({ ...(ctx.pin && { pin: q }), ...(ctx.start && { start: ctx.start }) });
    const epgUrl = `${base}${params.pkey ? `/p/${params.pkey}` : ''}/epg.xml${guideQuery.size ? `?${guideQuery}` : ''}`;
    const lines = [`#EXTM3U x-tvg-url="${epgUrl}"`];
    for (const c of visibleChannels(ctx)) {
      const logo = logoUrl(base, c) || artUrl(base, c);
      lines.push(`#EXTINF:-1 tvg-id="basiccable.${c.id}" tvg-chno="${c.number}" tvg-name="${c.name}" tvg-logo="${logo}" group-title="Basic Cable${label && ` ${label}`}",${c.name}`);
      lines.push(`${base}/live/${channelRef(c)}/${label && `${label}/`}index.m3u8`);
    }
    send(res, 200, lines.join('\n') + '\n', { 'content-type': 'audio/x-mpegurl; charset=utf-8' });
  });

  router.get(`${pre}/epg.xml`, (req, res, params) => {
    const ctx = iptvViewer(req, params);
    const base = baseUrl(req);
    const x = (s) => String(s ?? '').replace(/[<>&"']/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[ch]));
    const t = (ms) => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14) + ' +0000';
    const out = ['<?xml version="1.0" encoding="UTF-8"?>', '<tv generator-info-name="Basic Cable">'];
    const channels = visibleChannels(ctx);
    for (const c of channels) {
      out.push(`  <channel id="basiccable.${c.id}"><display-name>${x(c.name)}</display-name><display-name>${c.number}</display-name><icon src="${x(logoUrl(base, c) || artUrl(base, c))}"/></channel>`);
    }
    const now = Date.now();
    for (const c of channels) {
      for (const r of store.epgRange(c.id, now - 6 * 3600e3, now + 48 * 3600e3)) {
        out.push(`  <programme start="${t(r.start)}" stop="${t(r.end)}" channel="basiccable.${c.id}">`);
        out.push(`    <title>${x(r.title)}</title>`);
        if (r.episode_title) out.push(`    <sub-title>${x(r.episode_title)}</sub-title>`);
        if (r.description) out.push(`    <desc>${x(r.description)}</desc>`);
        if (r.season != null) out.push(`    <episode-num system="xmltv_ns">${r.season - 1}.${r.episode - 1}.</episode-num>`);
        if (r.poster) out.push(`    <icon src="${x(r.poster)}"/>`);
        out.push(`    <category>${r.type === 'movie' ? 'Movie' : r.type === 'live' ? 'Live' : r.type === 'utility' ? ({ 'utility:weather': 'Weather', 'utility:sports': 'Sports' }[r.meta_id] || 'News') : 'Series'}</category>`);
        out.push('  </programme>');
      }
    }
    out.push('</tv>');
    send(res, 200, out.join('\n'), { 'content-type': 'application/xml; charset=utf-8' });
  });

}

function artRoutes(router) {
  // Channel art (see art.js). The file name carries a version key, so it can be cached forever.
  router.get('/art/:file', async (req, res, { file }) => {
    const m = file.match(/^(\d+)-([0-9a-f]+)\.png$/);
    const c = m && store.getChannel(Number(m[1]));
    if (!c) throw new HttpError(404, 'No such channel');
    if (file !== artFile(c)) return send(res, 302, '', { location: artUrl(baseUrl(req), c) }); // renamed since
    const path = await ensureArt(c);
    const stat = fs.statSync(path);
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': stat.size, 'cache-control': 'public, max-age=31536000, immutable', 'access-control-allow-origin': '*' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(path).pipe(res);
  });
  // Logos kept on this server (see logos.js). Open like the art, as players can't send the admin password.
  router.get('/logos/:file', (req, res, { file }) => {
    const l = logoFile(file);
    if (!l) throw new HttpError(404, 'No such logo');
    res.writeHead(200, { 'content-type': l.type, 'content-length': l.size, 'cache-control': 'public, max-age=86400', 'access-control-allow-origin': '*' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(l.file).pipe(res);
  });
  // Older playlists linked an SVG logo; send them to the art.
  router.get('/logo/:id.svg', (req, res, { id }) => {
    const c = store.getChannel(id);
    if (!c) throw new HttpError(404, 'No such channel');
    send(res, 302, '', { location: artUrl(baseUrl(req), c) });
  });
}
