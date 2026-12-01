# Siren 架构说明

> Siren 是对方的耳朵和嘴巴，不是第二个对方。

## 1. 定位

Siren 是独立语音能力层，只负责：

- ASR（批量 / 流式）
- TTS（批量 / 流式）
- 异步语音消息（语音条）
- 实时语音通话（WebSocket）
- 音频资产管理（R2 / SQLite）
- MCP 语音工具

它**不负责**：对方人格、长期记忆、Agent 决策、身份、主聊天历史真源、业务级工具调用逻辑。

```
                    Peer Core
          人格 / LLM / 记忆 / 对话 / 工具
                        │
            ┌───────────┴───────────┐
       Async Voice             Realtime Call
        Voice MCP                WebSocket
       Batch ASR/TTS          Stream ASR/TTS
            └───────────┬───────────┘
                  Siren Voice Core
```

## 2. 单进程部署

语音业务由一个 Node 进程（`apps/server`）承载，模型推理可使用单独的本机进程。主要入口如下。

| 能力 | 入口 |
|---|---|
| REST | `/v1/voice/*`、`/v1/calls` |
| MCP（Streamable HTTP） | `POST /mcp` |
| 实时通话 | `/ws/call/:callId` |
| Health | `GET /health` |
| 资源代理（本地存储模式） | `/v1/assets/*` |
| Web（唯一入口页资源） | `/assets/*` |

Cloudflare Tunnel：`voice.example.invalid → http://127.0.0.1:8790`。

## 3. Monorepo 模块

| 模块 | 职责 |
|---|---|
| `packages/contracts` | 全部跨模块协议（Provider 接口、RealtimeVoiceProvider、WS 消息、MCP schema、事件） |
| `packages/audio` | PCM/重采样/时长/WAV 工具 |
| `packages/telemetry` | 结构化日志（credential 词段脱敏 + 指标白名单）+ 延迟采集 |
| `packages/storage` | SQLite（voice_assets / call_sessions / call_turns）+ R2 / 本地对象存储 |
| `packages/core-bridge` | 对接Peer Core（HttpCoreBridge / MockCoreBridge） |
| `packages/providers/tencent-asr` | 腾讯实时 WS 和极速版录音文件识别 |
| `packages/providers/local-asr` | Siren 的电话与语音条识别适配器和本机 Qwen3-ASR MLX 推理进程 |
| `packages/providers/local-eou` | 只提供本机声学端点概率的工作进程 |
| `packages/providers/local-tts` | Breeze 合成及音色配方映射 |
| `packages/providers/volc-asr` | 火山批量（auc one-shot）+ 流式（v3 sauc 大模型）识别 |
| `packages/providers/volc-tts` | 火山批量合成 + v3 双向流式（bidirection）合成 |
| `packages/providers/elevenlabs-tts` | ElevenLabs 可替换 TTS（显式格式映射 + /stream 流式） |
| `packages/providers/mock` | 开发 / 测试 Mock |
| `packages/voice-core` | VoiceService、CallSession、状态机、切句、Filler、Token、配置、InputTurn、OutputEngine、CascadeRealtimeProvider |
| `apps/server` | Fastify应用、REST/WS/MCP、OAuth注册/授权/可靠撤销、维护者授权管理 |
| estómago `apps/web/react` | 正式通话前端的候选采集、唯一播放队列和媒体回执 |

## 4. 通话职责和模型选择

| 阶段 | 正本及实际行为 |
|---|---|
| 采集与播放 | estómago 前端持续采集 16 kHz 单声道，上传有位置的 PCM 和声学事件。普通开口在协商的 duck 模式降低输出增益，真实播放游标继续前进。明确暂停才冻结游标，明确舍弃才终结指定的音频计划。 |
| 输入与交棒 | Siren 的 `InputTurn` 持有同一逻辑输入的音频、供应商分句及修订。各流按其边界合并，文字、分句身份、时间或稳定状态变化推进 revision。只有 `HandoffController` 能决定进入收尾；本人核验和最终文本确认后才提交一次。 |
| 声纹与环境 | oído 持有本人模板、声纹核验及环境分析证据。通话开启声纹核验时，Siren 缓存首段及续说的原始采样，oído 在每次请求内给出按位置排列的归属证据。Siren 用同一组本人区间驱动 ASR、交棒和正式原声归档。环境保留其独立证据与有效期。 |
| 语义端点 | 首选本机 CPU LiveKit v1.1-mini。Siren 在 VAD 的停顿起点同时获取声学证据与流式转写。mini 只读取最近最多 2 秒有效 PCM 及本轮自首次起声的采样数，使用模型随附的语言阈值。明确等待与明显未完成表达受保护。 |
| 对话与输出 | estómago 拥有用户消息、同会话执行顺序、工具与模型正本。Siren 以稳定回复/分段标识调度合成和真实播放回执。旧音频可在新轮生成时继续播，前序流封口并到达播放终态才解除顺序屏障。 |

