# 语音升级 · 交接单（2026-11-27，GLM → 下一个执行者）

执行稿：`~/Downloads/GLM_Siren_Voice_Upgrade_Execution_v1_20261127.txt`（必须全文读完）。
读码完成表：同目录 `00_READING_TABLE.md`。S＝Siren，E＝estómago，O＝oído。

## 0. 一句话现状

Siren 服务端已改到协议 v3 并在 Siren 内验证通过（类型检查干净，全套 371 通过 / 2 跳过 / 0 失败，连续多轮）。
**estómago 前端仍是 v2 客户端，oído 未动。** v3 服务端会以关闭码 4008 拒绝 v2 客户端，所以现在这个状态下通话入口是不通的；
在三仓配套完成前，**Siren 不能单独切生产**。

## 1. 基线（开工先重新核实，别信这里的数字）

| 仓库 | 分支 | 本单写时的 HEAD | 工作区 |
|---|---|---|---|
| Siren | `unified-main-20261102` | 见 §9 的提交号（本单随该提交一起写入） | 提交后应干净 |
| estómago | `unified-main-20261102` | 汇报时为 `e9dd0868`，有其他代理在并行改，一天内推进过多次 | 他们的，不是我们的 |
| oído | `unified-main-20261102` | `ac78f4e` | 干净 |

规则：改 estómago 只 `git add` 自己明确修改的文件，禁止 `git add -A` / `git add .`；不 reset、不 checkout、不 push。

## 2. 宿主用户已裁定的事（不要再问、不要改）

- **用户挂断＝硬终结**（已定案）：浏览器立即停采集/上行/播放；Siren 终结该电话及在途任务；estómago 只消费一次结束事实；char可在聊天里回应。只有**模型主动结束**保留“播完后短暂等待”。
- **交棒**：先接通执行稿 §7.4 退化规则并在界面显示退化状态——
  明确等待（本人说“先别接话”）继续等；明显没说完的半句到点只重新评估；较强完整证据约 3 秒；未知草稿约 8 秒。
  LiveKit `v0.4.1-intl` 权重（396 MB）因许可证要求与 LiveKit Agents 一起使用，**排除**嵌入 Siren。
  可隔离评估 **Smart Turn v3**（https://huggingface.co/pipecat-ai/smart-turn-v3）作音频端点信号；能否区分“等一下，我想想”与“他让我等一下”、半句停 2/4/6 秒是否续在同一轮，要用中文样本验证。
- **环境声音**：O 先做信号级检测（哪段时间有覆盖、声音持续多久、哪里有短促事件、是否受自身播放污染）。
  向模型报告“疑似猫叫 / 交通声 / 远处人声”必须拿对应录音验证；P6 的类别识别**保持待验**。最有区分度的验收：短猫叫落在两次汇总之间，下一次汇总能否保留它及其实际发生时间。
- 下一次对用户的汇报点、口径：如实区分 代码/协议通过、隔离集成通过、本地真实推理通过、实际设备通过、外部条件阻塞。

## 3. Siren 已完成的部分（均已提交在 §9 的提交里）

### 3.1 模块与职责（`packages/voice-core/src/`）

