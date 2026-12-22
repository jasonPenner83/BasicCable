// Numbers for the Stats page: what each running channel and transcode is doing, and how hard the machine works.
// Kept in memory only: the last HISTORY samples, one every SAMPLE_MS, since the server started.
import fs from 'node:fs';
import os from 'node:os';
import { config } from './config.js';
import { store } from './db.js';
import { activeRunners } from './playout.js';

const SAMPLE_MS = 5000;
const HISTORY = 180; // 15 minutes
const BITRATE_SECONDS = 60; // bitrates are averaged over about this much video
const TICKS = 100; // clock ticks per second in /proc/<pid>/stat (USER_HZ, 100 on every Linux Node runs on)

const history = []; // { t, cpu, sent (bits/s), streams }
const procs = new Map(); // ffmpeg pid -> { t, ticks, cpu }
let sentBytes = 0;
let last = null; // { t, busy, total, sent }

/** Called for every live segment handed to a player. */
export function countSent(bytes) { sentBytes += bytes; }

function cpuTimes() {
  let busy = 0, total = 0;
  for (const { times } of os.cpus()) {
    const all = Object.values(times).reduce((a, b) => a + b, 0);
    total += all;
    busy += all - times.idle;
  }
  return { busy, total };
}

/** CPU ticks a process has used, or null where /proc doesn't exist (or the process is gone). */
export function parseTicks(stat) {
  // The command name is in brackets and may hold spaces: count fields from the last bracket.
  const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const n = Number(f[11]) + Number(f[12]);
  return Number.isFinite(n) ? n : null;
}
function procTicks(pid) {
  try { return parseTicks(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return null; }
}

export function sample(now = Date.now()) {
  const c = cpuTimes();
  const runners = activeRunners();
  if (last) {
    const secs = (now - last.t) / 1000;
    history.push({
      t: now,
      cpu: c.total > last.total ? Math.round(((c.busy - last.busy) / (c.total - last.total)) * 100) : 0,
      sent: secs > 0 ? Math.round(((sentBytes - last.sent) * 8) / secs) : 0,
      streams: runners.length,
    });
    if (history.length > HISTORY) history.shift();
  }
  last = { t: now, ...c, sent: sentBytes };
  const pids = new Set();
  for (const t of runners.flatMap((r) => [r, ...r.renditions.values()])) {
    const pid = t.proc?.pid;
    const ticks = pid && procTicks(pid);
    if (ticks == null || !pid) continue;
    pids.add(pid);
    const prev = procs.get(pid);
    // Percent of one core, as in top: 200 is two cores busy.
    const cpu = prev && now > prev.t ? Math.round(((ticks - prev.ticks) / TICKS / ((now - prev.t) / 1000)) * 100) : null;
    procs.set(pid, { t: now, ticks, cpu });
  }
  for (const pid of procs.keys()) if (!pids.has(pid)) procs.delete(pid);
}

/** Average bits per second of the newest `seconds` of video. */
export function bitrateOf(segments, seconds = BITRATE_SECONDS) {
  let secs = 0, bytes = 0;
  for (let i = segments.length - 1; i >= 0 && secs < seconds; i--) {
    if (!segments[i].size) continue;
    secs += segments[i].duration;
    bytes += segments[i].size;
  }
  return secs ? Math.round((bytes * 8) / secs) : null;
}

const aheadOf = (t) => {
  const s = t.segments.at(-1);
  return s && t.timeBase != null ? Math.round(s.contentStart + s.duration - (Date.now() - t.timeBase) / 1000) : null;
};
const cpuOf = (t) => (t.proc && procs.get(t.proc.pid)?.cpu) ?? null;

export function stats() {
  let disk = null;
  try {
    const st = fs.statfsSync(config.hlsDir);
    disk = { free: st.bavail * st.bsize, total: st.blocks * st.bsize };
  } catch { /* not supported */ }
  const latest = history.at(-1);
  // Players fetch a segment every few seconds, so one sample is all or nothing: average the last 30s.
  const lately = history.slice(-6);
  return {
    now: Date.now(),
    uptime: Math.round(process.uptime()),
    cpu: { percent: latest?.cpu ?? null, cores: os.availableParallelism(), load: os.loadavg()[0] },
    memory: { free: os.freemem(), total: os.totalmem() },
    buffer: disk,
    sent: { rate: lately.length ? Math.round(lately.reduce((a, p) => a + p.sent, 0) / lately.length) : null, total: sentBytes },
    history,
    channels: activeRunners().map((r) => {
      const c = store.getChannel(r.channelId);
      const transcodes = [...r.renditions.values()].map((v) => ({
        resolution: `${v.height}p`,
        mode: v.mode, // 'transcoding', 'copying' (already small enough) or 'starting'
        speed: v.speed(),
        bitrate: bitrateOf(v.segments),
        ahead: aheadOf(v),
        cpu: cpuOf(v),
        viewers: v.activeViewers(),
      }));
      const lower = new Set(transcodes.flatMap((t) => t.viewers));
      const s = r.status;
      return {
        id: r.channelId, number: c?.number ?? r.channelId, name: c?.name ?? '', state: s.state, message: s.message,
        title: s.item?.label || '', codec: s.stream?.codec || null, height: s.stream?.height || null,
        reencoding: !!r.reencoding, bitrate: bitrateOf(r.segments), ahead: aheadOf(r), cpu: cpuOf(r),
        viewers: r.activeViewers().filter((ip) => !lower.has(ip)), transcodes,
      };
    }),
  };
}

export function startStats() {
  sample();
  setInterval(sample, SAMPLE_MS).unref();
}
