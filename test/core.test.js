const test = require('node:test');
const assert = require('node:assert/strict');
const { parseList, createRefractService } = require('../lib/refract');
const { encodeConfig, decodeConfig, normalizeConfig, listSlug } = require('../lib/config');
const { createResolver, pickMatch } = require('../lib/resolver');
const { createCatalogService } = require('../lib/catalog');
const { Cache } = require('../lib/cache');
function fixture(items, count = items.length) {
  return `<span class="badge">Public List</span><h1>Film &amp; serie 🎥</h1><p class="desc">Una lista mista</p><div class="meta"><span>by DevGizmo</span><span>${count} titles</span></div><div class="grid">${items.map(item => `<div class="item"><div class="poster-wrap"><img src="https://image.tmdb.org/t/p/w500/${item.title}.jpg"></div><div class="item-title">${item.title}</div><div class="item-year">${item.year}</div></div>`).join('')}</div>`;
}
const url = 'https://getrefract.app/list/mixed-abc';
test('configurazione Unicode: ordine e nomi sopravvivono al round trip', () => {
  const config = normalizeConfig({ lists: [{ url, name: 'Film 🎥 & Serie' }, { url: 'https://getrefract.app/list/second-abc?share=1' }] });
  assert.deepEqual(decodeConfig(encodeConfig(config)), config);
  assert.equal(config.lists[1].url, 'https://getrefract.app/list/second-abc');
});
test('rifiuta SSRF, URL non-lista, duplicati e configurazioni malformate', () => {
  for (const bad of ['http://getrefract.app/list/a', 'https://getrefract.app.evil/list/a', 'https://user:pass@getrefract.app/list/a', 'https://getrefract.app:444/list/a', 'https://127.0.0.1/list/a', 'https://getrefract.app/u/devgizmo', 'https://getrefract.app/list/../../api']) assert.throws(() => listSlug(bad));
  assert.throws(() => normalizeConfig({ lists: [{ url }, { url: `${url}/` }] }));
  assert.throws(() => decodeConfig('bad'));
  assert.throws(() => normalizeConfig({ lists: [] }));
});
test('miniature: vecchi link verticali, scelta separata e validazione', () => {
  const oldToken = Buffer.from(JSON.stringify({ v: 1, lists: [{ url, mode: 'both' }] })).toString('base64url');
  assert.deepEqual(decodeConfig(oldToken).lists[0].posterShapes, { movie: 'poster', series: 'poster' });
  const config = { lists: [{ url, posterShapes: { movie: 'landscape', series: 'poster' } }] };
  assert.deepEqual(decodeConfig(encodeConfig(config)).lists[0].posterShapes, config.lists[0].posterShapes);
  for (const posterShapes of ['landscape', [], { movie: 'square' }, { series: 1 }]) {
    assert.throws(() => normalizeConfig({ lists: [{ url, posterShapes }] }), /Formato miniature/);
  }
});
test('miniature: immagini orizzontali senza contaminare cataloghi verticali o altre liste', async () => {
  let lookups = 0;
  const secondUrl = 'https://getrefract.app/list/second-abc';
  const service = createCatalogService({ getList: async url => ({ slug: listSlug(url), count: 2, items: [{ title: 'Film', type: 'movie' }, { title: 'Serie', type: 'series' }] }) }, {
    resolve: async item => ({ id: item.type === 'movie' ? 'tt1' : 'tt2', type: item.type, name: item.title, poster: 'vertical.jpg' }),
    getMeta: async () => { lookups++; return { background: 'horizontal.jpg' }; }
  });
  const config = normalizeConfig({ lists: [{ url, posterShapes: { movie: 'landscape', series: 'poster' } }, { url: secondUrl }] });
  const movies = await service.page(config, 'movie', 'refract-mixed-abc');
  assert.equal(movies.metas[0].poster, 'horizontal.jpg'); assert.equal(movies.metas[0].posterShape, 'landscape');
  assert.equal(movies.metas[0].background, 'horizontal.jpg');
  assert.equal(Object.hasOwn(movies.metas[0], 'landscapePoster'), false);
  const series = await service.page(config, 'series', 'refract-mixed-abc');
  assert.equal(series.metas[0].poster, 'vertical.jpg'); assert.equal(series.metas[0].posterShape, 'poster');
  const vertical = await service.page(normalizeConfig({ lists: [{ url, mode: 'both' }] }), 'movie', 'refract-mixed-abc');
  assert.equal(vertical.metas[0].poster, 'vertical.jpg'); assert.equal(vertical.metas[0].posterShape, 'poster');
  assert.equal((await service.page(config, 'movie', 'refract-second-abc')).metas[0].posterShape, 'poster');
  assert.equal(lookups, 1);
});
test('miniature: preferisce sfondo TMDB e mantiene la locandina se Cinemeta fallisce', async () => {
  let lookups = 0;
  const service = createCatalogService({ getList: async () => ({ slug: 'mixed-abc', count: 2, items: [{ title: 'Film', background: 'tmdb.jpg', logo: 'tmdb.png' }, { title: 'Altro' }] }) }, {
    resolve: async item => ({ id: item.title === 'Film' ? 'tt1' : 'tt2', type: 'movie', name: item.title, poster: 'vertical.jpg', background: item.background, logo: item.logo }),
    getMeta: async () => { lookups++; throw new Error('offline'); }
  });
  const page = await service.page(normalizeConfig({ lists: [{ url, mode: 'movie', posterShapes: { movie: 'landscape' } }] }), 'movie', 'refract-mixed-abc');
  assert.deepEqual(page.metas.map(meta => [meta.poster, meta.posterShape, meta.logo]), [
    ['tmdb.jpg', 'landscape', 'tmdb.png'], ['vertical.jpg', 'landscape', undefined]
  ]);
  assert.equal(lookups, 1);
});
test('miniature: recupera il logo di Krampus da Cinemeta quando manca quello TMDB', async () => {
  const item = { title: 'Krampus', year: 2015 };
  const logo = 'https://images.metahub.space/logo/medium/tt3850590/img';
  const background = 'https://image.tmdb.org/t/p/w780/tmdb-background.jpg';
  const resolver = createResolver({ tmdbKey: 'test', getJson: async url => {
    switch (new URL(url).pathname) {
      case '/3/search/multi':
        return { results: [{ id: 287903, media_type: 'movie', title: item.title, release_date: '2015-12-04' }] };
      case '/3/movie/287903':
        return { imdb_id: 'tt3850590', backdrop_path: '/tmdb-background.jpg', images: { logos: [] } };
      case '/meta/movie/tt3850590.json':
        return { meta: { id: 'tt3850590', type: 'movie', logo, background: 'cinemeta.jpg' } };
      default:
        assert.fail(`Richiesta inattesa: ${new URL(url).pathname}`);
    }
  } });
  const service = createCatalogService({ getList: async () => ({ slug: 'mixed-abc', count: 1, items: [item] }) }, resolver);
  const config = normalizeConfig({ lists: [{ url, posterShapes: { movie: 'landscape' } }] });
  const { metas: [preview] } = await service.page(config, 'movie', 'refract-mixed-abc');
  assert.equal(preview.id, 'tt3850590');
  assert.equal(preview.logo, logo);
  assert.equal(preview.poster, background);
  assert.equal(preview.background, background);
  assert.equal(Object.hasOwn(preview, 'landscapePoster'), false);
  const { metas: [vertical] } = await service.page(normalizeConfig({ lists: [{ url }] }), 'movie', 'refract-mixed-abc');
  assert.equal(vertical.logo, undefined);
});
test('parser legge liste miste e tutti i 250 elementi, controllando il conteggio', () => {
  const items = Array.from({ length: 250 }, (_, i) => ({ title: `Title ${i}`, year: 2000 + i % 20 }));
  const list = parseList(fixture(items), 'mixed-abc');
  assert.equal(list.count, 250); assert.equal(list.name, 'Film & serie 🎥'); assert.equal(list.items[249].title, 'Title 249');
  assert.throws(() => parseList(fixture(items.slice(0, 20), 250), 'mixed-abc'), /20 elementi su 250/);
  assert.throws(() => parseList('<h1>Private</h1>', 'mixed-abc'), /pubblica/);
});
test('cache condivide richieste simultanee e riprova gli errori senza memorizzarli', async () => {
  const cache = new Cache(2); let calls = 0;
  const work = async () => { calls++; return 4; };
  assert.deepEqual(await Promise.all([cache.remember('a', 1000, work), cache.remember('a', 1000, work)]), [4, 4]);
  assert.equal(calls, 1);
  await assert.rejects(cache.remember('bad', 1000, () => { throw new Error('offline'); }));
  assert.equal(await cache.remember('bad', 1000, () => 5), 5);
});
test('matching distingue omonimi per anno, esclude persone e rifiuta ambiguità', () => {
  const movie = { id: 'tt1', type: 'movie', name: 'Halloween', releaseInfo: '1978' };
  const remake = { ...movie, id: 'tt2', releaseInfo: '2018' };
  assert.equal(pickMatch({ title: 'Halloween', year: 1978 }, [remake, movie]).id, 'tt1');
  assert.equal(pickMatch({ title: 'Halloween', year: 2001 }, [remake, movie]), null);
  assert.equal(pickMatch({ title: 'Halloween', year: 1978 }, [movie, { ...movie, id: 'tt3', type: 'series' }]), null);
  assert.equal(pickMatch({ title: 'Halloween', year: 1978 }, [{ ...movie, type: 'person' }]), null);
});
test('resolver risolve film e serie senza chiave e mantiene gli ID IMDb', async () => {
  const resolver = createResolver({ tmdbKey: '', getJson: async path => ({ metas: path.includes('/series/') ? [{ id: 'tt0903747', type: 'series', name: 'Breaking Bad', releaseInfo: '2008-2013' }] : [{ id: 'tt1457767', type: 'movie', name: 'The Conjuring', releaseInfo: '2013' }] }) });
  assert.equal((await resolver.resolve({ title: 'Breaking Bad', year: 2008 })).type, 'series');
  assert.equal((await resolver.resolve({ title: 'The Conjuring', year: 2013 })).id, 'tt1457767');
});
test('TMDB verifica la corrispondenza e restituisce il logo italiano e lo sfondo', async () => {
  const resolver = createResolver({ tmdbKey: 'test', getJson: async url => {
    const request = new URL(url);
    if (request.pathname.endsWith('/search/multi')) {
      return { results: [{ id: 1396, media_type: 'tv', name: 'Titolo localizzato', original_name: 'Original title', first_air_date: '2008-01-01', poster_path: '/poster.jpg', backdrop_path: '/background.jpg' }] };
    }
    assert.equal(request.pathname, '/3/tv/1396');
    assert.equal(request.searchParams.get('language'), 'it-IT');
    assert.equal(request.searchParams.get('append_to_response'), 'external_ids,images');
    assert.equal(request.searchParams.get('include_image_language'), 'it,null,en');
    return {
      external_ids: { imdb_id: 'tt0903747' },
      backdrop_path: '/details-background.jpg',
      images: { logos: [
        { iso_639_1: 'en', file_path: '/english.png' },
        { iso_639_1: null, file_path: '/neutral.png' },
        { iso_639_1: 'it', file_path: '/italian.png' }
      ] }
    };
  } });
  const item = { title: 'Altro titolo', year: 2008, poster: 'https://image.tmdb.org/t/p/w500/poster.jpg' };
  const value = await resolver.resolve(item);
  assert.equal(value.id, 'tt0903747'); assert.equal(value.type, 'series');
  assert.equal(value.name, 'Titolo localizzato');
  assert.equal(value.background, 'https://image.tmdb.org/t/p/w780/details-background.jpg');
  assert.equal(value.logo, 'https://image.tmdb.org/t/p/w500/italian.png');
  const catalogs = createCatalogService({ getList: async () => ({ slug: 'mixed-abc', count: 1, items: [item] }) }, resolver);
  const config = normalizeConfig({ lists: [{ url, posterShapes: { series: 'landscape' } }] });
  const { metas: [preview] } = await catalogs.page(config, 'series', 'refract-mixed-abc');
  assert.equal(preview.posterShape, 'landscape');
  assert.equal(preview.poster, value.background);
  assert.equal(preview.background, value.background);
  assert.equal(Object.hasOwn(preview, 'landscapePoster'), false);
  assert.equal(preview.logo, value.logo);
});
test('TMDB usa il logo inglese di Nightmare Before Christmas dopo quello senza lingua', async () => {
  const item = { title: 'The Nightmare Before Christmas', year: 1993 };
  const englishLogo = { iso_639_1: 'en', file_path: '/4MNLaogO8K93BPKF4Wv9ZMgJrUh.png' };
  const neutralLogo = { iso_639_1: null, file_path: '/neutral.png' };
  const scenarios = [
    { logos: [englishLogo], expected: englishLogo },
    { logos: [englishLogo, neutralLogo], expected: neutralLogo },
    { logos: [{ iso_639_1: 'fr', file_path: '/french.png' }], expected: null }
  ];
  for (const { logos, expected } of scenarios) {
    const resolver = createResolver({ tmdbKey: 'test', getJson: async url => {
      if (new URL(url).pathname === '/3/search/multi') {
        return { results: [{ id: 9479, media_type: 'movie', title: 'Nightmare Before Christmas', original_title: item.title, release_date: '1993-10-09' }] };
      }
      return { external_ids: { imdb_id: 'tt0107688' }, images: { logos } };
    } });
    const value = await resolver.resolve(item);
    assert.equal(value.id, 'tt0107688');
    assert.equal(value.name, 'Nightmare Before Christmas');
    assert.equal(value.logo, expected ? `https://image.tmdb.org/t/p/w500${expected.file_path}` : undefined);
  }
});
test('IMDb distingue film e serie, ignorando persone ed episodi', async () => {
  const resolver = createResolver({ tmdbKey: '', getJson: async () => ({ d: [
    { id: 'nm123', l: 'Breaking Bad', y: 2008 },
    { id: 'tt999', l: 'Breaking Bad', y: 2008, qid: 'tvEpisode' },
    { id: 'tt0903747', l: 'Breaking Bad', y: 2008, yr: '2008-2013', qid: 'tvSeries' },
    { id: 'tt1457767', l: 'The Conjuring', y: 2013, qid: 'movie' }
  ] }) });
  assert.equal((await resolver.resolve({ title: 'Breaking Bad', year: 2008 })).type, 'series');
  assert.equal((await resolver.resolve({ title: 'The Conjuring', year: 2013 })).type, 'movie');
});
test('riconosce il titolo britannico di Harry Potter con l’identificativo IMDb e l’anno corretti', async () => {
  const item = { title: "Harry Potter and the Philosopher's Stone", year: 2001 };
  const movie = { id: 'tt0241527', l: "Harry Potter and the Sorcerer's Stone", y: 2001, qid: 'movie' };
  const earlierVideo = { id: 'tt16759008', l: item.title, y: 1999, qid: 'video' };
  const resolver = createResolver({ tmdbKey: '', getJson: async () => ({ d: [earlierVideo, movie] }) });
  assert.equal((await resolver.resolve(item)).id, 'tt0241527');
  const candidate = { id: movie.id, name: movie.l, type: 'movie', releaseInfo: String(movie.y) };
  assert.equal(pickMatch(item, [candidate]).id, 'tt0241527');
  assert.equal(pickMatch({ ...item, year: 1999 }, [candidate]), null);
  assert.equal(pickMatch(item, [{ ...candidate, id: 'tt1234567' }]), null);
});
test('lista mista: separazione, ordine, paginazione, deduplica ed esclusione dei non risolti', async () => {
  const items = Array.from({ length: 51 }, (_, i) => ({ title: `Title ${i}`, year: 2000, n: i }));
  items.push({ title: 'Duplicate', n: 2 }, { title: 'Missing', n: -1 });
  const refract = { getList: async () => ({ slug: 'mixed-abc', name: 'Mixed', count: items.length, items }) };
  let calls = 0;
  const resolver = { resolve: async item => { calls++; return item.n < 0 ? null : { id: `tt${item.n}`, type: item.n % 2 ? 'series' : 'movie', name: `Title ${item.n}`, poster: 'poster' }; } };
  const catalogs = createCatalogService(refract, resolver);
  const config = normalizeConfig({ lists: [{ url }, { url: 'https://getrefract.app/list/second-abc', name: 'Second' }] });
  const manifest = await catalogs.manifest(config, 'https://example.org');
  assert.deepEqual(manifest.catalogs.map(catalog => [catalog.name, catalog.type]), [['Mixed', 'movie'], ['Mixed', 'series'], ['Second', 'movie'], ['Second', 'series']]);
  const [movies, series] = await Promise.all([catalogs.page(config, 'movie', 'refract-mixed-abc'), catalogs.page(config, 'series', 'refract-mixed-abc')]);
  assert.equal(movies.metas.length, 20); assert.equal(series.metas.length, 20);
  assert.equal(movies.metas[1].id, 'tt2'); assert.equal(series.metas[0].id, 'tt1');
  const next = await catalogs.page(config, 'movie', 'refract-mixed-abc', { skip: 20 });
  assert.equal(next.metas.length, 6); assert.equal(next.metas[0].id, 'tt40'); assert.equal(next.diagnostics.unmatched, 1);
  const oldCalls = calls;
  assert.equal((await catalogs.page(config, 'series', 'refract-mixed-abc', { skip: 20 })).metas.at(-1).id, 'tt49');
  assert.equal(calls, oldCalls);
  assert.equal((await catalogs.page(config, 'series', 'missing')).metas.length, 0);
  await assert.rejects(catalogs.page(config, 'movie', 'refract-mixed-abc', { skip: -1 }));
});
test('catalogo non perde elementi dopo un errore temporaneo in un batch', async () => {
  let fail = true;
  const service = createCatalogService({ getList: async () => ({ slug: 'mixed-abc', count: 2, items: [{ title: 'A' }, { title: 'B' }] }) }, { resolve: async item => { if (fail && item.title === 'B') throw new Error('offline'); return { id: `tt${item.title}`, type: 'movie', name: item.title }; } });
  const config = normalizeConfig({ lists: [{ url }] });
  await assert.rejects(service.page(config, 'movie', 'refract-mixed-abc'), /offline/);
  fail = false;
  assert.equal((await service.page(config, 'movie', 'refract-mixed-abc')).metas.length, 2);
});
test('servizio Refract condivide il download della stessa lista', async () => {
  let calls = 0;
  const service = createRefractService(async () => { calls++; return fixture([{ title: 'Film', year: 2000 }]); });
  await Promise.all([service.getList(url), service.getList(url)]);
  assert.equal(calls, 1);
});


