// Screen fitting: showing 4:3 programs in their real shape.
//
// Some releases of 4:3 shows (many fan-made 4K upscales) have the picture stretched to fill a widescreen frame.
// The file says it is ordinary 16:9, so no player can tell. On a channel marked as 4:3, a widescreen file whose
// picture reaches both sides is one of those. One with black bars at the sides is already right.
import { execFile } from 'node:child_process';
import { config, log } from './config.js';
import { headerArgs } from './probe.js';

const LOOK_AT = [0.3, 0.5, 0.7, 0.15, 0.85]; // where in the file to look, as parts of its length
const LOOK_W = 640;
const LOOK_H = 360;
const LOOK_TIMEOUT_MS = 12000;
const COPY_SHAPE = { h264: 'h264_metadata', hevc: 'hevc_metadata' };

const wantsFourThree = (channel) => channel?.options?.screenFit === '4:3';

/** The shape a file claims to be shown in (width / height), or null. */
function displayShape(v) {
  if (!v?.width || !v.height) return null;
  const m = /^(\d+):(\d+)$/.exec(v.sample_aspect_ratio || '');
  const sar = m && Number(m[1]) && Number(m[2]) ? Number(m[1]) / Number(m[2]) : 1;
  return (v.width * sar) / v.height;
}

/** Left and right edge of the picture over a few keyframes from `at` seconds: { x1, x2 } of LOOK_W; null when unreadable. */
function lookAt(url, headers, at) {
  return new Promise((resolve) => {
    const args = ['-hide_banner', '-nostdin', '-rw_timeout', '10000000', '-skip_frame', 'nokey', ...headerArgs(headers), '-ss', at.toFixed(2), '-i', url,
      '-map', '0:v:0', '-an', '-sn', '-dn', '-frames:v', '4', '-fps_mode', 'passthrough',
      '-vf', `scale=${LOOK_W}:${LOOK_H},format=yuv420p,cropdetect=limit=0.1:round=2:skip=0`, '-f', 'null', '-'];
    execFile(config.ffmpeg, args, { timeout: LOOK_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, _out, stderr) => {
      const seen = [...String(stderr || '').matchAll(/\bx1:(-?\d+) x2:(-?\d+)/g)].at(-1); // cropdetect's area only grows
      if (err || !seen) return resolve(null);
      resolve({ x1: Number(seen[1]), x2: Number(seen[2]) });
    });
  });
}

/**
 * Whether the picture reaches the sides of its frame: 'full', or 'bars' for a 4:3 picture between black bars.
 * Null when that can't be told (dark scenes, or a file that won't read).
 */
export async function pictureEdges(url, headers, duration, look = lookAt) {
  let x1 = LOOK_W;
  let x2 = -1;
  let looks = 0;
  for (const part of duration ? LOOK_AT : [0]) {
    const r = await look(url, headers, (duration || 0) * part);
    if (!r) break;
    if (r.x2 <= r.x1) continue; // all black
    looks++;
    x1 = Math.min(x1, r.x1);
    x2 = Math.max(x2, r.x2);
    // A 4:3 picture takes up the middle 75%: 80 to 560. Anything well outside that is picture, not a bar.
    if (x1 < 50 && x2 > LOOK_W - 50) return 'full';
    if (looks >= 2 && x1 >= 70 && x1 <= 95 && x2 >= 545 && x2 <= 570) return 'bars';
  }
  return null;
}

/**
 * On a channel marked as 4:3, find out whether this file is a stretched one and note it in `info.stretched`.
 * Only looks once per file. When unsure, the file is left as it is.
 */
export async function checkFit(cand, info, channel, look) {
  if (!wantsFourThree(channel) || !info?.video || info.stretched !== undefined) return;
  const shape = displayShape(info.video);
  if (!shape || shape < 1.7 || shape > 1.85) { info.stretched = false; return; } // 4:3 already, or a wide film
  const edges = await pictureEdges(cand.url, cand.headers, info.duration, look);
  if (!edges) log.info(`channel ${channel.number}: couldn't tell whether the picture is stretched; showing it as it is`);
  info.stretched = edges === 'full';
}

/** True when this file's picture has to be brought back to 4:3 on this channel. */
export const isStretched = (info, channel) => wantsFourThree(channel) && info?.stretched === true;

/** The pixel shape that shows a frame of this size as 4:3, e.g. "3/4" for 3840x2160. */
export function pixelShape({ width, height }) {
  let [a, b] = [4 * height, 3 * width];
  const [num, den] = [a, b];
  while (b) [a, b] = [b, a % b];
  return `${num / a}/${den / a}`;
}

/** ffmpeg options that make copied video show as 4:3 without re-encoding it; null for codecs that can't say so. */
export function copyFitArgs(video) {
  const bsf = COPY_SHAPE[video?.codec_name];
  return bsf ? ['-bsf:v', `${bsf}=sample_aspect_ratio=${pixelShape(video)}`] : null;
}

/** Scale filter to real 4:3 pixels, at most `maxHeight` tall. */
export const fitScale = (maxHeight) =>
  `scale=w='trunc(min(ih,${maxHeight})*2/3)*2':h='trunc(min(ih,${maxHeight})/2)*2',setsar=1`;
