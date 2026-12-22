import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The window is counted in seconds as well as segments: re-encoded video comes in 2s segments, and 10 of those
// (20s) let a player a few seconds behind fall out of the playlist and reopen the channel.
const WINDOW = 10; // the live playlist lists at least this many segments...
const WINDOW_SECONDS = 60; // ...and at least this much video
const KEEP_BEHIND_SECONDS = 30; // segment files kept behind the window, for a player running a little late
const PREROLL_SECONDS = 30; // how far ahead of the live position segments are published

/** The finished segments in the playlist ffmpeg writes for one run: [{ duration, name, index }]. */
export function readSegments(playlist) {
  let text;
  try { text = fs.readFileSync(playlist, 'utf8'); } catch { return []; }
  const lines = text.split(/\r?\n/);
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^#EXTINF:([\d.]+)/);
    if (!m || !lines[i + 1] || lines[i + 1].startsWith('#')) continue;
    const name = lines[i + 1].trim();
    found.push({ duration: Number(m[1]), name, index: Number(name.match(/_(\d+)\.ts$/)?.[1] ?? 0) });
  }
  return found;
}

/**
 * A live playlist made of segments that are produced ahead of time and published as the clock reaches them.
 * A channel has one for the stream itself (ChannelRunner) and one for each lower resolution being watched
 * (Rendition). Both keep `segments` ({name, duration, disc, seq, program, index, contentStart}) and `timeBase`.
 */
export class Timeline {
  /** A finished segment's size in bytes (0 when it's gone), for the bitrates on the Stats page. */
  sizeOf(name) {
    try { return fs.statSync(path.join(this.dir, name)).size; } catch { return 0; }
  }

  touch(ip) {
    this.lastAccess = Date.now();
    if (ip) this.viewers.set(ip, this.lastAccess);
  }

  activeViewers() {
    const cutoff = Date.now() - config.idleSeconds * 1000;
    return [...this.viewers].filter(([, t]) => t > cutoff).map(([ip]) => ip);
  }

  /** Segments whose time has come (plus the tune-in preroll) are published; the rest wait in the buffer. */
  visibleCount() {
    if (this.timeBase == null) return 0;
    const due = (Date.now() - this.timeBase) / 1000 + PREROLL_SECONDS;
    while (this.visible < this.segments.length && this.segments[this.visible].contentStart <= due) this.visible++;
    return this.visible;
  }

  deleteSegmentFiles(seg) {
    if (seg.deleted) return;
    seg.deleted = true;
    fs.rm(path.join(this.dir, seg.name), { force: true }, () => {});
    if (this.programs.get(seg.program)?.vtt) fs.rm(path.join(this.dir, `p${seg.program}_${seg.index}.vtt`), { force: true }, () => {});
  }

  /** Index of the first segment the live playlist lists, out of the first `published`: WINDOW and WINDOW_SECONDS. */
  windowStart(published) {
    let i = published;
    for (let secs = 0; i > 0 && (published - i < WINDOW || secs < WINDOW_SECONDS);) secs += this.segments[--i].duration;
    return i;
  }

  /** Delete segments well behind the published window (the unpublished buffer is kept). */
  pruneFiles() {
    let cut = this.windowStart(this.visibleCount());
    for (let behind = 0, secs = 0; cut > 0 && (behind < 3 || secs < KEEP_BEHIND_SECONDS); behind++) secs += this.segments[--cut].duration;
    if (cut <= 0) return;
    for (const seg of this.segments.slice(0, cut)) this.deleteSegmentFiles(seg);
    // Drop bookkeeping for long-gone segments, but remember discontinuities for the sequence counter.
    if (cut > 400) {
      const drop = this.segments.splice(0, cut - 100);
      this.visible -= drop.length;
      this.droppedDisc = (this.droppedDisc || 0) + drop.filter((s) => s.disc).length;
    }
  }

  resolveWaiters() {
    const w = this.waiters;
    this.waiters = [];
    w.forEach((fn) => fn());
  }

  /**
   * Wait until a player can start: the first segment. The tune-in burst writes the next ones within seconds,
   * well before a player asks for the playlist again; waiting for two cost a copied stream a whole segment
   * (5 to 10 seconds) on every tune-in.
   */
  async waitReady(minSegments = 1, timeoutMs = 45000) {
    const until = Date.now() + timeoutMs;
    while (this.visibleCount() < minSegments && !this.stopped && Date.now() < until) {
      await Promise.race([new Promise((r) => this.waiters.push(r)), sleep(1000)]);
    }
    return this.visibleCount() > 0;
  }

  /**
   * Live media playlist. The subtitle playlist mirrors the video one segment for segment (same sequence
   * numbers, durations and discontinuities); programs without a text track just get empty cues.
   */
  playlist(kind = 'video') {
    const published = this.segments.slice(0, this.visibleCount());
    const start = this.windowStart(published.length);
    const win = published.slice(start);
    const discBefore = (this.droppedDisc || 0) + published.slice(0, start).filter((s) => s.disc).length;
    const target = this.maxTarget; // never shrinks: players expect it to stay put
    const out = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${target}`,
      `#EXT-X-MEDIA-SEQUENCE:${win[0]?.seq ?? 0}`, `#EXT-X-DISCONTINUITY-SEQUENCE:${discBefore}`];
    for (const s of win) {
      if (s.disc) out.push('#EXT-X-DISCONTINUITY');
      out.push(`#EXTINF:${s.duration.toFixed(3)},`, kind === 'subs' ? `sub/p${s.program}_${s.index}.vtt` : s.name);
    }
    return out.join('\n') + '\n';
  }

  segmentPath(name) {
    if (!/^p\d+_\d+\.ts$/.test(name)) return null;
    return path.join(this.dir, name);
  }
}
