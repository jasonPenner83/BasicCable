// Restricted channels. A channel's options.access = { restricted, pin, profiles }: it can be watched by anyone
// who knows the PIN (when `pin`), or through the addon URL of one of the listed Nuvio profiles.
//
// Stremio and IPTV players can't log in, so access travels in URLs:
// - each Nuvio profile gets its own addon URL, /p/<profile key>/manifest.json, to install in that profile;
// - the plain addon has a "Restricted" catalog that only answers a search for the PIN;
// - a restricted channel's live stream and Stremio id carry a key derived from a secret only the server knows.
// Rotating the secret (Settings) makes every handed-out key and profile URL stop working.
import crypto from 'node:crypto';
import { store } from './db.js';

function secret() {
  let s = store.getSettings().accessSecret;
  if (!s) {
    s = crypto.randomBytes(32).toString('hex');
    store.saveSettings({ accessSecret: s });
  }
  return s;
}

const mac = (what, len = 16) => crypto.createHmac('sha256', secret()).update(what).digest('hex').slice(0, len);
const same = (a, b) => typeof a === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function rotateSecret() {
  store.saveSettings({ accessSecret: crypto.randomBytes(32).toString('hex') });
}

export function accessOf(channel) {
  const a = channel?.options?.access;
  if (!a?.restricted) return null;
  return { pin: !!a.pin, profiles: Array.isArray(a.profiles) ? a.profiles.map(Number).filter((n) => n >= 1) : [] };
}

// --- keys

export function profileKey(index) { return `${index}-${mac(`profile:${index}`)}`; }

/** The profile index a /p/<key>/ URL stands for, or null. */
export function profileFromKey(key) {
  const m = /^(\d+)-([0-9a-f]{16})$/.exec(String(key || ''));
  return m && same(m[2], mac(`profile:${m[1]}`)) ? Number(m[1]) : null;
}

export function channelKey(channel) { return mac(`channel:${channel.id}`); }

/** How a channel is named in live URLs and Stremio ids: its number, plus its key when restricted. */
export function channelRef(channel) {
  return accessOf(channel) ? `${channel.id}-${channelKey(channel)}` : String(channel.id);
}

/** The channel a URL names ("7" or "7-<key>"); a restricted channel only with its key. */
export function channelFromRef(ref) {
  const m = /^(\d+)(?:[-:]([0-9a-f]{16}))?$/.exec(String(ref || ''));
  if (!m) return null;
  const channel = store.getChannel(Number(m[1]));
  if (!channel) return null;
  if (accessOf(channel) && !same(m[2], channelKey(channel))) return null;
  return channel;
}

// --- PIN

export const PIN_RE = /^\d{4,8}$/;

export function setPin(pin) {
  if (pin === '' || pin == null) return store.saveSettings({ accessPin: '' });
  if (!PIN_RE.test(String(pin))) throw new Error('The PIN must be 4 to 8 digits');
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  return store.saveSettings({ accessPin: `${salt}:${hash}` });
}

export function hasPin() { return !!store.getSettings().accessPin; }

// Wrong PINs: 5 per IP, or 20 from anywhere, within 15 minutes lock PIN entry for 15 minutes. A 4-digit PIN in
// a URL or a search box would otherwise be guessed in minutes.
const WINDOW = 15 * 60e3;
const PER_IP = 5;
const GLOBAL = 20;
const failures = new Map(); // ip -> [times]
let globalFailures = [];

function recent(list, now) { return list.filter((t) => now - t < WINDOW); }

/** 'ok', 'wrong' or 'locked'. */
export function checkPin(pin, ip = '', now = Date.now()) {
  const stored = store.getSettings().accessPin;
  if (!stored || !PIN_RE.test(String(pin ?? ''))) return 'wrong';
  const mine = recent(failures.get(ip) || [], now);
  globalFailures = recent(globalFailures, now);
  if (mine.length >= PER_IP || globalFailures.length >= GLOBAL) return 'locked';
  const [salt, hash] = stored.split(':');
  const ok = same(crypto.scryptSync(String(pin), salt, 32).toString('hex'), hash);
  if (ok) {
    failures.delete(ip);
    return 'ok';
  }
  mine.push(now);
  failures.set(ip, mine);
  globalFailures.push(now);
  return 'wrong';
}

export function resetPinFailures() {
  failures.clear();
  globalFailures = [];
}

// --- who may watch

/** ctx: { profile: index or null, pin: true when the PIN was given }. */
export function canWatch(channel, ctx = {}) {
  const a = accessOf(channel);
  if (!a) return true;
  if (ctx.profile != null && a.profiles.includes(ctx.profile)) return true;
  return !!(ctx.pin && a.pin);
}
