import { checkedManifest, publishFigures } from './figures.mjs';
import { figureNames } from './figure-names.mjs';
import { describe, locate } from './anchors.mjs';
import { paperBlocks, validId } from './paper.mjs';

import { fail, sha256 } from './http.mjs';
import { aiAuthor, clearAcceptance, invalidateAcceptance } from './mutate.mjs';

const invalid = message => fail('ERR_SYNC_INPUT', message);

function attach(comment, match) {
  if (!match) { comment.anchorStatus = 'orphaned'; return; }
  const fields = describe(match.text, match.start, match.end);
  // Model reviews display the author's original quotation, sometimes including notation.
  if (comment.author?.type === 'ai') delete fields.quote;
  Object.assign(comment, fields, { blockId: match.id, anchorStatus: 'anchored' });
  if (match.endBlockId) comment.endBlockId = match.endBlockId;
  else delete comment.endBlockId;
}

function matchHere(blocks, c) {
  return locate(blocks, c, true);
}

const segments = match => match.segments || [match];
const overlaps = (a, b) => a.start < b.end && b.start < a.end;

export function checkOverlap(blocks, comment, comments) {
  const match = matchHere(blocks, comment);
  if (!match) {
    const {blockId, endBlockId, anchorExact} = comment;
    // An exact single-block quote that exists but has no winning match is tied.
    if (anchorExact && (!endBlockId || endBlockId === blockId) &&
        blocks.find(b => b.id === blockId)?.text.includes(anchorExact)) {
      fail('ERR_ANCHOR_AMBIGUOUS', 'The quote occurs more than once. Supply anchorOffset or more context.', 409);
    }
    fail('ERR_ANCHOR_CHANGED', 'The selected text changed. Select it again.', 409);
  }
  const selected = new Map(segments(match).map(segment => [segment.id, segment]));
  for (const other of comments) {
    if (other.id === comment.id || (!other.endBlockId && !selected.has(other.blockId)) ||
        other.status === 'dismissed' || other.anchorStatus === 'orphaned') continue;
    const found = matchHere(blocks, other);
    if (found && segments(found).some(segment => {
      const selection = selected.get(segment.id);
      return selection && overlaps(selection, segment);
    })) {
      fail('ERR_OVERLAP', 'A comment already covers this selection', 409, { commentId: other.id });
    }
  }
  attach(comment, match);
  return match;
}

function invalidateMovedAcceptance(blocks, previous, next, match) {
  if (next.status !== 'accepted') return;
  const old = previous.anchorStatus !== 'orphaned' && matchHere(blocks, previous);
  if (!old || !match || old.id !== match.id || old.endBlockId !== match.endBlockId ||
      old.start !== match.start || old.end !== match.end) clearAcceptance(next, 'open');
}

function anchorSummary(comment) {
  const {blockId, endBlockId, anchorOffset, anchorStatus, status} = comment;
  const exact = comment.anchorExact || comment.quote || '';
  return {blockId, endBlockId, anchorOffset, anchorStatus, status, length: exact.length, quote: exact.slice(0, 100)};
}

const rangeFields = new Set(['id', 'blockId', 'endBlockId', 'anchorExact', 'quote', 'anchorOffset',
  'prefix', 'suffix', 'expectedVersion']);

function sectionLabels(paper, blockId) {
  const block = paper.blocks.find(b => b.id === blockId);
  if (block?.type === 'abstract') return {section: 'Abstract', subsection: 'Abstract'};
  // Both parsers store heading IDs. The notes and TOC use the printed numbers.
  const label = id => typeof id === 'string' ? paper.blocks.find(b => b.id === id)?.number ?? id : '';
  const section = label(block?.section);
  return {section, subsection: block?.subsection ? label(block.subsection) : section};
}

