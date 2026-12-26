import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-rendition-'));
process.env.HLS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-rendition-hls-'));
const { parseHeight, encodeArgs, Rendition } = await import('../src/rendition.js');
const { ChannelRunner } = await import('../src/playout.js');
const { registerAddon } = await import('../src/addon.js');
const { Router } = await import('../src/http.js');
const { store } = await import('../src/db.js');
const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const until = async (what, fn, ms = 20000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`timed out waiting until ${what}`);
};

test('resolutions are read from URLs with or without the p', () => {
  assert.equal(parseHeight('720p'), 720);
  assert.equal(parseHeight('1080'), 1080);
  for (const bad of ['', null, '900p', '4k', 'sub', '720p/..']) assert.equal(parseHeight(bad), null);
});

test('a program is scaled down and capped, or passed on when it is already small enough', () => {
  const arg = (args, name) => args[args.indexOf(name) + 1];
  const file = (width, height, mbps, extra = {}) => ({ video: { codec_name: 'h264', pix_fmt: 'yuv420p', width, height, ...extra }, bitrate: mbps * 1e6 });
  const big = encodeArgs(720, file(1920, 1080, 12));
  assert.equal(arg(big, '-c:v'), 'libx264');
  assert.equal(arg(big, '-maxrate'), '2800k');
  assert.match(arg(big, '-vf'), /min\(iw,1280\).*min\(ih,720\).*decrease/);
  assert.equal(arg(encodeArgs(720, file(1920, 1080, 1.5)), '-maxrate'), '1500k', 'never more than the source');
  assert.equal(arg(encodeArgs(1080, file(1920, 800, 3)), '-c:v'), 'copy');
  assert.equal(arg(encodeArgs(1080, file(1920, 1080, 12)), '-c:v'), 'libx264', 'right size, too many bits');
  assert.equal(arg(encodeArgs(1080, file(1920, 800, 3), { forceEncode: true }), '-c:v'), 'libx264');
  assert.equal(arg(encodeArgs(720, null), '-c:v'), 'libx264', 'nothing known about the source');
  assert.equal(arg(encodeArgs(1080, file(1920, 800, 3, { codec_name: 'hevc' })), '-c:v'), 'libx264', 'HEVC is never passed on');
  assert.equal(arg(encodeArgs(1080, file(1920, 800, 3, { pix_fmt: 'yuv420p10le' })), '-c:v'), 'libx264', '10-bit is never passed on');
  const reencoded = { video: { codec_name: 'h264', pix_fmt: 'yuv420p', width: 1872, height: 1040 }, bitrate: null, encoded: true };
  assert.equal(arg(encodeArgs(1080, reencoded), '-c:v'), 'copy', 'the channel already re-encoded it: no second encode');
  assert.equal(arg(encodeArgs(720, reencoded), '-c:v'), 'libx264', 'too big for 720p');
  const hdr = file(3840, 2160, 20, { color_transfer: 'smpte2084' });
  assert.match(arg(encodeArgs(1080, hdr), '-vf'), /tonemap/);
  assert.doesNotMatch(arg(encodeArgs(1080, hdr, { tonemap: false }), '-vf'), /tonemap/);
  assert.equal(arg(encodeArgs(720, null, { audioCodec: 'truehd' }), '-c:a'), 'aac');
  assert.equal(arg(encodeArgs(720, null, { audioCodec: 'eac3' }), '-c:a'), 'copy');
});