| 模块 | 职责 |
|---|---|
| `capture-guard.ts` + `positioned-audio.ts` | 采集保护：按单调采样位置保留最近一段上行音频，起声提示晚到也能取回音头；缺口如实记录 |
| `asr-prebuffer.ts` | ASR 建连期缓冲；缓冲满显式溢出，不再静默丢开头 |
| `transcript-draft.ts` | 一个用户回合的草稿：按识别流 + 分句身份组装，替换而非追加；旧流迟到 final 只改自己那段 |
| `handoff-controller.ts` | 唯一交棒控制器 + 耐心退化规则（`RulesEndpointJudge`，`degraded=true`）；语义判定组件是可替换端口 |
| `input-turn.ts` | 一个用户回合的生命周期：多条识别流滚动、等终稿期间重新开口则撤销交棒、只提交一次 |
| `output-plan.ts` | 输出计划：回复→片段（sequence、attempt）及各自状态；五个事实分开记录 |
| `output-engine.ts` | 读模型流（永不因播放停下）→ 分段 → 按水位合成 → 下发 PCM → 播放投影；明确舍弃；filler 门禁 |
| `tts-scheduler.ts` | 统一 TTS 调度器（本地 provider 一个推理槽；通话片段优先；活动通话内不启动声音设计；排队/推理期限分开计量）。**目前只接了通话片段**，见 §4.0 第 1 条 |
| `call-events.ts` | 通话事件（接通/拒接/未接/取消/结束/环境观察）先落库再至少一次投递到宿主 |
| `proactive-gate.ts` | 通话内主动发言门禁（合格空闲约 20 秒一次机会；开场占用初始机会；用户活动后才重新开放） |
| `environment-observer.ts` | 环境观察的来源窗口与生命周期（**尚未接到 O，也没有任何测试**） |
| `call-session.ts` / `call-center.ts` / `call-recorder.ts` | 协议入口与协调 / 建呼鉴权注册 / 话轮与音频留档 |

存储：迁移 007（`call_events`、`call_segment_playback`、`voice_assets` 来源字段）。
契约：`packages/contracts/src/websocket.ts`（v3）、`call-events.ts`（S→E 事件合同）、`voice.ts`（provider `local`、分句、完成状态）。
provider：`packages/providers/local-tts/`（含服务补丁 `server/0001-piece-end-event.patch`）、`packages/providers/tencent-asr/`；火山 ASR/TTS 适配器已按官方协议升级。
`SIREN_VERSION` 已升到 `1.2.0`。

### 3.2 协议 v3 速查（写 estómago 客户端直接照这个；权威是 `websocket.ts`）

上行文本帧（客户端 → Siren）：
- `ready`：`{t:'ready', protocol:3, capabilities:{continuous_capture:true, playback_cursor:true}}`
- `capture`：`{t:'capture', event:'started'|'ended'|'lost'|'gap', capture_id, pos?, from_pos?, to_pos?, detail?}`
- `media_ready`：`{t:'media_ready', capture_id, output:'ready'|'blocked', detail?}`（**接通事实在这时才发**）
- `input_start`：`{t:'input_start', input_id, onset_pos}`（onset_pos＝第一帧有声的位置）
- `voice`：`{t:'voice', input_id, voiced, pos}`（voiced=true 时 pos＝这段有声的起点；false 时 pos＝无声起点）
- `mute`：`{t:'mute', muted, pos}`；解除静音时带当前 pos，Siren 记缺口、不补发静音期间音频
- `playback`：`{t:'playback', state:'playing'|'paused'|'idle', reason?, pos}`
- `playback_progress`：`{t, response_id, segment_id, attempt_id, played_samples, unplayed_ms}`（unplayed_ms＝本地已缓冲未播的毫秒数，Siren 用它做水位）
- `playback_drained`：`{t, response_id, segment_id, attempt_id, played_samples}`
- `playback_failed`：`{t, response_id, segment_id, attempt_id|null, played_samples, code}`
- `hangup`、`ping`
- 二进制：PCM16 / 16kHz / mono，**通话期间持续发送**（char说话时也发）。位置单位＝16k 采样帧。

下行（Siren → 客户端）：
- `ready`：含 `protocol`、`audio`、`capabilities`、`vad:{confirm_ms:200, short_burst_ms:80, unvoiced_after_ms:300}`、`handoff_degraded:true`（界面要如实显示退化）
- `state`：`idle|active|ending|ended|error`（`ending`＝模型主动结束的等待窗口，仍可说话）
- `input_opened` / `input_state`（`speech|thinking_wait|explicit_wait|finalizing|committed|cancelled|failed`）/ `draft`（`revision` 单调，替换语义）
- `input_committed`：`{input_id, turn_id, text, action:'resume'|'discard'}`
- `model_state`、`reply`（`response_id, text`）
- `pcm`：`{response_id, segment_id, sequence, attempt_id, rate, bytes}`，**紧随一个二进制帧**（每帧 20ms）
- `segment_end`：`{response_id, segment_id, attempt_id, total_samples, completeness:'complete'|'truncated'|'unconfirmed'}`
- `segment_failed`：`{response_id, segment_id, attempt_id|null, code, played_prefix_valid, retry_attempt_id?}`
- `output_discarded`：`{response_id, reason}`；`output_end`：`{response_id, state:'completed'|'partial_failed'|'discarded'|'cancelled', unplayed_segments?}`
- `metrics`、`notice`、`error`（可带 `input_id`）、`pong`

