# 语音升级交付台账（2026-11-27）

> 本台账对接执行稿 `GLM_Siren_Voice_Upgrade_Execution_v1_20261127.txt` §20.1–§20.11 与交接单 `01_HANDOFF.md`。
> **当前状态**：三仓（Siren / estómago / oído）代码、测试、本机 Breeze TTS 2 MLX 实测与文档全部在 `unified-main-20261102` 本地收口，**未推送远端，未触碰/重启任何现役生产进程**（Siren 8790、oído 8791、media-embedding 8792、estómago 18787/18788、Qwen4B 18780 均未动）。

---

## 1. R01–R14 需求对照表

| 编号 | 要求摘要 | S / E / O 落点与状态 | 诚实边界 |
|---|---|---|---|
| **R01** | ASR 输入质量、首音、拼接与个人词；参考腾讯 ASR | **S**: `tencent-asr` 候选 provider（HMAC-SHA1 签名、6400B 分包、按 `index` 替换、`hotword_list` 权重 1–11 裁剪、`TENCENT_ASR_HOTWORD_ID`）；`volc-asr` 保留并透传 `hotwords`。<br>**E**: `dial.ts` 建呼/接听透传身份姓名热词 `callHotwords(d.config)`。 | 腾讯 ASR 已完成协议/签名/分包单测，**未在真实腾讯凭据下实测**；远场旁人声目前仍依赖浏览器 AEC（见第 7 节待裁定项）。 |
| **R02** | 允许犹豫/思考停顿、不增“说完/发送”按钮与固定口令 | **S**: 唯一交棒控制器 `HandoffController` + `RulesEndpointJudge` 四档耐心退化（明确等待/半句悬停/强完整 3s/未知草稿 8s），`ready.handoff_degraded=true` 下发。<br>**E**: 前端去除静音计时发 `end` 逻辑，展示退化提示，不新增发送按钮。 | 当前为耐心退化规则，未接入语义交棒模型（Smart Turn v3 评估见第 5 节）。 |
| **R03** | 语音条保持手动终止发送，双入口首音分别核查 | **E**: `apps/web/react/src/useEstomago.ts` 核查确认：保持手动 `stopRec` 发送，`MediaRecorder.start(1000)` 分片拼接，计时器在 `recorder.start()` 之后才启动，未改成静音自动发。<br>**S**: 语音条 TTS 统一经 `TtsScheduler` 调度。 | 语音条前端链路已做代码核查；真实手机麦克风/Safari 实录首音待真机验收。 |
| **R04** | 首音保护：不因 VAD 确认/建连/ACK 吞掉开头 | **S**: 持续采集 16k PCM + 服务端环形预录缓冲（默认 `CAPTURE_PREROLL_MS=1200`、`CAPTURE_ONSET_LEADIN_MS=300`），按 `onset_pos` 精确补发一次后实时续接；ASR 建连失败按同一边界重开一次。 | 服务端补发精确性已单测覆盖（`call-session-v3.test.ts` A01）；真实手机蓝牙/外放起音待真机验收。 |
| **R05** | 来电接通/拒接/结束去重事件直达 E 模型入口，不复活已结束通话 | **S**: `CallEventNotifier` 至少一次投递 `connected/declined/missed/cancelled/ended`（含 `state_version`/`event_id`）。<br>**E**: `POST /v1/call-events`、`voice_call_opportunities`（迁移 v94）、`call-service.ts`（`callEventResponseIsCurrent` 排除同毫秒自覆盖）；接通走 `call_opening`，拒接/结束走现有聊天入口，模型自挂不循环。 | 宿主单测与路由集成全通过；生产端到端真实语音来电待切服后验收。 |
| **R06** | 通话内受控主动发言机会，不轮询、不抢话 | **S**: `CallSession` 空闲门禁（默认 `PROACTIVE_IDLE_MS=20000`），仅在无活跃用户回合、队列清空、模型空闲且已发生有效交互后才开放一次机会；排队时她开口立即取消。<br>**E**: `/v1/chat/stream` 支持 `trigger.kind="proactive_opportunity"` 空文本触发与取消静默 `done`。 | 逻辑与门禁已通过 `call-lifecycle-v3.test.ts` 与 `call-events-and-triggers-v3.test.ts` 验证。 |
| **R07** | 环境观察：持续声景覆盖、短事件保留、防自播污染 | **O**: `environment_analysis` 特性开关、`OIDO_SIREN_AUTH_TOKEN`、`profile="environment"` 低优先级执行器、纯信号级检测器 `oido-env-signal-1`（连续背景 + 短突发精确起止毫秒）。<br>**S**: `EnvironmentObserver` + `OidoEnvironmentAnalyzer`（窗口覆盖、短事件原始时间保留、播放中标注 `possibly_contaminated=true`、挂断真取消）。<br>**E**: `CallEnvironmentStore` 内存快照（TTL 过期 + 挂断清空，经 `noteTurn` 注入下一轮，不新建 DB、不触发模型回合）。 | **明确声明**：O 目前为信号级检测（`classifier_status: "signal_level_only"`），猫叫/交通/远处人声等语义类别尚未接入与实录验证。 |
| **R08** | 本机验证的本地 TTS，支持声音设计与语气控制；火山隔离 | **S**: `LocalTtsProvider` + `VoiceDesignService` + `/v1/voice-profiles/{design,rebuild,preview}`；强制回环地址 + 锁定 `server_revision`/`model_revision`；缺项 fail-fast，绝不回落火山；火山 Key 与 provider 完整保留。 | 已在 M6 24 GiB 上实测真实 Breeze TTS 2 MLX（含声音设计/重建/试音与语气变化）；**音色听感审美待用户试听拍板**。 |
| **R09** | 普通插话只暂停前台播放、冻结游标，交棒后先续播 A 再播 B | **S**: `CallSession` / `OutputEngine` 收到新起声不取消旧模型与旧 TTS，FIFO 排队。<br>**E**: 前端 `useCallSession` + `call-player`（AudioWorklet）起声立即暂停并冻结采样游标，`input_committed(action="resume")` 后原位续播 A 再无缝播 B。 | 协议/前后端单测全通过；真实外放回声环境待真机验收。 |
| **R10** | 多次插话不丢尾、不整句重播、不叠音，唯一正式播放器 | **S**: 多轮插话 `in_A/B/C/D` 顺序队列验证；部分断流不整句重播。<br>**E**: 单一 AudioWorklet 播放器，同一时刻仅一条正式通话流渲染；缺包按有效前缀收口不补静音。 | 协议与 Node AudioWorklet 真实处理器单测全通过。 |
| **R11** | 挂断硬终结，停采/停播/停 ASR/TTS/环境/主动/模型执行，迟到回调不复活 | **S**: `POST /v1/calls/:id/hangup` 与 WS `hangup` 硬终结所有在途任务与定时器；保留模型软结束 `hangup-request`。<br>**E**: `DELETE /api/v1/calls/:id` 调硬挂断，前端气泡/主面板共享同一硬挂断动作并清理 `CallEnvironmentStore`。 | 单元测试全覆盖；迟到回调被 `call` 代次阻断。 |
| **R12** | S/E/O 单一架构，零平行正本与重复逻辑 | **S**: 唯一协议 v3、唯一 `TtsScheduler`、唯一 `HandoffController`。<br>**E**: 唯一 `CallClient` / `AudioWorklet`、唯一 `CALL_TRIGGER_FACTS` 单源、唯一 `/v1/call-events`。<br>**O**: 复用现有 `/v1/audio:ingest` + `/v1/analyses` + 执行器框架。 | 已核对跨仓合同版本号 `1.2.0` 与消费路径。 |
| **R13** | 旧逻辑明确退役，区分历史兼容与火山保留 | 见第 2 节 L01–L12 逐项退役表。 | 历史 `call_turns` 与老音频只读兼容保留；火山配置与适配器原样保留。 |
| **R14** | 通话气泡支持手指/鼠标自由拖动、不吸边、不中断通话 | **E**: `CallBubble` 采用 Pointer Events 自由拖动，边界钳制在视口内，不吸附边缘，位置仅存本机展示偏好；与主面板共用同一挂断入口。 | 组件与状态测试通过；真机触屏手感待实机确认。 |

