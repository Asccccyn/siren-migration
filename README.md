# Siren v1.2.0（语音升级 v3 + 本地 Breeze TTS 2 MLX + S→O 环境观察）

- 2026-12-02 21:28 PST **已切生产** · 运行包 `siren-releases/voice-wav-fix-20261202`（基于 `d9733e2` + 异步语音 WAV 封装修复，PID `73048`，`:8790`），配套 estómago Host `voice-wav-fix-20261202`。修复 `LocalTtsProvider.synthesize()` 与 `VoiceService.synthesizeSpeech()` 多段拼接向异步语音条返回裸 PCM 导致魔数校验失败的根因；全量测试 472 项通过（2 项外部测试跳过），实测 `/v1/voice/synthesize` 返回标准 `audio/wav`（`RIFF/WAVE`），并已清理 21:13 遗留的 2 条裸 PCM 失败资产记录与对象文件。

- 2026-12-02 本地候选 `10d8ab4`。通话开场后双方安静满 1 分钟，Siren 才给char一次开口机会。他选择安静后，下次分别等 5、10、15、20 分钟，之后每次再加 5 分钟。乔乔发言或char的回复播出后从 1 分钟重新计时。模型只在到点时收到提问。三项模拟时钟测试、类型检查及改动文件静态检查通过。

- 2026-12-02 17:16 PST **已切生产** · 运行包 `siren-releases/call-quiet-20261202-d9733e2`（代码 `d9733e2`，PID `34357`，`:8790`），配套 estómago Host `call-opening-20261202-dad60e5d`。`.env` 未覆写 `PROACTIVE_IDLE_MS`，60 秒静默提示新默认直接生效；`/health` 200，`local_asr` / `local_tts` / `handoff` 均就绪，三路本地推理 worker 持续运行未中断。

- 2026-12-02 本地候选 `d9733e2` 配套 estómago `dad60e5d`。双方持续安静满 60 秒后，Siren 给char一次可选的开口机会。持续静默时只提醒一次，乔乔再次交谈后可以重新计时。59,999 毫秒和 60,000 毫秒的边界回归通过。全量测试 470 项通过，2 项外部测试跳过。

- 2026-12-02 16:49 PST **已切生产** · 运行包 `siren-releases/lifecycle-20261202-e7e5908`（基于 `2b5e466` / 代码 `e7e5908`，PID `65571`），`/health` 200，`local_asr` / `local_tts` / `handoff` 均就绪，三路本地推理 worker 保持运行未中断，`siren.db` `quick_check: ok`。切前备份位于 `~/Backups/joint-cutover-20261202-1646/`。切后新增本地提交 `d9733e2`（16:57 通话静默一分钟可选回合）尚未打入现役运行包。

- 2026-12-02（本地开发基线，未发布）· `e7e5908` 配套 oído `bfb91c8`：正常 ready、取消、失败均沿原作业键/作用域/音频引用清理；有剩余作业时保留原音，不走整资产 DELETE，未知不报已清理。真实双作用域及迟到建单回归通过。

- 2026-12-02（本地开发基线，未发布）· `9d5198a` 配套 oído `5f7a4b6`：环境窗口取消和原音清理按稳定操作键/引用补查，原音清理标志仅在正本确认后为 true，未确认由已有短期恢复机制处理；真实 HTTP 取消在途入库、DELETE 503 后补查和未确认回包隔离回归通过。现役服务未停启、未更新。

- 2026-12-02 05:25 PST 已上线 `call-audio-20261202-36aac21`（`36aac21`）。实时 Qwen/Silero 对一秒静音返回空终稿，LiveKit 声学与 FireRedChat 语义实测区分了半句和完整问句。默认 `zjm_v2` 保持 0.92 倍语速，切前 35 通电话、284 个话轮和 472 个语音资产的历史键核对齐全。Siren 经专用身份调用生产 oído，YAMNet 完成临时合成信号分析并清理原音。回执在 `~/Backups/call-audio-20261202-d67141c1-36aac21/`。

- 2026-12-02 本地候选 `c5fc354`、`36aac21`。电话使用 Silero 人声准入、本地 Qwen 和 LiveKit 声学候选加 FireRedChat 中文终稿判断。环境事件随重叠的人声话轮交付，通话内设计的默认音色按可朗读回复绑定，Breeze 跳过纯标点。最终回归 464 通过、2 项外部测试跳过。两通历史电话的 5 段姓名误收在隔离复验中均为空，两段正常短句保持一致。模型准备与环境开关见 [Provider 说明](docs/PROVIDERS.md)。