export function reanchorComment(db, state, body, paper, user) {
  for (const key of Object.keys(body)) {
    if (!rangeFields.has(key)) invalid('Cannot change field when reanchoring: ' + key);
  }
  const {id, blockId, endBlockId, anchorOffset, prefix, suffix, expectedVersion} = body;
  const exact = 'anchorExact' in body ? body.anchorExact : body.quote;
  if (!validId(id) || !validId(blockId) || (endBlockId !== undefined && !validId(endBlockId))) {
    invalid('Invalid comment or block ID');
  }
  if (typeof exact !== 'string' || !exact.trim() || exact.length > 20_000 ||
      ('quote' in body && body.quote !== exact)) invalid('Supply the exact selected text');
  if (anchorOffset !== undefined && (!Number.isSafeInteger(anchorOffset) || anchorOffset < 0)) invalid('Invalid anchorOffset');
  for (const context of [prefix, suffix]) {
    if (context !== undefined && (typeof context !== 'string' || context.length > 48)) invalid('Invalid anchor context');
  }
  if (expectedVersion !== undefined) {
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) invalid('Invalid expectedVersion');
    if (expectedVersion !== state.version) fail('ERR_REVISION_CONFLICT', 'Reviews changed. Pull again.', 409);
  }
  const index = state.comments.findIndex(c => c.id === id);
  const target = state.comments[index];
  if (!target) fail('ERR_COMMENT_NOT_FOUND', 'Comment not found', 404);

  // Resolve a fresh selection. Old context could silently pick the wrong occurrence.
  const blocks = paperBlocks(paper, {legacyFigures: true});
  const selection = {id, blockId, endBlockId, anchorExact: exact, anchorOffset, prefix, suffix};
  const match = checkOverlap(blocks, selection, state.comments);
  if ((anchorOffset !== undefined && anchorOffset !== match.start) ||
      (prefix && !selection.prefix.endsWith(prefix)) || (suffix && !selection.suffix.startsWith(suffix))) {
    fail('ERR_ANCHOR_CHANGED', 'The supplied offset or context does not match the selection.', 409);
  }
  const next = {...target, ...selection, ...sectionLabels(paper, blockId)};
  if (!selection.endBlockId) delete next.endBlockId;
  invalidateMovedAcceptance(blocks, target, next, match);
  const changed = JSON.stringify(next) !== JSON.stringify(target);
  const entries = [];
  if (changed) {
    entries.push({ts: new Date().toISOString(), actor: {type: user.sync ? 'ai' : 'user', id: user.actorId, name: user.username},
      action: 'reanchor_comment', commentId: id, title: next.title, subsection: next.subsection,
      before: anchorSummary(target), after: anchorSummary(next)});
    state.comments[index] = next;
  }
  return {statements: [], entries, data: {comment: next, changed}};
}

