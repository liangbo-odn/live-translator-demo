# 实时语音翻译（live-translator）

浏览器端实时同传原型，**同一套 UI 下两个可切换引擎**：

| 引擎 | 链路 | 成本 | 首字延迟 |
|---|---|---|---|
| `qwen` | 麦克风 → 网关 → `qwen3.8-livetranslate-flash-realtime` | 高（按 token，含历史重复计费） | ~0.7 s |
| `local` | 麦克风 → 本地 VAD → 本地 Whisper → `qwen-mt-lite` | 极低（仅 MT 文本 token） | ~2.7 s（开滚动草稿） |

## 实测对比（同一段 62.2 s 中文语音，同一台机器，同一天）

| | local（Whisper + mt-lite） | qwen（livetranslate 3.8） |
|---|---|---|
| 首个转写 | 2.61 s | **669 ms** |
| 首个译文 | 2.95 s | **686 ms** |
| 分段数 | 9 | 20 |
| 音频输入 token | 0（本地免费） | **5,516** |
| 文本 token | 399 in / 197 out | 6,456 in / 3,284 out |
| 音频放大倍率 | 1.00× | **12.12×** |
| 成本 / 62 s | **¥0.000555** | ¥1.1946 |
| 折算 / 小时 | **≈ ¥0.03** | ≈ ¥69 |

**2154 倍成本差**。qwen 的音频 token 放大来自会话上下文累积——每产出一段译文都会把此前全部历史音频重新计费一次；本地引擎每段独立调用 `qwen-mt-lite`，不存在这个放大。

这是两条路线的本质权衡：qwen 用流式上下文换低延迟，local 用「等一句话说完」换成本。

本地引擎默认开**滚动草稿**（页面上的「滚动草稿」勾选框，默认开）缓解这个权衡，见下节。

## 本地引擎的滚动草稿（覆盖式修订）

纯断句式流水线必须等一句话说完 + 静音判定才能出第一个字（实测 10 s 级含冷启动，
62 s 样本首字 10.4 s）。开启滚动草稿后：

- VAD 在**语音进行中**每 `draftMs`（默认 1200 ms）发一个 `partial` 快照（不切段）；
- 本地引擎拿“当前句到目前为止”的音频跑一遗 Whisper + `qwen-mt-lite`，以
  `response.text.replace` 事件**原地覆盖**同一行的译文（前端不会追加）；
- 静音达到 `silence_duration_ms` 时发真正的 `segment`，整句重跑并定稿
  （`response.text.done` / `response.done`）。

| 62 s 样本，1× 实时喂入 | 首条译文 | 首条定稿 | 草稿次数 | MT token | MT 成本 |
|---|---|---|---|---|---|
| 关草稿 | 10.39 s | 10.39 s | 0 | 348 in / 208 out | ¥0.00054 |
| **开草稿（1200 ms / 门槛 800 ms）** | **2.83 s** | 9.39 s | 46 | 1749 in / 680 out | ¥0.00214 |
| 开草稿（1800 ms / 门槛 1000 ms） | 3.56 s | 9.52 s | 31 | 1193 in / 490 out | ¥0.00150 |

首字延迟从 **10.4 s 降到 2.8 s**（约 3.7×），代价是 MT token 约 5×
（仍是 ¥0.002 / 分钟的星号级别，相比 qwen 的 ¥1.19 / 分钟可忽略）。

关键参数：`draftMs`（快照间隔）、`draftMinMs`（开始起草的语音长度门槛），均可在
WS 查询参数中覆盖，比如 `?engine=local&draftMs=1800&draftMinMs=1000`。

注意：草稿是**重跑式**的（每次用完整前缀重新解码），不是流式增量，
所以你会看到译文被改写多次（从 "Hello everyone!" 逐步变成整句）。这是预期行为。
空转录不会耗 MT token，且 `src` 未变时会跳过 MT 调用。

```
麦克风 → AudioWorklet(降采样16k, 40ms) → WS input_audio_buffer.append (JSON+base64)
                                              ↓
                     response.text.delta          → 字幕（按 response 分段）
                     response.audio.delta         → 24kHz PCM → AudioWorklet 顺序播放
                                              ↓
                                      session.update 中配置 server_vad
```

## 架构

两个引擎共用一套浏览器事件协议，中继把本地引擎的输出适配成与 livetranslate 相同的事件名，所以 **app.js 里没有任何引擎分支**（只有成本计量按引擎分开算）。

```
浏览器 (public/app.js)
   │  ws://host/ws?engine=qwen|local&target=&silence=&speak=&src=
   ▼
server.mjs ── engine=qwen ──► 透传 wss://gateway/v1/realtime  (Authorization 在服务端注入)
           └─ engine=local ─► lib/local-engine.mjs
                                  ├─ lib/vad.mjs         能量 VAD，自适应噪声地板（最小值统计）
                                  ├─ lib/whisper_worker.py  常驻进程，mlx-whisper large-v3-turbo
                                  └─ qwen-mt-lite        每段一次无状态调用
                                         ↓
                              适配成 session.created / transcription.delta /
                              response.created / response.text.delta / response.done
```

本地引擎的 TTS 用 macOS `say` + `ffmpeg`，异步合成，**不阻塞字幕**（整句合成约 1.4 s，必须异步）。

## 运行

```bash
export JINGYUAN_API_KEY=...       # 必需，只在本机服务端使用
npm install
npm start                         # http://localhost:8787
```

打开页面 → 选目标语言 → 点「开始」→ 允许麦克风。页面会显示首个转写/译文/语音的延迟和收发字节数。

可选环境变量：`PORT`（默认 8787）、`JINGYUAN_GATEWAY`（默认 `https://gateway.jingyuan.ai`）、`MAX_SESSION_MS`（默认 15 分钟）。

### 本地引擎的前置条件

`engine=local` 需要本机具备：

1. **一个装了 `mlx-whisper` 的 Python**（Apple Silicon）。默认路径 `~/.venvs/asr/bin/python3`，可用 `WHISPER_PYTHON` 覆盖（支持 `~` 展开）：
   ```bash
   python3 -m venv ~/.venvs/asr && ~/.venvs/asr/bin/pip install mlx-whisper
   # 仅当想用别的位置时才需要设置
   export WHISPER_PYTHON=~/.venvs/asr/bin/python3
   ```
2. **`ffmpeg` 与 macOS `say`**（本地 TTS 用；不装则只能出字幕）。
3. 首次运行会下载 `whisper-large-v3-turbo`（约 1.6 GB），之后走本地缓存。

相关环境变量：`WHISPER_PYTHON`、`WHISPER_MODEL`（默认 `mlx-community/whisper-large-v3-turbo`）、`MT_MODEL`（默认 `qwen-mt-lite`）、`TTS_VOICE`（默认 `Samantha`）。

缺失 Python 或 worker 时，`engine=local` 的握手会返回 503，页面会显示连接错误，`engine=qwen` 不受影响。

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
