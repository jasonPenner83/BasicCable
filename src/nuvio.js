// A self-hosted Nuvio server (github.com/NuvioMedia/self-host, a Supabase stack): sign in with the account's
// email and password once, keep only the refresh token, and read every profile and the addons installed on each.
import { store } from './db.js';
import { log, VERSION } from './config.js';
import { addonBase } from './picker.js';

const UA = { 'user-agent': `BasicCable/${VERSION}` };

/** "backend.example.com" or "https://backend.example.com/" -> "https://backend.example.com". */
export function nuvioBase(url) {
  let u = String(url || '').trim().replace(/\/+$/, '');
  if (!u) throw new Error('Enter your Nuvio server address');
  if (!/^https?:\/\//i.test(u)) u = `https://${u}`;
  return u.replace(/\/\.well-known\/nuvio$/, '');
}

async function call(url, { method = 'GET', headers = {}, body, timeoutMs = 15000 } = {}) {
  const res = await fetch(url, {
    method,
    headers: { ...UA, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) {
    const msg = data?.error_description || data?.msg || data?.message || data?.error || text.slice(0, 160) || `HTTP ${res.status}`;
    const err = new Error(`${msg}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/** The server's public client settings: { backend_url, publishable_key }. */
export async function discover(url) {
  const base = nuvioBase(url);
  const d = await call(`${base}/.well-known/nuvio`).catch((e) => {
    throw new Error(`Couldn't read ${base}/.well-known/nuvio (${e.message}). Is this your Nuvio backend URL?`);
  });
  if (!d?.publishable_key) throw new Error(`${base} answered, but without a publishable key. Is this a Nuvio self-host server?`);
  return { url: (d.backend_url || base).replace(/\/+$/, ''), publishableKey: d.publishable_key };
}

async function token(cfg, grant, body) {
  return call(`${cfg.url}/auth/v1/token?grant_type=${grant}`, { method: 'POST', headers: { apikey: cfg.publishableKey }, body });
}

/** Sign in and keep the refresh token (never the password). Returns the saved config. */
export async function connect({ url, email, password }) {
  if (!email || !password) throw new Error('Enter the email and password of your Nuvio account');
  const d = await discover(url);
  const cfg = { url: d.url, publishableKey: d.publishableKey, email: String(email).trim() };
  let t;
  try {
    t = await token(cfg, 'password', { email: cfg.email, password: String(password) });
  } catch (e) {
    throw new Error(e.status === 400 ? 'Nuvio rejected that email and password' : `Nuvio sign-in failed: ${e.message}`);
  }
  saveConfig({ ...cfg, refreshToken: t.refresh_token, profiles: [], lastSync: 0, error: '' });
  accessToken = { value: t.access_token, until: Date.now() + (t.expires_in || 3600) * 1000 - 60000 };
  return sync();
}

export function nuvioConfig() { return store.getSettings().nuvio || null; }
function saveConfig(cfg) { store.saveSettings({ nuvio: cfg }); }

export function disconnect() {
  saveConfig(null);
  accessToken = null;
}

let accessToken = null; // { value, until }

/** A current access token, refreshing (and saving the rotated refresh token) as needed. */
async function session(cfg) {
  if (accessToken && accessToken.until > Date.now()) return accessToken.value;
  if (!cfg.refreshToken) throw new Error('Not signed in to Nuvio');
  let t;
  try {
    t = await token(cfg, 'refresh_token', { refresh_token: cfg.refreshToken });
  } catch (e) {
    if (e.status === 400 || e.status === 401) {
      saveConfig({ ...cfg, refreshToken: '', error: 'The Nuvio sign-in expired. Sign in again.' });
      throw new Error('The Nuvio sign-in expired. Sign in again under Settings → Nuvio.');
    }
    throw e;
  }
  saveConfig({ ...nuvioConfig(), refreshToken: t.refresh_token });
  accessToken = { value: t.access_token, until: Date.now() + (t.expires_in || 3600) * 1000 - 60000 };
  return accessToken.value;
}

async function rest(cfg, path, opts = {}) {
  const jwt = await session(cfg);
  return call(`${cfg.url}${path}`, { ...opts, headers: { apikey: cfg.publishableKey, authorization: `Bearer ${jwt}` } });
}

/**
 * Read the account's profiles and every profile's addons, and record them in the addon list. New addons start
 * as 'unused' (nothing changes until they're picked), except ones already pasted as stream addons in Settings.
 */
export async function sync() {
  const cfg = nuvioConfig();
  if (!cfg) throw new Error('Nuvio is not connected');
  try {
    const profiles = (await rest(cfg, '/rest/v1/rpc/sync_pull_profiles', { method: 'POST', body: {} }) || [])
      .map((p) => ({ index: p.profile_index, name: p.name || `Profile ${p.profile_index}`, usesPrimaryAddons: !!p.uses_primary_addons, pin: !!p.pin_enabled }))
      .sort((a, b) => a.index - b.index);
    const rows = await rest(cfg, '/rest/v1/addons?select=url,name,enabled,sort_order,profile_id&order=profile_id.asc,sort_order.asc') || [];
    // A profile that "uses the primary profile's addons" has the first profile's list.
    const byProfile = new Map();
    for (const r of rows) {
      if (r.enabled === false || !r.url) continue;
      if (!byProfile.has(r.profile_id)) byProfile.set(r.profile_id, []);
      byProfile.get(r.profile_id).push(r);
    }
    const found = new Map(); // base -> { url, name, profiles }
    for (const p of profiles) {
      for (const r of byProfile.get(p.usesPrimaryAddons ? 1 : p.index) || []) {
        const url = String(r.url).trim().replace(/^stremio:\/\//i, 'https://');
        const base = addonBase(url);
        const f = found.get(base) || { url, name: r.name || '', profiles: [] };
        if (!f.profiles.includes(p.index)) f.profiles.push(p.index);
        found.set(base, f);
      }
    }
    const manual = new Set((store.getSettings().streamAddons || []).map(addonBase));
    store.tx(() => {
      for (const [base, f] of found) {
        const cur = store.get('SELECT * FROM addons WHERE base = ?', base);
        if (cur) store.run('UPDATE addons SET url = ?, profiles = ?, name = CASE WHEN ? != \'\' THEN ? ELSE name END WHERE base = ?', f.url, JSON.stringify(f.profiles), f.name, f.name, base);
        else store.run('INSERT INTO addons(base, url, name, status, origin, profiles) VALUES (?, ?, ?, ?, \'nuvio\', ?)', base, f.url, f.name, manual.has(base) ? 'available' : 'unused', JSON.stringify(f.profiles));
      }
      // Addons removed from every profile stay listed (with their status) but show as no longer installed.
      for (const r of store.all('SELECT base FROM addons WHERE origin = \'nuvio\'')) {
        if (!found.has(r.base)) store.run('UPDATE addons SET profiles = \'[]\' WHERE base = ?', r.base);
      }
    });
    saveConfig({ ...nuvioConfig(), profiles, lastSync: Date.now(), error: '' });
    log.info(`Nuvio: ${profiles.length} profiles, ${found.size} addons`);
  } catch (e) {
    saveConfig({ ...nuvioConfig(), error: e.message });
    throw e;
  }
  return nuvioConfig();
}

/** What the web UI may see: no tokens. */
export function publicNuvio(cfg = nuvioConfig()) {
  if (!cfg) return null;
  return { url: cfg.url, email: cfg.email, signedIn: !!cfg.refreshToken, profiles: cfg.profiles || [], lastSync: cfg.lastSync || 0, error: cfg.error || '' };
}

/** Re-read the addon lists once a day, so addons added in Nuvio show up. */
export function startNuvioSync() {
  const tick = () => {
    const cfg = nuvioConfig();
    if (!cfg?.refreshToken) return;
    sync().catch((e) => log.warn(`Nuvio sync failed: ${e.message}`));
  };
  setTimeout(tick, 20000).unref?.();
  setInterval(tick, 24 * 3600e3).unref?.();
}