export async function syncPaper(db, state, body, previousPaper, user) {
  const document = {...(body.paper_data ?? body.paper)};
  let blocks;
  try { blocks = paperBlocks(document); } catch (e) { fail('ERR_PAPER', e.message); }
  if ('basePaperHash' in body && body.basePaperHash !== state.paperHash) {
    fail('ERR_PAPER_VERSION', 'The published paper changed. Retry push-paper.', 409);
  }
  const names = figureNames(document);
  const previous = previousPaper.figureHashes ?? {};
  // Older clients publish bare documents. Keep the synced versions of surviving figures.
  const manifest = checkedManifest(document, body.figureHashes ?? document.figureHashes ??
    Object.fromEntries(Object.entries(previous).filter(([name]) => names.has(name))));
  if (Object.keys(manifest).length) document.figureHashes = manifest;
  else delete document.figureHashes;
  const figuresChanged = JSON.stringify(previous) !== JSON.stringify(manifest);
  const ids = body.appliedCommentIds ?? [];
  if (!Array.isArray(ids) || !ids.every(validId)) invalid('Invalid appliedCommentIds');
  const applied = new Set(ids);
  if (ids.length) {
    const rows = await db.prepare('SELECT id FROM review_comments WHERE id IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(ids)).all();
    if (rows.results.length !== applied.size) invalid('Unknown applied comment ID');
  }
  const serialized = JSON.stringify(document);
  const hash = await sha256(serialized);
  const samePaper = state.paperHash === hash;
  const previousBlocks = paperBlocks(previousPaper, {legacyFigures: true});
  const oldText = new Map(previousBlocks.map(b => [b.id,b.text]));
  const nextById = new Map(blocks.map(block => [block.id, block]));
  const entries = [], archived = [], occupied = new Map();
  const ts = new Date().toISOString(), actor = {type:'user', name:user.username};
  for (const c of state.comments) {
    if (applied.has(c.id)) {
      archived.push(c.id);
      entries.push({ts, actor, action:'apply_comment', commentId:c.id, title:c.title, subsection:c.subsection});
      continue;
    }
    if (!c.anchorExact) attach(c, matchHere(previousBlocks, c));
    if (samePaper) continue;
    // Trust positional offsets only when the full source span is unchanged.
    const multi = c.endBlockId && c.endBlockId !== c.blockId;
    const stable = multi ? matchHere(blocks, c) : nextById.get(c.blockId);
    const unchanged = stable && segments(stable).every(b => b.text === oldText.get(b.id));
    const found = (unchanged && (multi ? stable : matchHere([stable], c))) || locate(blocks,c);
    if (found && c.status !== 'dismissed') {
      const spans = segments(found);
      if (spans.some(span => occupied.get(span.id)?.some(other => overlaps(span, other)))) {
        c.anchorStatus = 'orphaned';
        continue;
      }
      for (const span of spans) {
        if (!occupied.has(span.id)) occupied.set(span.id, []);
        occupied.get(span.id).push(span);
      }
    }
    attach(c,found);
  }
  const statements = figuresChanged ? publishFigures(db, manifest) : [];
  if (!samePaper) {
    statements.push(db.prepare(`INSERT INTO review_paper(id,document,hash,updated_at) VALUES(1,?,?,?)
      ON CONFLICT(id) DO UPDATE SET document=excluded.document,hash=excluded.hash,updated_at=excluded.updated_at`)
      .bind(serialized,hash,ts));
    entries.push({ts,actor,action:'sync_paper',title:'Paper updated',paperHash:hash});
  }
  if (archived.length) statements.push(db.prepare('UPDATE review_comments SET archived=1 WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(archived)));
  return {statements, entries, data:{paperHash:hash, archived:archived.length,
    orphaned:state.comments.filter(c => !applied.has(c.id) && c.anchorStatus==='orphaned').map(c=>c.id)}};
}

const editable = ['blockId','endBlockId','section','subsection','category','title','comment','suggestion','severity','quote',
  'anchorStart','anchorEnd','anchorExact','prefix','suffix'];
export async function syncComments(db, state, body, paper, user) {
  if (!Array.isArray(body.comments)) invalid('Expected comments array');
  const blocks = paperBlocks(paper, {legacyFigures: true}), ts = new Date().toISOString(), entries = [];
  const seen = new Set();
  const archived = new Set((await db.prepare('SELECT id FROM review_comments WHERE archived=1').all()).results.map(r=>r.id));
  for (const input of body.comments) {
    if (!validId(input?.id) || seen.has(input.id)) invalid('Invalid or duplicate comment ID');
    seen.add(input.id);
    if (archived.has(input.id)) continue;
    const index = state.comments.findIndex(c => c.id === input.id);
    const target = state.comments[index];
    if (target && target.author?.type !== 'ai') invalid('Comment ID belongs to a user');
    const root = target ? {...target} : {id:input.id, replies:[], status:'open', acceptedSource:null,
      author:aiAuthor(input.author, user.actorId), createdAt:ts};
    for (const key of editable) if (Object.hasOwn(input,key)) {
      if (typeof input[key] !== 'string') invalid('Invalid comment field: ' + key);
      root[key] = input[key];
    }
    if (!root.comment?.trim() && !root.suggestion?.trim()) invalid('Missing comment or suggestion');
    invalidateAcceptance(root, 'root', target?.suggestion, root.suggestion);
    const sourceChanged = !target || ['blockId','endBlockId','anchorStart','anchorEnd','quote','anchorExact']
      .some(key => key in input && input[key] !== target[key]);
    if (!root.endBlockId || root.endBlockId === root.blockId) delete root.endBlockId;
    const contextChanged = target && ['prefix','suffix','anchorOffset'].some(key => key in input && input[key] !== target[key]);
    if (sourceChanged || contextChanged) {
      if (sourceChanged && !input.anchorExact) delete root.anchorExact;
      if (sourceChanged || 'anchorOffset' in input) delete root.anchorOffset;
      if (Number.isSafeInteger(input.anchorOffset)) root.anchorOffset = input.anchorOffset;
      const match = matchHere(blocks,root) || locate(blocks,root);
      attach(root,match);
      if (target) invalidateMovedAcceptance(blocks, target, root, match);
      if (match && root.status !== 'dismissed') checkOverlap(blocks,root,state.comments);
    }
    if (target && JSON.stringify(root) === JSON.stringify(target)) continue;
    root.updatedAt=ts;
    if (target) state.comments[index] = root; else state.comments.push(root);
    entries.push({ts,actor:{type:'user',name:user.username},action:'sync_comment',commentId:root.id,title:root.title});
  }
  return {statements:[], entries, data:{updated:entries.length}};
}
