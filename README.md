# 实时语音翻译（live-translator）

浏览器端实时同传原型：麦克风 → 16 kHz PCM → WebSocket → `qwen3.8-livetranslate-flash-realtime` → 字幕 + 译文语音。

```
麦克风 → AudioWorklet(降采样16k, 40ms) → WS input_audio_buffer.append (JSON+base64)
                                              ↓
                     response.text.delta          → 字幕（按 response 分段）
                     response.audio.delta         → 24kHz PCM → AudioWorklet 顺序播放
                                              ↓
                                      session.update 中配置 server_vad
```

## 运行

```bash
export JINGYUAN_API_KEY=...       # 必需，只在本机服务端使用
npm install
npm start                         # http://localhost:8787
```

打开页面 → 选目标语言 → 点「开始」→ 允许麦克风。页面会显示首个转写/译文/语音的延迟和收发字节数。

可选环境变量：`PORT`（默认 8787）、`JINGYUAN_GATEWAY`（默认 `https://gateway.jingyuan.ai`）、`MAX_SESSION_MS`（默认 15 分钟）。

## 为什么需要本地中继

浏览器 WebSocket API **不能设置自定义请求头**，而网关需要 `Authorization: Bearer <key>`。因此 `server.mjs` 做一个本地中继：

- 浏览器连 `ws://localhost:8787/ws?model=...`，中继侧注入 `Authorization` 再连网关；
- 长期 key 不会下发到前端——这是上生产前必须保留的结构（生产环境应进一步换成 ephemeral token）；
- 中继顺带做会话统计（帧数、字节数、token usage），关闭时打印一行 JSON。

中继对帧是**透明转发**，不做 JSON 解析重组，避免引入额外延迟。

## 协议要点（已实测）

| 项 | 3.8（推荐） | 3.5（兼容） |
|---|---|---|
| 模态 | `session.output_modalities` | `session.modalities` |
| 音色 | `session.audio.output.voice` | `session.voice` |
| 输入格式 | `session.audio.input.format` | `input_audio_format` + `sample_rate` |
| VAD | `session.audio.input.turn_detection` | `turn_detection` |
| 译文增量 | `response.text.delta`（纯增量） | `response.text.text`，内容在 **`stash`** |
| 音频模式译文 | `response.audio_transcript.delta` | `response.audio_transcript.text`（`stash` 为累积草稿，会重开） |
| 结束 | `session.finish` → 等服务端 `session.finished` | 同 |

几个容易踩的点：

1. **`translation` 必须和 `output_modalities` 一起发**。单独发 `output_modalities` 会收到 `invalid_value: Invalid translation parameter.`；单独发 `translation` 则可以。
2. **不支持 `output_modalities: ["audio"]`**，只能是 `["text"]` 或 `["text","audio"]`。想要纯字幕就只开 `["text"]`。
3. **音频帧必须走 JSON + base64**（`input_audio_buffer.append`）。直接发二进制帧不通。
4. **`silence_duration_ms` 是最大的延迟旋钮**：默认 2500 ms 会平白多 2 秒，调到 500–800 ms 明显更快。
5. **停止顺序**：先停麦克风，再 `input_audio_buffer.commit` → `session.finish`。否则服务端会报 `audio is not allowed after SegmentEnd`。
6. 3.8 发给 3.5 的字段会被**静默忽略**并回退默认值，不会报错，所以必须按模型构造 payload。

## 实测延迟（本机 + 网关，中文 → 英语）

| 指标 | 实测 |
|---|---|
| WS 握手 → `session.updated` | 0.44–0.52 s |
| 语音起播 → 首个转写 | 0.79–1.35 s |
| 转写 → 首个译文 | 18–23 ms |
| 语音起播 → 首个音频包 | 1.06–1.58 s |
| 播放输出 | 24 kHz PCM，峰值幅度正常，内容可播放 |

端到端从说话到出字幕约 **1.5–2 s**（主要受 `silence_duration_ms` 影响）。

## 目录

```
server.mjs                    本地中继 + 静态文件服务
public/
  index.html                  界面
  app.js                      会话、事件处理、字幕分段
  style.css
  worklets/
    capture-worklet.js        麦克风 → 16 kHz PCM16，40 ms 一帧
    playback-worklet.js       24 kHz PCM16 顺序播放
test/
  e2e.mjs                     Playwright 端到端（虚拟麦克风）
  e2e-audio.mjs               校验播放输出 PCM 非静音
  seq.mjs                     记录 delta 序列，确认增量语义
  restart.mjs                 停止/重启流程
```

## 测试

```bash
# 需要本地已启动 server.mjs，以及一段 16k wav 作为虚拟麦克风输入
node test/e2e.mjs
```

## 尚未做完（上生产前）

- **鉴权**：中继用长期 key。生产需要网关签发 ephemeral token，浏览器只拿短期 token。
- **并发限流**：上游 RPM 只有 10，需要按用户限制并发数和单会话时长（中继已有 `MAX_SESSION_MS` 兜底）。
- **计费**：中继只打印 usage，未落账；需按 `input_tokens_details.audio_tokens` 等字段结算。
- **修订显示**：3.8 增量是纯追加，不需要替换；若未来模型开始回头修订，显示层要改成“同句替换”。
- **回声**：开了 `echoCancellation`，但外放译文时仍可能被麦克风收进去，需配合耳机或更严格的 VAD 阈值。
