import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-fit-'));
process.env.HLS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-fit-hls-'));
const { checkFit, isStretched, pictureEdges, pixelShape } = await import('../src/fitting.js');
const { encodeArgs } = await import('../src/rendition.js');
const { ChannelRunner } = await import('../src/playout.js');
const { probe } = await import('../src/probe.js');
const encoders = (() => { try { return execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString(); } catch { return ''; } })();
const skip = !encoders.includes('libx264') && 'ffmpeg with libx264 not installed';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-fit-files-'));
const channel = { id: 1, number: 1, options: { screenFit: '4:3' } };
const ff = (...args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
function make(name, vf, codec = 'libx264', size = '640x360') {
  const file = path.join(dir, name);
  ff('-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=10:duration=12`, '-vf', `${vf},format=yuv420p`, '-c:v', codec, '-preset', 'ultrafast', '-g', '10', file);
  return file;
}
const shapeOf = (file) => {
  const s = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_streams', '-of', 'json', file])).streams[0];
  return { size: `${s.width}x${s.height}`, dar: s.display_aspect_ratio, sar: s.sample_aspect_ratio };
};
/** The channel's own ffmpeg arguments, without the network options, which a local file doesn't take. */
function output(info, file, options, name) {
  const args = ChannelRunner.prototype.mainArgs.call({ capsBurst: false }, { url: file }, info, options.channel || channel, 0, 5, options.subs || null, options);
  const out = path.join(dir, name);
  const at = args.indexOf('-i');
  ff(...args.slice(at), '-f', 'mpegts', out);
  return shapeOf(out);
}

test('a picture that fills a widescreen frame is stretched; one between black bars is not', { skip }, async () => {
  const stretched = make('stretched.mkv', 'null');
  const bars = make('bars.mkv', 'scale=480:360,pad=640:360:80:0');
  // Over HTTP with byte ranges, as from a debrid service.
  const server = http.createServer((req, res) => {
    const file = path.join(dir, path.basename(req.url));
    const { size } = fs.statSync(file);
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range || '')?.[1] || 0);
    res.writeHead(req.headers.range ? 206 : 200, { 'accept-ranges': 'bytes', 'content-length': size - from, 'content-range': `bytes ${from}-${size - 1}/${size}` });
    fs.createReadStream(file, { start: from }).on('error', () => res.destroy()).pipe(res);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    for (const [file, want] of [[stretched, true], [bars, false]]) {
      const url = `http://127.0.0.1:${server.address().port}/${path.basename(file)}`;
      const info = await probe(url);
      await checkFit({ url }, info, channel);
      assert.equal(info.stretched, want, path.basename(file));
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('dark scenes and unreadable files are left alone; only marked channels look at all', async () => {
  const looks = (...list) => async () => list.shift() ?? null;
  assert.equal(await pictureEdges('u', null, 100, looks({ x1: 200, x2: 400 }, { x1: 639, x2: 0 }, { x1: 210, x2: 300 })), null);
  assert.equal(await pictureEdges('u', null, 100, looks()), null);
  // One dark scene that looks like bars isn't enough.
  assert.equal(await pictureEdges('u', null, 100, looks({ x1: 80, x2: 559 }, { x1: 0, x2: 639 })), 'full');
  assert.equal(await pictureEdges('u', null, 100, looks({ x1: 80, x2: 559 }, { x1: 82, x2: 558 })), 'bars');

  const never = async () => { throw new Error('looked'); };
  const video = { width: 1920, height: 1080 };
  const plain = { video };
  await checkFit({}, plain, { options: {} }, never);
  assert.equal(isStretched({ ...plain, stretched: true }, { options: {} }), false);
  for (const v of [{ width: 1440, height: 1080 }, { width: 720, height: 480, sample_aspect_ratio: '8:9' }, { width: 1920, height: 800 }]) {
    const info = { video: v };
    await checkFit({}, info, channel, never);
    assert.equal(info.stretched, false);
  }
});

test('copied video is marked as 4:3, re-encoded video has 4:3 pixels', { skip }, async () => {
  assert.equal(pixelShape({ width: 3840, height: 2160 }), '3/4');
  for (const codec of ['libx264', 'libx265']) {
    if (!encoders.includes(codec)) continue;
    const file = make(`${codec}.mkv`, 'null', codec);
    const info = { ...(await probe(file)), stretched: true };
    assert.deepEqual(output(info, file, {}, `${codec}-copy.ts`), { size: '640x360', dar: '4:3', sar: '3:4' });
    assert.deepEqual(output(info, file, { transcode: true }, `${codec}-enc.ts`), { size: '480x360', dar: '4:3', sar: '1:1' });
    // Off: untouched.
    assert.equal(output(info, file, { channel: { options: {} } }, `${codec}-off.ts`).dar, '16:9');
    // A lower-bandwidth version of the marked stream.
    const out = path.join(dir, `${codec}-r.ts`);
    const source = { video: info.video, bitrate: 300000, stretched: true };
    ff('-i', path.join(dir, `${codec}-copy.ts`), ...encodeArgs(360, source, { tonemap: false }), '-f', 'mpegts', out);
    assert.deepEqual(shapeOf(out), { size: '480x360', dar: '4:3', sar: '1:1' });
  }
});