默认识别引擎为本地 Qwen3-ASR-1.7B MLX，电话流和语音条共用权重。LiveKit 负责交棒，Breeze 负责合成。声线必须绑定可重建的本地档案。Mariposa 的 Qwen Embedding 承担 Recall，estómago 的 EmbeddingGemma 承担图文索引。实际在线选路见运行中的 Siren 健康接口。

单条识别结果可以修订。同一条供应商流内可用后续音频修订临时文字；云连接因长静音滚动后，旧流封存的前缀仍由旧流负责。分句、物理流关闭与用户交棒分别结算。用户音频较早结束但提交回执仍在途时，协议使用提交采样截止位置去重并认领真正的新语音。

自然停顿时，本机端点不可用会保留输入。主动点静音时，前端停麦，Siren 收齐截止位置前的声纹证据及 ASR 终稿后提交已说内容。终稿明确要求等待时保留同一输入，解除静音后继续。可选云端对照须单独授权上传与费用。电话中 Sol 继续由宿主抑制。独立工作进程只负责声学推理或 TTS，共享的业务调用仍由一个 Siren 通话 owner 驱动。

## 5. 数据

- SQLite（`data/siren.db`，WAL）：`voice_assets`（message_id 唯一索引支持幂等）、`call_sessions`、`call_turns`。
- 对象存储：配置 R2_* 时用 Cloudflare R2（private + presigned URL）；否则回退本地磁盘 `data/objects/`，通过 `/v1/assets/*` 的 HMAC 签名 URL 代理，访问模型与 R2 一致。
- Object Key：`voice/{YYYY}/{MM}/{conversation_id}/{message_id}/{asset_id}/audio.{ext}`及仅投递元数据的meta.json。filler位于fillers/{profile}/{category}，manifest记录来源与完成态。
- 通话可归档用户原声、回复音频和分段播放事实。端点的推理请求仅保留短期内存；环境原声和可限期查回的去音频摘要由 oído 各自收口。

## 6. 安全

- 浏览器永远拿不到 `VOLC_ACCESS_TOKEN` / `ELEVENLABS_API_KEY` / `R2_SECRET` / `CORE_API_TOKEN`。
- 受保护语音API接受静态Bearer/OAuth；web/login、OAuth发现/授权按各自门控。OAuth客户端管理仅静态维护者token；签名资源独立验证。生产缺token/签名密钥拒绝启动。
- 实时通话必须 `POST /v1/calls` 换短生命周期 token（默认 120s），WS 握手只认 call_id + token；conversation / voice profile 在创建时冻结进 token，握手参数不可改写。
- 日志脱敏（v1.1）：按 credential 词段精确匹配（camelCase 归一化），延迟指标白名单（llm_first_token_ms / token_count / input_tokens / output_tokens / max_tokens）不误伤，真实 token 类字段全部 `[redacted]`；文本内容默认不落日志（`LOG_TRANSCRIPTS=false`）。
- 上传走 UUID 临时文件 + 大小限制 + 用后即删 + 启动清扫；对象 key 与资源路由均有路径穿越防护；multipart 音频格式按文件 part 自身 mimetype 推断。

## 7. 生命周期

启动：加载 `.env` → 建目录 → 清理过期临时文件 → 生产配置校验（Mock 禁入生产）→ 打开 SQLite（自动迁移）→ 监听。

关停：SIGINT/SIGTERM → `CallCenter.shutdown()`（逐会话 destroy：取消 ASR/LLM/TTS）→ Fastify close → SQLite close。

## 8. 数据与运行边界（1012）

SQLite新正文/转写/供应商音色ID字段加密，旧明文只兼容读取不自动迁移；data_unreadable明确失败且不覆写原密文。新meta不重复存正文，音频本体与历史备份不在字段加密范围。密钥轮换与历史迁移必须独立可恢复维护。

OAuth撤销立即内存拒绝并等待串行原子写完成才应答；文件损坏/不可读使初始化失败，首次无文件允许初始化。删除/回滚状态文件会改变安全状态，运维不得把它当无损重置。本设计为单进程，不宣称多实例或断电恢复验收。

真机外放回声、本人声纹阈值与实际云端识字质量按手机和有授权样本独立验收。
