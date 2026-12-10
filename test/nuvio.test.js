import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-nuvio-'));
delete process.env.BASE_URL;

// One local server plays the Nuvio backend and three addons.
let port;
const seen = [];
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  seen.push(`${req.method} ${u.pathname}`);
  const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const base = `http://127.0.0.1:${port}`;
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (u.pathname === '/.well-known/nuvio') return json(200, { backend_url: base, publishable_key: 'pk_test' });
    if (u.pathname === '/auth/v1/token') {
      if (req.headers.apikey !== 'pk_test') return json(401, { msg: 'no key' });
      const b = JSON.parse(body || '{}');
      if (u.searchParams.get('grant_type') === 'password' && b.password !== 'hunter2') return json(400, { error_description: 'Invalid login credentials' });
      return json(200, { access_token: 'jwt', refresh_token: `rt${Date.now()}`, expires_in: 3600 });
    }
    if (u.pathname.startsWith('/rest/')) {
      if (req.headers.authorization !== 'Bearer jwt') return json(401, { message: 'JWT' });
      if (u.pathname === '/rest/v1/rpc/sync_pull_profiles') {
        return json(200, [
          { profile_index: 1, name: 'Jason', uses_primary_addons: false, pin_enabled: false },
          { profile_index: 2, name: 'Kids', uses_primary_addons: false, pin_enabled: false },
          { profile_index: 3, name: 'Guest', uses_primary_addons: true, pin_enabled: false },
        ]);
      }
      if (u.pathname === '/rest/v1/addons') {
        return json(200, [
          { url: `${base}/cat/manifest.json`, name: 'Catalogs', enabled: true, profile_id: 1 },
          { url: `${base}/str/key=SECRET/manifest.json`, name: 'Streams', enabled: true, profile_id: 1 },
          { url: `${base}/cat/manifest.json`, name: 'Catalogs', enabled: true, profile_id: 2 },
          { url: `${base}/adult/manifest.json`, name: 'Late night', enabled: true, profile_id: 1 },
          { url: `${base}/off/manifest.json`, name: 'Disabled', enabled: false, profile_id: 1 },
        ]);
      }
    }
    if (u.pathname === '/cat/manifest.json') {
      return json(200, {
        id: 'cat', name: 'Catalogs', resources: ['catalog', { name: 'meta', types: ['anime'] }], types: ['movie', 'anime'],
        catalogs: [
          { type: 'movie', id: 'popular', name: 'Popular', extra: [{ name: 'genre', options: ['Action', 'Comedy'] }, { name: 'skip' }] },
          { type: 'anime', id: 'top', name: 'Top Anime' },
          { type: 'movie', id: 'find', name: 'Search', extra: [{ name: 'search', isRequired: true }] },
        ],
      });
    }
    let m = /^\/cat\/catalog\/movie\/popular(?:\/(.*))?\.json$/.exec(u.pathname);
    if (m) {
      const extra = new URLSearchParams(decodeURIComponent(m[1] || ''));
      const skip = Number(extra.get('skip') || 0);
      const genre = extra.get('genre') || 'All';
      const all = Array.from({ length: 30 }, (_, i) => ({ id: `tt${1000 + i}`, type: 'movie', name: `${genre} movie ${i}` }));
      return json(200, { metas: all.slice(skip, skip + 10) });
    }
    if (u.pathname === '/cat/catalog/anime/top.json') return json(200, { metas: [{ id: 'kitsu:1', type: 'anime', name: 'Space Show' }] });
    if (u.pathname === '/cat/meta/anime/kitsu%3A1.json' || u.pathname === '/cat/meta/anime/kitsu:1.json') {
      return json(200, { meta: { id: 'kitsu:1', type: 'anime', name: 'Space Show', videos: [{ id: 'kitsu:1:1', season: 1, episode: 1, title: 'One' }, { id: 'kitsu:1:2', season: 1, episode: 2, title: 'Two' }] } });
    }
    if (u.pathname === '/str/key=SECRET/manifest.json') return json(200, { id: 'str', name: 'Streams', resources: ['stream'], types: ['movie', 'series'], catalogs: [] });
    if (u.pathname === '/adult/manifest.json') return json(200, { id: 'adult', name: 'Late night', resources: ['catalog', 'stream'], types: ['movie'], catalogs: [{ type: 'movie', id: 'late', name: 'Late' }] });
    if (u.pathname === '/adult/catalog/movie/late.json') return json(200, { metas: [{ id: 'tt9', type: 'movie', name: 'Late film' }] });
    json(404, { error: 'not found' });
  });
});

