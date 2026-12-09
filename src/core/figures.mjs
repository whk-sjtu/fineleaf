import { figureNames, figureType, svgPolicy } from './figure-names.mjs';
import { decode64, encode64, fail, sha256 } from './http.mjs';

// Each part is independently decodable and fits comfortably in one D1 row.
const partChars = 512 * 1024;
const maxBytes = 12 * 1024 * 1024;
export const figureBodyLimit = 4 * maxBytes / 3 + 1024;
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const missing = () => fail('ERR_FIGURE_MISSING', 'Figure content changed or expired. Retry the upload.', 409);

function collectUnused(db) {
  // Published blobs have staged_at=0. Other uploads get a day to finish.
  return db.prepare(`DELETE FROM review_figure_blobs WHERE staged_at < unixepoch()-86400
    AND NOT EXISTS (SELECT 1 FROM review_figures f WHERE f.hash=review_figure_blobs.hash)`);
}

async function blobWrites(db, hash, data) {
  let bytes;
  if (digest(hash) && typeof data === 'string' && data.length <= 4 * maxBytes / 3) {
    try { bytes = decode64(data); } catch { /* rejected below */ }
  }
  if (!bytes?.length || await sha256(bytes) !== hash) fail('ERR_FIGURE_DATA', 'Invalid figure bytes or SHA-256');
  // Canonical base64 keeps chunk boundaries independent of whitespace/padding in input.
  const encoded = encode64(bytes);
  const writes = [db.prepare(`INSERT INTO review_figure_blobs VALUES(?,?,unixepoch())
    ON CONFLICT(hash) DO UPDATE SET staged_at=CASE WHEN staged_at=0 THEN 0 ELSE unixepoch() END`).bind(hash, bytes.length)];
  for (let offset = 0; offset < encoded.length; offset += partChars) {
    writes.push(db.prepare('INSERT OR IGNORE INTO review_figure_chunks VALUES(?,?,?)')
      .bind(hash, offset / partChars, encoded.slice(offset, offset + partChars)));
  }
  return writes;
}

export async function stageFigure(db, {hash, data}) {
  await db.batch([collectUnused(db), ...await blobWrites(db, hash, data)]);
}

export function checkedManifest(document, manifest) {
  const names = figureNames(document);
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) ||
      Object.entries(manifest).some(([name, hash]) => !figureType(name) || !names.has(name) || !digest(hash))) {
    fail('ERR_FIGURE_MANIFEST', 'Invalid figure manifest');
  }
  return Object.fromEntries(Object.entries(manifest).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

// Check availability in the publishing transaction. An expired blob produces a NULL
// hash and the constraint rolls back the paper, names and revision together.
export function publishFigures(db, manifest) {
  const json = JSON.stringify(manifest);
  return [
    db.prepare('DELETE FROM review_figures'),
    db.prepare(`INSERT INTO review_figures SELECT m.key,b.hash FROM json_each(?) m
      LEFT JOIN review_figure_blobs b ON b.hash=m.value`).bind(json),
    db.prepare('UPDATE review_figure_blobs SET staged_at=0 WHERE staged_at<>0 AND hash IN (SELECT hash FROM review_figures)'),
    collectUnused(db),
  ];
}

export async function publicationBatch(db, statements) {
  try {
    return await db.batch(statements);
  } catch (error) {
    if ([error, error.cause].some(e => String(e).includes('NOT NULL constraint failed: review_figures.hash'))) missing();
    throw error;
  }
}

export async function serveFigure(db, request, name) {
  const type = figureType(name);
  if (!type) fail('ERR_FIGURE_NAME', 'Invalid figure name', 404);
  const version = new URL(request.url).searchParams.get('v');
  const meta = await db.prepare(`SELECT b.hash,b.size FROM review_figures f
    JOIN review_figure_blobs b USING(hash) WHERE f.name=?`).bind(name).first();
  if (!meta) return null;
  if (version && version !== meta.hash) fail('ERR_FIGURE_VERSION', 'Figure version not found', 404);
  const etag = '"' + meta.hash + '"';
  const headers = {'ETag': etag, 'Content-Type': type, 'Content-Length': String(meta.size),
    'Cache-Control': version ? 'public, max-age=31536000, immutable' : 'no-cache', 'X-Content-Type-Options': 'nosniff'};
  if (type === 'image/svg+xml') headers['Content-Security-Policy'] = svgPolicy;
  const tags = request.headers.get('If-None-Match')?.split(',').map(s => s.trim().replace(/^W\//, ''));
  if (tags?.includes(etag) || tags?.includes('*')) return new Response(null, {status: 304, headers});
  if (request.method === 'HEAD') return new Response(null, {headers});
  const rows = await db.prepare('SELECT data FROM review_figure_chunks WHERE hash=? ORDER BY part').bind(meta.hash).all();
  if (!rows.results.length) missing();
  return new Response(new Blob(rows.results.map(({data}) => decode64(data))), {headers});
}

export const figureSnapshotQuery = db => db.prepare(`SELECT hash,data FROM review_figure_chunks
  WHERE hash IN (SELECT hash FROM review_figures) ORDER BY hash,part`);

export function unpackFigureData(rows) {
  const figures = {};
  for (const {hash, data} of rows) figures[hash] = (figures[hash] ?? '') + data;
  return figures;
}

export async function restoreFigures(db, document, figures, staged) {
  const manifest = checkedManifest(document, document?.figureHashes ?? {});
  const writes = [];
  if (!staged) {
    const hashes = new Set(Object.values(manifest));
    if (!figures || typeof figures !== 'object' || Array.isArray(figures) ||
        Object.keys(figures).length !== hashes.size) fail('ERR_SNAPSHOT', 'Invalid figure backup');
    for (const hash of hashes) writes.push(...await blobWrites(db, hash, figures[hash]));
  }
  return [...writes, ...publishFigures(db, manifest)];
}
