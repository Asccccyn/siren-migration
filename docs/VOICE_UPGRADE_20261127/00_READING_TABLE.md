# 语音升级 · 读码完成表（P0，2026-11-27）

执行稿：`~/Downloads/GLM_Siren_Voice_Upgrade_Execution_v1_20261127.txt`。本表只记录开工时**实际读到**的调用链与冲突；行号以开工 HEAD 为准，实施后会漂移，以符号名为准。

## 0. 开工基线（实际核实）

| 仓库 | 分支 | HEAD | 工作区 | 备注 |
|---|---|---|---|---|
| Siren | `unified-main-20261102` | `9b032cf` | 干净 | 与执行稿一致 |
| estómago | `unified-main-20261102` | `6c655baa` | 干净 | 比执行稿多 1 个提交（`6c655baa` docs/keys），`14e607e7` 为其父提交 |
| oído | `unified-main-20261102` | `ac78f4e` | 干净 | 与执行稿一致 |

本机（复核）：Apple M6 / 24 GiB / macOS 27.0.1 / 可用磁盘 267 GiB / `/opt/homebrew/bin/python3.12` = 3.12.15 / ffmpeg 9.0.2 / node v22.23.3；系统 Python 无 `mlx`；`uv` 未安装。

生产进程在本机运行，本批一律不触碰：Siren `127.0.0.1:8790`（nohup node，发布目录 `unified-20261107-87ff1d7`）；oído `127.0.0.1:8791`（LaunchAgent `com.charstarearth.oido`）；estómago host `18787`、content `18788`（LaunchAgent）；`8792` 是 estómago 的 media-embedding，不是 oído。

## 1. 读码完成表：入口 → 责任模块 → 下游 → 正本 → 现存冲突 → 拟修改位置

### 1.1 Siren（S）