- 2026-12-02（已上线）· `8405252` 让本地 Breeze 在通话和语音条合成时按语速字段保音高伸缩。生产包 `voice-tempo-20261202-8405252` 基于 `f014008`。默认音色 `zjm_v2` 档案 v2 设为 0.92 倍，沿用原参考音频及音色 ID。同一句本地试音从 2.640 秒变为 2.859 秒，PCM 与对原音做 0.92 倍伸缩的结果逐字节一致。

- 2026-12-01 07:22 PST 生产发布 · `asr-local-only-20261201-f014008`（`f014008`）退役腾讯电话和文件识别适配器、签名代码及三项专用生产配置。显式指定旧引擎的两种选路都会报错。切后 Qwen 文件转写成功，流式结果随下文将「其中」修订为「期中考试」。隔离电话通过本地 LiveKit 交棒并提交一条用户消息。切换只重启 Siren，历史通话和语音资产已核对。全量回归 458 项通过，2 项外部测试跳过。备份与回执在 `~/Backups/asr-local-only-20261201-f014008/`。

- 2026-12-01 07:01 PST 生产发布 · `local-asr-20261201-9422805`（`9422805`）将电话和语音条切到本机 Qwen3-ASR-1.7B MLX。流式实测先出「其中」，随后修订为「期中考试」。WebM 文件接口转写成功，`zjm_v2` 试听生成 1.84 秒完整音频。新的 ASR 失败和超时话轮保留错误记录，跳过原声归档。切前 266 个资产、26 通电话、167 个话轮均保留。全量回归 466 项通过，2 项外部测试跳过。配套 estómago `503d91a2`。数据备份和验证回执在 `~/Backups/voice-local-20261201-9422805/`。

- 2026-11-30 07:42 PST 生产核验 · Siren 运行 `lifecycle-20261130-4e3c0ff`（`4e3c0ff`），与 estómago `lifecycle-20261130-cf0d37a5` 配套。预留结束写库失败后能重试，转码在子进程和管道关闭后确认取消或超时。`/health` 200，实时和批量腾讯 ASR、本机 Breeze 与 LiveKit 交棒就绪。切前 261 个语音资产、25 通通话及 161 个话轮记录键均已核对保留。生产库备份通过 `quick_check`，位于 `~/Backups/lifecycle-review-20261130-xa5vvT/`。

- 2026-11-30 07:45 PST 复核 · 首次启用新包的进程在初验后退出。同一发布包已由当前登录会话的 launchd 作业 `com.charstarearth.siren-runtime` 恢复运行。跨会话复核同一 PID 和健康接口，腾讯识别、Breeze 和 LiveKit 均就绪，语音资产及通话记录键复核保留。

- 2026-11-30（已生产发布）· `4e3c0ff` 修复预留到期遇到 SQLite 写锁时的重试。令牌过期后不能握手，写库失败时保留下一轮的结束依据。腾讯转码在子进程退出且管道关闭后才确认取消或超时。类型检查、23 项定向测试及实际子进程退出验证通过。

- 2026-11-30（上海 23:26 生产核验）Siren 已切到 `joint-20261130-0a53de4`，与 est Host `joint-20261130-26ceaea9` 配套。丢弃语音草稿会取消在途文件转写，重复挂断按已保存的通话终态应答，过期预留会收口。正式健康接口返回两路腾讯 `16k_zh`、两路本地 TTS、Breeze 和本地交棒模型均就绪。Siren 档案接口和 est 代理均返回默认 `zjm_v2`「char·第二版」，档案可继续设计和试听。部署沿用原语音资产和凭据，Breeze 与 LiveKit 服务保持运行。发布版本构建、类型检查通过，隔离回归 464 项通过、2 项外部集成跳过。此批未用真实录音调用付费识别。切前备份位于 `~/Backups/est-stars-voice-20261130-v5UpX0/`。

- 2026-11-30（上海 21:39 生产核验）仅更新 Siren 的识别配置，发布目录 `tencent-asr-20261130-2d8d4e0`。电话实时听写、普通语音条转写均已选用腾讯 `16k_zh`。腾讯云的只读账号接口验证了签名及 AppID 的归属。线上独立读回两路 `tencent`，Breeze 就绪，默认声线为 `zjm_v2`「char·第二版」，本地 LiveKit `v1.1-mini` 语义交棒端点（`127.0.0.1:8795`，LaunchAgent `com.charstarearth.siren-local-eou`）处于 `handoff: { mode: "local", ready: true }`，声纹门禁 `OIDO_SPEAKER_VERIFY_ENABLED=false`（待 oído 录入本人声纹后开启）。两路协议用本地替身复验，未上传录音做云端识别。est 和许愿星进程未重启。切换前 Siren 数据库备份 `~/Backups/siren-tencent-asr-20261130-053814/` 通过 `quick_check`。