身份与单位：`segment_id = "<turn_id>:<sequence>"`，等待音是 `:0`；播放游标单位＝该片段 `rate` 下的采样帧（通常 24000）。

客户端必须做到的行为：
- 起声：连续有声 `confirm_ms`，或不足但已持续 ≥ `short_burst_ms` 后转无声，都发 `input_start`；回合未收口前不再发 `input_start`，只发 `voice`。**客户端不发 end/interrupt/abort**（v3 一律拒绝）。
- 她起声时本地立即暂停播放并记录游标；**只有**收到 `input_committed(action:'resume')` 或 `input_state` 为 `cancelled`/`failed` 才恢复旧播放；`action:'discard'` 时丢掉被打断那条回复的缓冲。
- 单播放器：所有回复的 PCM 按到达顺序进同一个 FIFO，暂停＝冻结消费游标（不能 suspend 整个 AudioContext，麦克风也在上面）。若用 AudioWorklet，必须接管旧播放路径，不能与 `AudioBufferSourceNode` 并存。
- `segment_end` 只是“不再有新字节”；全部采样被消费后才发 `playback_drained`，人工停止/截断不算 drained（发 `playback_failed` 或带较小 `played_samples`）。
- `segment_failed` 带 `retry_attempt_id` 时作废旧 attempt；`played_prefix_valid` 为真时已收前缀照常播。
- 静音：停上行并发 `mute`。挂断：本地立即停采集和播放 → 发 `hangup` → 关 WS（1000）。

### 3.3 Siren 对 estómago 的服务间合同（E 侧**还没实现**）

- `POST {E}/v1/call-events`，Bearer 同 core 桥凭据，请求体＝`CallEvent`（见 `packages/contracts/src/call-events.ts`）：
  `event_id`（唯一消费标识）、`type`（`connected|rejected|missed|cancelled_by_caller|ended|environment_observation`）、`call_id`、`invite_id?`、`conversation_id`、`at`、`state_version`、`initiator`、`reason?`、`had_session?`、`output_ready?`、`observation?`。
  Siren 至少一次投递：2xx 即确认；5xx/网络失败会退避重投并在重启后补投；4xx 记为拒绝不再重投。E 必须按 `event_id` 幂等。
- `POST {E}/v1/call-events/opportunities/{opportunityId}/cancel` → `{cancelled:boolean}`（用户先开口时取消尚未执行的开场/主动机会）。
- `POST {E}/v1/chat/stream`（NDJSON）请求新增：`playback_report[]`（片段粒度的“已生成 vs 已听到”）、`trigger:{kind:'call_opening'|'proactive_opportunity', event_id, opportunityId}`；程序触发话轮的 `text` 为空串。响应首行请回 `{"type":"admitted","est_turn_id":...,"replayed":false}`。
- Siren **不再调用** `POST /v1/calls`（register）和 `DELETE /v1/calls/:id`（end）；结束事实改走 call-events。E 的 `voice-call.ts` 里这两个处理分支对新 Siren 已无调用方。
- 新增 `POST /v1/calls/:callId/hangup`＝**用户硬挂断**（立即收口）；原 `/hangup-request` 只用于模型主动结束（drain→linger）。E 的 `DELETE /api/v1/calls/:id` 要改调前者。
- `POST /v1/calls` 接受可选 `hotwords: string[]`（保留 ≤16 个、每个 ≤16 字），E 建呼时应传入身份配置里的姓名。
- `GET /v1/calls/:id/turn-audio` 每轮多了 `segments[]`（`response_id, sequence, attempt_id, total_samples, played_samples, state`）。
- estómago 的 `contract_version !== '1.1.1'` 阻断检查（`apps/host/src/media/voice.ts`）要改成接受 `1.2.0`。