test('?res= on the playlist gives every channel that resolution; without it nothing changes', async () => {
  const c = store.createChannel({ name: 'Movies' });
  const router = new Router();
  registerAddon(router);
  const get = async (url) => {
    let body;
    const m = router.match('GET', url.split('?')[0]);
    await m.route.handler({ url, method: 'GET', headers: { host: 'tv.lan:7000' }, socket: { remoteAddress: '10.0.0.9' } },
      { writeHead() {}, end(b) { body = String(b); } }, m.params);
    return body;
  };
  assert.match(await get('/playlist.m3u'), new RegExp(`\nhttp://tv.lan:7000/live/${c.id}/index.m3u8\n`));
  const p = await get('/playlist.m3u?res=720p');
  assert.match(p, new RegExp(`\nhttp://tv.lan:7000/live/${c.id}/720p/index.m3u8\n`));
  assert.match(p, new RegExp(`tvg-id="basiccable.${c.id}"`), 'the same guide id');
  await assert.rejects(get('/playlist.m3u?res=900p'), /must be one of 1080p, 720p, 480p, 360p/);
  // Numbered from 200: the playlist and its guide agree, gaps stay, links and ids don't change.
  store.createChannel({ name: 'Cartoons', number: c.number + 4 });
  const s = await get('/playlist.m3u?res=720p&start=200');
  assert.deepEqual([...s.matchAll(/tvg-chno="(\d+)"/g)].map((m) => Number(m[1])), [200, 204]);
  assert.match(s, /x-tvg-url="[^"]*\/epg\.xml\?start=200"/);
  assert.match(s, new RegExp(`/live/${c.id}/720p/index.m3u8`));
  const guide = await get('/epg.xml?start=200');
  assert.match(guide, new RegExp(`id="basiccable.${c.id}"><display-name>Movies</display-name><display-name>200<`));
  assert.match(await get('/playlist.m3u'), new RegExp(`tvg-chno="${c.number}"`));
  for (const bad of ['0', '-5', 'abc', '100000']) await assert.rejects(get(`/playlist.m3u?start=${bad}`), /starting channel/);
  // Subtitle files of the channel itself aren't taken for a resolution called "sub".
  assert.equal(router.match('GET', '/live/1/sub/p1_0.vtt').params.name, 'p1_0.vtt');
  assert.equal(router.match('GET', '/live/1/480p/p1_00000.ts').params.quality, '480p');
});

test('stats: bitrates come from the newest segments, CPU time from /proc', async () => {
  const { bitrateOf, parseTicks, sample, stats, countSent } = await import('../src/stats.js');
  const seg = (duration, size) => ({ duration, size });
  assert.equal(bitrateOf([]), null);
  assert.equal(bitrateOf([seg(10, 9e9), seg(30, 3.75e6), seg(30, 3.75e6)], 60), 1e6, 'only the last minute counts');
  assert.equal(bitrateOf([seg(10, 0), seg(10, 1.25e6)]), 1e6, 'segments of unknown size are left out');
  assert.equal(parseTicks('42 (my (odd) name) S 1 42 42 0 -1 4194560 100 0 0 0 250 50 0 0 20 0 1 0'), 300);
  sample(1000);
  countSent(1.25e6);
  sample(11000);
  const s = stats();
  assert.equal(s.sent.rate, 1e6);
  assert.equal(s.history.length, 1);
  assert.deepEqual(s.channels, []);
});