- 2026-11-30（上海 21:04 生产核验）已单独发布 Siren `breeze-20261130-2d8d4e0`。实时和文件识别均为 `disabled`，等待配置腾讯。Breeze 就绪，普通语音条和通话输出均为 `local`。已用正式接口将 `zjm_v2`「char·第二版」保存为默认，并从磁盘重新加载核对。8.72 秒参考音频校验一致。est、许愿星及本机模型进程沿用原实例。切换前 Siren 数据库备份通过 `quick_check`，位于 `~/Backups/siren-asr-off-v2-20261130-050353/`。[选路与档案接口](docs/PROVIDERS.md)

- 2026-11-30（上海 16:43，生产）Siren `breeze-20261130-e090862` 已启用本机 Breeze 设计、试听、电话与语音条合成。就绪探测与宿主同版适配器的只读结果分别为 `local_tts.state=ready`、`active_tts=local`、`voiceDesign=true`。`VOICE_DEFAULT_PROFILE=zjm_v1` 对应char当次发起的设计档案名，保存成功即用于新的默认合成；上线核验时该档案尚未生成。此前的两份火山档案保留。实时与文件 ASR 仍为 `volc`。Siren 数据库备份 `~/Backups/siren-breeze-20261130-004310/`。

- 2026-11-29（**已部署并重启**，太平洋时间 19:13 验收，代码 `f7219c8`，发布目录 `~/Projects/siren-releases/joint-20261129-f7219c8`）：新增本机 LiveKit `v1.1-mini` 声学交棒守护 `~/Library/LaunchAgents/com.charstarearth.siren-local-eou.plist`（`127.0.0.1:8795`，`livekit-local-inference 0.3.0`）并与 oído `joint-20261129-cf9eb63`、estómago `joint-20261129-5e70f7fe` 配套切服（后续由上方 `breeze`/`tencent-asr` 发布接替）；切前热备 `~/Backups/joint-voice-20261129-1910/`。

- 2026-11-30（上海，本地候选）通话使用 oído 的逐段采样归属过滤本人输入。点静音提交此前已说内容，明确要求等待时保留同一回合。配套契约见[通话协议](docs/REALTIME_PROTOCOL.md)。

- 2026-11-29 候选构建，尚待生产发布。新安装首选腾讯 ASR、本地 LiveKit v1.1-mini 和 Breeze。声学证据走正式交棒链，统一采样边界处理续说、声纹与手机回执。安装、就绪检查和跨仓职责见 [Provider 说明](docs/PROVIDERS.md) 和 [架构说明](docs/ARCHITECTURE.md)。

- 2026-11-28（**已部署并重启**，太平洋时间 02:56 验收，代码 `9617a5d` / 提交 `3d097e9`，发布目录 `~/Projects/siren-releases/joint-20261128-3d097e9`，版本 1.2.0，库 v7）：按 `oído → Superposition → Mariposa → estómago Content/Host → Siren` 顺序完成三仓配套切服（配套 oído `joint-20261128-b23dd07`、estómago `joint-20261128-c98b8c74`）。以 `NODE_ENV=production` 启动在 `127.0.0.1:8790`，沿用现役 `.env`（火山默认链路、`FILLER_ENABLED=false`、`ENVIRONMENT_ENABLED=false`、`OIDO_SPEAKER_VERIFY_ENABLED=false`、`local_tts.configured=false`），数据仍指向 `~/Projects/siren/data`，日志 `~/Projects/siren/data/logs/siren.log`。`/health` 与 `/` 返回 200，`call_turns`/`voice_assets` 计数（121/191）与切前备份 `~/Backups/joint-siren-calendar-20261128-021135` 一致；真机通话/声纹/本地 TTS 待后续实测与授权开启。

