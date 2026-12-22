// Record the delta sequence per response: proves whether text arrives as
// append-only increments or as revisions of a growing sentence.
import fs from 'node:fs';
const pcm = fs.readFileSync('/tmp/zh16k.pcm');
const ws = new WebSocket('ws://localhost:8787/ws?model=qwen3.8-livetranslate-flash-realtime');
let started = false; const responses = new Map(); const order = [];
ws.addEventListener('open', () => ws.send(JSON.stringify({ type:'session.update', session:{
  output_modalities:['text'], translation:{language:'en'},
  audio:{ input:{format:{type:'pcm',sample_rate:16000},turn_detection:{type:'server_vad',silence_duration_ms:600}}}}})));
ws.addEventListener('message', (e) => {
  const s = typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString();
  let j; try { j = JSON.parse(s) } catch { return }
  if (j.type === 'session.updated' && !started) { started = true;
    let off = 0; const iv = setInterval(()=>{ if(off>=pcm.length){clearInterval(iv);
      ws.send(JSON.stringify({type:'input_audio_buffer.commit'}));
      setTimeout(()=>ws.send(JSON.stringify({type:'session.finish'})),300); return; }
      const b = pcm.subarray(off, off+3200); off+=b.length;
      ws.send(JSON.stringify({type:'input_audio_buffer.append', audio:b.toString('base64')})); }, 100); }
  if (j.type === 'response.created') { const id = j.response.id; responses.set(id, []); order.push(id); }
  if (j.type === 'response.text.delta') { const a = responses.get(j.response_id); if (a) a.push(j.delta); }
  if (j.type === 'session.finished') {
    order.forEach((id,i)=>{ const a = responses.get(id)||[];
      console.log(`--- response ${i+1} (${a.length} deltas) ---`);
      console.log('joined:', JSON.stringify(a.join('')));
      console.log('deltas:', JSON.stringify(a)); });
    process.exit(0); }
});
setTimeout(()=>process.exit(2), 60000);
