const { createHash } = require('node:crypto');
const { listSlug } = require('./config');
const { Cache } = require('./cache');
const { posterUrl } = require('./artwork');
const { version } = require('../package.json');
const PAGE_SIZE = 20;
const TYPES = ['movie', 'series'];
function createCatalogService(refract, resolver) {
  const cache = new Cache(200);
  async function manifest(config, origin) {
    const catalogs = [];
    // Promise.all preserves configured list order even when network requests finish out of order.
    const lists = await Promise.all(config.lists.map(row => refract.getList(row.url)));
    config.lists.forEach((row, index) => {
      const name = row.name || lists[index].name;
      TYPES.forEach(type => catalogs.push({
        id: `refract-${lists[index].slug}`, type,
        name,
        extra: [{ name: 'skip', isRequired: false }]
      }));
    });
    return baseManifest(origin, catalogs, false);
  }
  async function page(config, type, id, extra = {}, origin) {
    const row = config.lists.find(entry => `refract-${listSlug(entry.url)}` === id);
    if (!row || !TYPES.includes(type) || Object.hasOwn(extra, 'search')) return { metas: [], cacheMaxAge: 1800 };
    const skip = extra.skip === undefined ? 0 : Number(extra.skip);
    if (!Number.isSafeInteger(skip) || skip < 0 || skip > 10000) throw new Error('Paginazione non valida.');
    const list = await refract.getList(row.url);
    const scope = resolver.cacheScope ? resolver.cacheScope(config.tmdbKey) : createHash('sha256').update(config.tmdbKey || '').digest('hex');
    const signature = JSON.stringify([scope, list.slug, list.items]);
    let state = cache.get(signature);
    if (!state) state = cache.set(signature, { cursor: 0, movie: [], series: [], seen: new Set(), unmatched: 0, queue: Promise.resolve() }, 30 * 60 * 1000);
    // Serialize extension of each list's frontier: movie and series requests share the resolved items.
    const operation = state.queue.catch(() => {}).then(async () => {
      while (state.cursor < list.items.length && state[type].length < skip + PAGE_SIZE) {
        const batch = list.items.slice(state.cursor, state.cursor + 6);
        const resolved = await Promise.all(batch.map(item => resolver.resolve(item, { tmdbKey: config.tmdbKey })));
        // Commit a batch only after all lookups succeed, so a transient failure can be retried.
        resolved.forEach(meta => {
          if (!meta) { state.unmatched++; return; }
          const key = `${meta.type}:${meta.id}`;
          if (!state.seen.has(key)) {
            state.seen.add(key);
            state[meta.type].push(meta);
          }
        });
        state.cursor += batch.length;
      }
      return {
        metas: await Promise.all(state[type].slice(skip, skip + PAGE_SIZE).map(async meta => {
          const posterShape = row.posterShapes?.[type] || 'poster';
          if (posterShape === 'poster') return { ...meta, posterShape };
          let background = meta.background;
          let logo = meta.logo;
          if ((!background || !logo) && resolver.getMeta) {
            try {
              const fallback = await resolver.getMeta(meta.type, meta.id);
              background ||= fallback.background;
              logo ||= fallback.logo;
            } catch { /* Let Nuvio use the available artwork and title. */ }
          }
          // Nuvio Mobile's compact grid renders only poster. Home uses background and logo separately.
          return {
            ...meta, poster: posterUrl(origin, background, logo) || background || meta.poster, posterShape,
            ...(background ? { background } : {}),
            ...(logo ? { logo } : {})
          };
        })),
        cacheMaxAge: 1800,
        diagnostics: { scanned: state.cursor, total: list.count, unmatched: state.unmatched }
      };
    });
    state.queue = operation.then(() => undefined, () => undefined);
    return operation;
  }
  return { manifest, page };
}
function baseManifest(origin, catalogs = [], unconfigured = true) {
  return {
    id: 'community.devgizmo.refractcatalogs', version, name: 'RefractCatalogs',
    description: 'Le tue liste pubbliche Refract come cataloghi per Stremio e Nuvio.',
    logo: 'https://i.imgur.com/M8Th3g0.png', background: `${origin}/assets/background.svg`,
    // Catalog-only addon: metadata must be resolved by the user's dedicated metadata addon (e.g. EasyCatalogs).\n    // Advertising a generic IMDb meta resource makes clients such as Nuvio select RefractCatalogs
    // as the metadata provider for every tt* title, even when the title did not originate here.
    resources: ['catalog'],
    types: TYPES, catalogs,
    behaviorHints: { configurable: true, configurationRequired: unconfigured }
  };
}
module.exports = { PAGE_SIZE, createCatalogService, baseManifest };
