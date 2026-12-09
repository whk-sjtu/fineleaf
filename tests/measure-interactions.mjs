// Run with Node 24 and the Chromium setup used by npm run test:browser.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../src/adapters/node.mjs';
import { launchChromium } from '../demo/browser.mjs';

const dir = await mkdtemp(join(tmpdir(), 'fineleaf-interactions-'));
const samples = 9;
const delay = 180;
const blocks = Array.from({length: 100}, (_, i) =>
  ({id: 'p-' + i, type: 'paragraph', html: 'Selected phrase ' + i + '. ' + 'Review text. '.repeat(10)}));
const author = {type: 'ai', name: 'Reviewer'};
const seeds = blocks.slice(20).map(({id}, i) => ({
  id: 'seed-' + i, blockId: id, anchorExact: 'Selected phrase', quote: 'Selected phrase',
  comment: 'Consider the notation.', suggestion: 'Use $x^2$.', author,
  replies: Array.from({length: 4}, (_, j) => ({id: 'r-' + i + '-' + j, text: 'Consider the earlier result. '.repeat(6), author})),
}));
await writeFile(join(dir, 'paper.json'), JSON.stringify({title:'Fixture', authors:'Reviewer', affiliation:'', blocks}));
await writeFile(join(dir, 'seeds.json'), JSON.stringify(seeds));
const server = startServer({PORT:'0', AUTH_MODE:'none', FINELEAF_DB_PATH:':memory:',
  FINELEAF_PAPER_DATA:join(dir, 'paper.json'), FINELEAF_SEED_COMMENTS:join(dir, 'seeds.json')});
const serverTimes = [];
server.prependListener('request', (req, res) => {
  if (req.method === 'GET' || !req.url.startsWith('/api/comments')) return;
  const start = performance.now();
  res.once('finish', () => serverTimes.push(performance.now() - start));
});
await once(server, 'listening');
const browser = await launchChromium();
try {
  const page = await browser.newPage({viewport:{width:1440,height:900}, reducedMotion:'reduce'});
  await page.addInitScript(delay => {
    const transport = window.fetch;
    window.fetch = async (...args) => {
      if (window.sample && String(args[0]).includes('api/')) window.sample.requests.push(String(args[0]));
      const res = await transport(...args);
      if (String(args[0]).includes('api/comments') && args[1]?.method) {
        if (window.sample) window.sample.bytes = (await res.clone().arrayBuffer()).byteLength;
        await new Promise(resolve => setTimeout(resolve, delay));
      }
      return res;
    };
  }, delay);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?lang=en&panes=text,comments');
  await page.locator('.comment-card').first().waitFor();
  const rows = [];
  async function measure(action, button, selector) {
    const result = await page.evaluate(async ({action, button, selector, delay}) => {
      const rail = document.querySelector('#margin-canvas');
      const sample = window.sample = {action, requests: [], cards: 0, blocks: 0};
      const observer = new MutationObserver(records => {
        for (const r of records) {
          if (r.target === rail) sample.cards += [...r.addedNodes].filter(n => n.matches?.('.comment-card')).length;
          if (r.target.matches?.('#paper-body [data-block-id]') && r.removedNodes.length && r.addedNodes.length)
            sample.blocks++;
        }
      });
      observer.observe(rail, {childList:true});
      observer.observe(document.querySelector('#paper-body'), {childList:true, subtree:true});
      const control = document.querySelector(button);
      const initialCount = rail.childElementCount;
      // Start at the same point in a frame on both revisions.
      await new Promise(requestAnimationFrame);
      const start = performance.now();
      control.click();
      sample.handler = performance.now() - start;
      await new Promise((resolve, reject) => {
        function frame() {
          if (document.querySelector(selector) && (action !== 'Post' || rail.childElementCount > initialCount)) return resolve();
          if (performance.now() - start > 5000) return reject(Error(action + ' did not appear'));
          requestAnimationFrame(frame);
        }
        requestAnimationFrame(frame);
      });
      sample.frame = performance.now() - start;
      while (!sample.bytes || rail.querySelector('[aria-busy="true"]') || performance.now() - start < delay + 65) {
        if (performance.now() - start > 5000) throw Error(action + ' did not settle');
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      observer.disconnect();
      window.sample = null;
      return sample;
    }, {action, button, selector, delay});
    result.server = serverTimes.at(-1);
    rows.push(result);
  }
  for (let i = 0; i < samples; i++) {
    const block = '[data-block-id="p-' + i + '"]';
    await page.locator(block).evaluate(el => {
      const range = document.createRange();
      range.setStart(el.firstChild, 0);
      range.setEnd(el.firstChild, 15);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    });
    await page.locator('#selection-btn').click();
    await page.locator('#ed-title').fill('Measured ' + i);
    await page.locator('#ed-suggestion').fill('Improved $x^2$.');
    const card = '.comment-card.is-active';
    await measure('Post', '#editor-submit', card + ' .cc-title');
    await measure('Accept', card + ' [data-accept-source]', card + '.is-accepted');
    await page.locator(card + ' [data-act-reply]').first().click();
    await page.locator(card + ' textarea[name=text]').fill('Agreed.');
    await measure('Reply', card + ' button[type=submit]', card + ' .reply-item');
  }
  for (const action of ['Post','Accept','Reply']) {
    const data = rows.filter(row => row.action === action);
    const median = key => data.map(r => r[key]).sort((a,b) => a-b)[Math.floor(samples/2)];
    assert.ok(data.every(r => r.bytes > 0));
    console.log(action, Object.fromEntries(['frame','handler','cards','blocks','server','bytes'].map(k => [k,+median(k).toFixed(2)])),
      'writes', medianRequests('comments'), 'state reads', medianRequests('state'));
    function medianRequests(path) {
      return data.map(r => r.requests.filter(url => url.includes('/api/' + path)).length)
        .sort((a,b) => a-b)[Math.floor(samples/2)];
    }
  }
  console.log('State JSON bytes', await page.evaluate(async () => {
    const token = JSON.parse(localStorage.getItem('fineleaf_auth')).token;
    const headers = {Authorization: 'Bearer ' + token};
    const full = await (await fetch('./api/state', {headers})).text();
    const state = JSON.parse(full);
    headers['X-Fineleaf-Known-State'] = state.epoch + ':' + state.version;
    const current = await (await fetch('./api/state', {headers})).text();
    return [new Blob([full]).size, new Blob([current]).size];
  }));
} finally {
  await browser.close();
  server.close();
  await once(server, 'close');
  await rm(dir, {recursive:true, force:true});
}