---

## 2. L01–L12 退役与保留台账

### 2.1 退役与改造项（L01–L12）

| 编号 | 旧实现 / 冲突逻辑 | 新唯一责任位置 | 处置方式与验证证据 |
|---|---|---|---|
| **L01** | 普通 `interrupt` 直接 abort 旧模型、TTS、PCM 的调用链 | S: `CallSession` + `OutputEngine`；E: `useCallSession` + `call-player`（只暂停不取消） | **已改造**：普通插话不再调用 `core.cancel` / TTS abort；真取消底层能力保留并专用于用户硬挂断与显式 `discard`（`call-session-v3.test.ts` A05/A09、`call-lifecycle-v3.test.ts` A10）。 |
| **L02** | 播放期关闭输入、`inputAvailable` 丢帧、`acceptFramesFrom` 跳过起声 | S: `CallSession` 持续 16k 采集 + 环形预录缓冲；E: `call-capture.ts` 持续上行 | **已删除旧门控**：播放期间麦克风帧持续送达服务端，按 `onset_pos` 精确补发（`call-session-v3.test.ts` A01）。 |
| **L03** | 按新 `input_id` 自动丢弃旧 response/PCM | S/E: 输入身份 `input_id` 与输出身份 `(response_id, segment_id, attempt_id)` 分离校验 | **已删除旧过滤**：旧 `response_id` 合法帧不再因新 `input_id` 被丢弃，严格按队列顺序消费。 |
| **L04** | 静音 700ms/250ms 或 ASR final 直接发回合 | S: `HandoffController` + `RulesEndpointJudge`（唯一交棒控制器） | **已删除旧发送触发**：客户端 `call-vad.ts` 仅发声学起声/有声提示，协议 v3 `ready.vad` 已移除 `end_silence_ms`。 |
| **L05** | 前后端各自计时发送与前端 ~5s clamp | S: `config.ts` 统一实时预算并经 `ready` 下发（`vad`、`playback_no_progress_ms`、`handoff_degraded`） | **已统一单源**：前端不再硬编码端点上限与看门狗时长。 |
| **L06** | `ReplyPipeline` 播放 drain 阻塞 core reader / 模型锁 | S: `OutputEngine` 将模型流消费、片段合成与客户端播放回执完全解耦 | **已拆离**：TTS 慢或播放暂停时模型文本流照常读完并释放模型执行状态（`output-and-lifecycle-v3.test.ts`）。 |
| **L07** | 只支持 `stop/clear` 无游标保留的旧播放器 | E: `apps/web/src/call-player.ts`（单一 AudioWorklet 播放器，带采样游标冻结/续播） | **已整体取代**：无新旧双播放器并存；38 项前端单测含真实 AudioWorklet 处理器运行验证。 |
| **L08** | 人为节点 stop / `pcm_end` / 取消回调冒充成功 `drained` | E: `call-player.ts` 末尾采样真实渲染完成才发 `playback_drained`；S: `OutputEngine` 区分 `drained/partial/unknown/failed` | **已替换**：不完整/未回执绝不记为 `drained`（`output-and-lifecycle-v3.test.ts` A08）。 |
| **L09** | 独立 filler / 自动出声定时器与新发言权冲突 | S: `OutputEngine` 统一发言权门禁下发行 filler（`sequence: 0`） | **已收归同一通道**：她正在说话或正文已在阈值内到达时不插等待音（`call-lifecycle-v3.test.ts` L09）。 |
| **L10** | 旧 `voice-call.ts` 路由、`missed-calls.ts` 与 `pending_program_facts` 重复注入分支 | E: `server/routes/call-events.ts` + `modules/voice/call-events.ts` + `modules/voice/call-triggers.ts`（单源 `CALL_TRIGGER_FACTS`） | **已删除旧文件与旧分支**：退役 `apps/host/src/server/routes/voice-call.ts` 与 `apps/host/src/integrations/siren/missed-calls.ts`，11 项受影响测试已同步更新并全绿。 |
| **L11** | 气泡与主面板重复挂断与退出定时器 | E: `useCallSession.ts` 唯一硬挂断动作，主面板与 `CallBubble` 共用 | **已合并**：零重复挂断逻辑。 |
| **L12** | 本地 provider 缺失/报错隐式回退到火山 | S: `provider-registry.ts` + `config.ts`（`localTtsConfigurationIssues`）+ `VoiceDesignService` | **已删除隐式兜底**：选 `local` 缺配置或失败立即明确报错，绝不调用火山。 |

