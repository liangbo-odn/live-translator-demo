import fs from 'node:fs';
const pcm = fs.readFileSync('/tmp/zh_long.pcm');
const variant = process.env.VARIANT || 'commit+finish';
const ws = new WebSocket('ws://localhost:8787/ws?model=qwen3.8-livetranslate-flash-realtime');
let started = false; const errs = []; let t0 = Date.now(); let iv = null;
ws.addEventListener('open', () => ws.send(JSON.stringify({type:'session.update',session:{
  output_modalities:['text'], translation:{language:'en'},
  audio:{input:{format:{type:'pcm',sample_rate:16000},turn_detection:{type:'server_vad',silence_duration_ms:600}}}}})));
ws.addEventListener('message', (e) => {
  const s = typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString();
  let j; try { j = JSON.parse(s) } catch { return }
  if (j.type === 'session.updated' && !started) { started = true;
    let off = 0;
    iv = setInterval(()=>{ if(off>=pcm.length){clearInterval(iv); return;}
      const b = pcm.subarray(off, off+3200); off+=b.length;
      ws.send(JSON.stringify({type:'input_audio_buffer.append', audio:b.toString('base64')})); }, 100);
    // stop mid-stream after 4s
    setTimeout(()=>{ clearInterval(iv);
      if (variant === 'commit+finish') {
        ws.send(JSON.stringify({type:'input_audio_buffer.commit'}));
        setTimeout(()=>ws.send(JSON.stringify({type:'session.finish'})), 200);
      } else if (variant === 'finish-only') {
        ws.send(JSON.stringify({type:'session.finish'}));
      } else if (variant === 'cancel+finish') {
        try { ws.send(JSON.stringify({type:'input_audio_buffer.cancel'})); } catch {}
        ws.send(JSON.stringify({type:'session.finish'}));
      }
    }, 4000);
  }
  if (j.type === 'error') errs.push({ at: Date.now()-t0, err: j.error });
  if (j.type === 'session.finished') {
    console.log(variant, 'errors:', JSON.stringify(errs));
    setTimeout(()=>process.exit(0), 300); }
});
setTimeout(()=>{ console.log(variant, 'TIMEOUT errors:', JSON.stringify(errs)); process.exit(2); }, 40000);