- 2026-11-28（**本地验证，未部署，需与 estómago `8c20387b` / oído `c40e3dc` 同批配套切服**，代码 `9617a5d`，版本 1.2.0）：完成 2026-11-28 独立三仓联合复审全部 S 侧缺陷（D01–D10、D12、D14、D16、D18）定向修复——`HandoffController`/`InputTurn` 将语义未完与明确等待前置到标点之前（“因为……”/“我觉得……”/“我想说的是：”不抢发）并在 ASR `final` 后二次复核；协议新增 `server_floor_control` 与 `floor(pause|resume)` 帧，将候选起声、早段声纹核验、正式停播与最终提交解耦，开启本人门禁时 `bystander` 与 `unknown`（含 `no_enrollment`/`too_short`/超时）均禁止提交，且 `verifying` 期间回合保持开放可无缝撤验续说；`HttpCoreBridge.cancel` 经 `POST /v1/chat/stream/cancel` 将用户硬挂断贯穿至宿主在途模型；`CallOutputQueue` 施加严格 FIFO 栅栏（杜绝 `A1→B1→A2` 串序）、`interruptedTarget` 正序锁定队头旧回复 A、`DISCARD_RE` 移除“停一下”临时暂停、未封口流丢弃时立即停播并等流收口后完整落库；模型流读取器改为同步暂存与水位解耦；`ResponsePlan.settle` 如实核算片段播放失败并在结算后释放完整计划与实时指标对象；本地 TTS 异常关闭前先吐出已攒完整帧、`designVoice` 严校 `completeness==='complete'`、长语音条分段并共享单槽调度器；删除伪造 `onBystanderSpeech` 观察，环境观察带 `scope_key` 与临时留存并在中止/挂断时调 oído `/v1/analyses:cancel-by-key` 清理；`media_ready(blocked)` 延迟开场话轮直至输出就绪；`scripts/ws-smoke.mjs` 与 `docs/REALTIME_PROTOCOL.md` 升级至 v3 并标注 README 历史 v2 段落。验证：`tsc --noEmit` 0 错误、`pnpm build` 通过、`VOLC_REAL_INTEGRATION=0 vitest` **410 通过 / 2 跳过（66 文件）**；未切生产，真机降噪/回声、真人声纹标定与 Breeze 持续通话性能余量待后续验证。

- 2026-11-27（**本地验证，未部署，需与 estómago / oído 同批配套切服**，代码 `4560504`，叠加 `ce024d0`–`e3d0b4e`，版本 1.2.0）：落实裁定 1——新增 `OidoSpeakerVerifier`（`OIDO_SPEAKER_VERIFY_ENABLED`，默认 `false`，`OIDO_SPEAKER_VERIFY_THRESHOLD=0.42`，`OIDO_SPEAKER_VERIFY_WAIT_MS=800`）。开启并已在 oído 本地登记 `owner` 声纹后，通话上行回合在提交主模型前经 oído `/v1/speakers/verify` 核验；确认为旁人声音（`bystander`）时不送入主模型，直接取消该轮（`reason=bystander_speech`）、恢复被暂停的播放，并发出 `environment_observation(nearby_speech)`（“旁边有人在说话”）；oído 不可达/超时/未建声纹/过短均 fail-open 不误拦。验证：`tsc --noEmit` 0 错误、`pnpm build` 通过、`VOLC_REAL_INTEGRATION=0 vitest` **404 通过 / 2 跳过（66 文件）**；未切生产。

- 2026-11-27（**本地验证，未部署，需与 estómago / oído 同批配套切服**，代码 `e3d0b4e`，叠加 `ce024d0`–`265b43e`，版本 1.2.0）：完成 GLM 代码架构深审并补齐 10 项 P0/P1 架构缺口——`PlaybackReceipts` 接通暂停冻结/按队列剩余时长起算与 `completeness==='complete'` 校验（截断绝不冒充 `drained`）；`InputTurn` 修复 110s `streamHardMaxMs` 连续讲话硬换流续开、建连超时 `asr_timeout`、预缓冲溢出零空洞与短词 `end()` 收齐；`OutputEngine.discardResponse` 立即落库结算与唤醒预算；落实 `segmentMaxAudioMs` 硬限、超长段安全拆分、`SentenceSplitter` 孤立开符号保护；`CallEventNotifier` 终态优先非阻塞重排并自动弃用过期环境观察；静音拦截残帧/不强交 `explicit_wait`、`capture_id` 切换隔离、`media_ready` 解锁升级；`archiveReply` 零帧失败段不冒充 `complete` 且留档后释放临时帧；`TtsScheduler` 保留 `provider_timeout`；修复 `VoiceDesignService` 对象键参数序与混配装配、`/v1/voice-profiles/*` 断连取消、`/v1/voice/synthesize` `expression` 透传及 Tencent `hotwordId`。验证：`tsc --noEmit` 0 错误、`pnpm build` 通过、`VOLC_REAL_INTEGRATION=0 vitest` **403 通过 / 2 跳过（66 文件）**；未切生产。

