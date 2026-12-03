const sharp = require('sharp');
const { Cache, limitConcurrency } = require('./cache');
const { request } = require('./http');

const WIDTH = 640;
const HEIGHT = 360;
const INSET = 24;
const INPUT_OPTIONS = { limitInputPixels: 16_000_000 };
const BACKGROUND_URL = /^https:\/\/(?:image\.tmdb\.org\/t\/p\/w780\/[\w-]+\.(?:jpg|jpeg|png|webp)|images\.metahub\.space\/background\/medium\/tt\d+\/img)$/i;
const LOGO_URL = /^https:\/\/(?:image\.tmdb\.org\/t\/p\/w500\/[\w-]+\.(?:png|webp|svg)|images\.metahub\.space\/logo\/medium\/tt\d+\/img)$/i;
const SHADE = Buffer.from(
  `<svg width="${WIDTH}" height="${HEIGHT}" xmlns="http://www.w3.org/2000/svg">
    <defs><linearGradient id="shade" x2="0" y2="1">
      <stop offset="0.5" stop-opacity="0"/>
      <stop offset="1" stop-opacity="0.7"/>
    </linearGradient></defs>
    <rect width="100%" height="100%" fill="url(#shade)"/>
  </svg>`
);

function posterToken(background, logo) {
  if (typeof background !== 'string' || typeof logo !== 'string' ||
      !BACKGROUND_URL.test(background) || !LOGO_URL.test(logo)) return null;
  return Buffer.from(JSON.stringify([background, logo])).toString('base64url');
}

function posterUrl(origin, background, logo) {
  const token = posterToken(background, logo);
  return origin && token ? `${origin}/artwork/landscape/${token}.jpg` : undefined;
}

function posterSources(token) {
  if (!/^[\w-]{1,512}$/.test(token)) return null;
  try {
    const sources = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (!Array.isArray(sources) || posterToken(...sources) !== token) return null;
    return sources;
  } catch {
    return null;
  }
}

function createArtworkService({ fetchImage = url => request(url, { binary: true, timeout: 5000 }) } = {}) {
  const cache = new Cache(256);
  const render = limitConcurrency(2);
  return async function getPoster(token) {
    const sources = posterSources(token);
    if (!sources) return null;
    const [background] = sources;
    try {
      const image = await cache.remember(token, 60 * 60 * 1000, () => render(async () => {
        const [backdrop, mark] = await Promise.all(sources.map(fetchImage));
        const { data, info } = await sharp(mark, INPUT_OPTIONS)
          .trim().resize(340, 96, { fit: 'inside' }).png().toBuffer({ resolveWithObject: true });
        return sharp(backdrop, INPUT_OPTIONS)
          .resize(WIDTH, HEIGHT, { fit: 'cover' })
          .composite([
            { input: SHADE },
            { input: data, left: INSET, top: HEIGHT - INSET - info.height }
          ])
          .jpeg({ quality: 83 }).toBuffer();
      }));
      return { image };
    } catch {
      return { background };
    }
  };
}

module.exports = { createArtworkService, posterUrl };
