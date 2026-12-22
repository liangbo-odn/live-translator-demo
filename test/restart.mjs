import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true,
  args: ['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream',
    '--use-file-for-fake-audio-capture=/tmp/mic_zh16k.wav','--autoplay-policy=no-user-gesture-required'] });
const ctx = await browser.newContext({ permissions:['microphone'], baseURL:'http://localhost:8787' });
const page = await ctx.newPage();
const errs=[]; page.on('pageerror',e=>errs.push(e.message));
await page.goto('/');
// start, stop quickly, start again — verifies no leaked workers/audio contexts
await page.click('#startBtn'); await page.waitForTimeout(2500);
await page.click('#stopBtn'); await page.waitForTimeout(1800);
const mid = await page.evaluate(()=>({conn:document.getElementById('connBadge').textContent, startDisabled:document.getElementById('startBtn').disabled, stopDisabled:document.getElementById('stopBtn').disabled}));
await page.click('#startBtn'); await page.waitForTimeout(4000);
const after = await page.evaluate(()=>({conn:document.getElementById('connBadge').textContent, startDisabled:document.getElementById('startBtn').disabled, dst:document.querySelectorAll('#dstLog .line').length}));
console.log('after first stop:', JSON.stringify(mid));
console.log('after restart:', JSON.stringify(after));
console.log('pageerrors:', errs);
await page.click('#stopBtn'); await browser.close();