### 2.2 明确保留项（禁止误删）
- **火山引擎配置与适配器**：`VOLC_API_KEY` / `VOLC_APP_ID` / `VOLC_ACCESS_TOKEN` / `VOLC_VOICE_ID`、`packages/providers/volc-asr`、`packages/providers/volc-tts` 完整保留、零改动其凭据口径，仍为生产默认链路。
- **历史数据只读兼容**：Siren 数据库升级至 v7（迁移 007），保留既有 `call_turns`、`voice_assets` 与历史加密/明文字段读兼容；estómago 数据库升级至 v94（新增 `voice_call_opportunities` 表），历史消息/通话记录完全兼容。
- **底层真取消能力**：Core HTTP `AbortSignal`、Volc bidi `CancelSession`、Local TTS `cancel → cancelled`、oído `POST /v1/analyses/{id}/cancel` 均完整保留并用于硬挂断、显式舍弃与超时回收。
- **模型主动软结束（A11）**：`POST /v1/calls/:id/hangup-request` 继续走 `drain → linger`，与用户硬挂断严格分离。

---

## 3. A01–A24 验收矩阵（诚实分层口径）

| 编号 | 验收项 | 分层状态 | 验证证据 / 备注 |
|---|---|---|---|
| **A01** | 双入口首音 | 🟢 代码/协议通过 · 🟡 待真机 | 通话：`call-session-v3.test.ts`（11520B 精确补发一次，不重不漏）；语音条：`useEstomago.ts` 核查手动终止与 `start(1000)`。真机麦克风首音待实测。 |
| **A02** | 思考停顿 | 🟢 协议/单测通过 · 🟡 退化模式 | `call-session-v3.test.ts` 覆盖 2/4/6s 续说、明确等待（排除转述）、半句悬停、3s/8s 分档、finalizing 撤销。 |
| **A03** | ASR 修订与换流 | 🟢 协议/单测通过 | `call-session-v3.test.ts`（`draft` revision 单调、idle roll 换流保留真实重复内容、建连失败重开一次）；`providers-and-environment-v3.test.ts`（腾讯按 `index` 替换）。 |
| **A04** | 假起声与环境人声 | 🟢 空转写通过 · 🟠 旁人声待裁定 | 空草稿超时作废记 `asr_empty` 不进模型（`call-session-v3.test.ts`）；远场旁人声依赖浏览器 AEC，无声纹隔离（见第 7 节）。 |
| **A05** | A/B 连续插话与 FIFO | 🟢 前后端单测通过 | `call-session-v3.test.ts`（A/B 与 A/B/C/D 连续插话 FIFO、零 `core.cancel`）；E 前端 38 项单测含暂停冻结游标与续播。 |
| **A06** | 模型执行与播放分离 | 🟢 协议/单测通过 | `output-and-lifecycle-v3.test.ts`（TTS 挂起时模型正文流读完并释放模型锁）；`call-session-v3.test.ts`（`playback_report` 精确传片段进度）。 |
| **A07** | 流读取与预算 | 🟢 协议/单测通过 | `output-and-lifecycle-v3.test.ts`（高/低水位准入、仅终态回执不锁死水位、6 句全失败不死锁）。 |
| **A08** | 播放完成证据 | 🟢 前后端单测通过 | `output-and-lifecycle-v3.test.ts`（单调/防倒退/旧 attempt 隔离/`partial`/`unknown`）+ E 前端 AudioWorklet 真实渲染尾帧才发 `drained`。 |
| **A09** | 明确舍弃与失败 | 🟢 协议/单测通过 | `call-session-v3.test.ts`（“别说了”只弃旧音频不取消模型，“他说别说了”不弃）；`output-and-lifecycle-v3.test.ts`（部分断流留有效前缀不重播）。 |
| **A10** | 硬挂断与迟到回调 | 🟢 前后端单测通过 | `call-lifecycle-v3.test.ts`（在途模型+TTS 真取消、迟到结果不出声、`ended` 只发一次）；E `dial.ts` `DELETE` 调硬挂断。 |
| **A11** | 软结束与继续说话 | 🟢 协议/单测通过 | `call-lifecycle-v3.test.ts`（drain 后 linger，期内开口撤销，到期 `model_hangup`，期内用户硬挂断立即结束）。 |
| **A12** | 接通/拒接/结束通知 | 🟢 跨仓单测通过 | S `call-session-v3.test.ts` + E `call-events-and-triggers-v3.test.ts` + `missed-call-opportunity.test.ts` + `dial-request-flow.test.ts`。 |
| **A13** | 主动发言门禁 | 🟢 跨仓单测通过 | S `call-lifecycle-v3.test.ts`（开场落 `call_turns`、忙碌不抢话、排队取消、无自聊循环）+ E `voice-stream.ts` `proactive_opportunity`。 |
| **A14** | 环境真实覆盖 | 🟢 信号级通过 · 🟠 语义类未验证 | O `test_environment_analysis.py`（3/3 信号级连续背景+短突发）+ S `providers-and-environment-v3.test.ts` + `voice-design-v3.test.ts`。真实语义分类器未接入。 |
| **A15** | 环境隔离与过期 | 🟢 跨仓单测通过 | S 播放污染标记 + 挂断真取消 O 任务；E `CallEnvironmentStore` TTL 过期与挂断清空，不独立触发模型回合。 |
| **A16** | 实际采集能力 | 🟡 待真机验收 | 浏览器 `getUserMedia` / AudioWorklet / 设备热插拔（4007）已有前端单测与协议覆盖，需 iPhone/桌面实机验收。 |
| **A17** | 本地与火山隔离 | 🟢 单测 + 实测通过 | `localTtsConfigurationIssues` + `voice-design-v3.test.ts` 验证缺项/不支持直接拒错、零回退火山；火山配置与单测保持完整。 |
| **A18** | 全局推理槽与取消 | 🟢 单测 + 本机实测通过 | `tts-scheduler.test.ts`（5/5：语音条+电话片段+声音设计单槽调度、通话优先、排队/运行双超时）+ 本机 Breeze 实测零 409 冲突、取消释放 313ms。 |
| **A19** | 本地合成与完整性 | 🟢 单测 + 本机实测通过 | `providers-and-environment-v3.test.ts`（奇数块对齐、`complete/truncated/unconfirmed`）+ 本机 Breeze 实测 6 组样本全部 `complete`、`piece_end(eos)`。 |
| **A20** | 语气与声音档案 | 🟢 技术链路实测通过 · 🟡 待人耳审美 | 本机实测完成：设计(201)→参考 WAV 持久化→档案落盘→重启清空缓存→`/rebuild`(200)→`/preview`(200, 5.12s)；耳语/笑意方向产生可测声学差异（-28.22 vs -24.71 dBFS）。音色好听与否待用户试听。 |
| **A21** | 本机实时共存 | 🟢 本机实测通过 | M6 24 GiB 与现役 Qwen4B/O/S/E 并行运行 Breeze MLX：RSS 1.46 GiB，空闲内存 61%→43%，热态 TTFB 242–325ms，长短句 RTF 0.874–0.902 (<1.0)。 |
| **A22** | 气泡真交互 | 🟢 组件测试通过 · 🟡 待真机触屏 | E `CallBubble` Pointer Events 自由拖动、无吸边、不中断会话测试通过；真机触屏手感待实机验证。 |
| **A23** | 正式入口与退役 | 🟢 跨仓验证通过 | 退役 Siren 自带实时通话演示页与 E 旧路由 `voice-call.ts`/`missed-calls.ts`；全部正式通话与语音消息均命中新链路。 |
| **A24** | 归档、历史与上下文 | 🟢 单测通过 | Siren 迁移 v7、estómago 迁移 v94 均兼容历史数据；开场话轮与用户话轮统一落 `call_turns` 并关联 `segments[]`；E `supervisor.ts` 不再向开场回合错注“她刚对你说的话”。 |