### 3.4 验证状态（只写实际跑过的）

- `pnpm exec tsc --noEmit`：0 错误。`pnpm build`：通过。
- `VOLC_REAL_INTEGRATION=0 pnpm exec vitest run`：371 通过 / 2 跳过 / 0 失败（多轮一致）。新语义主体：`tests/call-session-v3.test.ts`（28）、`tests/output-and-lifecycle-v3.test.ts`（24），夹具在 `tests/v3-helpers.ts`；跨仓合同参照 `tests/phase05-est-client-contract.test.ts`。
- `eslint .`：剩 2 条，都在我没碰过的 `tests/jv12-jv13-provider-and-assets.test.ts`。
- `node scripts/audit-coupling.mjs`：仍不通过（本基线本来就不通过）。我新增的超限：`call-session.ts` 736 行、`output-engine.ts` 714 行（上限 500），`synthesizeSegment` 136 行、`LocalTtsProvider.runSession` 129 行（上限 80）。
- **没有验证的**：真实火山 ASR/TTS、真实腾讯、本地 TTS 服务启动与合成、真实浏览器/手机、与 estómago 的联调。
- 基线时失败过的 `volc-tts-bidirectional`“连接复用”用例（401）：现在通过，但把 provider 换回原始代码也 3/3 通过——不是我修好的，原因未明，记为未复现。

## 4. 未完成清单（按建议顺序）

### 4.0 已提交代码里的已知缺口（都是我核对过代码的，接手先处理）

1. **统一 TTS 调度器只接了通话片段。** `ttsScheduler.run` 的唯一调用点是 `call-center.ts` 的通话片段合成。
   语音条（`VoiceService.speakNow` / `synthesizeAudio` → `asyncTts.synthesize`）和将来的试音、声音设计都直接调 provider，
   没经过调度器——本地单模型下会和通话片段撞车（服务端回 409）。我之前汇报里说的“统一调度已验证”只对调度器类本身成立，接线没做完。
2. **PCM 水位估算只在 `playback_progress` 回执里刷新**（`output-engine.ts` 的 `onPlaybackProgress`）。
   客户端如果只发 `playback_drained` 不发 progress，`sentSinceReportMs` 只增不减，累计 15 秒音频后合成会永久停住。
   要两头修：客户端至少每 ~500ms 和每次播放状态变化发一次 progress；服务端在 drained 时也要重估。
3. **开场/主动话轮不落 `call_turns`。** 它们的回复音频会留档，但 `GET /v1/calls/:id/turn-audio` 按 `call_turns` 出清单，
   所以 estómago 的 `CallReplyLinkService` 按 `turn_id` 对不上这些回复。需要决定：落库（turn_index 怎么排）还是另给关联方式。
4. **`GET /health` 会等本地 TTS 探测**（`routes/health.ts` 里 `await deps.localTts()`），本地服务配了但挂掉时最长等 `LOCAL_TTS_CONNECT_TIMEOUT_MS`（默认 5000ms）。
5. **完全没有单元测试的新代码**：`LocalTtsProvider`、`TencentStreamAsrProvider`（含签名 `buildSignedUrl`——执行稿 6.8 要求的确定性协议测试没写）、`EnvironmentObserver`。
6. **“远处旁人不会被记成乔乔”目前没有机制**（执行稿 5.9 的声纹/前景声证据没做），只靠浏览器 AEC。要么实现，要么在界面上如实说明限制——需要裁定。
7. **本地 TTS 冒烟的前置条件**：`LOCAL_TTS_SERVER_REVISION`、`LOCAL_TTS_MODEL_REVISION` 必须显式配置（否则装配时报“配置不全”）；
   本地 provider 没有内置默认音色，必须有 `data/voices/*.json` 里 `provider:"local"` 且带 `recipe` 的档案，否则建呼报 `voice profile not found`。