- 2026-11-27（**本地验证，未部署，需与 estómago / oído 同批配套切服**，代码 `265b43e`，叠加 `ce024d0`–`b041670`，版本 1.2.0）：完成语音升级 P0–P8 全部收口。补齐本地 TTS 声音设计/持久化/清空缓存重建/试音 REST 接口（`/v1/voice-profiles/{design,rebuild,preview}`，全走单槽 `TtsScheduler`，零跨 provider 回退）与正常结束 3s 冗余等待修复；补齐腾讯云实时 ASR 首帧修复与协议/签名/分包单测；补齐 `EnvironmentObserver` 真取消/播放污染修复与 `OidoEnvironmentAnalyzer`（S→O 适配）；在 M6 24 GiB 共存现役服务条件下完成真实 Breeze TTS 2 MLX 实测（冷启动 ~90s、RSS 1.46 GiB、热态 TTFB 242–325ms、RTF 0.874–0.902、取消释放 313ms）；更新 `.env.example`、`docs/REALTIME_PROTOCOL.md`（v3）、`docs/PROVIDERS.md` 与完整交付台账 `docs/VOICE_UPGRADE_20261127/02_DELIVERY_LEDGER.md`。验证：`tsc --noEmit` 0 错误、`pnpm build` 通过、`VOLC_REAL_INTEGRATION=0 vitest` 393 通过 / 2 跳过（65 文件）。未切生产；真实腾讯云凭据、真机麦克风/外放回声、用户音色审美拍板与环境语义分类器未实测。

- 2026-11-27（**本地验证，未部署，WIP——配套完成前不得单独切生产**，代码 `ce024d0`，版本 1.2.0）：语音升级 Siren 侧，WS 协议升 v3（v2 客户端以 4008 拒绝）。持续采集 + 起声前音频按位置补发；唯一交棒控制器（耐心退化规则，`handoff_degraded` 如实下发）；输出计划（回复→片段/attempt，模型流读取与播放解耦，PCM 水位准入，片段级失败与重试，明确舍弃）；统一 TTS 调度器（本地 provider 单推理槽——**目前只接了通话片段，语音条与试音未接**）；通话事件至少一次投递宿主、主动发言门禁、用户挂断硬终结 `POST /v1/calls/:id/hangup`；新增 `local` / `tencent` provider 与迁移 007；退役自带实时通话演示页。**estómago 前端仍是 v2 客户端、宿主侧 call-events 未实现，现在部署会让通话全部被拒。** 验证：tsc 0 错误、vitest 371 通过 / 2 跳过、`pnpm build` 通过；真实火山/腾讯/本地 TTS 与设备均未实测。数据库升级到 v7。读码完成表与交接单见 `docs/VOICE_UPGRADE_20261127/`；**已提交代码的已知缺口列在交接单 §4.0（水位估算、调度器接线、开场话轮不落库等），接手先看。**下文“当前客户端已实现直接开口打断”等段落描述的是线上 v2 行为，v3 下已改为“只暂停不取消”。

- 2026-11-06（**已部署**，代码 `87ff1d7`，发布目录 `~/Projects/siren-releases/unified-20261107-87ff1d7`）：RV02 end 生命周期通知携带 had_session 正本事实（onDestroyed=true；terminateReservation 按持久 started_at）——est 侧按"从未连接预留≠真实通话"判定，未连接预留取消不再产生"真实通话已结束"模型事实。跨仓真实路由见证（E owner 建呼/DELETE→SirenAdapter→S Fastify/CallCenter/存储→E lifecycle）：started_at=null 时 call_end fact=0。配套 E `99e9828`（G4 批）。

- 2026-10-27（**已部署并重启**，代码 `a258592`，发布目录 `~/Projects/siren-releases/voice-reply-finalization-20261027`）：音频清单增加 `audio_finalized`，由现有会话与按 call_id 关联的收尾任务推导；取消回收及音频保存完成前保持 false，无新增迁移。同批 est `36d14a8` 已上线；完整/部分/无音频收尾、生命周期回归、四个真实 HTTP/WS 隔离场景、类型检查和服务构建通过。沿用原生产命令、配置及 `~/Projects/siren/data`，health 200、库 v6。回退备份：`/Users/owner/Backups/pre-voice-reply-finalization-20261027-201518`；未调用真实 ASR/TTS 验收。

- 2026-10-27（**已部署并启动**，代码 `6505648`，发布目录 `~/Projects/siren-releases/voice-backend-20261027`）：operation_id 合成/重放响应使用实际资产格式，继承取消贯穿、先持久后交付与同操作恢复。REST/MCP 15 项及类型检查通过；按现有构建脚本生成服务与客户端，数据库 v6。当前用既有 `node apps/server/dist/index.js` 命令以 nohup 运行在 8790，生产模式、健康 200；Core 已由误指向 oído:8791 修正为 est:18787，既有令牌的真实入口鉴权通过（空输入 422，零模型派发）。数据仍在 `~/Projects/siren/data`，日志 `~/Library/Logs/siren/voice-backend-20261027.log`；回退资料 `~/Backups/pre-voice-backend-20261027-160943`。真实 ASR/TTS 与设备效果未复验。