---

## 4. A→B 连续插话与 FIFO 实证轨迹（§20.6）

由 `tests/call-session-v3.test.ts`（`A 播放中她说 B`、`下一次用户话轮带上"已生成 vs 实际听到"的事实`）与前端 `useCallSession` 单测共同锁定的状态轨迹：

1. **A 生成并开始播放**：用户回合 `in_A` 交棒生成 `response_id = A`，拆为片段 `A:1`、`A:2`、`A:3`；`A:1` 下发完后，客户端已播完 `A:1` 并在播放 `A:2` 中途（同时 `A:2` 合成在途）。
2. **她开口说 B（普通插话）**：客户端检测到近端起声，发送 `input_start(in_B, onset_pos)` 与 `playback(paused, reason="user_speaking")`，AudioWorklet 立刻暂停并冻结 `A:2` 采样游标。
   - **关键不变量**：服务端 `core.cancel` 调用次数 = `0`，`output_discarded` = `0`，`A` 的模型流与 `A:2/A:3` 合成保持存活。
3. **B 思考与停顿**：用户停顿期间 `HandoffController` 按四档耐心规则保持 `in_B`（如 `thinking_wait` / `explicit_wait`），不提前切碎；期间 `A` 仍在后台完成剩余文本读取（不阻塞）。
4. **B 交棒（`action: "resume"`）**：服务端下发 `input_committed(in_B, turn_id=B, action="resume")`，向宿主 `/v1/chat/stream` 附带 `playback_report: [{ responseId: A, segmentsTotal: 3, segmentsDrained: 1, partial: { sequence: 2, playedSamples: half, totalSamples }, unplayedFrom: 3, discarded: false }]`。
5. **A 原位续播 → B FIFO 衔接**：前端收到 `resume` 后从冻结游标继续播完 `A:2` 剩余采样与 `A:3`；服务端输出队列严格按 FIFO 下发完 `A:1..3` 全部 PCM 后再下发 `B:1..n`（`order.slice(0, firstB).every(id => id === A)` 且 `order.slice(firstB).every(id => id === B)`）。