| 入口 | 责任模块 | 下游 | 正本 | 现存冲突（执行稿编号） | 拟修改位置 |
|---|---|---|---|---|---|
| `WS /ws/call/:callId`（`apps/server/src/websocket/call-handler.ts`） | `CallSession`（`packages/voice-core/src/call-session.ts`） | `ReplyPipeline`、`CallTurnRecorder`、`FillerManager`、`CallCenter` 生命周期回调 | S 持有通话生死、输入回合、输出流 | a：收音、模型执行、播完串成一轮；`handleBinary` 只在 `listening` 且有活动 turn 时收帧。b：`handleInterrupt`→`handleAbort`→`abortTurn` 直接 abort 旧 ASR/TTS/core。单个 `this.turn`（`ActiveTurn`）同时承载用户输入与回复 | 拆为：采集保护、输入回合/交棒、输出计划、播放投影；`CallSession` 只保留协议与各维度协调 |
| 客户端 `ready/start/end/abort/interrupt/playback_drained` | `packages/contracts/src/websocket.ts`（协议 v2，`WS_PROTOCOL_VERSION=2`） | 同上 | 契约正本 | `end`/`interrupt`/`abort` 的语义与新交棒、只暂停播放冲突；`CallState` 用一个枚举推导所有资源 | 协议升 v3（同一契约文件扩展），旧客户端明确拒绝 |
| `CoreBridge.streamReply`（`packages/core-bridge/src/http-core-bridge.ts`） | HTTP NDJSON → E `POST /v1/chat/stream` | E 宿主 | E 持有对话与模型执行 | `CORE_TIMEOUT_MS`（默认 60 s）是整条流的硬超时；`cancel(turnId)` 即断开 E 请求 | 扩展 `CoreTurnInput`（交棒上下文、播放事实、通话事件/主动机会），保留取消能力 |
| `ReplyPipeline.run`（`reply-pipeline.ts`） | core 流 → `SentenceSplitter` → 流式 TTS → PCM 下发 | provider TTS、WS | — | h：`sentenceQueue.size >= 2` 时生产者（core reader）`await waitForDrain(1)`，读模型流被播放速度耦合；流式失败回退批量（跨路径兜底）；filler 定时器独立出声 | 重写为：core reader 永远排空；片段进入输出计划；合成由统一调度按预算启动 |
| `PrebufferedAsrSession`（`asr-prebuffer.ts`）、`adoptTranscript`（`utterance-intake.ts`） | ASR 建连期缓冲、final 采纳 | `VolcStreamAsrProvider` | — | e：只有"最后一次 `maxBufferBytes`"的 prebuffer，没有 VAD 之前的前置环形缓存，也没有候选发言缓存的期限/接续；`PARTIAL_GRACE_MS=450` + final 直接送模型 | 前置环形缓存 + 候选缓存（按采样位置对账），由交棒控制器决定何时 `end()` |
| `VolcStreamAsrProvider`（`packages/providers/volc-asr/src/stream.ts`） | 火山 v3 sauc/bigmodel 双向流 | 火山 | — | 6.5：`onPartial(text)` 只给整段字符串，`lastFinalText += utterance.text`；跨流修订/分句身份没有向上暴露；无热词入口；无流滚动 | 统一 ASR 流合同（分句身份 + 修订 + final）；火山适配器按 `start_time` 向上报分句；腾讯候选适配器按官方协议独立实现 |
| `VolcBidirectionalTtsProvider` / `VolcBatchTtsProvider` | 火山 TTS | 火山 | — | 14.9b：`provider-registry.ts` 的 `volcAsrReady` 同时判定 ASR 与 TTS 是否就绪（同一组 Key）；`assertTtsProfileCompatible` 之外，`app.ts` 无 profile 时内置默认按 `elevenlabs ? elevenlabs : volc` 选 provider（L12 隐式回退） | 新增本地 provider `local`；profile.provider 与 registry 严格一致；删除本地失败落入火山的所有路径 |
| `VoiceProfile` / `VoiceProfileRegistry`（`voice-profile.ts`、`contracts/voice.ts`） | 音色档案（`data/voices/*.json`） | TTS provider | S | 15.2：档案只有 `voiceId/emotionMap`，没有 provider recipe、模型/音色版本、默认表达、能力字段；没有声音设计/试音能力 | 扩展 `VoiceProfile`（provider recipe、版本、能力、默认 direction）；新增声音设计能力与持久资产 |
| `VoiceService.speak/synthesizeWithOperation`（`voice-service.ts`） | 语音条合成（E `chat_send_voice` → `POST /v1/voice/synthesize`） | `asyncTts`（独立 provider 实例） | S | 9.5：`asyncTts` 与 `realtimeTts` 是两个独立实例，各自串行（火山 `sessionChain` 各一条）→ 实际并发可为 2；没有统一推理槽与优先级 | 统一 TTS 调度（一个全局推理槽、通话片段优先、排队/推理期限分开计量） |
| `CallCenter`（`call-center.ts`）、`callLifecycle` 回调（`app.ts`） | 建呼、token、会话注册、S→E 生命周期通知 | E `POST/DELETE /v1/calls` | S | 12.1：生命周期通知只有 register/end(had_session)，没有稳定 `event_id`、状态版本、发起方/结束原因；没有"拒接/未接/用户挂断/模型挂断"的区分 | 扩展通话事件通知（同一 `coreBaseUrl` 通道），E 侧走既有程序事实入口 |
| 来电邀请 `routes/call-invites.ts`、`CallInvitesRepository` | 邀请状态正本（CAS 终态） | E 代理 | S | 12.2：`declined/expired/cancelled` 只落在 S 的邀请表，E 侧"拒接一律不回应" | 邀请终态变更产生通话事件（由 E 轮询/通知消费，带 event_id） |
| `requestHangup`（A11 软挂断，linger 15 s） | S 会话 | E `call_control(end)`、E `DELETE /api/v1/calls/:id` | S | 11.2/11.7：用户挂断走的是"软挂断请求 + WS 关闭"，UI 文案说"他那边约 15 秒内说完"；R11 要求用户挂断是真正收口，软结束只保留给模型主动结束 | 区分硬挂断（用户，立即终结）与软结束（模型，drain→linger） |
| `FillerManager` + `ReplyPipeline.maybePlayFiller`（`fillerDelayMs=2000`） | 等待音 | WS 下行 | — | L09/10.11：filler 由"固定 2 秒没出首音"触发，独立于发言权门禁；明确思考时不得插入 | filler 收归同一输出门禁（用户占用/明确等待时禁止） |
| `call_turns` / `call_sessions` / `voice_assets`（`packages/storage`，迁移 001–006） | 通话元数据、留档音频、播放证据 | E `GET /v1/calls/:id/turn-audio` | S | 8.6：`playback_json` 只有 `unknown/client_drained/client_reported{played_ms}`，是"整轮"粒度；没有逐片段的已播/待播事实 | 迁移 007：逐片段播放事实（片段序号、尝试、单调游标、终态） |
| S 自带网页客户端 `apps/web/src/RealtimeCallTest.ts` 及其 `pcm-player/stream-router/utterance-uplink/vad/...` | Siren `/` 页面的"实时通话"演示 | 同一 WS | — | 不是正式用户路径（正式路径是 E 的 `call-client.ts`），但有第二套播放器与上行编排，协议 v2、打断=取消旧回复（L07 同类）；13 个测试文件直接测这些模块 | 随协议升级退役（信箱/异步语音演示保留），避免新旧播放器并存 |
| `tests/helpers.ts`、`tests/call-session.test.ts`、`voice-interrupt-*.test.ts`、`phase05-est-client-contract.test.ts` 等 | 行为证据 | — | — | 多条断言要求"插话必须取消旧回复""speaking 期不收帧" | 按新语义改写（不靠删测试取得绿色） |

