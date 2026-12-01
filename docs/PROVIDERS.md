# Provider 说明

所有 Provider 通过 `@siren/contracts` 的接口隔离，业务层不感知供应商：

```ts
interface AsrProvider { transcribe(input, signal?): Promise<TranscriptResult>; createStream(options, handlers): Promise<AsrStream> }
interface TtsProvider { synthesize(request, signal?): Promise<TtsAudioResult>; synthesizeStream(request, signal?): AsyncIterable<PcmChunk> }
```

选择由环境变量控制：
- 实时识别默认使用 `local`，文件识别随 `ASR_PROVIDER` 选择。已有环境显式设置的 `ASR_BATCH_PROVIDER` 优先，切换两条入口时应一并核对。显式 `disabled` 可暂停对应识别。
- `ASYNC_TTS_PROVIDER` 与 `REALTIME_TTS_PROVIDER` 默认使用 `local`。生产合成为本机 Breeze，显式火山选路会在装配时报告配置错误。
- 档案必须匹配实际 TTS 链路，绝不自动跨供应商复用音色 ID，也绝不从 `local` 静默回退到 `volc`。

开发环境缺少凭据时（除显式选择 `local` / `tencent` 必须 fail-fast 外）回退 Mock 并打警告；**生产环境直接拒绝启动**（`SIREN_ALLOW_MOCK_IN_PRODUCTION=true` 只豁免 mock provider 一组，不豁免 token / 签名 / R2 完整性检查）。

实时通话侧统一经 `RealtimeVoiceProvider` 边界：`CascadeRealtimeProvider` 组合「流式 ASR + 流式 TTS」并显式声明 `inputSampleRate / outputSampleRate`；所有 TTS 推理（电话片段、语音条、声音设计、试音）共享全局 `TtsScheduler`（`local` 强制单推理槽，电话片段优先级高于语音条，活动通话期间声音设计自动排队等待）。

## 本地 Qwen3-ASR

默认使用 Qwen3-ASR-1.7B 的 MLX 8 位权重。Mac 上在独立 Python 3.12 环境安装 `packages/providers/local-asr/requirements.txt`，下载 `moona3k/mlx-qwen3-asr-1.7b-8bit` 的版本 `22c8abe6a6772122dda5905967d7496d1d3e8dd2`，用该环境运行 `python packages/providers/local-asr/worker.py --model <本机权重目录>`。推理只读取本机文件，默认监听 `127.0.0.1:8796`。Siren 的 `/health` 返回实际选用的两路 provider、引擎名和 `local_asr.ready`。

电话将连续采样和已有个人热词交给本地模型，同一识别流的临时全文可随后文更新。Siren 仍负责各流合并、最终交棒和一次提交。语音条按原入口接收录音并在转码后运行文件识别。两路共享单线程模型实例。识别失败或超时的话轮保留结果码，原声不上架。

## 本地 LiveKit v1.1-mini 端点

首选组合在 `.env.example` 中显式选择本地实时与文件 ASR、`HANDOFF_JUDGE=local`、普通开口降音以及本地 Breeze。已有部署仍须核对正在运行的环境和声音档案，再决定发布。

本机端点使用 `packages/providers/local-eou/worker.py`，模型随官方 `livekit-local-inference==0.3.0` 安装在独立 Python 3.12 环境。Siren 从固定回环地址调用，默认端口 8795。工作进程启动时预热一次，单进程同一时刻执行一次推理；忙时返回 503。每个请求只在内存中持有短音频。挂断和续说会撤销该通话的请求。已进入原生 CPU 算子的短计算可运行至本次返回，迟到结果无提交权。正常常驻进程可继续服务下一通。

```sh
python3.12 -m venv ~/Projects/siren-local-eou/venv-0.3.0
~/Projects/siren-local-eou/venv-0.3.0/bin/python -m pip install -r packages/providers/local-eou/requirements.txt
~/Projects/siren-local-eou/venv-0.3.0/bin/python packages/providers/local-eou/worker.py --port 8795
```

