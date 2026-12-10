import { figureType } from '../core/figure-names.mjs';
const types = {
  css: 'text/css; charset=utf-8', html: 'text/html; charset=utf-8', txt: 'text/plain; charset=utf-8',
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json',
  wasm: 'application/wasm', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2',
  pdf: 'application/pdf', webmanifest: 'application/manifest+json',
};
export const contentType = file => figureType(file.split('/').at(-1)) || types[file.split('.').at(-1).toLowerCase()] || 'application/octet-stream';

export const isFigure = file => Boolean(figureType(file));

export const sharedAssets = ['/core/roles.mjs', '/core/roles.json', '/core/equations.mjs'];
