// Reading a live stream from a playlist: what it holds, and ffmpeg's arguments for it.
import { execFile } from 'node:child_process';
import { config } from './config.js';
import { headerArgs } from './probe.js';

const PROBE_TTL_MS = 60 * 60000;
const BURST_SECONDS = 30;
// Players everywhere handle these; anything else (MPEG-2 from an antenna tuner, mostly) is re-encoded.
const COPY_VIDEO = new Set(['h264', 'hevc']);
const probed = new Map(); // stream url + resolution -> { at, info }

/** Options for reading `entry`, for ffmpeg and ffprobe alike. A playlist may only lead to other web addresses. */
function inputArgs(entry, info) {
  return [...headerArgs(entry.headers), '-rw_timeout', '15000000', '-analyzeduration', '3000000', '-protocol_whitelist', 'http,https,httpproxy,tcp,tls,crypto,data',
    // Newer ffmpeg turns down HLS segments whose names don't end in a known video extension; many streams' don't.
    ...(info?.anyExtension ? ['-extension_picky', '0'] : [])];
}

/**
 * What to play from ffprobe's report: of the versions of the stream on offer, the largest one within the channel's
 * resolution (or the smallest, if all are larger), with that version's own sound.
 */
export function chooseStreams(report, maxHeight) {
  const all = report.streams || [];
  const videos = all.filter((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  if (!videos.length) return null;
  const rate = (s) => Number(s.tags?.variant_bitrate || s.bit_rate) || 0;
  const size = (s) => s.height || 0;
  const fits = videos.filter((s) => size(s) <= maxHeight);
  const video = fits.length ? fits.reduce((a, b) => (size(b) > size(a) || (size(b) === size(a) && rate(b) > rate(a)) ? b : a))
    : videos.reduce((a, b) => (size(b) < size(a) ? b : a));
  const program = (report.programs || []).find((p) => (p.streams || []).some((s) => s.index === video.index));
  const mine = new Set(program?.streams.map((s) => s.index));
  const audio = all.filter((s) => s.codec_type === 'audio');
  const own = audio.filter((s) => mine.has(s.index));
  return { container: report.format?.format_name || '', video, audio: own.length ? own : audio };
}

function ffprobe(entry, info) {
  return new Promise((resolve) => {
    const args = ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-show_programs', ...inputArgs(entry, info), entry.url];
    execFile(config.ffprobe, args, { timeout: 25000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      let report = null;
      try { report = JSON.parse(stdout); } catch { /* nothing usable */ }
      resolve({ report: err ? null : report, stderr: String(stderr || '') });
    });
  });
}

/** Look at the stream: { container, video, audio, anyExtension }, or null when it isn't playing. */
export async function probeLive(entry, maxHeight) {
  const key = `${maxHeight} ${entry.url}`;
  const hit = probed.get(key);
  if (hit && Date.now() - hit.at < PROBE_TTL_MS) return hit.info;
  let r = await ffprobe(entry);
  let anyExtension = false;
  if (!r.report?.streams?.length && /allowed_(segment_)?extensions|extension_picky/.test(r.stderr)) {
    anyExtension = true;
    r = await ffprobe(entry, { anyExtension });
  }
  const info = r.report && chooseStreams(r.report, maxHeight);
  if (!info) return null;
  info.anyExtension = anyExtension;
  if (probed.size > 500) probed.clear();
  probed.set(key, { at: Date.now(), info });
  return info;
}

export function forgetProbe(entry) {
  for (const key of probed.keys()) if (key.endsWith(` ${entry.url}`)) probed.delete(key);
}

export const needsEncoding = (info) => !COPY_VIDEO.has(info.video.codec_name);

/**
 * ffmpeg's arguments for a live stream. `audio` is the chosen sound track (or null). An HLS stream is joined a
 * few segments back, which fills the players' cushion at once; `resuming` joins nearer its end, so that less is
 * shown twice after a drop.
 */
export function liveArgs(entry, info, { audio = null, copyAudio = false, transcode = false, burst = true, resuming = false, preset = 'veryfast' } = {}) {
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', ...inputArgs(entry, info),
    '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_on_network_error', '1', '-reconnect_on_http_error', '5xx', '-reconnect_delay_max', '5'];
  if (/\bhls\b/.test(info.container)) args.push('-live_start_index', resuming ? '-2' : '-5');
  // A live source sets its own pace. This only holds back one that sends everything at once.
  if (burst) args.push('-readrate', '1', '-readrate_initial_burst', String(BURST_SECONDS));
  args.push('-i', entry.url, '-map', `0:${info.video.index}`);
  if (transcode) {
    args.push('-vf', "yadif=deint=interlaced,scale=-2:'min(1080,ih)',format=yuv420p", '-c:v', 'libx264', '-preset', preset, '-crf', '21',
      '-maxrate', '10M', '-bufsize', '20M', '-force_key_frames', 'expr:gte(t,n_forced*2)', '-sc_threshold', '0');
  } else args.push('-c:v', 'copy');
  if (audio) {
    args.push('-map', `0:${audio.index}`);
    if (copyAudio || (audio.codec_name === 'aac' && (audio.channels || 2) <= 2)) args.push('-c:a', 'copy');
    else args.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2');
  }
  args.push('-sn', '-dn', '-max_muxing_queue_size', '2048');
  return args;
}