---

## 5. 本机 Breeze TTS 2 MLX 实测与 Smart Turn v3 隔离评估

### 5.1 Breeze TTS 2 MLX 实测数据（M6 24 GiB，共存现役 Qwen4B / oído / Siren / estómago）
- **锁定基线**：服务端 `da4265fcaf4e971e6629120fd07908f145282c64` + `0001-piece-end-event.patch`；模型 `Shoof/Gust-Breeze-TTS-2-MLX-Realtime` @ `928d97bb7404a6b7d2b68dbea0e08cdff4712450`。
- **冷启动与内存**：冷启动至 `/health` 就绪约 90s（须常驻回环进程，不可按通话冷拉）；进程 RSS 稳定 **1.46 GiB**（1,525–1,534 MB），整机可用内存 61% → 43%，现役服务无 OOM/抖动。
- **合成性能（全部 `completeness: "complete"`）**：
  - `designVoice`：4,134 ms 生成 4,560 ms 音频（RTF 0.907）；`encodeVoice`：714 ms。
  - 短句首热（16 字，平静）：TTFB 589 ms，RTF **0.988**，RMS -27.66 dBFS。
  - 短句耳语（15 字，`轻声温柔，放慢一点`）：TTFB **242 ms**，RTF **0.902**，RMS -28.22 dBFS。
  - 短句含笑（18 字，`含笑轻松，带点笑意`）：TTFB **243 ms**，RTF **0.893**，RMS -24.71 dBFS（较耳语声压变化 +3.5 dB）。
  - 长句（49 字）：TTFB **325 ms**，总耗时 8,736 ms / 10,000 ms 音频，RTF **0.874**，块间隔均值 68 ms / 最大 196 ms。
  - 中途真取消（2 块后 abort）：cancel → `cancelled` 释放槽位 **313 ms**，下一句恢复正常（RTF 0.918）。
  - `TtsScheduler(1)` 并发串行：语音条与通话片段严格串行，零 `409 busy`。