let store; let nuvio; let catalogs; let access;
before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  ({ store } = await import('../src/db.js'));
  // Keep the metadata addon local, so nothing here reaches Cinemeta.
  store.saveSettings({ metaAddon: `http://127.0.0.1:${port}/cat` });
  nuvio = await import('../src/nuvio.js');
  catalogs = await import('../src/catalogs.js');
  access = await import('../src/access.js');
});
after(() => server.close());

test('a wrong Nuvio password is refused and nothing is saved', async () => {
  await assert.rejects(nuvio.connect({ url: `http://127.0.0.1:${port}`, email: 'j@example.com', password: 'nope' }), /rejected that email and password/);
  assert.equal(store.getSettings().nuvio, null);
});

test('connecting reads every profile\'s addons; new ones start unused, and the password is not kept', async () => {
  await nuvio.connect({ url: `http://127.0.0.1:${port}/`, email: 'j@example.com', password: 'hunter2' });
  const cfg = store.getSettings().nuvio;
  assert.ok(cfg.refreshToken);
  assert.ok(!JSON.stringify(cfg).includes('hunter2'));
  assert.deepEqual(cfg.profiles.map((p) => p.name), ['Jason', 'Kids', 'Guest']);
  const rows = store.all('SELECT * FROM addons ORDER BY name');
  assert.deepEqual(rows.map((r) => r.name), ['Catalogs', 'Late night', 'Streams'], 'disabled addons are skipped');
  assert.ok(rows.every((r) => r.status === 'unused'));
  // Guest uses the main profile's addons.
  assert.deepEqual(rows.find((r) => r.name === 'Catalogs').profiles, [1, 2, 3]);
  assert.deepEqual(rows.find((r) => r.name === 'Late night').profiles, [1, 3]);
  assert.match(rows.find((r) => r.name === 'Streams').url, /key=SECRET/, 'the full URL (with its key) is kept for asking streams');
  assert.equal(nuvio.publicNuvio().refreshToken, undefined, 'the web UI never sees the token');
});

test('catalog tree: every type an addon offers, its catalogs and filters; restricted addons only for restricted channels', async () => {
  const base = `http://127.0.0.1:${port}`;
  catalogs.setAddonStatus(`${base}/cat`, 'available');
  catalogs.setAddonStatus(`${base}/adult`, 'restricted');
  await catalogs.refreshManifests();
  const open = await catalogs.catalogTree();
  assert.deepEqual(open.map((t) => t.label), ['Movies', 'Anime']);
  const movies = open[0].catalogs;
  assert.deepEqual(movies.map((c) => c.name), ['Popular'], 'search-only catalogs are left out');
  assert.deepEqual(movies[0].filters, [{ name: 'genre', required: false, options: ['Action', 'Comedy'] }]);
  const locked = await catalogs.catalogTree({ restricted: true });
  assert.deepEqual(locked[0].catalogs.map((c) => c.name), ['Popular', 'Late']);
  await assert.rejects(catalogs.catalogPage({ addon: `${base}/adult`, type: 'movie', catalog: 'late' }), /not available/);
  assert.equal((await catalogs.catalogPage({ addon: `${base}/adult`, type: 'movie', catalog: 'late', restricted: true })).length, 1);
  const action = await catalogs.catalogPage({ addon: `${base}/cat`, type: 'movie', catalog: 'popular', extra: { genre: 'Action' }, skip: 10 });
  assert.equal(action[0].name, 'Action movie 10');
});

