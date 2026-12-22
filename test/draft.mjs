import WebSocket from 'ws';
import fs from 'node:fs';
const pcm = fs.readFileSync('/tmp/zh62.pcm');
const draft = process.argv[2] !== '0';
const silence = process.argv[3] || '600';
const ws = new WebSocket(`ws://localhost:8787/ws?engine=local&target=en&silence=${silence}&draft=${draft ? '1' : '0'}&speak=0`);
const t0 = Date.now();
const events = [];
let drafts = 0, replaces = 0, finals = 0;
let firstDraftAt = null, firstFinalAt = null;
ws.on('open', async () => {
  const FRAME = 640 * 2 * 2; // 80 ms of audio per frame
  for (let i = 0; i < pcm.length; i += FRAME) {
    ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: pcm.subarray(i, i + FRAME).toString('base64') }));
    await new Promise((r) => setTimeout(r, 80));
  }
  await new Promise((r) => setTimeout(r, 1500));
  ws.send(JSON.stringify({ type: 'session.finish' }));
});
ws.on('message', (d) => {
  const m = JSON.parse(d.toString());
  const dt = Date.now() - t0;
  events.push({ dt, type: m.type });
  if (m.type === 'conversation.item.input_audio_transcription.draft') {
    drafts++; if (firstDraftAt == null) firstDraftAt = dt;
  }
  if (m.type === 'response.text.replace') { replaces++; if (firstDraftAt == null) firstDraftAt = dt; }
  if (m.type === 'response.text.done') { finals++; if (firstFinalAt == null) firstFinalAt = dt; console.log(`  FINAL@${dt}ms: ${m.text}`); }
  if (m.type === 'conversation.item.input_audio_transcription.completed') console.log(`  SRC@${dt}ms: ${m.transcript}`);
  if (m.type === 'session.finished') { console.log('SUMMARY', JSON.stringify(m.summary)); ws.close(); }
});
ws.on('close', () => {
  console.log(`draft=${draft} drafts=${drafts} replaces=${replaces} finals=${finals} firstTextAt=${firstDraftAt}ms firstFinalAt=${firstFinalAt}ms`);
  console.log('event types:', [...new Set(events.map(e => e.type))].join(', '));
  process.exit(0);
});
ws.on('error', (e) => { console.error('WSERR', e.message); process.exit(1); });