- **关键修复**：测试中发现 `LocalTtsProvider.closeAndWait` 在正常 `done` 后也空等 `cancelTimeoutMs`（3000ms），已修复为仅在 `signal?.aborted` 时等待 `cancelled` 回执（正常关闭降至 <5ms）。
- **测试结束后状态**：临时回环进程已停止并经 `pgrep` 确认无残留。

### 5.2 `pipecat-ai/smart-turn-v3` 隔离评估结论
- **许可与规格**：BSD-2-Clause（无 LiveKit `v0.4.1-intl` 的许可限制）；架构为 Whisper Tiny 编码器 + 线性分类头（约 8M 参数，CPU int8 ONNX ~8 MB / fp32 ~31 MB，单次 CPU 推理约 12–50 ms，支持 23 语种含中文）。
- **核心架构结论**：Smart Turn v3 是**纯音频（audio-only）韵律/声学端点判断器**，不读文本，**无法区分语义/引语差异**（例如“等一下，我想想” vs “他让我等一下”）。
- **落地建议**：后续若接入，只适合作为 `HandoffController` 的**辅助声学停顿置信信号**（与文本规则或轻量中文语义判定组合），**不能单独替代语义判定**。因此本批保持 `handoff_degraded: true` 如实上屏，不虚报已具备语义交棒能力。

