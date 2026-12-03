const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { json } = require('node:stream/consumers');
const sharp = require('sharp');
const { createApp } = require('../index');
const { decodeConfig, encodeConfig } = require('../lib/config');
const { createArtworkService } = require('../lib/artwork');
test('server: configurazione, riapertura, manifest catalog-only e catalogo', async t => {
  const key = 'a'.repeat(32);
  let usedKey;
  const app = createApp({
    refract: { getList: async url => { const slug = url.split('/').pop(); return { url, slug, name: slug, count: 1, author: 'DevGizmo', items: [{ title: 'Film', year: 2000 }] }; } },
    resolver: { resolve: async (_item, options) => { usedKey = options.tmdbKey; return { id: 'tt1234567', type: 'movie', name: 'Film' }; }, getMeta: async () => ({ id: 'tt1234567', type: 'movie', name: 'Film' }) }
  });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const configResponse = await fetch(`${origin}/api/configure`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tmdbKey: key, lists: [{ url: 'https://getrefract.app/list/first-abc' }, { url: 'https://getrefract.app/list/second-abc', name: '</script><img src=x onerror=alert(1)>' }] }) });
  assert.equal(configResponse.status, 200);
  const result = await configResponse.json();
  const token = result.manifestPath.split('/')[1];
  assert.equal(decodeConfig(token).lists.length, 2);
  const manifestResponse = await fetch(origin + result.manifestPath); const manifest = await manifestResponse.json();
  assert.equal(manifestResponse.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual(manifest.resources, ['catalog']);
  assert.equal(manifest.idPrefixes, undefined);
  assert.equal(manifest.catalogs.length, 4);
  assert.deepEqual(manifest.catalogs.slice(0, 2).map(({ id, type, name }) => [id, type, name]), [
    ['refract-first-abc', 'movie', 'first-abc'], ['refract-first-abc', 'series', 'first-abc']
  ]);
  for (const { extra } of manifest.catalogs) {
    assert.deepEqual(extra, [{ name: 'skip', isRequired: false }]);
  }
  const html = await (await fetch(origin + result.configurePath)).text();
  assert.ok(html.includes('\\u003c/script>')); assert.ok(!html.includes('<img src=x'));
  const catalog = await (await fetch(`${origin}/${token}/catalog/movie/refract-first-abc/skip=0.json`)).json();
  assert.equal(catalog.metas[0].id, 'tt1234567');
  assert.equal(usedKey, key);
  assert.ok(!JSON.stringify(catalog).includes(key));
  const search = await fetch(`${origin}/${token}/catalog/movie/refract-first-abc/search=Film&skip=0.json`);
  assert.equal(search.status, 200);
  assert.deepEqual((await search.json()).metas, []);
  const emptySeries = await (await fetch(`${origin}/${token}/catalog/series/refract-first-abc.json`)).json();
  assert.deepEqual(emptySeries.metas, []);
  const legacyToken = Buffer.from(JSON.stringify({ v: 1, lists: [{ url: 'https://getrefract.app/list/first-abc', mode: 'series' }] })).toString('base64url');
  const legacyManifest = await (await fetch(`${origin}/${legacyToken}/manifest.json`)).json();
  assert.deepEqual(legacyManifest.catalogs, manifest.catalogs.slice(0, 2));
  const legacyMovie = await (await fetch(`${origin}/${legacyToken}/catalog/movie/refract-first-abc.json`)).json();
  assert.equal(legacyMovie.metas[0].id, 'tt1234567');
  const badKey = await fetch(`${origin}/api/configure`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tmdbKey: 'bad', lists: [{ url: 'https://getrefract.app/list/first-abc' }] }) });
  assert.equal(badKey.status, 400);
  assert.ok(!(await badKey.text()).includes('bad'));
  assert.equal((await fetch(`${origin}/${token}/meta/movie/tt1234567.json`)).status, 404);
  assert.equal((await fetch(`${origin}/meta/movie/tt1234567.json`)).status, 404);
  const unknown = await fetch(`${origin}/${token}/catalog/movie/unknown.json`); assert.equal(unknown.status, 200); assert.deepEqual((await unknown.json()).metas, []);
  const bad = await fetch(`${origin}/api/inspect`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://localhost/private' }) }); assert.equal(bad.status, 400);
  assert.equal((await fetch(`${origin}/invalid/manifest.json`)).status, 400);
  const base = await (await fetch(`${origin}/manifest.json`)).json(); assert.equal(base.behaviorHints.configurationRequired, true);
  assert.deepEqual(base.resources, ['catalog']);
  assert.equal(base.idPrefixes, undefined);
});

test('griglia orizzontale: serve il logo nella miniatura e conserva l’artwork separato', async t => {
  const url = 'https://getrefract.app/list/holiday-cheer-1hdvv';
  const id = 'tt3850590';
  const background = `https://images.metahub.space/background/medium/${id}/img`;
  const logo = `https://images.metahub.space/logo/medium/${id}/img`;
  const backdrop = await sharp({ create: { width: 640, height: 360, channels: 3, background: '#222' } }).jpeg().toBuffer();
  const mark = await sharp({ create: { width: 100, height: 30, channels: 4, background: 'white' } }).png().toBuffer();
  const requested = [];
  let logoUnavailable = true;
  const getPoster = createArtworkService({ fetchImage: async url => {
    requested.push(url);
    if (url === background) return backdrop;
    if (url !== logo || logoUnavailable) throw new Error('Logo non disponibile');
    return mark;
  } });
  const app = createApp({
    refract: { getList: async () => ({ slug: 'holiday-cheer-1hdvv', count: 1, items: [{ title: 'Krampus' }] }) },
    resolver: { resolve: async () => ({ id, type: 'movie', name: 'Krampus', background, logo }) },
    getPoster
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const token = encodeConfig({ lists: [{ url, posterShapes: { movie: 'landscape' } }] });
  const { metas: [preview] } = await (await fetch(`${origin}/${token}/catalog/movie/refract-holiday-cheer-1hdvv.json`)).json();
  assert.equal(preview.background, background);
  assert.equal(preview.logo, logo);
  assert.equal(preview.posterShape, 'landscape');
  assert.equal(Object.hasOwn(preview, 'landscapePoster'), false);
  assert.deepEqual(requested, []);

  const internalHost = '0123456789ab-refractcatalogs';
  const proxied = http.get(`${origin}/${token}/catalog/movie/refract-holiday-cheer-1hdvv.json`, {
    headers: { Host: internalHost }
  });
  const [response] = await once(proxied, 'response');
  const { metas: [beamUpPreview] } = await json(response);
  assert.equal(beamUpPreview.poster, preview.poster.replace(origin, `https://${internalHost}.baby-beamup.club`));

  const fallback = await fetch(preview.poster, { redirect: 'manual' });
  assert.equal(fallback.status, 302);
  assert.equal(fallback.headers.get('location'), background);
  logoUnavailable = false;
  const image = await fetch(preview.poster);
  assert.equal(image.headers.get('content-type'), 'image/jpeg');
  const { data, info } = await sharp(Buffer.from(await image.arrayBuffer())).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [640, 360]);
  assert.ok(data[(300 * info.width + 70) * info.channels] > 220);
  assert.ok(data[(100 * info.width + 70) * info.channels] < 60);
  await (await fetch(preview.poster)).arrayBuffer();

  const invalid = Buffer.from(JSON.stringify(['https://example.com/artwork.jpg', logo])).toString('base64url');
  assert.equal((await fetch(`${origin}/artwork/landscape/${invalid}.jpg`)).status, 404);
  assert.deepEqual(requested, [background, logo, background, logo]);
});
