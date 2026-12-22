import { chromium } from 'playwright';
const engine = process.argv[2] || 'local';
const browser = await chromium.launch({
  headless: true,
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--use-file-for-fake-audio-capture=/tmp/mic_zh16k.wav',
    '--autoplay-policy=no-user-gesture-required',
    '--allow-file-access-from-files',
    '--no-proxy-server',
  ],
});
const ctx = await browser.newContext({ permissions: ['microphone'], baseURL: 'http://127.0.0.1:8787' });
const page = await ctx.newPage();
const logs = []; page.on('console', m => logs.push(`${m.type()}: ${m.text()}`));
page.on('pageerror', e => logs.push('PAGEERROR: ' + e.message));
await page.goto('/');
await page.selectOption('#engine', engine);
await page.uncheck('#speak');
const draft = await page.isChecked('#draft').catch(() => null);
console.log('engine', engine, 'draft default checked:', draft);
await page.click('#startBtn');
// capture the sequence of draft replacements to prove in-place replacement
const timeline = [];
await page.exposeFunction('__note', (k, v) => timeline.push([k, v]));
await page.evaluate(() => {
  const el = document.getElementById('dstLog');
  new MutationObserver(() => {
    const lines = [...el.querySelectorAll('.line .txt')].map(e => e.textContent);
    window.__note('dst', lines.join(' | ').slice(0, 120));
  }).observe(el, { childList: true, subtree: true, characterData: true });
});
await page.waitForFunction(() => document.querySelector('#dstLog .line-dst .txt')?.textContent.trim().length > 3, { timeout: 40000 }).catch(() => null);
await page.waitForTimeout(8000);
const snap = await page.evaluate(() => ({
  conn: document.getElementById('connBadge').textContent,
  mAsr: document.getElementById('mAsr').textContent,
  mText: document.getElementById('mText').textContent,
  cText: document.getElementById('cText').textContent,
  cCost: document.getElementById('cCost').textContent,
  cSeg: document.getElementById('cSeg').textContent,
  src: [...document.querySelectorAll('#srcLog .line')].map(e => e.textContent),
  dst: [...document.querySelectorAll('#dstLog .line .txt')].map(e => e.textContent),
  draftRows: document.querySelectorAll('#dstLog .line.draft').length,
  rows: document.querySelectorAll('#dstLog .line').length,
}));
console.log(JSON.stringify(snap, null, 1));
// show that the same row was replaced (multiple distinct texts for the first row)
const dstVals = timeline.filter(([k]) => k === 'dst').map(([, v]) => v);
console.log('dst mutations:', dstVals.length);
console.log(dstVals.slice(0, 6).join('\n'));
await page.click('#stopBtn');
await page.waitForTimeout(2500);
const after = await page.evaluate(() => ({ conn: document.getElementById('connBadge').textContent }));
console.log('after stop:', JSON.stringify(after));
console.log('--- console ---'); console.log(logs.filter(l => !l.includes('relay health')).slice(0, 20).join('\n'));
await browser.close();
