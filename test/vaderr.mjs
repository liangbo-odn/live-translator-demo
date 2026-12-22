import fs from 'node:fs';
const pcm = fs.readFileSync('/tmp/zh_long.pcm');
const mode = process.env.MODE || 'continuous';
const ws = new WebSocket('ws://localhost:8787/ws?model=qwen3.8-livetranslate-flash-realtime');
let started = false; const errs = []; let t0 = Date.now();
ws.addEventListener('open', () => ws.send(JSON.stringify({type:'session.update',session:{
  output_modalities:['text'], translation:{language:'en'},
  audio:{input:{format:{type:'pcm',sample_rate:16000},turn_detection:{type:'server_vad',silence_duration_ms:600}}}}})));
ws.addEventListener('message', (e) => {
  const s = typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString();
  let j; try { j = JSON.parse(s) } catch { return }
  if (j.type === 'session.updated' && !started) { started = true;
    let off = 0; const iv = setInterval(()=>{ if(off>=pcm.length){clearInterval(iv);
      if (mode === 'delayed') setTimeout(()=>{ ws.send(JSON.stringify({type:'input_audio_buffer.commit'})); setTimeout(()=>ws.send(JSON.stringify({type:'session.finish'})),300); }, 400);
      else { ws.send(JSON.stringify({type:'input_audio_buffer.commit'})); setTimeout(()=>ws.send(JSON.stringify({type:'session.finish'})),300); }
      return; }
      const b = pcm.subarray(off, off+3200); off+=b.length;
      ws.send(JSON.stringify({type:'input_audio_buffer.append', audio:b.toString('base64')})); }, 100); }
  if (j.type === 'error') { errs.push({ at: Date.now()-t0, err: j.error }); }
  if (j.type === 'session.finished') {
    console.log(mode, 'errors:', JSON.stringify(errs), 'total dur', ((Date.now()-t0)/1000).toFixed(1)+'s');
    process.exit(0); }
});
setTimeout(()=>{ console.log(mode, 'TIMEOUT errors:', JSON.stringify(errs)); process.exit(2); }, 120000);