8. **现在的 estómago 会对程序触发话轮回 422**（`voice-stream.ts` 要求 `text` 非空），所以联调前每通电话的开场话轮在 Siren 侧都会报 `core_http_error`。estómago 迁好后才消失。
9. **缺包检测在客户端做**：Siren 按序下发，客户端要核对每个片段的 `sequence` 连续，不连续就发 `playback_failed`（不要补静音）。
10. **给重写客户端的人：旧帧已删除。** 上行 `start/end/abort/interrupt`；下行 `input_started/partial/asr/pcm_end/interrupted`。v3 的完整帧见 §3.2。
11. **语音条（R03）的核对没做**：MediaRecorder 真正开始、第一段 Blob、拼接、ASR 转码（estómago `useEstomago.ts`）。
12. **除 `REALTIME_PROTOCOL.md` 外**，`docs/PROVIDERS.md` 也没有 local / tencent provider 的说明。

### 4.1 顺序

1. **拆分两个超长文件**（执行稿 §3.8 不允许把逻辑堆回 CallSession）：`call-session.ts` 可拆出输入回合协调、话轮落账、软结束；`output-engine.ts` 可拆出片段合成与 PCM 分帧、播放回执、等待音。
2. **estómago 前端迁到 v3**（P2/P3/P7）：
   - `apps/web/react/src/call-client.ts` 重写：持续采集、起声提示、`voice` 事件、单播放器（建议 AudioWorklet）、暂停/续播/回执、静音、挂断。
   - `CallPanel.tsx`：小气泡 Pointer Events 自由拖动（位置是独立展示状态，不进建呼 effect 依赖）；气泡与主面板合并到同一个挂断动作；文案去掉“收音暂停”，显示退化状态。
   - 改 `tests/unit/phase05-call-client.test.ts`、`call-client-terminal.test.ts`。
3. **estómago 宿主**（P5）：`/v1/call-events` 入口（走 `supervisor.submitProgramFactTurn`，`dedupe_key = event_id`）；机会取消入口；`dial.ts` 用户挂断改硬挂断；拒接给回应机会；`trigger` 话轮（无用户发言、带语音抽头）；开场/主动话轮执行前复核通话仍活动；用 call-events 替代 `pending_program_facts` 的 call_end 与 `missed-calls.ts` 轮询；`contract_version`；建呼传热词。
4. **本地 TTS（P4）**：见 §5。
5. **Smart Turn v3 隔离评估**。
6. **环境观察（P6）**：O 增加 `environment` 分析类型与信号级检测（低优先级、可合并、可取消）；Siren 的 `EnvironmentObserver` 接到真实的 O 分析入口（`app.ts` 里 `environmentAnalyzer` 目前没接）；E 快照映射。
7. **P8**：`.env.example` 补新键；`docs/REALTIME_PROTOCOL.md` 仍是 v2，要重写；退役表 L01–L12；A01–A24 对账；estómago README 基线行。

## 5. 本地 TTS 的事实