`GET /health/ready` 只查询已加载模型。Siren `GET /health` 的 `handoff.mode` 和 `handoff.ready` 可用于检查当前选路和就绪状态。`POST /v1/end-of-turn` 接收最多 32,000 个 16 kHz 单声道、PCM16 小端采样，类型为 `application/octet-stream`，`X-Turn-Samples` 表示从首次起声计算的总采样数，`X-Language` 用于读取随模型发布的阈值。响应包含固定模型身份、结束概率及阈值。工人不接收聊天文字，Siren 将该次证据绑定到当前输入、采集代次、草稿修订和停顿。来源见 [LiveKit 发布说明](https://community.livekit.io/t/we-just-released-livekit-turn-detector-v1-1-and-v1-1-mini/2602) 和 [官方采样适配](https://github.com/livekit/eot-bench)。

`HANDOFF_JUDGE=http` 为显式配置的文字判定服务。云端 LiveKit 完整版带音频及对话上下文，是独立质量对照选项。当前默认音频推理以回环地址为边界。切换供应商、上传私人录音和真实收费验收需另行授权。

## 本地 Breeze TTS 2 MLX（packages/providers/local-tts）

- **进程边界**：独立本地推理服务，仅监听本机回环地址（默认 `LOCAL_TTS_URL=http://127.0.0.1:8793`、`LOCAL_TTS_WS_URL=ws://127.0.0.1:8794`）。浏览器与手机绝不直连本地模型；配置校验强制拒绝非回环地址，并要求显式锁定 `LOCAL_TTS_SERVER_REVISION` 与 `LOCAL_TTS_MODEL_REVISION`，缺项直接报错，**永不静默回落到火山 TTS**。
- **锁定实现与模型**：
  - 服务端：`Shoofio/gust-breeze-tts-2-mlx-server` @ `da4265fcaf4e971e6629120fd07908f145282c64` + 本地最小补丁 `0001-piece-end-event.patch`（让 `breeze_infer/ws_server.py` 在每段结束时显式发出 `piece_end` 事件，包含 `reason: "eos" | "frame_limit" | "error"`、`frames`、`max_frames`）。
  - 模型权重：`Shoof/Gust-Breeze-TTS-2-MLX-Realtime` @ `928d97bb7404a6b7d2b68dbea0e08cdff4712450`（独立运行目录 `~/Projects/siren-local-tts/`，独立 `.venv` 69 个锁定依赖）。
- **协议与完整性语义**：
  - 合成走 WebSocket 事件流（PCM16 / 24kHz / mono）；支持跨网络块奇数残余字节的采样对齐。
  - `piece_end.reason === "eos"` → `completeness: "complete"`；`reason === "frame_limit"` → `completeness: "truncated"`；未收到 `piece_end` 而连接结束 → `completeness: "unconfirmed"`。
  - **真取消**：`AbortSignal` 触发时发送 `cancel` 并等待服务端回执 `cancelled` 后再释放槽位；正常 `done` 立即关闭连接，不附加等待延迟。
- **声音设计与持久档案**：
  - `VOICE_DEFAULT_PROFILE` 指定初始默认档案。`POST /v1/voice-profiles/{id}/default` 可选择已保存且有完整参考音频的 Breeze 档案，选择保存在档案目录的 `.default-profile`，重启后仍优先使用。新建通话和普通语音条采用所选档案，已签发通话继续使用其快照。`GET /v1/voice-profiles` 返回当前 `default_profile_id`。
  - 支持 `GET /v1/voice-profiles`、`POST /v1/voice-profiles/design`、`POST /v1/voice-profiles/:id/rebuild`、`POST /v1/voice-profiles/:id/preview`。
  - 声音设计生成的参考音频写入持久化 `VoiceAssetsRepository` + `ObjectStore`（不放 tmp），音色档案原子写入 `data/voices/<id>.json`（记录 `voice_design_recipe`、`reference_asset_id`、`server_revision`、`model_revision`）。服务端缓存清空后可通过 `/rebuild` 从参考资产恢复。
  - 表达归一化后的 `direction` / `emotion` 映射为中文表达指令透传给本地服务端；动作标签不进入发音正文。
- **单推理槽调度**：`LOCAL_TTS_SLOTS=1`，所有合成入口统一经 `TtsScheduler` 串行排队，避免并发触发服务端 `409 busy`。
- **实测基准（M6 24 GiB，与现役 Qwen4B / oído / Siren / estómago 共存）**：冷启动约 90s（建议作为常驻回环进程运行），RSS 稳定约 1.46 GiB，热态首包 TTFB 242–325 ms，长短句 RTF 0.874–0.902（< 1.0），中途取消释放耗时 313 ms。音色听感/审美需由用户试听拍板。

Breeze 朗读台词支持原生 `(chuckles)` 和 `(laughs)`。有明确笑意指示时，独立的“噗”会转换为轻笑。引述字音和词内的“噗通”按原文。设计参考文本记录实际送入模型的台词。

## 腾讯云 ASR（packages/providers/tencent-asr）

- **定位**：显式选择的云端 ASR Provider（实时电话流 + 录音文件极速版语音条转写），与火山凭据完全隔离（`TENCENT_ASR_APP_ID` / `TENCENT_ASR_SECRET_ID` / `TENCENT_ASR_SECRET_KEY`）。选择 `ASR_PROVIDER=tencent` 时三项缺一即拒绝启动，不静默切回火山。获得数字 AppID 后，使用有 ASR 权限的子用户密钥。SecretKey 仅在创建时可见。[腾讯云语音识别接入](https://cloud.tencent.com/document/product/1093/54362)
- **实时协议（v2 WebSocket）**：默认 `wss://asr.cloud.tencent.com/asr/v2/{appId}`。签名原文按原始键值字典序计算 HMAC-SHA1，传输 URL 单独做 URL 编码（与官方 SDK `format_sign_string`/`sign` 一致）；等待应用握手 `code=0` 回执后按音频时间节流补发 6400 字节分包，按 `result.index` 与 `slice_type`（含同文本 `1→2` 稳定性变化）上报快照，`end` 后仅在收到 `final=1` 时记完整结束，提前关闭或超时按 `degraded`/`failed` 透传原因；支持连接级 `hotword_list`（权重裁剪至 `1–11`）及表级 `TENCENT_ASR_HOTWORD_ID`。
- **语音条批量转写（录音文件识别极速版 `asr/flash/v1`）**：默认 `TENCENT_ASR_BATCH_URL=https://asr.cloud.tencent.com/asr/flash/v1`，随 `ASR_PROVIDER=tencent` 自动启用（也可用 `ASR_BATCH_PROVIDER=tencent|disabled` 显式覆盖）。
- **验证状态**：官方 SDK 中文热词签名向量、握手回执前零 PCM、同文本稳定态切换、异常关闭降级/失败及批量文件识别已通过本地隔离协议测试；**生产切换与真实腾讯云在线验收须另行授权执行**。

## 历史火山 ASR 适配器（packages/providers/volc-asr）

> **隔离与保留原则**：生产现有 `VOLC_API_KEY` / `VOLC_APP_ID` / `VOLC_ACCESS_TOKEN` 完整保留、不可删除或改名；作为当前生产默认链路及显式切换时的独立 Provider，绝不作为 `local` 的静默兜底。

- **批量**：`POST {VOLC_ASR_BATCH_URL}`（默认 `https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash`），Header `X-Api-App-Key` / `X-Api-Access-Key` / `X-Api-Resource-Id`（默认 `volc.bigasr.auc_turbo`）/ `X-Api-Request-Id` / `X-Api-Sequence: -1`；成败看响应头 `X-Api-Status-Code=20000000`。
- **流式**：大模型流式识别 v3 `wss://openspeech.bytedance.com/api/v3/sauc/bigmodel`（支持 `VOLC_API_KEY` 单头鉴权或双件套）。partial 覆盖式更新；`definite=true` 的 final 只提交一次；支持热词注入。
- 旧适配器的两项真实供应商测试默认跳过，现役生产装配不接受火山。

## 历史火山 TTS 适配器（packages/providers/volc-tts）

- **批量**：`POST {VOLC_TTS_URL}`（API-key 单钥账号经双向流式聚合等价实现）。
- **实时**：v3 双向流式 `wss://openspeech.bytedance.com/api/v3/tts/bidirection`，支持多路复用与 session 级 `CancelSession(101) → SessionCanceled(151)` 真取消。
- **声音复刻音色**：复刻音色（`S_` / `saturn_` 开头）须与 `VOLC_TTS_RESOURCE_ID=seed-icl-2.0` 或 `seed-icl-1.0` 匹配；系统音色须与 `seed-tts-2.0` / `volc.service_type.10029` 匹配。

## ElevenLabs（packages/providers/elevenlabs-tts）

- 批量格式显式映射：`mp3 → mp3_44100_128`；`wav/pcm → pcm_{rate}`；不支持的采样率抛 `unsupported_format`。
- 流式：`/v1/text-to-speech/{id}/stream` + AbortSignal 透传。

## Mock（packages/providers/mock）

- `MockAsrProvider`：可脚本化 partials/final/connectFailures/failEnd；记录 `hotwords` 与字节计数。
- `MockTtsProvider`：按文本长度生成正弦 PCM（60ms/字）；支持故障注入与 AbortSignal 真取消。

## 取消与统一调度

批量 TTS、流式 TTS、声音设计、试音均统一经过 `TtsScheduler` 并接收 `AbortSignal`；排队等待期限（`TTS_QUEUE_TIMEOUT_MS`）与推理执行期限（`TTS_RUN_TIMEOUT_MS`）分别计量。排队取消立即落定，运行中取消等待前驱真正释放槽位后再放行后续任务。

批量 ASR（`transcribe` 的 `signal`）是调用方取消：语音条转写的客户端断开经 `VoiceService` 直达 provider，在途的转码与供应商请求立即中止，迟到的结果不写回。供应商已受理的远端计算是否停止不在本服务控制范围。