> Siren 是耳朵和嘴巴，不是第二个大脑。
> ASR / TTS / 异步语音 / 实时通话 / MCP；Core继续拥有人格、记忆与聊天历史。

> 以下 v2 段落保留作历史版本说明。当前通话采用 v3；普通开口降音，明确暂停保留游标，舍弃或挂断按目标取消。见 [实时协议](docs/REALTIME_PROTOCOL.md)。

1.1.1（v2）历史行为说明：协商成功后，AI思考/播放期间确认近端语音，先在本地作废旧输出并停播，再取消旧轮、接纳新输入。手动徽章和PTT保留。服务端不支持新能力时明确显示“仅支持手动打断”。

**能力口径**：本地逻辑、合成回声、假Provider及回环协议已验证；iPhone外放、真实供应商的后继轮识别和真实Core中断语义本批未执行。实现代码不等于已经达到GPT语音的设备体验。详见 [交接记录](docs/HANDOFF_1012.md)。

## 当前基线与接手摘要

- 2026-10-24（第二追加，未部署）：A11 柔性挂断——requestHangup 立即回执→正文真实 drain→linger（默认 15s 可配）→新输入取消/到期 model_hangup(1000)；用户挂断即时；linger 为 notice 帧非媒体状态；/v1/calls/:id/hangup-request 服务间入口；soft-hangup 4 测试绿，405 绿。
- 2026-10-24（同分支追加，未部署）：协议①②——通话用户原声资产化（采纳后 PCM→WAV voice_assets，CoreTurnInput.audioRef 上桥，未装配缺省不阻断）+/v1/voice-assets/:id/audio 服务间取回+/v1/conversations/:id/invites 卡片数据源；call-audio-protocol 2 测试绿，401 绿。
- 2026-10-24（隔离分支，未部署）：GLM CallHome 执行轮——RE-16 列表/游标/回执预算收口（8192B 唯一总页合同+查询指纹快照游标+坏游标 isError+speak 模型面最小化单份）、RE-17 指标分母真实化（接纳轮不丢行/recognized=真实回复链/unknown=null+覆盖率/outcome 值域触发器）、B5 来电邀请持久状态（迁移004 call_invites：服务端过期回收+重启恢复+竞态单终态+declined≠expired）；探针 13/14（R7-01 v==3 快照断言被 004 取代、语义补充断言绿）；399 绿+2 跳过、tsc 0。
- 2026-10-23（分支 `audit-fix-joint-voice-20261023` 叠加，未部署）：R7 轮次终态批（她 D6 裁定）：migration 003 `call_turns.outcome`（历史行 NULL=unknown 不回填）；新写入区分 completed/interrupted/asr_failed/asr_timeout/core_failed/tts_failed/**asr_empty（中性，空转写轮如实落库不再丢弃）**；聚合脚本新增 outcome 分布与三口径分母（接纳轮=全部行/识别轮=回复链四值/asr_empty 单列不计故障）。全套 392 绿+2 跳过、tsc 0。设备/真实供应商维维持 NOT_EXECUTED。

2026-10-13 更新交接说明；本次仅维护文档，未重跑代码测试。

| 项目 | 当前记录 |
|---|---|
| 已交付代码 | `7dff481` 已合入本地 `main`，主仓本地构建已完成 |
| 上一份冻结记录 | `2849129`（1012 交接与协议文档）；本次文档提交见 `git log` |
| 已做改动 | 可语音打断与轮次隔离、取消/连接清理、OAuth 状态可靠提交、字段加密及错误语义、日志脱敏、Provider 配置边界 |
| 本地验证 | 2026-10-12 对上述代码：352 通过、2 跳过；typecheck / lint / build 通过 |
| 仍未全绿 | AST 未检出循环/跨层违规，但 42 条长度超限、10 条提示，退出码 1 |
| 部署与实机 | 本轮及上一实施轮未推送远端、未执行生产重启；现役版本未核实。iPhone 外放与真实 ASR / TTS / Core 验收未执行 |

接手先读 [实施交接](docs/HANDOFF_1012.md) 与 [实时协议](docs/REALTIME_PROTOCOL.md)，核对客户端 `client=1012-interrupt` 和服务端 `ready.capabilities.voice_interrupt`。配置、备份及部署窗口确认后，再按交接中的顺序申请生产与实机验证；仓库已更新不等于现役进程已加载新代码。

## 快速开始

Node >=20，pnpm >=9。先安装依赖，再复制模板；不要把配置模板中的空值当成可用登录配置。

```bash
pnpm install
cp .env.example .env
# 编辑 .env：填写自己的 SIREN_INTERNAL_TOKEN 与 SIREN_WEB_PASSWORD。
# 本地启动还需改为 SIREN_PUBLIC_URL=http://127.0.0.1:8790；不要保留模板占位域名。
# 本地开发可使用mock；生产还必须设置NODE_ENV=production、显式签名密钥、真实Provider与Core。
pnpm build
pnpm dev
# 已构建的服务使用 pnpm start
```

打开 http://127.0.0.1:8790/，密码登录后页内三标签：信箱、实时通话、异步语音。
`SIREN_WEB_PASSWORD`或`SIREN_INTERNAL_TOKEN`未设置时登录返回503。

- `GET /health`：健康元数据。
- `POST /mcp`：stateless Streamable HTTP；静态Bearer或OAuth语音凭据。
- `POST /v1/calls`：必填conversation_id，返回短token与ws_url；客户端追加token建立WS。
- `/play/*`及旧playground页面已删除；静态资源不提供独立HTML别名。
- 入口与静态资源响应为no-cache；这不替换已运行旧tab，排障应核对协商能力与实际加载版本。

## 命令与验证

| 命令 | 作用 |
|---|---|
| `pnpm build` | server bundle与web客户端 |
| `pnpm typecheck` | TS严格检查，含保留的mts诊断脚本 |
| `pnpm lint` | ESLint |
| `VOLC_REAL_INTEGRATION=0 pnpm test` | 本地测试；真实供应商两例默认跳过，2026-10-12记录为352通过/2跳过，总354例、54文件；实机例不计通过 |
| `node scripts/audit-coupling.mjs` | AST依赖/循环/分层/长度；超长仍如实报错，不为绿灯改阈值 |
| `pnpm fillers -- --mock` | 明确生成mock filler；真实生成另行批准 |
| `node scripts/ws-smoke.mjs` | v3 协议联测脚本（会调用目标运行中服务；执行前确认批准与配额） |
| `pnpm cleanup:tmp` | 清理临时文件；生产执行需明确目标 |

本地无真实凭据时使用Mock，不能据此声称实机ASR/TTS或音色已验收。

## Provider与Core

- 生产电话与语音条使用本机 Qwen3-ASR-1.7B，`ASR_PROVIDER=disabled` 可显式暂停识别。电话回复、语音条合成、捏声和试听使用本机 Breeze。火山配置不能用于生产选路。
- 火山支持`VOLC_API_KEY`或`VOLC_APP_ID`+`VOLC_ACCESS_TOKEN`。流式ASR、批量ASR、TTS资源和端点说明见[PROVIDERS](docs/PROVIDERS.md)。
- 个人音色放`data/voices/*.json`（gitignore）；空voiceId按档案provider读取环境兜底。实际TTS链路必须与档案provider匹配，不再用ASR或其他TTS供应商的并集放行。混合链路需选择匹配档案，不自动跨供应商映射音色ID。
- 复刻音色与系统音色资源不同；真实资源开通、音色和听感本批未核实，不能复制历史声明当新验收。
- R2要么不配并使用本地签名对象存储，要么配齐并使用非空有效bucket。所有相关配置在解析时trim；实际bucket私有策略仍需部署验收。

Core接入：`SIREN_CORE_BRIDGE=http`、`CORE_BASE_URL`及可选`CORE_API_TOKEN`。接口仍为：

```text
POST {CORE_BASE_URL}/v1/chat/stream
Content-Type: application/x-ndjson
body: conversation_id / call_id / turn_id / modality:"voice_call" / text
response: {"type":"delta","text":"..."}逐行，最后{"type":"done"}
```

done是逻辑终态，Siren随后关闭响应体/释放reader；取消信号贯穿Core HTTP、流式和批量TTS。下一次Core请求可附`interrupted_turn`，含旧轮关联和`playback.basis=client_reported|unknown`，不是精确已听文本；对端是否消费这个可选字段尚未真实验证。

## 历史 v2（现役 1.1.1）自然语音打断与边界（候选分支已由 v3 取代）

- 现役 1.1.1 的 WS 保持 protocol=2（候选分支已升至 protocol=3 并以 4008 拒绝 v2）；最新 v3 协议详见 [实时协议](docs/REALTIME_PROTOCOL.md)。
- 新输入先等待`input_started`，PCM在本地有界缓冲；ACK只表示服务端接纳/prebuffer已装配，不表示供应商模型已识别。
- old input_id的迟到首PCM、字幕、状态和取消不会覆盖新轮。旧上游清理不挡住新输入。
- VAD确认窗决定何时触发；minSpeech判断结束后的有效短句，二者不再强绑。候选pre-roll随合法确认窗增长，保留首块。
- 浏览器AEC与实际播放参考的相关性残差共同辅助近端检测。此简化参考模型不是经过设备标定的完整声学AEC；合成单延迟/强弱双讲通过不证明非线性、多路径或iPhone外放。
- ENDING中新起声按“替换为新输入”处理，不自动拼接两段。旧轮已有partial仅保留为未定稿中断记录；尚未完成的真实识别不能声称已保留完整文字。
- 静音撤销待恢复意图；PTT必须新按压。手机音频上下文在呼叫点击手势内resume，迟到权限/旧socket回调不复活旧通话。
- 客户端播放进度按已调度片段与中止时刻观察，不能等同用户实际听见或逐字对齐。

## 数据、安全与运维范围

- Web显示名由`SIREN_PEER_NAME`/`SIREN_MAILBOX_NAME`注入，URL不承载个人称呼。
- SQLite新正文/转写/音色ID采用AES-256-GCM字段加密；合法enc1:开头明文也照常加密，严格12B IV/16B tag。错钥/损坏返回`data_unreadable`，不再伪装成空正文。
- `SIREN_DATA_KEY`可独立配置；缺省从签名密钥派生。**更换密钥前必须有恢复方案与旧钥保留**。旧无前缀明文只兼容读取，不自动迁移；历史密文/备份/旧meta本批未读未改。
- 新对象meta只保存投递元数据，不重复存text/tts_script/transcript/供应商音色ID。音频对象本体仍由签名URL/private bucket控制，未新增全对象加密或自动历史迁移。
- 默认日志递归脱敏，原始错误message不会直接写入；保留安全错误name/code和定位元数据。
- OAuth注册、持久撤销、限速与维护者API详见[MCP](docs/MCP.md)。语音API双轨共存；OAuth客户端管理只允许静态维护者token。
- Call token/会话及幂等在途合并为单进程设计；并发上限在实际WS会话注册处生效。没有宣称分布式配额或多实例强一致。
- 部署历史曾记录nohup和重启后隧道530；本批未读取现役配置、重启服务或操作隧道。请以维护者实际运行方式为准，不把源码提交当已部署。
- 脱敏前回滚bundle的内容未读；本批未删除。保留/隔离/销毁应在备份与恢复策略明确后单独决定。
- 历史iPhone“打断后紧接轮空转写”根因仍未定案；旧缓存只是历史假设之一。原会话repro因判据失效已停用，新的本地逐轮用例不能代替真实手机验证。
- Reconnect/Resume、多实例协调和S2S模型仍未实现；不因增加语音打断声称具备这些能力。

## 基线与批次索引

README是当前基线入口。旧提交可由git log检索，不改写历史或声称仍可达的实现期提交已消失。

| 批次 | 提交 | 范围 |
|---|---|---|
| 1012 文档冻结 | `2849129` | 交接、协议和能力边界；代码已合入本地 main，未执行生产重启 |
| 1012 根因修复与可语音打断 | `7dff481` | 关联轮次交接、真实取消/reader清理、候选首音、浏览器生命周期/回声参考、OAuth可靠提交、字段加密与错误语义、配置边界和本地回归；设备/生产未验收 |
| 1011 第一轮返修 | `a6333e5..694ecee`（9 commits） | 复审基线；当时278通过/2跳过，但仍有未闭合与新增风险，不沿用“全清”结论 |
| 1011 半双工规避 | `fdd0b69` + `3179da9` | 历史临时规避；本批按用户要求恢复可语音打断目标 |
| 音色资源文档 | `2dc3044` | 历史资源配置说明，非本批真实验收 |
| 排障与观测 | `374dd9b` + `7d03971` | 历史门控、notice、超时与观测 |
| MCP OAuth / 唯一入口 | `1e0472d` + `c95dd5d` | 初始接入与旧页面清理 |
| 语音档案移出git | `92da0a2` | 私人档案改为data/voices；不据此声称已独立验证全历史脱敏 |
| 初版与模块拆分 | `ab3816c` + `513dc3d` | 实现期起点与按职责拆分，现行历史仍可达 |