test('a program joined part-way, whose sound starts seconds after its picture, is transcoded from its first segment', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-late-'));
  const r = Object.create(ChannelRunner.prototype);
  Object.assign(r, { channelId: 0, dir, segments: [], programs: new Map(), cancelled: new Set(), program: 0, nextSeq: 0, renditions: new Map(),
    contentTotal: 0, maxTarget: 6, visible: 0, timeBase: null, waiters: [], viewers: new Map(), stopped: false });
  const v = new Rendition(r, 360, { tonemap: false });
  r.renditions.set(360, v);
  try {
    // Keyframes 5s apart and sound from 4s on, as after copying from a point between two keyframes.
    await r.runFfmpeg(['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc=size=640x480:rate=25:duration=20',
      '-itsoffset', '4', '-f', 'lavfi', '-i', 'sine=duration=16', '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '125', '-c:a', 'aac']);
    await until('it is encoded', () => v.segments.reduce((a, s) => a + s.duration, 0) > 19.5);
    assert.equal(v.program, 1, 'the first try worked');
    assert.equal(v.segments[0].contentStart, 0);
    const kinds = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', path.join(v.dir, v.segments.at(-1).name)], { encoding: 'utf8' });
    assert.match(kinds, /video[^]*audio/);
  } finally {
    r.stopped = true;
    v.stop();
  }
});

test('a rendition follows the channel through programs and skips, on the same timestamps', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-rend-'));
  // A runner without its playout loop, as in playout.test.js.
  const r = Object.create(ChannelRunner.prototype);
  Object.assign(r, { channelId: 0, dir, segments: [], programs: new Map(), cancelled: new Set(), program: 0, nextSeq: 0, renditions: new Map(),
    contentTotal: 0, maxTarget: 6, visible: 0, timeBase: null, waiters: [], viewers: new Map(), stopped: false });
  const program = (seconds, size = '640x480') => r.runFfmpeg(['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=25:duration=${seconds}`,
    '-f', 'lavfi', '-i', `sine=duration=${seconds}`, '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-pix_fmt', 'yuv420p', '-c:a', 'aac']);
  const v = new Rendition(r, 360, { tonemap: false });
  r.renditions.set(360, v);
  const times = (file) => execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file], { encoding: 'utf8' })
    .split('\n').map(parseFloat).filter((n) => !Number.isNaN(n));
  const span = (t, n) => {
    const all = t.segments.filter((s) => s.program === n).flatMap((s) => times(path.join(t.dir, s.name)));
    return { count: all.length, first: Math.min(...all), last: Math.max(...all) };
  };
  try {
    await program(20);
    await program(60);
    await until('both programs are encoded', () => v.segments.reduce((a, s) => a + s.duration, 0) > 79.5);
    for (const n of [1, 2]) {
      const src = span(r, n), out = span(v, n);
      assert.equal(out.count, src.count, `program ${n}: every frame is there`);
      // (The channel's very first frames can move by a frame or two: the encoder needs room before them.)
      assert.ok(Math.abs(out.first - src.first) < 0.1 && Math.abs(out.last - src.last) < 0.1, `program ${n}: ${JSON.stringify({ src, out })}`);
    }
    const size = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0:nk=1', path.join(v.dir, v.segments[0].name)], { encoding: 'utf8' });
    assert.match(size, /^480,360/);
    assert.equal(v.segments.filter((s) => s.disc).length, 1);
    assert.ok(v.segments.every((s) => s.size > 0));
    assert.ok(v.speed() > 0, `speed ${v.speed()}`);

    // Skip: the unpublished rest goes, and the next program follows what viewers already have.
    r.dropUnpublished();
    const kept = v.segments.length;
    assert.ok(v.segments.at(-1).contentStart <= (Date.now() - r.timeBase) / 1000 + 30, 'nothing past the published edge is left');
    await program(12);
    await until('the next program is encoded', () => v.segments.slice(kept).reduce((a, s) => a + s.duration, 0) > 11.5);
    assert.equal(v.segments[kept].disc, true);
    assert.ok(v.segments.slice(kept).every((s) => s.contentStart >= v.segments[kept - 1].contentStart));
    assert.equal(span(v, v.segments[kept].program).count, 300);

    // Joining later starts at what's on now, not at the oldest segment the channel still has.
    r.timeBase -= 15000;
    const now = (Date.now() - r.timeBase) / 1000;
    const late = new Rendition(r, 480, { tonemap: false });
    r.renditions.set(480, late);
    await until('the late one starts', () => late.segments.length > 0);
    const start = late.segments[0].contentStart;
    assert.ok(start > now - 7 && start <= now + 1, `starts at ${start}, ${now} is on`);
  } finally {
    r.stopped = true;
    for (const x of [...r.renditions.values()]) x.stop();
  }
  assert.equal(r.renditions.size, 0);
});