### 1.2 estómago（E）

| 入口 | 责任模块 | 下游 | 正本 | 现存冲突 | 拟修改位置 |
|---|---|---|---|---|---|
| 前端 `CallPanel` → `CallClient`（`apps/web/react/src/call-client.ts`、`CallPanel.tsx`） | 浏览器设备事实：麦克风 worklet、RMS 起声、下行播放、drain 回执 | Siren WS v2 | 前端 | d/L02：`inputAvailable` 在播放期为假，`onPcmFrame` 直接丢帧，`acceptFramesFrom` 跳帧。c/L03：`input_id` 不匹配即丢弃旧 `pcm`。L04/L05：前端自己按 `end_silence_ms`（700 ms，上限 5 s）发 `end`。g：麦克风与播放共用一个 `AudioContext`。i：已有真正 `playback_drained`（`receivedEnd && nodes.size===0`），但 `cancelStream` 用人工 `stop()`。k/L11：气泡固定 `bottom-6 right-4`，气泡挂断与主面板 `hangup()` 是两套逻辑。文案"char正在说话，收音暂停" | `call-client.ts` 重写采集/播放/交棒提示；新增单播放器（AudioWorklet，接管旧 `AudioBufferSourceNode` 路径）；`CallPanel.tsx` 气泡位置为独立展示状态 + 统一挂断动作 + 文案 |
| 前端语音条 `useEstomago.ts`（`MediaRecorder`，手动结束，`start(1000)`） | E 前端 → `client.queue(file,'语音','voice')` → 宿主 `/api/v1/voice/*` → `SirenAdapter.transcribe` | Siren `POST /v1/voice/transcribe` | E（原音走 M 正本）、Siren 只做 ASR | f：`start(1000)` 是分块回调间隔；`chunks` 在 `onstop` 拼成一个 Blob，首块带容器头，未见丢段路径；UI 在 `recorder.start()` 之后才显示计时（未虚报） | 保持手动结束；核对后只做必要修正并记录证据层级 |
| `POST /v1/chat/stream`（`apps/host/src/server/routes/voice-stream.ts`） | 语音话轮幂等接纳（`voice_stream_turns(call_id,turn_key)`）→ `submitUserMessageWithTurn` → `supervisor.enqueue`；正文经 `voiceTaps` 句帧回传 NDJSON | `TurnSupervisor.runSerialized`（会话串行链）、`runTurn`、模型 runner | E：消息、会话串行、模型执行 | 4.4 幂等已具备（同键同文重放终态、不再开模型）；但 `interrupted_turn` 入册后没有消费者语义；`turn.completed` 即发 `done` 并释放——**E 的模型锁本来就不等播放**，耦合在 S 一侧 | 扩展请求体（交棒上下文、通话事件、主动机会），E 负责把通话事件送入同一串行入口；不改串行与提交边界 |
| `TurnSupervisor`（`runtime/supervisor.ts`） | `runSerialized`、`enqueue`、`submitProgramFactTurn`、`stop`、`voiceTaps`、`LIVE_CALL_FACT`、`pending_program_facts` 消费 | 模型 runner、事件总线 | E | L10：通话结束事实写入 `pending_program_facts`，"仅随下一次正常文字轮附带"；另有 `missed-calls.ts` 用 `program_fact_turns` 独立机会——两条通知路径并存，需统一消费标识与去重 | 通话事件统一为带 `event_id` 的程序事实轮；旧 pending-fact/missed-call 分支迁移 |
| 通话生命周期 `voice-call.ts`、`dial.ts`、`call-service.ts`、`reconcile.ts` | `voice_calls` 投影、`endCallConfirmed`、`ensureInviteHandoff`、`call_control` | Siren 适配器 | S（生死）→ E（投影） | j：`dial.ts` 注释"她拒接不再触发独立付费反应轮"；`call_control(decline_call)` 同口径。用户挂断 `DELETE /api/v1/calls/:id` 发的是 `hangup-request`（软） | 按第 12 章更新拒接/结束策略与测试；用户挂断改硬终结 |
| `integrations/siren/adapter.ts`、`media/voice.ts` | Siren HTTP 适配与契约校验（`contract_version !== '1.1.1'` 即阻断） | Siren | — | Siren 版本升级会触发 `siren_contract_unverified` | 同步契约版本与新增端点 |
| `CallReplyLinkService`（`call-links.ts`） | 通话回复音频回绑助手消息（按 `turn_key` 精确关联） | Siren `turn-audio` | E | 8.6/10.7：绑定的是"整轮一份 WAV + 整轮播放证据" | 映射逐片段播放事实（已生成 vs 已播区分） |
| `VoiceObservationService` / `OidoHearingService`（`modules/oido/*`） | 深听资格与 O 调用 | O | O | 深听投递与新的环境观察是不同投递，不能混 | 环境观察走独立映射（带 TTL 快照），不触碰深听终态规则 |
| `config/schema.ts`（`integrations.siren/oido`）、`db/migrations.ts`（v93） | 配置与 schema | — | E | — | 新增配置键与迁移（只增不改） |