test('chiave personale: validazione, trimming, round trip e compatibilità vecchi link', () => {
  const key = 'abcdef0123456789'.repeat(2);
  const config = normalizeConfig({ lists: [{ url }], tmdbKey: ` ${key} ` });
  assert.equal(decodeConfig(encodeConfig(config)).tmdbKey, key);
  assert.equal(decodeConfig(encodeConfig({ lists: [{ url }] })).tmdbKey, undefined);
  assert.equal(normalizeConfig({ lists: [{ url }], tmdbKey: '  ' }).tmdbKey, undefined);
  for (const tmdbKey of [123, {}, 'bad', 'g'.repeat(32), 'a'.repeat(33)]) {
    assert.throws(() => normalizeConfig({ lists: [{ url }], tmdbKey }), /chiave TMDB/i);
  }
});

test('chiave personale ha priorità, cache isolate e fallback con chiave rifiutata', async () => {
  const calls = [];
  const resolver = createResolver({ tmdbKey: 'server', getJson: async path => {
    const parsed = new URL(path);
    const key = parsed.searchParams.get('api_key');
    calls.push(key);
    if (key === 'invalid') throw new Error('Unauthorized');
    if (path.includes('/search/multi')) return { results: [{ id: 1, media_type: 'movie', title: `Film ${key}`, original_title: 'Film', release_date: '2000-01-01', poster_path: key === 'personal' ? '/italian.jpg' : null }] };
    if (parsed.pathname === '/3/movie/1') return { external_ids: { imdb_id: 'tt123' } };
    return { d: [{ id: 'tt123', qid: 'movie', l: 'Film', y: 2000, i: { imageUrl: 'https://example.com/imdb.jpg' } }] };
  } });
  const item = { title: 'Film', year: 2000, poster: 'https://example.com/refract.jpg' };
  const server = await resolver.resolve(item);
  assert.equal(server.name, 'Film server');
  assert.equal(server.poster, item.poster);
  const personal = await resolver.resolve(item, { tmdbKey: 'personal' });
  assert.equal(personal.name, 'Film personal');
  assert.equal(personal.poster, 'https://image.tmdb.org/t/p/w500/italian.jpg');
  assert.equal((await resolver.resolve(item, { tmdbKey: 'second' })).name, 'Film second');
  const before = calls.length;
  assert.equal((await resolver.resolve(item, { tmdbKey: 'personal' })).name, 'Film personal');
  assert.equal((await resolver.resolve(item, { tmdbKey: '' })).name, 'Film server');
  assert.equal(calls.length, before);
  const fallback = await resolver.resolve(item, { tmdbKey: 'invalid' });
  assert.equal(fallback.name, 'Film');
  assert.equal(fallback.poster, item.poster);
  assert.deepEqual(calls, ['server', 'server', 'personal', 'personal', 'second', 'second', 'invalid', null]);
});

test('cache cataloghi separata per chiave e chiave propagata al resolver', async () => {
  let calls = 0;
  const service = createCatalogService({ getList: async () => ({ slug: 'mixed-abc', count: 1, items: [{ title: 'Film' }] }) }, {
    resolve: async (_item, options) => { calls++; return { id: 'tt123', type: 'movie', name: options.tmdbKey || 'Default' }; }
  });
  const page = tmdbKey => service.page({ lists: [{ url }], tmdbKey }, 'movie', 'refract-mixed-abc');
  assert.equal((await page('one')).metas[0].name, 'one');
  assert.equal((await page('two')).metas[0].name, 'two');
  assert.equal((await page()).metas[0].name, 'Default');
  assert.equal((await page('one')).metas[0].name, 'one');
  assert.equal(calls, 3);
});
