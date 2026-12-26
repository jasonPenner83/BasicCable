import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-logos-'));
delete process.env.BASE_URL;
const { Router, send } = await import('../src/http.js');
const { store } = await import('../src/db.js');
const { registerAddon } = await import('../src/addon.js');

const png = Buffer.from('89504e470d0a1a0a', 'hex');
fs.mkdirSync(path.join(process.env.DATA_DIR, 'logos'));
fs.writeFileSync(path.join(process.env.DATA_DIR, 'logos', 'tng-1a.png'), png);
fs.writeFileSync(path.join(process.env.DATA_DIR, 'logos', 'notes.txt'), 'private');

const router = new Router();
registerAddon(router);
const server = http.createServer(async (req, res) => {
  const m = router.match(req.method, new URL(req.url, 'http://x').pathname);
  try { if (m) await m.route.handler(req, res, m.params); else send(res, 404, ''); } catch (e) { send(res, e.status || 500, e.message); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const get = (p, host = 'tv.lan:7000') => new Promise((resolve, reject) => {
  http.get({ port, path: p, headers: { host } }, (res) => {
    const parts = [];
    res.on('data', (d) => parts.push(d)).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
  }).on('error', reject);
});
test.after(() => server.close());

test('a logo on this server is linked on the address each client used', async () => {
  const local = store.createChannel({ name: 'Trek', logo: '/logos/tng-1a.png' });
  const remote = store.createChannel({ name: 'Far', logo: 'https://img.example/x.png' });
  for (const host of ['tv.lan:7000', '100.64.0.1:7000']) {
    const want = `http://${host}/logos/tng-1a.png`;
    const m3u = (await get('/playlist.m3u', host)).body.toString();
    assert.ok(m3u.includes(`tvg-logo="${want}"`), m3u);
    assert.ok(m3u.includes('tvg-logo="https://img.example/x.png"'));
    assert.ok((await get('/epg.xml', host)).body.toString().includes(`<icon src="${want}"/>`));
    const { metas } = JSON.parse((await get('/catalog/tv/basiccable-channels.json', host)).body);
    assert.equal(metas.find((m) => m.id === `basiccable:${local.id}`).poster, want);
    assert.equal(metas.find((m) => m.id === `basiccable:${remote.id}`).poster, 'https://img.example/x.png');
    const { meta } = JSON.parse((await get(`/meta/tv/basiccable:${local.id}.json`, host)).body);
    assert.equal(meta.logo, want);
  }
});

test('only images in the logos folder are served', async () => {
  const ok = await get('/logos/tng-1a.png');
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['content-type'], 'image/png');
  assert.deepEqual(ok.body, png);
  for (const p of ['/logos/none.png', '/logos/notes.txt', '/logos/..%2Fbasiccable.db', '/logos/..%2Flogos%2Ftng-1a.png']) {
    assert.equal((await get(p)).status, 404, p);
  }
});