### 1.3 oído（O）

| 入口 | 责任模块 | 下游 | 正本 | 现存冲突 | 拟修改位置 |
|---|---|---|---|---|---|
| `POST /v1/analyses`、`/cancel`、`GET /v1/analyses/{id}`（`src/oido/api/http.py`） | `AnalysisService`（`service/analyses.py`：幂等、claim/lease/fencing、cancel、commit） | 执行器线程 | O | 任务机制完备，但没有优先级：环境任务与用户深听同队列同序 | 增加环境分析类型与低优先级/可合并接纳 |
| `workers/executor.py`、`analysis_worker.process_one` | 单线程串行：取最早 queued → 解码 → `run_prosody` | DSP | — | l：`PROFILES` 中只有 `prosody` 有真实管线；`analysis_worker` 恒跑 `run_prosody`；`providers/__init__.py` 的事件类 provider（panns/efficientat）全部 `not_configured`，本机未装 torch/tf/onnx | 新增环境分析 profile 与声音事件检测（按本机资源采取最小实现，如实标注不确定性） |
| `domain/evidence.py`、`domain/states.py`、`prosody/pipeline.py` | 证据合同（`model_detection` 需 `score_kind/raw_score/model_version`）、原因码、韵律事实 | 投影 | O | `ALLOWED_SOUND_EVENTS` 已含 `meow/speech/silence/...`，但没有交通声、人声远近等类别；证据合同不允许"未校准概率"冒充 | 扩展事件类别与观察合同（类别、持续/短促、不确定度、覆盖缺口、自身播放污染、有效期） |
| `config.py`（flags）、`__main__.py` | 开关与启动 | — | — | 新能力必须有真实消费者的开关 | 增加环境分析开关 |

## 2. 需要宿主用户与林石见裁定的事项（读码后发现，实施中先按保守方案推进）

1. **交棒的语义判定组件用什么资源。** 执行稿 7.2 允许接入轻量中文语义判定组件，但本机已部署资源里没有可直接复用的中文端点模型；Siren 不绑定任何 LLM；E 的 Sol 分类 key 有"仅限已裁定用途"的约束。默认将落地为执行稿 7.4 的耐心退化规则（保守、显式等待不强发、界面如实显示退化状态），语义组件端口预留。若要走付费分类或本地模型，需要指定资源与费用口径。
2. **环境声音分类器的实现档位。** O 目前没有任何事件模型。最小实现是 DSP 级声音事件检测（交通声/人声/短促动物声等粗类，标注不确定），不新增重型依赖；YAMNet 类模型需要新增大体积依赖与模型下载，是否引入需裁定。
3. **用户挂断语义的变化。** 现网是"她挂断后他约 15 秒内说完才结束"；执行稿 R11/11.2/12.2 要求用户挂断立即收口、回应改走聊天。这是已批准语义，按稿实施，但属于用户可感知变化，发布前请确认。
