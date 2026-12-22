import { chromium } from 'playwright';
import fs from 'node:fs';
const browser = await chromium.launch({
  headless: true,
  args: ['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream',
    '--use-file-for-fake-audio-capture=/tmp/mic_zh16k.wav','--autoplay-policy=no-user-gesture-required'],
});
const ctx = await browser.newContext({ permissions: ['microphone'], baseURL: 'http://localhost:8787' });
const page = await ctx.newPage();
const errs=[]; page.on('pageerror', e => errs.push(e.message));
// capture playback PCM inside the page so we can write a wav and prove it is non-silent
await page.addInitScript(() => {
  window.__pcm = [];
  const Orig = AudioWorkletNode;
  window.AudioWorkletNode = function(ctx, name, opts) {
    const node = new Orig(ctx, name, opts);
    if (name === 'playback-processor') {
      const origPost = node.port.postMessage.bind(node.port);
      node.port.postMessage = (m, t) => { try { window.__pcm.push(Array.from(new Int16Array(m))); } catch {} return origPost(m, t); };
    }
    return node;
  };
  window.AudioWorkletNode.prototype = Orig.prototype;
});
await page.goto('/');
await page.click('#startBtn');
await page.waitForFunction(() => document.querySelector('#dstLog .line .txt')?.textContent.trim().length > 3, { timeout: 40000 }).catch(()=>{});
await page.waitForTimeout(9000);
const r = await page.evaluate(() => ({
  conn: document.getElementById('connBadge').textContent,
  mAsr: document.getElementById('mAsr').textContent, mText: document.getElementById('mText').textContent,
  mAudio: document.getElementById('mAudio').textContent, mDur: document.getElementById('mDur').textContent,
  dst: [...document.querySelectorAll('#dstLog .line .txt')].map(e=>e.textContent.trim()),
  pcmChunks: window.__pcm.length,
}));
console.log(JSON.stringify(r,null,1));
const pcm = await page.evaluate(() => window.__pcm.flat());
if (pcm.length) {
  const buf = Buffer.alloc(pcm.length*2); pcm.forEach((v,i)=>buf.writeInt16LE(v,i*2));
  const h = Buffer.alloc(44);
  h.write('RIFF',0); h.writeUInt32LE(36+buf.length,4); h.write('WAVE',8); h.write('fmt ',12);
  h.writeUInt32LE(16,16); h.writeUInt16LE(1,20); h.writeUInt16LE(1,22); h.writeUInt32LE(24000,24);
  h.writeUInt32LE(48000,28); h.writeUInt16LE(2,32); h.writeUInt16LE(16,34); h.write('data',36); h.writeUInt32LE(buf.length,40);
  fs.writeFileSync('/tmp/e2e_out.wav', Buffer.concat([h,buf]));
  let peak=0; for (const v of pcm) peak=Math.max(peak, Math.abs(v));
  console.log('playback wav:', (buf.length/48000).toFixed(2)+'s', 'peak amplitude', peak, 'samples', pcm.length);
}
await page.click('#stopBtn'); await page.waitForTimeout(1500);
console.log('pageerrors:', errs.slice(0,5));
await browser.close();