test('a whole catalog as a pool source pages through to its limit and skips unusable addons', async () => {
  const base = `http://127.0.0.1:${port}`;
  const open = { options: {} };
  const locked = { options: { access: { restricted: true, pin: true, profiles: [] } } };
  const src = { name: 'Movies › Popular › Comedy', options: { addon: `${base}/cat`, type: 'movie', catalog: 'popular', extra: { genre: 'Comedy' }, limit: 25, excluded: ['tt1001'] } };
  const titles = await catalogs.resolveCatalog(src, open);
  assert.equal(titles.length, 24, '25 fetched over three pages, one unticked');
  assert.equal(titles[0].name, 'Comedy movie 0');
  const late = { name: 'Late', options: { addon: `${base}/adult`, type: 'movie', catalog: 'late' } };
  assert.deepEqual(await catalogs.resolveCatalog(late, open), []);
  assert.equal((await catalogs.resolveCatalog(late, locked)).length, 1);
});

test('stream addons: Settings URLs plus available Nuvio stream addons; restricted ones only on restricted channels', async () => {
  const base = `http://127.0.0.1:${port}`;
  store.saveSettings({ streamAddons: ['https://manual.example/manifest.json'] });
  assert.deepEqual(catalogs.streamAddonsFor({ options: {} }), ['https://manual.example/manifest.json']);
  catalogs.setAddonStatus(`${base}/str/key=SECRET`, 'available');
  await catalogs.refreshManifests();
  assert.deepEqual(catalogs.streamAddonsFor({ options: {} }), ['https://manual.example/manifest.json', `${base}/str/key=SECRET/manifest.json`]);
  const locked = catalogs.streamAddonsFor({ options: { access: { restricted: true, pin: true } } });
  assert.ok(locked.includes(`${base}/adult/manifest.json`));
  assert.ok(!catalogs.streamAddonsFor({ options: {} }).includes(`${base}/adult/manifest.json`));
});

test('titles of other types get their metadata from the addon they came from', async () => {
  const { getMeta } = await import('../src/metadata.js');
  const base = `http://127.0.0.1:${port}`;
  await catalogs.catalogPage({ addon: `${base}/cat`, type: 'anime', catalog: 'top' });
  const meta = await getMeta('anime', 'kitsu:1');
  assert.equal(meta.name, 'Space Show');
  assert.equal(meta.videos.length, 2);
});

test('restricted channels: keys, profile URLs and the PIN', () => {
  const open = store.createChannel({ name: 'Cartoons', options: {} });
  const locked = store.createChannel({ name: 'Late', options: { access: { restricted: true, pin: true, profiles: [1] } } });
  assert.equal(access.channelRef(open), String(open.id));
  const ref = access.channelRef(locked);
  assert.match(ref, new RegExp(`^${locked.id}-[0-9a-f]{16}$`));
  assert.equal(access.channelFromRef(String(open.id)).id, open.id);
  assert.equal(access.channelFromRef(String(locked.id)), null, 'no key, no channel');
  assert.equal(access.channelFromRef(`${locked.id}-0000000000000000`), null);
  assert.equal(access.channelFromRef(ref).id, locked.id);

  assert.equal(access.profileFromKey(access.profileKey(2)), 2);
  assert.equal(access.profileFromKey('2-0000000000000000'), null);
  assert.equal(access.canWatch(locked, {}), false);
  assert.equal(access.canWatch(locked, { profile: 2 }), false);
  assert.equal(access.canWatch(locked, { profile: 1 }), true);
  assert.equal(access.canWatch(locked, { pin: true }), true);
  assert.equal(access.canWatch(open, {}), true);

  assert.throws(() => access.setPin('12'), /4 to 8 digits/);
  access.setPin('2468');
  assert.ok(!store.getSettings().accessPin.includes('2468'), 'only a hash is stored');
  assert.equal(access.checkPin('2468', 'a'), 'ok');
  for (let i = 0; i < 5; i++) assert.equal(access.checkPin('1111', 'a'), 'wrong');
  assert.equal(access.checkPin('2468', 'a'), 'locked', 'five wrong guesses lock that device out');
  assert.equal(access.checkPin('2468', 'b'), 'ok', 'other devices still get in');
  access.resetPinFailures();

  // New keys: old refs and profile URLs stop working.
  const oldProfile = access.profileKey(1);
  access.rotateSecret();
  assert.equal(access.channelFromRef(ref), null);
  assert.equal(access.profileFromKey(oldProfile), null);
});

