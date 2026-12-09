// Run with the same Playwright/Chromium setup as npm run test:browser.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { launchChromium } from '../demo/browser.mjs';
import { startServer } from '../src/adapters/node.mjs';

test('the open HTML view loads replacement image bytes on the next poll', async t => {
  const key = randomUUID();
  const server = startServer({PORT: '0', AUTH_MODE: 'none', SYNC_API_KEY: key, FINELEAF_DB_PATH: ':memory:'});
  t.after(() => server.close());
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const paper = {title: 'Fixture', authors: '', affiliation: '', blocks: [{
    type: 'figure', id: 'fig-1', anchor: 'sample', number: '1', caption: 'A plot', src: 'figures/sample.svg',
  }]};
  async function publish(width) {
    const data = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="10"/>`);
    const hash = createHash('sha256').update(data).digest('hex');
    for (const [path, body] of [['figures', {hash, data: data.toString('base64')}],
      ['paper', {paper_data: paper, figureHashes: {'sample.svg': hash}}]]) {
      const res = await fetch(origin + '/api/sync/' + path, {method: 'POST', headers: {'X-Sync-Key': key},
        body: JSON.stringify(body)});
      assert.equal(res.status, 200, await res.text());
    }
    return hash;
  }
  const first = await publish(11);
  const browser = await launchChromium();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(origin + '/?panes=text');
  const loaded = (width, hash) => page.waitForFunction(([width, hash]) => {
    const image = document.querySelector('.paper-figure img');
    return image?.naturalWidth === width && image.currentSrc.endsWith('?v=' + hash);
  }, [width, hash], {timeout: 15000});
  await loaded(11, first);
  const second = await publish(27);
  await loaded(27, second);
  assert.equal(await page.evaluate(() => performance.getEntriesByType('navigation').length), 1);
});
