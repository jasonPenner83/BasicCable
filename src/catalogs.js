// The addon list (imported from Nuvio, see nuvio.js) and what can be browsed through it: every content type
// the addons offer ("movie", "series", "anime"...), each type's catalogs ("Popular", "Top rated") and their
// filters ("genre": Action, Comedy...). A whole catalog can also be a pool source that refreshes daily.
import { store } from './db.js';
import { log } from './config.js';
import { fetchJson, rememberMetaSource } from './metadata.js';
import { addonBase } from './picker.js';

const HOUR = 3600e3;
const DAY = 24 * HOUR;
export const ADDON_STATUSES = ['available', 'restricted', 'unused'];
const CINEMETA = 'https://v3-cinemeta.strem.io';

/** Whether a channel is a restricted one (PIN or profile). */
export function isRestricted(channel) {
  return !!channel?.options?.access?.restricted;
}

const TYPE_LABELS = { movie: 'Movies', series: 'Series', tv: 'TV channels', channel: 'Channels', anime: 'Anime', other: 'Other' };
export function typeLabel(type) {
  return TYPE_LABELS[type] || String(type).replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function metaAddonBase() {
  return addonBase(store.getSettings().metaAddon || CINEMETA);
}

/** Every addon in the list, plus the metadata addon from Settings (always available unless listed otherwise). */
export function listAddons() {
  const rows = store.all('SELECT * FROM addons ORDER BY name COLLATE NOCASE, base');
  const meta = metaAddonBase();
  if (!rows.some((r) => r.base === meta)) {
    rows.unshift({ base: meta, url: `${meta}/manifest.json`, name: 'Metadata addon (Settings)', status: 'available', origin: 'meta', profiles: [], manifest: {}, error: '', fetched_at: 0 });
  }
  return rows;
}

function getAddon(base) {
  return listAddons().find((a) => a.base === base) || null;
}

export function setAddonStatus(base, status) {
  if (!ADDON_STATUSES.includes(status)) throw new Error(`Status must be one of ${ADDON_STATUSES.join(', ')}`);
  const r = store.run('UPDATE addons SET status = ? WHERE base = ?', status, base);
  if (!r.changes) throw new Error('No such addon');
  return getAddon(base);
}

const resourceNames = (m) => (m.resources || []).map((r) => (typeof r === 'string' ? r : r?.name)).filter(Boolean);

/** Fetch (or reuse, for 12 hours) an addon's manifest. */
async function manifestOf(addon, { force = false } = {}) {
  if (!force && addon.fetched_at && Date.now() - addon.fetched_at < 12 * HOUR && addon.manifest?.id) return addon.manifest;
  try {
    const m = await fetchJson(`${addon.base}/manifest.json`, { timeoutMs: 15000 });
    if (addon.origin !== 'meta') {
      store.run('UPDATE addons SET manifest = ?, name = CASE WHEN name = \'\' THEN ? ELSE name END, error = \'\', fetched_at = ? WHERE base = ?',
        JSON.stringify(m), m.name || '', Date.now(), addon.base);
    }
    addon.manifest = m;
    return m;
  } catch (e) {
    if (addon.origin !== 'meta') store.run('UPDATE addons SET error = ? WHERE base = ?', e.message.replace(/ for https?:.*/, ''), addon.base);
    if (addon.manifest?.id) return addon.manifest; // the last good one
    throw e;
  }
}

/** Refresh every listed addon's manifest (after a Nuvio sync, or from the Settings page). */
export async function refreshManifests() {
  await Promise.allSettled(listAddons().map((a) => manifestOf(a, { force: true })));
  return listAddons();
}

/** Addons usable for a channel: available ones, and restricted ones on a restricted channel. */
function usable(addon, restricted) {
  return addon.status === 'available' || (restricted && addon.status === 'restricted');
}

/** May this channel use something that came from `base`? (Things added before the addon list existed may.) */
export function addonAllowed(base, channel) {
  if (!base) return true;
  const a = getAddon(base);
  if (!a) return true;
  return usable(a, isRestricted(channel));
}

/**
 * Stream addons to ask for a channel: the URLs pasted in Settings, then listed addons that serve streams
 * (available ones, and restricted ones on restricted channels).
 */
export function streamAddonsFor(channel) {
  const out = [...(store.getSettings().streamAddons || [])];
  const seen = new Set(out.map(addonBase));
  const restricted = isRestricted(channel);
  for (const a of store.all('SELECT * FROM addons')) {
    if (!usable(a, restricted) || seen.has(a.base)) continue;
    if (!resourceNames(a.manifest || {}).includes('stream')) continue;
    out.push(a.url);
    seen.add(a.base);
  }
  return out;
}

/**
 * Catalog filters, from a manifest catalog's `extra` (or the older extraSupported/extraRequired). Search-only
 * catalogs and paging ("skip") aren't filters.
 */
function filtersOf(cat) {
  const extra = Array.isArray(cat.extra) ? cat.extra
    : (cat.extraSupported || []).map((name) => ({ name, isRequired: (cat.extraRequired || []).includes(name) }));
  return extra.filter((e) => e?.name && e.name !== 'skip').map((e) => ({ name: e.name, required: !!e.isRequired, options: Array.isArray(e.options) ? e.options.map(String) : [] }));
}

/**
 * Everything browsable, grouped by content type: [{ type, label, catalogs: [{ addon, addonName, id, name,
 * filters: [{ name, required, options }] }] }]. Restricted addons' catalogs only for restricted channels.
 */
export async function catalogTree({ restricted = false } = {}) {
  const addons = listAddons().filter((a) => usable(a, restricted));
  const manifests = await Promise.all(addons.map((a) => manifestOf(a).catch((e) => { log.warn(`manifest of ${a.base.replace(/^(https?:\/\/[^/]+).*/, '$1')}: ${e.message}`); return null; })));
  const types = new Map();
  addons.forEach((a, i) => {
    const m = manifests[i];
    if (!m || !resourceNames(m).includes('catalog')) return;
    for (const cat of m.catalogs || []) {
      if (!cat?.type || !cat?.id) continue;
      const filters = filtersOf(cat);
      // A catalog that needs a search term, or a required filter without choices, can't be browsed.
      if (filters.some((f) => f.required && (f.name === 'search' || !f.options.length))) continue;
      if (!types.has(cat.type)) types.set(cat.type, { type: cat.type, label: typeLabel(cat.type), catalogs: [] });
      types.get(cat.type).catalogs.push({
        addon: a.base, addonName: m.name || a.name || a.base, restricted: a.status === 'restricted',
        id: cat.id, name: cat.name || cat.id, filters: filters.filter((f) => f.name !== 'search'),
      });
    }
  });
  // Movies and series first, then the rest alphabetically.
  const rank = (t) => ({ movie: 0, series: 1 }[t] ?? 2);
  return [...types.values()].sort((a, b) => rank(a.type) - rank(b.type) || a.label.localeCompare(b.label));
}

/** The "genre=Action&skip=100" part of a catalog URL. */
function extraPath(extra = {}, skip = 0) {
  const parts = Object.entries(extra).filter(([k, v]) => k && v !== '' && v != null && k !== 'skip')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  if (skip) parts.push(`skip=${skip}`);
  return parts.length ? `/${parts.join('&')}` : '';
}

function slim(m, type) {
  return { id: m.id, type: m.type || type, name: m.name || m.id, poster: m.poster || '', releaseInfo: m.releaseInfo || m.year || '' };
}

/** One page of a catalog's items (cached for 6 hours). `restricted`: whether restricted addons may be used. */
export async function catalogPage({ addon, type, catalog, extra = {}, skip = 0, restricted = false }) {
  const a = getAddon(addonBase(String(addon || '')));
  if (!a || !usable(a, restricted)) throw new Error(a ? 'That addon is not available for this channel' : 'Unknown addon');
  if (!type || !catalog) throw new Error('Pick a catalog');
  const path = `/catalog/${encodeURIComponent(type)}/${encodeURIComponent(catalog)}${extraPath(extra, Number(skip) || 0)}.json`;
  const key = `catalog:${a.base}${path}`;
  let metas = store.cacheGet(key, 6 * HOUR);
  if (!metas) {
    const data = await fetchJson(`${a.base}${path}`, { timeoutMs: 20000 });
    metas = (data.metas || []).filter((m) => m?.id).map((m) => slim(m, type));
    if (metas.length) store.cacheSet(key, metas);
  }
  for (const m of metas) rememberMetaSource(m.type, m.id, a.base);
  return metas;
}

/** A readable name for a catalog source: "Movies › Popular › Action". */
export function catalogSourceName(type, catalogName, extra = {}) {
  return [typeLabel(type), catalogName, ...Object.values(extra).filter(Boolean)].join(' › ');
}

const MAX_PAGES = 20;

/**
 * The titles of a catalog pool source ({ options: { addon, type, catalog, extra, limit } }), cached for a day
 * like a wildcard's matches; `excluded` lets the user untick some. Nothing when the addon isn't usable on the
 * channel (unused, or restricted on an unrestricted channel).
 */
export async function resolveCatalog(source, channel, { force = false } = {}) {
  const o = source.options || {};
  const keep = (list) => (list || []).filter((m) => !(o.excluded || []).includes(m.id));
  if (channel && !addonAllowed(o.addon, channel)) return [];
  const fresh = o.resolvedAt && Date.now() - o.resolvedAt < DAY;
  if (fresh && !force && Array.isArray(o.resolved)) {
    for (const m of o.resolved) rememberMetaSource(m.type, m.id, o.addon);
    return keep(o.resolved);
  }
  const limit = Math.min(500, Math.max(1, Number(o.limit) || 100));
  try {
    const seen = new Set();
    const resolved = [];
    for (let page = 0; page < MAX_PAGES && resolved.length < limit; page++) {
      let metas;
      try {
        metas = await catalogPage({ addon: o.addon, type: o.type, catalog: o.catalog, extra: o.extra, skip: resolved.length, restricted: true });
      } catch (e) {
        if (!page) throw e;
        break; // some addons answer only the first page
      }
      const added = metas.filter((m) => (seen.has(m.id) ? false : seen.add(m.id)));
      if (!added.length) break; // the end, or an addon that ignores skip
      resolved.push(...added);
    }
    const out = resolved.slice(0, limit).map((m) => ({ id: m.id, type: m.type, name: m.name, poster: m.poster }));
    if (source.id) store.updateSourceOptions(source.id, { ...o, resolved: out, resolvedAt: Date.now() });
    return keep(out);
  } catch (e) {
    log.warn(`catalog "${source.name}" failed: ${e.message}`);
    return keep(o.resolved);
  }
}