test('the Stremio addon and playlist only show restricted channels to a profile or the PIN', async () => {
  const { Router } = await import('../src/http.js');
  const { registerAddon } = await import('../src/addon.js');
  const router = new Router();
  registerAddon(router);
  const call = async (url) => {
    const u = new URL(url, 'http://x');
    const m = router.match('GET', u.pathname);
    assert.ok(m, `no route for ${u.pathname}`);
    let out;
    const res = { headersSent: false, writeHead(code, h) { this.code = code; this.h = h; }, end(b) { out = b; } };
    await m.route.handler({ url, method: 'GET', headers: { host: 'tv.lan:7000' }, socket: { remoteAddress: '10.0.0.9' } }, res, m.params);
    return { code: res.code, body: String(out).startsWith('{') ? JSON.parse(out) : String(out) };
  };
  access.setPin('2468');
  const names = (r) => r.body.metas.map((x) => x.name.replace(/^\d+ · /, ''));
  const plain = await call('/catalog/tv/basiccable-channels.json');
  assert.deepEqual(names(plain), ['Cartoons']);
  const manifest = await call('/manifest.json');
  assert.ok(manifest.body.catalogs.some((c) => c.id === 'basiccable-restricted'), 'the PIN search catalog is offered');
  assert.deepEqual((await call('/catalog/tv/basiccable-restricted/search=1234.json')).body.metas, []);
  const unlocked = await call('/catalog/tv/basiccable-restricted/search=2468.json');
  assert.deepEqual(names(unlocked), ['Late']);
  const lockedId = unlocked.body.metas[0].id;
  assert.match(lockedId, /^basiccable:\d+-[0-9a-f]{16}$/);
  const streams = await call(`/stream/tv/${lockedId}.json`);
  assert.match(streams.body.streams[0].url, /\/live\/\d+-[0-9a-f]{16}\/index\.m3u8$/);
  const late = store.listChannels().find((c) => c.name === 'Late');
  assert.deepEqual((await call(`/stream/tv/basiccable:${late.id}.json`)).body.streams, [], 'no key, no stream');

  const pkey = access.profileKey(1);
  const pmanifest = await call(`/p/${pkey}/manifest.json`);
  assert.equal(pmanifest.body.name, 'Basic Cable (Jason)');
  assert.deepEqual(names(await call(`/p/${pkey}/catalog/tv/basiccable-channels.json`)), ['Cartoons', 'Late']);
  assert.deepEqual(names(await call(`/p/${access.profileKey(2)}/catalog/tv/basiccable-channels.json`)), ['Cartoons']);
  assert.equal((await call('/p/1-0000000000000000/manifest.json').catch((e) => ({ code: e.status }))).code, 404);

  assert.ok(!(await call('/playlist.m3u')).body.includes('Late'));
  assert.ok((await call('/playlist.m3u?pin=2468')).body.includes(',Late'));
  assert.ok((await call(`/p/${pkey}/playlist.m3u`)).body.includes(',Late'));
});
