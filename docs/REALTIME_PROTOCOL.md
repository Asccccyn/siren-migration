# Siren 实时通话协议 v3

协议版本为 `3`（`WS_PROTOCOL_VERSION = 3`），定义见 [websocket.ts](file:///Users/owner/Projects/siren/packages/contracts/src/websocket.ts)。

旧协议 v2 客户端不再兼容：握手 `ready.protocol !== 3` 或未声明 `continuous_capture: true`、`playback_cursor: true` 时，服务端立即下发 `{"t":"error","code":"unsupported_protocol",...}` 并以关闭码 `4008` 断开，绝不悄悄回落到旧的半双工取消语义。

## 1. 五维独立状态模型

v3 将 v2 中混在一起的单枚举 `state` 拆为五个互相独立的状态维度：

1. **通话生命周期（`CallLifecycle`）**：`idle | active | ending | ended | error`。整通电话的生死；迟到回调凭通话代次全部失效。
2. **用户回合（`InputState`）**：`idle | speech | thinking_wait | explicit_wait | finalizing | verifying | committed | cancelled | failed`。代表一次最终交棒；多次停顿与多条 ASR 识别流可同属一个 `input_id`；`verifying` 期间回合仍保持开放，若她开口可随时撤销核验并无缝续说。
3. **模型执行（`ModelExecState`）**：`idle | queued | running | finalizing`。权威在宿主 estómago；Siren 只持有本通话发起执行的投影。
4. **输出计划（回复 → 片段 / attempt）**：每个 `response_id` 按句拆为有序片段 `segment_id`（`${response_id}:${sequence}`），每次合成尝试有独立 `attempt_id`；重试换 `attempt_id`，不换片段身份。模型流读取与播放完全解耦。
5. **播放（客户端设备事实）**：客户端单播放器（AudioWorklet）持有真实播放游标（单位恒为输出采样帧，默认 24kHz），通过 `playback*` 帧上报，服务端只保存投影。

## 2. 建立、音频与关闭码

- `POST /v1/calls` 必填 `conversation_id`（可选 `hotwords[]`、`initiator`、`voice_profile`），签发短效 `token` 与 `/ws/call/:callId?token=...`。预签 token 不占并发槽，实际 WS 建立会话时占位。
- **上行二进制帧**：PCM16 / 16kHz / mono，通话期间**持续发送**（包括char播放期间），服务端维护环形预录缓存（默认 1200ms），按客户端 `onset_pos` 补回起声前引导音（默认 300ms）后实时续接 ASR，零重复、零漏帧。
- **下行二进制帧**：PCM16 / 24kHz / mono（每帧真实采样率以紧邻前一条 `pcm` JSON 头为准），每帧 20ms。
- **关闭码**：
  - `1000`：正常结束（用户硬挂断或模型软结束 linger 到期）
  - `4001`：无效或已吊销 token
  - `4002`：同一 `callId` 重放
  - `4004`：非法消息（Zod 运行时校验失败）
  - `4005`：WS 发送背压超限
  - `4006`：活跃并发通话数达到上限
  - `4007`：客户端采集设备丢失（`capture.event = "lost"`，如耳机断开）
  - `4008`：客户端协议版本或必需能力不支持

## 3. 握手与媒体就绪

Client → Server：
```json
{"t":"ready","protocol":3,"capabilities":{"continuous_capture":true,"playback_cursor":true}}
```

Server → Client：
```json
{
  "t": "ready",
  "protocol": 3,
  "audio": { "input_rate": 16000, "output_rate": 24000, "format": "pcm16" },
  "capabilities": { "server_handoff": true, "segment_playback": true, "server_floor_control": true },
  "vad": { "confirm_ms": 200, "short_burst_ms": 80, "unvoiced_after_ms": 300 },
  "handoff_degraded": true,
  "playback_no_progress_ms": 15000
}
```

- `vad` 仅下发声学起声与有声指示参数，**不再下发 `end_silence_ms`**；客户端永不自行按静音计时结束回合。
- `handoff_degraded: true` 表示当前未接入语义交棒模型，服务端按耐心退化规则工作，前端必须如实提示。
- `playback_no_progress_ms` 由服务端统一下发（暂停期间客户端冻结看门狗）。
- 客户端麦克风与播放节点就绪后发 `capture(started)` 与 `media_ready(output: "ready" | "blocked")`。只有收到 `media_ready` 才算真正接通，Siren 向宿主投递 `connected` 事件并开放开场话轮机会（`trigger.kind = "call_opening"`）；超 `MEDIA_READY_TIMEOUT_MS` 仍未就绪则通话按失败收口。

## 4. 消息清单

### Client → Server（文本帧）

| 消息 `t` | 关键字段 | 语义 |
|---|---|---|
| `ready` | `protocol`, `capabilities` | 协议协商 |
| `capture` | `event: started\|ended\|lost\|gap`, `capture_id`, `pos`/`from_pos`/`to_pos` | 采集代次、缺口与设备丢失上报 |
| `media_ready` | `capture_id`, `output: ready\|blocked` | 媒体通道就绪；决定是否真正接通及 `output_ready` 事实 |
| `input_start` | `input_id`, `onset_pos` | 起声提示；服务端打开回合、按 `onset_pos` 从环形缓存补发前导音频 |
| `voice` | `input_id\|null`, `voiced`, `pos` | 有声/无声指示（不等于提交） |
| `mute` | `muted`, `pos` | 静音切换；开启静音时如有已说内容则按当前内容交棒一次，解除静音不补发静音期间音频 |
| `playback` | `state: playing\|paused\|idle`, `reason?`, `pos` | 播放总状态上报（如 `user_speaking` 暂停） |
| `playback_progress` | `response_id`, `segment_id`, `attempt_id`, `played_samples`, `unplayed_ms` | 单调播放进度与本地未播水位（ms） |
| `playback_drained` | `response_id`, `segment_id`, `attempt_id`, `played_samples` | 片段真正播放完毕（最后一个采样已送出设备渲染） |
| `playback_failed` | `response_id`, `segment_id`, `attempt_id\|null`, `played_samples`, `code` | 客户端解码/设备渲染失败 |
| `hangup` | — | **用户主动挂断 = 硬终结** |
| `ping` | — | 心跳保活 |

### Server → Client（文本帧）

| 消息 `t` | 关键字段 | 语义 |
|---|---|---|
| `ready` | `protocol`, `audio`, `capabilities`, `vad`, `handoff_degraded`, `playback_no_progress_ms` | 握手响应 |
| `state` | `state` (`CallLifecycle`) | 通话生命周期切换 |
| `input_opened` | `input_id` | 服务端已接纳该输入回合 |
| `floor` | `action: pause\|resume`, `input_id`, `reason?` | 服务端发言权控制（`server_floor_control: true`）：确认有效语音/本人身份后才发 `pause` 暂停播放，作废/确认旁人时发 `resume` |
| `input_state` | `input_id`, `state` (`InputState`), `reason?` | 回合状态（含 `thinking_wait` / `explicit_wait` / `finalizing` / `verifying`） |
| `draft` | `input_id`, `revision`, `text` | 替换语义的当前草稿快照；`revision` 单调递增 |
| `input_committed` | `input_id`, `turn_id`, `text`, `action: resume\|discard` | 交棒完成；告知前端继续播旧回复（`resume`）还是显式舍弃旧回复（`discard`） |
| `model_state` | `state` (`ModelExecState`), `response_id?` | 模型执行状态投影 |
| `reply` | `response_id`, `text`, `emotion?` | 模型正文文本快照 |
| `pcm` | `response_id`, `segment_id`, `sequence`, `attempt_id`, `rate`, `bytes` | 紧随其后的一帧 PCM16 二进制音频头 |
| `segment_end` | `response_id`, `segment_id`, `attempt_id`, `total_samples`, `completeness` | 片段音频下发结束，附真实总采样数与完整性（`complete`/`truncated`/`unconfirmed`） |
| `segment_failed` | `response_id`, `segment_id`, `attempt_id\|null`, `code`, `played_prefix_valid`, `retry_attempt_id?` | 片段合成失败；已下发有效前缀不整句重播，未出声失败可同 provider 有限重试一次并换 `retry_attempt_id` |
| `output_discarded` | `response_id`, `reason` | 该条回复的未播音频已显式舍弃 |
| `output_end` | `response_id`, `state: completed\|partial_failed\|discarded\|cancelled`, `unplayed_segments?` | 回复输出终态 |
| `metrics` | `metrics` (`TurnLatencyMetrics`) | 单轮延迟指标 |
| `notice` / `error` | `code`, `message`, `input_id?` | 提示与错误 |
| `pong` | — | 心跳应答 |

## 5. 核心语义约定

### 5.1 唯一交棒控制器与耐心退化规则
- 交棒只由服务端 `HandoffController` 决定。停顿 2/4/6 秒续说仍归属同一 `input_id`，ASR 长静音超 `ASR_IDLE_ROLL_MS` 可无缝换流续接，只交棒一次。
- 退化四档（`RulesEndpointJudge`，`degraded = true`；**语义未完与明确等待优先于句末标点**，省略号/冒号/逗号/顿号及“因为……”“我觉得……”等均按未说完处理，且在 ASR `final` 终稿到达后二次复核）：
  1. **明确等待**（如“等一下，我想想”“让我想想”，只检末分句并排除“他让我等一下”等转述）：进入 `explicit_wait`，不因静音强发，直到她续说或明确结束。
  2. **明显未说完**（连词/半句悬停如“我想说的是因为”“因为……”）：进入 `thinking_wait`，到点重评不强发。
  3. **强完整证据**（ASR 分句已 `definite`、语义完整且句末标点收尾）：约 `HANDOFF_COMPLETE_SILENCE_MS`（默认 3000ms）后进入 `finalizing`。
  4. **未知/未定稿草稿**：约 `HANDOFF_UNCERTAIN_SILENCE_MS`（默认 8000ms）后进入 `finalizing`；空草稿超过 `HANDOFF_EMPTY_CANCEL_MS`（默认 2000ms）作废并记 `asr_empty`。
- `finalizing` / `verifying` 期间她重新开口，立即撤销本次交棒或中止在途声纹核验，延续同一 `input_id` 且不丢 PCM。

### 5.2 候选起声与发言权分离、只暂停不取消、严格 FIFO 与显式舍弃
- 协商 `server_floor_control: true` 后：前端检测原始起声只发 `input_start` 候选并持续上传，**不立即停播**；服务端在确认有效文本与（开启本人声纹门禁时的）`owner` 身份后下发 `floor(pause)`，客户端才暂停播放并冻结游标（`playback(paused, reason:"user_speaking")`）。开启本人声纹门禁时，`bystander` 与 `unknown`（含 `no_enrollment`/`too_short`/超时）均禁止提交为本人输入。
- B 交棒时默认 `action: "resume"`：前端从冻结游标处续播 A；输出队列对未封口的前序回复施加严格 FIFO 栅栏，B 仅在 A 的全部片段进入顺序后依次下发（不会出现 `A1 → B1 → A2` 串序）。
- 仅当 B 为针对当前被打断回复的明确舍弃指令（如“别说了”“这句不用继续”，排除临时暂停“停一下”及否定/转述/讨论）时，交棒带 `action: "discard"`：始终作用于队头正在播/被打断的旧回复 A（绝不误弃已排队的 B），仅取消 A 的剩余未播 TTS 片段并下发 `output_discarded(A)`，**不取消模型执行**，且等模型流自然收口后完整落库。
- 单条回复结算完毕后立刻释放完整 `ResponsePlan` 与实时指标对象，仅保留有界摘要环。
- 下一次发往宿主的 `/v1/chat/stream` 可附 `playback_report[]`（片段粒度：已播完段数、部分播放采样数、未播起始段、是否舍弃），绝不按时长伪造逐字已听文本。

### 5.3 片段化输出与水位准入
- 模型文本经 `normalizeTtsScript` 提取表达指示（如 `[笑]`、`（轻声）`），动作标签不送入发音；未知标签移除并记录；纯动作片段跳过合成。
- 模型流读取器同步暂存待合成文本，永不阻塞等待播放或 TTS 水位；TTS 合成按客户端未播水位（`PCM_HIGH_WATER_MS` / `PCM_LOW_WATER_MS`）受控推进，客户端开始出声/排空分别如实上报 `playback(playing)` 与 `playback(idle)`，即使未发 `playback_progress` 也会在收到 `playback_drained` 时扣除已收口时长，避免水位锁死。

### 5.4 用户硬挂断 vs 模型软结束
- **用户挂断**（WS `hangup` 帧或 `POST /v1/calls/:id/hangup`）：**硬终结**——前端立刻停采停播（含授权未挂接前的麦克风轨），服务端立刻中止 ASR、TTS、声纹核验、环境观察（含按 `scope_key`/`idempotency_key` 取消 oído 临时资产）、并经 `POST /v1/chat/stream/cancel` 通知宿主定向中止该通话在途与排队模型轮，发送 `ended` 事件并关闭 WS（`1000`），绝不进入 linger。
- **模型主动挂断**（`POST /v1/calls/:id/hangup-request`）：保留 A11 软结束（`drain → linger`，默认 15s；linger 内她开口则撤销，到期以 `model_hangup` 结束）。
