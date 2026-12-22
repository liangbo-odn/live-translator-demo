import { chromium } from 'playwright';
const browser = await chromium.launch({
  headless: true,
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--use-file-for-fake-audio-capture=/tmp/mic_zh16k.wav',
    '--autoplay-policy=no-user-gesture-required',
    '--allow-file-access-from-files',
  ],
});
const ctx = await browser.newContext({ permissions: ['microphone'], baseURL: 'http://localhost:8787' });
const page = await ctx.newPage();
const logs = []; page.on('console', m => logs.push(`${m.type()}: ${m.text()}`));
page.on('pageerror', e => logs.push('PAGEERROR: ' + e.message));
await page.goto('/');
await page.waitForSelector('#startBtn');
console.log('loaded:', await page.title());

await page.click('#startBtn');
// wait for first translated line
await page.waitForFunction(() => {
  const el = document.querySelector('#dstLog .line-dst .txt');
  return el && el.textContent.trim().length > 3;
}, { timeout: 40000 }).catch(() => null);

await page.waitForTimeout(6000);
const snap = await page.evaluate(() => ({
  conn: document.getElementById('connBadge').textContent,
  mAsr: document.getElementById('mAsr').textContent,
  mText: document.getElementById('mText').textContent,
  mAudio: document.getElementById('mAudio').textContent,
  mDur: document.getElementById('mDur').textContent,
  mUp: document.getElementById('mUp').textContent,
  mDown: document.getElementById('mDown').textContent,
  src: [...document.querySelectorAll('#srcLog .line')].map(e => e.textContent),
  dst: [...document.querySelectorAll('#dstLog .line .txt')].map(e => e.textContent),
  pending: document.querySelectorAll('#dstLog .line.pending').length,
  captureAt: window.__diag?.captureAt,
  firstFrameAt: window.__diag?.firstFrameAt,
}));
console.log(JSON.stringify(snap, null, 1));
await page.screenshot({ path: '/tmp/shot.png', fullPage: true });

await page.click('#stopBtn');
await page.waitForTimeout(2500);
const after = await page.evaluate(() => ({ conn: document.getElementById('connBadge').textContent, startDisabled: document.getElementById('startBtn').disabled }));
console.log('after stop:', JSON.stringify(after));
console.log('--- console ---'); console.log(logs.filter(l=>!l.includes('relay health')).slice(0,25).join('\n'));
await browser.close();
