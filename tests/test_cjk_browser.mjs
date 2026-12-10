import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { launchChromium } from '../demo/browser.mjs';
import { startServer } from '../src/adapters/node.mjs';

test('select, review and re-anchor a Chinese passage across two paragraphs', async t => {
  const key = randomUUID();
  const server = startServer({PORT: '0', AUTH_MODE: 'none', SYNC_API_KEY: key, FINELEAF_DB_PATH: ':memory:'});
  t.after(() => server.close());
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const paper = {title: '排版实验', authors: '', affiliation: '', language: 'zh-CN', defaultLang: 'zh-CN', blocks: [
    {id: 'p1', type: 'paragraph', html: '研究对象是𠮷字。我们测量字宽。'},
    {id: 'p2', type: 'paragraph', html: '并比较不同字体。结果如下。'},
    {id: 't1', anchor: 't1', type: 'table', number: '1', caption: '测量值', html: '<table></table>'},
  ]};
  async function publish() {
    const response = await fetch(origin + '/api/sync/paper', {method: 'POST',
      headers: {'X-Sync-Key': key, 'Content-Type': 'application/json'}, body: JSON.stringify({paper_data: paper})});
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }
  await publish();
  const browser = await launchChromium();
  t.after(() => browser.close());
  const page = await browser.newPage({viewport: {width: 1440, height: 900}});
  await page.goto(origin + '/?panes=text,comments');
  await page.getByText('表 1', {exact: true}).waitFor();
  assert.equal(await page.locator('#paper-sheet').getAttribute('lang'), 'zh-CN');
  const exact = '𠮷字。我们测量字宽。\n并比较不同字体。';
  await page.getByText('测量字宽', {exact: false}).waitFor();
  await page.evaluate(() => {
    const first = document.querySelector('[data-block-id="p1"]').firstChild;
    const last = document.querySelector('[data-block-id="p2"]').firstChild;
    const range = document.createRange();
    range.setStart(first, first.data.indexOf('𠮷'));
    range.setEnd(last, last.data.indexOf('结果'));
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  await page.locator('#selection-btn').click();
  await page.locator('#ed-title').fill('核对字宽');
  await page.locator('#ed-suggestion').fill(String.raw`\chapter{字宽测量}`);
  await page.locator('#editor-submit').click();
  const card = page.locator('.comment-card:not([aria-busy="true"])').filter({hasText: '核对字宽'});
  await card.waitFor();
  const id = await card.getAttribute('data-comment-id');
  paper.blocks[0].id = 'revised-first';
  paper.blocks[0].html = '补充说明。' + paper.blocks[0].html;
  paper.blocks[1].id = 'revised-last';
  assert.deepEqual((await publish()).orphaned, []);
  const response = await fetch(origin + '/api/comments/' + id, {headers: {'X-Sync-Key': key}});
  const {comment} = await response.json();
  assert.equal(comment.anchorExact, exact);
  assert.equal(comment.blockId, 'revised-first');
  assert.equal(comment.endBlockId, 'revised-last');
  await page.reload();
  await card.locator('.cc-title').click();
  await card.locator('[data-accept-source="root"]').click();
  await page.locator('#paper-body .latex-preview-h2').filter({hasText: '字宽测量'}).waitFor();
});