---

## 6. 配套切服与回滚手册（未执行，仅供获批 `"切生产"` 后使用）

> **重要禁令**：Siren 升 v3 协议后以 `4008` 拒绝 v2 客户端；**严禁单独升级 Siren 或单独升级 estómago 前端**，三仓必须按序配套切换。

### 6.1 切服前检查与备份
1. 确认所有三仓位于待切 commit，且无未决用户对话正在进行。
2. 对 SQLite 生产库执行 `VACUUM INTO` 热备份并跑 `PRAGMA quick_check`：
   - Siren `data/siren.db`（切服后自动升至 v7）
   - estómago `chat.db`（切服后自动升至 v94）及既有其他库
   - oído 数据库（本批无 schema 变更，仍纳入同批备份基线）
3. 核对 `.env` / 配置：
   - 保留既有 `VOLC_*` 凭据不动（默认继续走火山，或获批后再切 `REALTIME_TTS_PROVIDER=local` 并拉起常驻 Breeze 回环进程）。
   - 若开启环境观察：在 oído 启 `environment_analysis` 并设 `OIDO_SIREN_AUTH_TOKEN`，在 Siren 设 `ENVIRONMENT_ENABLED=true`、`OIDO_BASE_URL`、`OIDO_SIREN_AUTH_TOKEN`。

### 6.2 推荐切换顺序
1. **先切 oído**（向后兼容：新增 `environment` profile 与 `siren` principal，不影响既有 est 深听）→ 验证 `/health`、`/ready` 200。
2. **再切 estómago Host + Web（已构建 `apps/web/dist`）**（向后兼容旧通话记录，新增 `/v1/call-events`、v94 迁移、v3 前端客户端）→ 验证 `/live`、`/ready` 200。
3. **最后切 Siren**（构建 `apps/server/dist`，升库 v7，启用 v3 WS 协议）→ 验证 `/health` 200、前端刷新加载新 bundle 后打通一通真实测试电话。
4. （可选，待用户试听拍板后）启动常驻 `siren-local-tts`（`127.0.0.1:8793/8794`，待 `/health` 200 约 90s）再把 Siren TTS provider 切为 `local`。

### 6.3 回滚策略
- **配置级回滚（Local TTS → Volc / 关闭环境观察）**：将 `REALTIME_TTS_PROVIDER`/`ASYNC_TTS_PROVIDER` 切回 `volc`、`ENVIRONMENT_ENABLED=false` 重启 Siren 即可秒级回退（火山 Key 全程未动）。
- **整批代码回滚**：按相反顺序切回上一 release 目录（Siren → estómago → oído），并用切前 `VACUUM INTO` 备份恢复 `siren.db`（v6）与 `chat.db`（v93）。

---

## 7. 待用户裁定与未验证边界
1. **待裁定（交接单 §4.0 #6）**：远场旁人声误归属当前仅依赖浏览器 AEC，未接入声纹/说话人分离门禁——请确认是保留现状并在界面明确说明限制，还是另立专项补本地声纹门禁。
2. **待用户试听拍板（A20）**：本机 Breeze TTS 2 MLX 合成样本已保存在本次会话 scratch 目录（6 组 WAV），音色质感与语气自然度需你亲自试听决定是否切为线上音色。
3. **外部凭据未实测**：腾讯云实时 ASR（`TENCENT_ASR_*`）与火山真实在线调用本批未消耗线上配额。
4. **真机未实测**：iPhone Safari / 外放回声、真实手机首音采集、蓝牙耳机断开 `4007` 与气泡触屏拖动需切服或隔离局域网真机验收。
5. **环境语义分类未实测**：oído 当前仅产出信号级声学事件（持续背景 + 短突发精确时刻），不含“猫叫/车流/远处人声”真实音频分类器。
6. **oído 仓库一处既有预存失败**：`tests/security/test_fourth_reaudit_regressions.py::TestFourthReauditT02::test_cleanup_never_deletes_live_asset_object` 在我方未改动区域既有失败（`assert 1 == 0`），按范围规则未触碰，如实记录。
