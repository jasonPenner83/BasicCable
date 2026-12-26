import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-playlists-'));
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.HLS_DIR = path.join(tmp, 'hls');
process.env.TZ = 'America/Winnipeg';
const { store } = await import('../src/db.js');
const { ops } = await import('../src/api.js');
const { buildChannel } = await import('../src/scheduler.js');
const { getRunner, stopRunner, skipToNext } = await import('../src/playout.js');
const { recordAired } = await import('../src/history.js');
const { chooseStreams, liveArgs } = await import('../src/livetv.js');
const { parseM3u, xmltvTime, readXmltv, addPlaylist, browsePlaylist, refreshPlaylist, refreshGuide, listPlaylists, liveEntry } = await import('../src/playlists.js');

const HOUR = 3600e3;
const ZONE = 'America/Winnipeg';
store.saveSettings({ timezone: ZONE });

// A small web server: `files` maps a path to a body, or to a function that answers the request.
const files = new Map();
const server = http.createServer((req, res) => {
  const f = files.get(new URL(req.url, 'http://x').pathname);
  if (typeof f === 'function') return f(req, res);
  if (f == null) { res.writeHead(404); return res.end(); }
  res.end(f);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
after(() => { server.closeAllConnections(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const LIST = `#EXTM3U url-tvg="${base}/guide.xml.gz"
#EXTINF:-1 tvg-id="news.ca" tvg-logo="http://logos/n.png" group-title="News, Local",City News
#EXTVLCOPT:http-user-agent=Player/1.0
http://tv/news.m3u8
#EXTINF:-1 tvg-id="" group-title="Sport",Sport &amp; More
sub/sport.ts|Referer=http%3A%2F%2Fsite%2F&User-Agent=X
#EXTINF:-1 group-title="Films",A Film
http://tv/movie/u/p/1.mkv
#KODIPROP:inputstream.adaptive.license_type=com.widevine.alpha
#EXTINF:-1,Protected
http://tv/drm.mpd
#EXTINF:-1,Multicast
udp://@239.0.0.1:1234
#EXTINF:-1 tvg-id="news.ca" group-title="News, Local",City News
http://tv/backup.m3u8
`;

test('parses names, groups, headers and relative links, and skips what is not live TV', () => {
  const { entries, guideUrl, skipped } = parseM3u(LIST, { base: 'http://host/dir/list.m3u' });
  assert.equal(guideUrl, `${base}/guide.xml.gz`);
  assert.deepEqual(entries.map((e) => [e.name, e.grp, e.url]), [
    ['City News', 'News, Local', 'http://tv/news.m3u8'],
    ['Sport & More', 'Sport', 'http://host/dir/sub/sport.ts'],
    ['City News', 'News, Local', 'http://tv/backup.m3u8'],
  ]);
  assert.deepEqual(entries[0].headers, { 'User-Agent': 'Player/1.0' });
  assert.deepEqual(entries[1].headers, { Referer: 'http://site/', 'User-Agent': 'X' });
  assert.deepEqual(entries[2].headers, {}, 'headers belong to one entry');
  assert.equal(new Set(entries.map((e) => e.key)).size, 3, 'a repeated channel gets its own key');
  assert.deepEqual(skipped, { files: 1, drm: 1, other: 1 });
});

test('a link to a single HLS stream is a playlist of one; a file of one is refused', () => {
  const hls = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nseg1.ts\n';
  const { entries } = parseM3u(hls, { base: 'http://tv/live.m3u8', name: 'My Cam' });
  assert.deepEqual(entries.map((e) => [e.name, e.url]), [['My Cam', 'http://tv/live.m3u8']]);
  assert.throws(() => parseM3u(hls), /single video stream/);
  assert.throws(() => parseM3u('<html>'), /isn't an M3U/);
});

test('reads XMLTV by tvg-id, by name, across chunk borders and without end times', async () => {
  assert.equal(xmltvTime('20261223190000 -0600'), Date.UTC(2026, 11, 24, 1));
  assert.equal(xmltvTime('202612231900'), Date.UTC(2026, 11, 23, 19));
  assert.equal(xmltvTime('soon'), null);
  const xml = `<?xml version="1.0"?><tv><channel id="S1"><display-name lang="en">Sport &amp; More</display-name></channel>
    <channel id="other"><display-name>City News</display-name></channel>
    <programme start="20261223190000 +0000" stop="20261223200000 +0000" channel="NEWS.ca"><title lang="en">Six O'Clock &amp; Co</title><sub-title>Tue</sub-title><desc>D</desc><icon src="http://i/1.png"/></programme>
    <programme start="20261223190000 +0000" stop="20261223200000 +0000" channel="other"><title>Wrong</title></programme>
    <programme start="20261223190000 +0000" channel="S1"><title>First</title></programme>
    <programme start="20261223193000 +0000" channel="S1"><title>Second</title></programme>
    <programme start="20261220190000 +0000" stop="20261220200000 +0000" channel="S1"><title>Old</title></programme></tv>`;
  const wanted = [{ key: 'n', tvg_id: 'news.ca', name: 'City News' }, { key: 's', tvg_id: '', name: 'Sport & More' }];
  const chunks = xml.match(/[\s\S]{1,7}/g);
  const rows = await readXmltv(chunks, wanted, { from: Date.UTC(2026, 11, 23), to: Date.UTC(2026, 11, 25) });
  const t = (h, m = 0) => Date.UTC(2026, 11, 23, h, m);
  assert.deepEqual(rows.map((r) => [r.key, r.title, r.start, r.end]).sort(), [
    ['n', "Six O'Clock & Co", t(19), t(20)], ['s', 'First', t(19), t(19, 30)], ['s', 'Second', t(19, 30), t(20, 30)],
  ]);
  const n = rows.find((r) => r.key === 'n');
  assert.deepEqual([n.subtitle, n.description, n.icon], ['Tue', 'D', 'http://i/1.png']);
});

test('channels from a playlist: guide, renamed and removed entries, backup, deletion', async () => {
  files.set('/list.m3u', LIST);
  const stamp = (ms) => `${new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14)} +0000`;
  const hour = Math.floor(Date.now() / HOUR) * HOUR;
  files.set('/guide.xml.gz', zlib.gzipSync(`<tv><programme start="${stamp(hour - HOUR / 2)}" stop="${stamp(hour + HOUR)}" channel="news.ca"><title>Now On</title></programme>
    <programme start="${stamp(hour + 2 * HOUR)}" stop="${stamp(hour + 3 * HOUR)}" channel="news.ca"><title>Later</title></programme></tv>`));
  const p = await addPlaylist({ url: `${base}/list.m3u`, name: 'Mine' });
  await assert.rejects(addPlaylist({ url: `${base}/list.m3u` }), /already here/);
  await assert.rejects(addPlaylist({ url: 'file:///etc/passwd' }), /must start with http/);
  await assert.rejects(addPlaylist({ url: `${base}/nope.m3u` }), /HTTP 404/);
  assert.equal(browsePlaylist(p.id, { q: 'news' }).total, 2);
  assert.equal(browsePlaylist(p.id, { q: '%' }).total, 0, 'wildcards are matched literally');
  assert.deepEqual(browsePlaylist(p.id).groups.map((g) => [g.name, g.count]), [['News, Local', 2], ['Sport', 1]]);
  assert.ok(!JSON.stringify([listPlaylists(), browsePlaylist(p.id)]).includes('http://tv/'), 'stream links stay on the server');

  const key = browsePlaylist(p.id).entries[0].key;
  const [ch] = await ops.addPlaylistChannels(p.id, [key]);
  assert.deepEqual(await ops.addPlaylistChannels(p.id, [key]), [], 'adding it again does nothing');
  assert.equal(browsePlaylist(p.id).entries[0].channel, ch.number);
  assert.equal(store.epgAt(ch.id, Date.now()).title, 'City News', 'no guide yet');
  await refreshGuide(p.id);
  await buildChannel(ch.id);
  const rows = store.epgRange(ch.id, Date.now(), Infinity);
  assert.deepEqual(rows.slice(0, 3).map((r) => [r.title, r.end - r.start]), [['Now On', 1.5 * HOUR], ['City News', HOUR], ['Later', HOUR]]);
  for (let i = 1; i < rows.length; i++) assert.equal(rows[i].start, rows[i - 1].end);
  assert.ok(rows.at(-1).end >= Date.now() + 47 * HOUR);
  await buildChannel(ch.id);
  assert.equal(store.epgRange(ch.id, 0, Infinity).length, rows.length, 'building again adds nothing');
  recordAired(Date.now() + HOUR);
  assert.equal(store.get('SELECT COUNT(*) AS n FROM history WHERE channel_id = ?', ch.id).n, 0);
  assert.equal(await skipToNext(ch.id), null, 'live TV has nothing to skip');

  // Saving the channel form keeps the link to the playlist.
  await ops.updateChannel(store.getChannel(ch.id), { name: 'Local', options: { audio: 'aac' } });
  assert.equal(store.getChannel(ch.id).options.live.key, key);

  const list = (name, id) => `#EXTM3U\n#EXTINF:-1 tvg-id="${id}",${name}\nhttp://tv/new.m3u8\n`;
  files.set('/list.m3u', list('City News HD', 'news.ca'));
  await refreshPlaylist(p.id);
  assert.equal(liveEntry(store.getChannel(ch.id)).url, 'http://tv/new.m3u8', 'renamed: followed by its tvg-id');
  files.set('/list.m3u', list('Something', 'else'));
  await refreshPlaylist(p.id);
  assert.equal(liveEntry(store.getChannel(ch.id)).missing, 1);
  assert.equal(listPlaylists()[0].channels[0].missing, true);
  files.delete('/list.m3u');
  await assert.rejects(refreshPlaylist(p.id), /HTTP 404/);
  assert.equal(listPlaylists()[0].entries, 1, 'a failed refresh keeps the entries');

  const plain = ops.exportBackup();
  assert.ok(!JSON.stringify(plain).includes(base), 'links only travel with the settings');
  const full = ops.exportBackup({ includeSettings: true });
  assert.throws(() => ops.deletePlaylist(p.id), /1 channel plays/);
  ops.deletePlaylist(p.id, { withChannels: true });
  assert.equal(store.getChannel(ch.id), undefined);
  files.set('/list.m3u', list('City News HD', 'news.ca'));
  const r = await ops.importBackup(full, { includeSettings: true });
  assert.deepEqual([r.imported, r.failedPlaylists], [1, []]);
  const back = store.listChannels().find((c) => c.name === 'Local');
  assert.equal(liveEntry(back)?.url, 'http://tv/new.m3u8');
  ops.deletePlaylist(back.options.live.playlist, { withChannels: true });
});

test('a starting channel gives a playlist its own block of numbers', async () => {
  const made = [];
  const own = async (b) => { const c = await ops.createChannel(b); made.push(c.id); return c.number; };
  const text = (n) => `#EXTM3U\n${Array.from({ length: n }, (_, i) => `#EXTINF:-1,Ch ${i + 1}\nhttp://tv/${i + 1}.m3u8\n`).join('')}`;
  const numbers = (id) => listPlaylists().find((p) => p.id === id).channels.map((c) => [c.name, c.number]);
  await own({ name: 'Mine', number: 5 });
  await own({ name: 'In the way', number: 201 });
  store.updateChannel(made[1], { options: { live: { playlist: 0, key: 'x' } } });

  const p = await ops.addPlaylist({ name: 'Block', text: text(4), startNumber: '200' });
  assert.equal(p.startNumber, 200);
  const keys = browsePlaylist(p.id).entries.map((e) => e.key);
  assert.deepEqual((await ops.addPlaylistChannels(p.id, keys.slice(0, 2))).map((c) => c.number), [200, 202], 'skips a number in use');
  assert.deepEqual((await ops.addPlaylistChannels(p.id, keys.slice(2))).map((c) => c.number), [203, 204], 'later ones carry on');

  store.deleteChannel(made[1]);
  assert.equal(await own({ name: 'Mine too' }), 6, "a new channel doesn't land in the playlist's block");

  await ops.updatePlaylist(p.id, { name: 'Renamed', startNumber: 200 });
  assert.deepEqual(numbers(p.id).map((x) => x[1]), [200, 202, 203, 204], 'the same start moves nothing');
  await ops.updatePlaylist(p.id, { startNumber: 201 });
  assert.deepEqual(numbers(p.id), [['Ch 1', 201], ['Ch 2', 202], ['Ch 3', 203], ['Ch 4', 204]], 'a new start moves them, in order');
  await ops.updatePlaylist(p.id, { startNumber: 5 });
  assert.deepEqual(numbers(p.id).map((x) => x[1]), [7, 8, 9, 10], 'around my own 5 and 6');
  for (const bad of [0, -3, 1.5, 'abc', 1e6]) await assert.rejects(ops.updatePlaylist(p.id, { startNumber: bad }), /starting channel/);

  const full = ops.exportBackup({ includeSettings: true });
  ops.deletePlaylist(p.id, { withChannels: true });
  await ops.importBackup(full, { includeSettings: true });
  const back = listPlaylists().find((x) => x.name === 'Renamed');
  assert.equal(back.startNumber, 5, 'kept in a backup');
  await ops.updatePlaylist(back.id, { startNumber: '' });
  assert.equal(listPlaylists().find((x) => x.id === back.id).startNumber, null);
  for (const c of store.listChannels()) store.deleteChannel(c.id);
  ops.deletePlaylist(back.id);
});

test('a database from before the starting channel gets it, and keeps its playlists', () => {
  const dir = path.join(tmp, 'old');
  const run = (code) => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, DATA_DIR: dir }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const db = JSON.stringify(new URL('../src/db.js', import.meta.url).href);
  run(`const { store } = await import(${db}); store.run("INSERT INTO playlists(name) VALUES ('Old')"); store.db.exec('ALTER TABLE playlists DROP COLUMN start_number');`);
  assert.match(run(`const { store } = await import(${db}); console.log(JSON.stringify(store.get('SELECT name, start_number FROM playlists')));`), /{"name":"Old","start_number":null}/);
});

test('picks the version that fits the channel, with its own sound', () => {
  const v = (index, height) => ({ index, codec_type: 'video', codec_name: 'h264', height });
  const a = (index) => ({ index, codec_type: 'audio', codec_name: 'aac', channels: 2 });
  const report = { format: { format_name: 'hls' }, streams: [v(0, 360), a(1), v(2, 1080), a(3), v(4, 720), a(5)],
    programs: [[0, 1], [2, 3], [4, 5]].map((ids) => ({ streams: ids.map((index) => ({ index })) })) };
  const pick = (h) => { const r = chooseStreams(report, h); return [r.video.index, r.audio.map((x) => x.index)]; };
  assert.deepEqual(pick(1080), [2, [3]]);
  assert.deepEqual(pick(720), [4, [5]]);
  assert.deepEqual(pick(240), [0, [1]]);
  assert.equal(chooseStreams({ streams: [a(0)] }, 1080), null);
  const args = liveArgs({ url: 'http://tv/x', headers: { Referer: 'http://s/' } }, chooseStreams(report, 720), { audio: a(5) });
  assert.ok(args.includes('Referer: http://s/\r\n'));
  assert.equal(args.filter((x, i) => args[i - 1] === '-map').join(), '0:4,0:5');
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

test('plays a live stream, and carries on when it drops', { skip: !hasFfmpeg, timeout: 90000 }, async () => {
  // An endless MPEG-TS stream in real time, as antenna tuners and many providers send it.
  const sources = new Set();
  let opened = 0;
  files.set('/live.ts', (req, res) => {
    opened++;
    const ff = spawn('ffmpeg', ['-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc=s=320x180:r=25', '-f', 'lavfi', '-i', 'sine', '-c:v', 'libx264', '-preset', 'ultrafast',
      '-g', '25', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-f', 'mpegts', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] });
    sources.add(ff);
    ff.stdout.pipe(res);
    res.on('close', () => ff.kill('SIGKILL'));
  });
  const p = await addPlaylist({ text: `#EXTM3U\n#EXTINF:-1,Test TV\n${base}/live.ts\n`, name: 'File' });
  const [ch] = await ops.addPlaylistChannels(p.id, [browsePlaylist(p.id).entries[0].key]);
  const runner = await getRunner(ch.id);
  try {
    assert.ok(await runner.waitReady());
    assert.ok(runner.segments.length >= 2, 'starts with two segments');
    assert.equal(runner.status.state, 'playing');
    assert.equal(runner.status.item.label, 'Test TV');
    assert.match(runner.playlist(), /p1_00000\.ts/);
    const program = runner.program;
    const before = opened;
    for (const ff of sources) ff.kill('SIGKILL');
    const until = Date.now() + 40000;
    while (Date.now() < until && !(runner.segments.at(-1).program > program && runner.status.state === 'playing')) await new Promise((r) => setTimeout(r, 300));
    assert.ok(opened > before, 'opened the stream again');
    assert.ok(runner.segments.at(-1).program > program, 'new video after the drop');
    assert.ok(runner.leadSeconds() > -5, `not running behind: ${runner.leadSeconds()}`);
  } finally {
    stopRunner(ch.id);
    for (const ff of sources) ff.kill('SIGKILL');
  }
});