- 隔离目录 `~/Projects/siren-local-tts/`：`src/`（`Shoofio/gust-breeze-tts-2-mlx-server` @ `da4265fcaf4e971e6629120fd07908f145282c64`，已打 `piece_end` 补丁）、`.venv/`（69 个锁定包，`requirements.lock.txt`；mlx 0.32.4、mlx-audio 0.6.4、torch 2.9.1、transformers 4.57.3）、`hf/`（模型 `Shoof/Gust-Breeze-TTS-2-MLX-Realtime` @ `928d97bb7404a6b7d2b68dbea0e08cdff4712450`，快照在其下 `hub/models--Shoof--Gust-Breeze-TTS-2-MLX-Realtime/snapshots/<revision>/`）。
- 系统里没有 `uv`；uv 在 `.venv-tools/bin/uv`。上游启动脚本会绑 0.0.0.0:8080 并开 CORS `*`，**不要直接用**；用 `.venv/bin/python -m breeze_infer.api <快照目录> --host 127.0.0.1 --port 8793 --ws-port 8794`，环境变量 `BREEZE_MLX_COMPILE=1 BREEZE_MLX_FAST_FIRST=6 BREEZE_MLX_CACHE_GB=1`、`--chunk-first 1 --chunk-max 1`。端口只是 Siren 配置默认值，启动前查占用。
- 合成走 WS（`ws://127.0.0.1:8794`）：`ready → start(voice_id?, instruction?, seed, split_chars:0) → end{text} → speaking / 二进制 PCM / piece_end{finish:'eos'|'frame_limit'} → done`；取消发 `cancel` 等 `cancelled`。HTTP（`http://127.0.0.1:8793`）只用于 `/health` 和 `/v1/voices`。`piece_end` 事件来自我们的补丁，是“EOS 还是撞帧上限”的唯一证据来源。
- 服务行为要点：busy 立即 409 不等待；客户端断开在一个 chunk 内停止生成；读得慢于半实时会被掐断——**所以暂停播放时仍要尽快读完合成流**。
- 还没做：启动与真实合成、首音/RTF/内存实测、取消与慢读行为核对、Siren REST 与声音设计/档案落库、estómago 工具映射。

## 6. 已核对的官方协议事实（适配器按这个写的）

- 火山 bigmodel 流式 ASR：`result_type` 现网用 `single`（每帧只带回新分句），`full` 才是全量；热词直传在 `request.corpus.context`，内容是 JSON 字符串 `{"hotwords":[{"word":"…"}]}`，文档没有权重字段。文档里还有 `model_name` 必填、`vad_segment_duration` 等字段，现网请求没带也能用——我没动，需对真实接口核实。
- 腾讯实时 ASR（文档 1093/48982）：签名＝参数字典序拼接 `asr.cloud.tencent.com/asr/v2/<appid>?…` 做 HMAC-SHA1 → base64 → urlencode；200ms 一包 6400 字节；结束发 `{"type":"end"}`；数据包间隔超过 6 秒可能出错、15 秒报 4008；结果 `result.slice_type`（2＝稳定）、`index`、`voice_text_str`，全部结束 `final:1`；热词 `hotword_list`“热词|权重”，权重 1–11。

## 7. 写测试时踩过的坑（照着做能省时间）

- 静音按**音频位置**计量：喂多少字节就是过了多久（16k PCM16 每毫秒 32 字节），不依赖计时器。夹具 `Client.feed` 每帧让出事件循环，否则 ASR 建连的微任务跑不了。
- “静音”必须零填充（`Buffer.alloc`），`allocUnsafe` 的垃圾数据会被当成有信号。
- mock ASR 的草稿只由**有声**音频推进（`hasSignal`），静音不产生新草稿。
- 交棒阈值在测试里用 `fastHandoffConfig()`（300/800/400ms），默认值是 3000/8000/2000ms。
- 夹具里每个识别流的终稿相同，测“多流”时要么关掉空闲换流（`ASR_IDLE_ROLL_MS`），要么用 `MultiAsr` 给每条流不同终稿。
- 挂起的存储只挂 `audio.wav`，让 `reply.wav` 直接通过，否则挂起队列里顺序不确定。

## 8. 明确没做 / 不要误以为做了

- estómago、oído 两个仓库零改动。
- 没有部署、没有重启任何生产服务、没有调用付费 ASR/TTS。
- 语义判定组件没有接入（端口在，默认是退化规则）；`handoff_degraded` 恒为 true。
- 环境观察没有接到 O；O 没有 `environment` 分析类型。
- Siren 自带的“实时通话”演示页已退役（避免第二套播放器），信箱与异步语音标签保留。

## 9. 提交记录

- Siren：`ce024d0` feat(voice) 协议 v3 服务端（WIP，130 个文件）；其后的 docs 提交记录本基线（README 首行）。
- estómago / oído：本轮无提交、无改动。
- 均未 push。
