// Lower-bandwidth versions of a channel ("renditions"): /live/3/720p/index.m3u8.
//
// A rendition is made from the segments the channel has already produced, not from the debrid link. However many
// resolutions are being watched, the channel keeps its one ffmpeg and its one download, and every version shows
// the same moment. The channel's segments run up to READ_AHEAD_SECONDS ahead of real time, which gives the
// encoder that long to get past a hard scene.
//
// Each program is one continuous encode: its segments are fed to ffmpeg's stdin as they appear. (Encoding them
// one at a time would drop the frames after each cut in files with open GOPs, which most x265 releases have.)
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config, log } from './config.js';
import { fitScale } from './fitting.js';
import { Timeline, readSegments } from './timeline.js';

// Height -> the most video bitrate it may use, in kbit/s. Quiet scenes use less (it's constant quality below that).
const LADDER = new Map([[1080, 5000], [720, 2800], [480, 1200], [360, 700]]);
export const HEIGHTS = [...LADDER.keys()];
const AUDIO_KBPS = 192;
const PRESET = process.env.TRANSCODE_PRESET || 'veryfast';
const SEGMENT_SECONDS = 4;
const POLL_MS = 300;
const LAG_WARN_SECONDS = 5; // this far behind while the channel itself is on time: the encoder can't keep up
const LAG_LOG_MS = 60000;
// The timestamp ffmpeg's MPEG-TS muxer gives to time zero. Segments read back in already have it added.
const TS_ZERO = 1.4;
// Joining a program part-way, the copied video starts at the keyframe before that point but the sound only at the
// point itself, seconds later. ffmpeg has to look that far for the sound, or it gives up on the file. It stops
// looking as soon as it has found both.
const PROBE = ['-analyzeduration', '30000000', '-probesize', '100000000'];
// A live source arrives in real time, so all that looking would be waiting. It starts with picture and sound together.
const LIVE_PROBE = ['-analyzeduration', '1500000'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** "720p" or "720" -> 720; null for anything that isn't one of HEIGHTS. */
export function parseHeight(value) {
  const m = /^(\d{3,4})p?$/i.exec(String(value ?? '').trim());
  return m && LADDER.has(Number(m[1])) ? Number(m[1]) : null;
}

/** Peak bits per second of a rendition, for the master playlist. */
export function bandwidth(height) { return (LADDER.get(height) * 1.5 + AUDIO_KBPS) * 1000; }

const boxWidth = (height) => Math.round((height * 16) / 9 / 2) * 2;

/**
 * ffmpeg's output options for one program. `source` describes what the channel is sending: { video, bitrate } of
 * a copied file, or null for something generated or re-encoded. `stretched`: it is only marked to be shown as
 * 4:3 (see fitting.js); here it gets real 4:3 pixels, for players that ignore the mark.
 */
export function encodeArgs(height, source, { tonemap = true, audioCodec = null, forceEncode = false } = {}) {
  const cap = LADDER.get(height);
  const width = boxWidth(height);
  const v = source?.video;
  const kbps = source?.bitrate ? source.bitrate / 1000 : null;
  // Already H.264 and small enough: pass it on. Only 8-bit SDR H.264 counts, so these versions play on anything,
  // Chromecasts included (no HEVC, AV1, 10-bit or HDR). Video the channel already re-encoded is never encoded a
  // second time when it fits: two encodes at once are more than a small server can do in real time.
  const h264 = v?.codec_name === 'h264' && (!v.pix_fmt || v.pix_fmt === 'yuv420p' || v.pix_fmt === 'yuvj420p') &&
    !/^(smpte2084|arib-std-b67)$/.test(v.color_transfer || '');
  const fits = !forceEncode && !source?.stretched && h264 && v.width && v.width <= width && v.height <= height &&
    (source.encoded || (kbps && kbps <= cap + AUDIO_KBPS));
  // Lossless and DTS tracks (channels that keep the original audio) can be bigger than the picture.
  const audio = !audioCodec || ['aac', 'ac3', 'eac3'].includes(audioCodec) ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', `${AUDIO_KBPS}k`, '-ac', '2'];
  if (fits) return ['-c:v', 'copy', ...audio];
  // Never more than the source uses (a small file scaled down), but enough to look right.
  const max = Math.round(kbps ? Math.min(cap, Math.max(kbps, cap / 3)) : cap);
  const vf = [source?.stretched ? fitScale(height) : `scale=w='min(iw,${width})':h='min(ih,${height})':force_original_aspect_ratio=decrease:force_divisible_by=2`];
  const transfer = v?.color_transfer;
  if (tonemap && /^(smpte2084|arib-std-b67)$/.test(transfer || '')) {
    vf.push(`zscale=tin=${transfer}:min=bt2020nc:pin=bt2020:t=linear:npl=100`, 'format=gbrpf32le', 'zscale=p=bt709',
      'tonemap=hable:desat=0', 'zscale=t=bt709:m=bt709:r=tv');
  }
  vf.push('format=yuv420p');
  return ['-vf', vf.join(','), '-fps_mode', 'vfr', '-c:v', 'libx264', '-preset', PRESET, '-crf', '23',
    '-maxrate', `${max}k`, '-bufsize', `${max * 2}k`,
    // By the last keyframe rather than a count of them: the timestamps don't start at zero.
    '-force_key_frames', 'expr:if(isnan(prev_forced_t),1,gte(t,prev_forced_t+2))', '-sc_threshold', '0', ...audio];
}

export class Rendition extends Timeline {
  constructor(runner, height, caps = {}) {
    super();
    this.runner = runner;
    this.height = height;
    this.caps = caps;
    this.dir = path.join(runner.dir, `${height}p`);
    fs.mkdirSync(this.dir, { recursive: true });
    this.segments = [];
    this.programs = new Map();
    this.program = 0;
    this.nextSeq = 0;
    this.visible = 0;
    this.maxTarget = 6;
    this.viewers = new Map();
    this.waiters = [];
    this.lastAccess = Date.now();
    this.stopped = false;
    this.proc = null;
    this.mode = 'starting';
    this.work = null; // the current program: { since, idle (ms spent waiting for the channel), content }
    this.fed = -1; // sequence number of the last channel segment used
    this.loop = this.run().catch((e) => {
      log.error(`channel ${runner.channelId} ${height}p crashed:`, e);
      this.stop();
    });
  }

  /** The channel's clock: both timelines publish the same moment at the same time. */
  get timeBase() { return this.runner.timeBase; }

  touch(ip) {
    super.touch(ip);
    this.runner.touch(ip);
  }

  stop() {
    this.stopped = true;
    this.proc?.kill('SIGKILL');
    this.resolveWaiters();
    this.runner.renditions.delete(this.height);
    // (When the channel stops, its folder goes with everything in it.)
    if (!this.runner.stopped) setTimeout(() => fs.rm(this.dir, { recursive: true, force: true }, () => {}), 2000).unref();
  }

  /** How fast the current program is being encoded, in times real time, not counting waits for more video. */
  speed() {
    if (this.mode !== 'transcoding' || !this.work) return null;
    const { since, idle, content, waitingFrom, last } = this.work;
    const ms = (waitingFrom || last || since) - since - idle;
    return ms > 1000 && content ? Math.round((content * 100000) / ms) / 100 : null;
  }

  /** The channel threw away its unpublished video (a skip): do the same, and start on what replaces it. */
  dropUnpublished() {
    const keep = this.visibleCount();
    for (const seg of this.segments.slice(keep)) this.deleteSegmentFiles(seg);
    this.segments.length = keep;
    this.fed = Math.max(this.fed, this.runner.nextSeq - 1);
    this.dropped = true;
    this.proc?.kill('SIGKILL');
  }

  nextSource() { return this.runner.segments.find((s) => s.seq > this.fed); }

  /** Start at what's on screen now, so a new player gets the same cushion as on the channel itself. */
  startAtLive() {
    const src = this.runner.segments;
    const now = (Date.now() - this.timeBase) / 1000;
    let i = src.findLastIndex((s) => s.contentStart <= now && s.seq > this.fed);
    if (i < 0) i = src.findIndex((s) => s.seq > this.fed);
    if (i < 0) return;
    this.fed = src[i].seq - 1;
    // Count the discontinuities before it as the channel does, or the subtitle playlist wouldn't line up.
    if (!this.segments.length) this.droppedDisc = (this.runner.droppedDisc || 0) + src.slice(0, i + 1).filter((s) => s.disc).length;
  }

  async run() {
    while (!this.stopped && !this.nextSource()) await sleep(POLL_MS);
    if (this.stopped) return;
    this.startAtLive();
    let failed = false;
    while (!this.stopped) {
      const first = this.nextSource();
      if (!first) { await sleep(POLL_MS); continue; }
      this.dropped = false;
      const r = await this.encodeProgram(first, failed);
      if (this.stopped) return;
      failed = r.code !== 0 && !this.dropped;
      if (failed) await sleep(1000);
      if (r.fellBehind) {
        log.warn(`channel ${this.runner.channelId} ${this.height}p: too far behind, jumping ahead to live`);
        this.startAtLive();
      }
    }
  }

  /** Encode the channel's segments from `first` to the end of its program, as they become available. */
  async encodeProgram(first, forceEncode) {
    const id = this.runner.channelId;
    const n = ++this.program;
    this.programs.set(n, {});
    const meta = this.runner.programs.get(first.program) || {};
    const playlist = path.join(this.dir, `p${n}_.m3u8`);
    const out = encodeArgs(this.height, meta.source, { tonemap: this.caps.tonemap, audioCodec: meta.audioCodec, forceEncode });
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', ...(this.runner.live ? LIVE_PROBE : PROBE), '-copyts', '-f', 'mpegts', '-i', 'pipe:0',
      '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn', ...out, '-max_muxing_queue_size', '2048', '-output_ts_offset', String(-TS_ZERO),
      '-f', 'hls', '-hls_time', String(SEGMENT_SECONDS), '-hls_list_size', '0', '-hls_segment_type', 'mpegts',
      '-hls_segment_filename', path.join(this.dir, `p${n}_%05d.ts`), playlist];
    log.debug('ffmpeg', args.join(' '));
    log.info(`channel ${id} ${this.height}p: ${out[1] === 'copy' ? 'passing the video on as it is (already small enough)' : 'transcoding'}`);
    this.mode = out[1] === 'copy' ? 'copying' : 'transcoding';
    const work = this.work = { since: Date.now(), idle: 0, content: 0, waitingFrom: 0, last: 0 };
    const proc = spawn(config.ffmpeg, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    this.proc = proc;
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(0, 4000); });
    proc.stdin.on('error', () => {}); // ffmpeg went away: its exit code says why
    let drained = () => {};
    proc.stdin.on('drain', () => drained());
    let closed = false;
    const exit = new Promise((resolve) => {
      proc.on('error', (e) => { stderr += e.message; closed = true; drained(); resolve(-1); });
      proc.on('close', (code) => { closed = true; drained(); resolve(code); });
    });

    let seen = 0;
    let content = first.contentStart;
    const ingest = () => {
      if (this.dropped) return;
      const found = readSegments(playlist);
      for (const seg of found.slice(seen)) {
        this.segments.push({ ...seg, size: this.sizeOf(seg.name), program: n, seq: this.nextSeq++, disc: seen === 0 && this.segments.length > 0, contentStart: content });
        content += seg.duration;
        work.content += seg.duration;
        if (!work.waitingFrom) work.last = Date.now();
        this.maxTarget = Math.max(this.maxTarget, Math.ceil(seg.duration));
        seen++;
      }
      if (seen) this.resolveWaiters();
      this.pruneFiles();
      this.noteLag();
    };
    const poll = setInterval(ingest, POLL_MS);

    let fellBehind = false;
    for (let seg = first; seg && !closed;) {
      try {
        for await (const chunk of fs.createReadStream(path.join(this.runner.dir, seg.name))) {
          if (closed) break;
          if (!proc.stdin.write(chunk) && !closed) await new Promise((r) => { drained = r; });
        }
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        fellBehind = !this.dropped; // the channel has already deleted it
        break;
      }
      if (this.dropped) break;
      this.fed = seg.seq;
      seg = null;
      work.waitingFrom = Date.now();
      while (!closed && !this.stopped) {
        const next = this.nextSource();
        if (next) { if (next.program === first.program) seg = next; break; }
        if (this.runner.programs.get(first.program)?.ended) break;
        await sleep(POLL_MS);
      }
      if (seg) {
        work.idle += Date.now() - work.waitingFrom;
        work.waitingFrom = 0;
      }
    }
    proc.stdin.end();
    const code = await exit;
    clearInterval(poll);
    ingest();
    if (this.proc === proc) this.proc = null;
    if (code !== 0 && !this.stopped && !this.dropped) {
      log.warn(`ffmpeg exited ${code} on channel ${id} ${this.height}p: ${stderr.trim().split('\n').slice(0, 4).join(' | ')}`);
    }
    // Nothing came out of it: the next try starts from the same segment, so viewers don't lose it. Only once.
    if (code !== 0 && !seen && !forceEncode && !this.dropped) this.fed = first.seq - 1;
    return { code, fellBehind };
  }

  /** Say so when the encoder is what's holding viewers up; nothing else would. */
  noteLag() {
    const last = this.segments.at(-1);
    if (!last || this.timeBase == null) return;
    const lead = last.contentStart + last.duration - (Date.now() - this.timeBase) / 1000;
    if (lead > -LAG_WARN_SECONDS || this.runner.leadSeconds() < lead + 10) return;
    if (Date.now() - (this.lagWarned || 0) < LAG_LOG_MS) return;
    this.lagWarned = Date.now();
    log.warn(`channel ${this.runner.channelId} ${this.height}p: transcoding is ${Math.round(-lead)}s behind real time; this machine is too slow for it. ` +
      'Use a lower resolution, or a faster TRANSCODE_PRESET (superfast, ultrafast)');
  }
}
