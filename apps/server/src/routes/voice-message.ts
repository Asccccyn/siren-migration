/**
 * 异步语音 REST（规范第 14 节）：
 * POST /v1/voice/transcribe  multipart audio
 * POST /v1/voice/synthesize   JSON -> 音频字节
 * GET  /v1/voice/messages/:id
 * GET  /v1/voice/messages?conversation_id=...
 */
import { readFile } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { SIREN_EMOTIONS } from '@siren/contracts';
import type { AsyncVoicePipeline, SirenConfig, VoiceService } from '@siren/voice-core';
import { contentTypeFor, OperationFingerprintConflictError } from '@siren/voice-core';
import type { Logger } from '@siren/telemetry';
import { errorFields } from '@siren/telemetry';
import { ProviderError } from '@siren/contracts';
import { FieldDecryptionError } from '@siren/storage';
import { removeTmpFile, savePartStreamToTmp } from '../tmp-files.ts';

const synthesizeBodySchema = z.object({
  text: z.string().min(1).max(4000),
  tts_script: z.string().max(8000).optional(),
  voice_profile: z.string().min(1).max(64).optional(),
  emotion: z.enum(SIREN_EMOTIONS).optional(),
  /** 可选语气/表达方向（也兼容 direction 字段名） */
  expression: z.string().min(1).max(200).optional(),
  direction: z.string().min(1).max(200).optional(),
  speed: z.number().min(0.5).max(2.0).optional(),
  format: z.enum(['mp3', 'wav', 'pcm']).optional(),
  language: z.string().min(2).max(16).optional(),
  // A01（联合审计 2026-10-27）：调用方的稳定操作身份（如 est voice-say 操作键）。带此字段时
  // 合成先落持久资产再交付，同键重放/并发只合成一次；不带则保持原裸字节合同（独立 TTS 消费者不受影响）。
  operation_id: z.string().regex(/^[A-Za-z0-9:_-]{8,128}$/).optional()
});

const listQuerySchema = z.object({
  conversation_id: z.string().min(1).max(128).optional(),
  message_id: z.string().min(1).max(128).optional(),
  direction: z.enum(['user', 'assistant']).optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional()
});

export interface VoiceMessageRoutesDeps {
  config: SirenConfig;
  logger: Logger;
  voice: VoiceService;
  pipeline: AsyncVoicePipeline;
}

export function registerVoiceMessageRoutes(app: FastifyInstance, deps: VoiceMessageRoutesDeps): void {
  const { config, logger, voice, pipeline } = deps;

  app.post('/v1/voice/transcribe', async (request, reply) => {
    let tmpPath: string | null = null;
    let partMimeType = 'application/octet-stream';
    const fields: Record<string, string> = {};
    let saved = false;
    // 客户端断开=取消转写：响应在写完前关闭才算断开（正常结束同样触发 close，但 writableEnded 已真）。
    // 不监听 request close——请求体读完也会触发，不能据此停止识别。
    const cancel = new AbortController();
    const onClose = (): void => {
      if (!reply.raw.writableEnded) cancel.abort();
    };
    reply.raw.on('close', onClose);
    // P7（四仓审计 20261106）：最外层 finally 覆盖**全部**出口——解析早退（多文件 400、
    // 解析异常 413/400、缺文件 400）与 ASR 各出口统一清理落盘临时文件；removeTmpFile
    // 幂等（force+catch），与内层 finally 双删无害。不依赖两小时启动清残兜底请求收尾。
    try {
    try {
      // F04：必须在 parts 循环内消费/落盘文件流——先收集 part 再统一 toBuffer
      // 会让 busboy 缓冲写满后与消费者互等，256 KiB 起即挂起
      for await (const part of request.parts()) {
        if (part.type === 'file') {
          if (part.fieldname !== 'audio') {
            await part.toBuffer().catch(() => undefined); // 不接受的文件 part 也要消费，保持解析器前进
            continue;
          }
          if (saved) {
            await part.toBuffer().catch(() => undefined);
            await reply.code(400).send({ error: 'single_audio_file_only' });
            return;
          }
          saved = true;
          if (typeof part.mimetype === 'string' && part.mimetype) {
            partMimeType = part.mimetype;
          }
          const result = await savePartStreamToTmp(config.tmpDir, part.file, config.maxUploadBytes, '.upload');
          if (result.overflowed) {
            await reply.code(413).send({ error: 'audio_too_large' });
            return;
          }
          tmpPath = result.path;
        } else if (part.fieldname) {
          fields[part.fieldname] = String(part.value ?? '');
        }
      }
    } catch (error) {
      const name = (error as Error).name ?? '';
      const message = (error as Error).message ?? '';
      if (name === 'RequestFileTooLargeError' || /too large|limit|length|size/i.test(message)) {
        await reply.code(413).send({ error: 'audio_too_large' });
        return;
      }
      await reply.code(400).send({ error: 'invalid_multipart', message });
      return;
    }
    if (!tmpPath) {
      await reply.code(400).send({ error: 'audio_file_required' });
      return;
    }

    try {
      const buffer = await readFile(tmpPath, { signal: cancel.signal });
      // 读入内存后落盘副本即无用途：立即回收，不随识别在途占盘
      await removeTmpFile(tmpPath);
      if (buffer.length === 0) {
        await reply.code(400).send({ error: 'empty_audio' });
        return;
      }
      // P1-6：格式推断必须用上传文件 part 自己的 mimetype，
      // 不能用整个请求的 Content-Type（multipart/form-data 恒为 webm 兜底）
      const output = await pipeline.handleUserVoice({
        audio: buffer,
        format: fields.format ?? guessAudioFormat(partMimeType),
        language: fields.language || undefined,
        conversationId: fields.conversation_id || undefined,
        messageId: fields.message_id || undefined,
        voiceProfileId: fields.voice_profile || undefined,
        store: fields.store === 'true',
        signal: cancel.signal
      });
      await reply.send({
        text: output.transcript.text,
        language: output.transcript.language,
        duration_ms: output.transcript.durationMs,
        ...(output.asset ? { voice_message_id: output.asset.id } : {})
      });
    } catch (error) {
      if (error instanceof FieldDecryptionError) throw error;
      if (cancel.signal.aborted) {
        logger.info('transcribe_client_closed', {});
        await reply.code(499).send({ error: 'client_closed' }); // 连接已断，仅为结束 Fastify 回复
        return;
      }
      if (error instanceof ProviderError && error.provider === 'disabled') {
        await reply.code(503).send({ error: 'asr_unavailable', message: error.message });
        return;
      }
      if (error instanceof ProviderError && error.code === 'asr_failed') {
        // P6 §10.2：provider 失败不静默——脱敏分类入日志（errorFields 白名单 + 短消息）
        logger.warn('transcribe_provider_failed', { ...errorFields(error), message: String(error.message).slice(0, 120) });
        await reply.code(502).send({ error: 'asr_failed', message: error.message });
        return;
      }
      logger.warn('transcribe_route_failed', errorFields(error));
      await reply.code(500).send({ error: 'internal' });
    } finally {
      if (tmpPath) await removeTmpFile(tmpPath);
    }
    } finally {
      if (tmpPath) await removeTmpFile(tmpPath);
      reply.raw.off('close', onClose);
    }
  });

  app.post('/v1/voice/synthesize', async (request, reply) => {
    const parsed = synthesizeBodySchema.safeParse(request.body);
    if (!parsed.success) {
      // P6 补：schema 拒绝不静默——只记字段路径（不记请求正文/凭据）
      const paths = zodDetails(parsed.error).map((d: { path?: unknown }) => Array.isArray(d.path) ? d.path.join('.') : String(d.path ?? '')).filter(Boolean).join(',');
      logger.warn('synthesize_invalid_body', { fields: paths.slice(0, 80) });
      await reply.code(400).send({ error: 'invalid_body', details: zodDetails(parsed.error) });
      return;
    }
    // 客户端断开=取消合成：响应在写完前关闭才算断开（正常结束同样触发 close，但 writableEnded 已真）。
    // 不监听 request close——请求体读完也会触发，不能据此停止合成。
    const cancel = new AbortController();
    const onClose = (): void => {
      if (!reply.raw.writableEnded) cancel.abort();
    };
    reply.raw.on('close', onClose);
    try {
      const requestParams = {
        text: parsed.data.text,
        ttsScript: parsed.data.tts_script,
        voiceProfileId: parsed.data.voice_profile,
        emotion: parsed.data.emotion,
        expression: parsed.data.expression ?? parsed.data.direction,
        speed: parsed.data.speed,
        format: parsed.data.format ?? 'mp3' as const,
        language: parsed.data.language
      };
      if (parsed.data.operation_id) {
        // A01：带操作身份 → 生成即持久（voice_assets），重放/并发同键取回同一资产不重付 TTS
        const operationId = parsed.data.operation_id;
        const { audio, asset, replayed } = await voice.synthesizeWithOperation({ ...requestParams, operationId }, cancel.signal);
        await reply
          .header('content-type', contentTypeFor(asset.audioFormat))
          .header('x-siren-duration-ms', asset.durationMs)
          .header('x-siren-format', asset.audioFormat)
          .header('x-siren-voice-profile', asset.voiceProfile)
          .header('x-siren-voice-asset-id', asset.id)
          .header('x-siren-replayed', String(replayed))
          .send(audio);
      } else {
        const result = await voice.synthesizeAudio(requestParams, cancel.signal);
        await reply
          .header('content-type', contentTypeFor(result.format))
          .header('x-siren-duration-ms', result.durationMs)
          .header('x-siren-format', result.format)
          .header('x-siren-voice-profile', result.profile.id)
          .send(result.audio);
      }
    } catch (error) {
      if (cancel.signal.aborted) {
        logger.info('synthesize_client_closed', {});
        await reply.code(499).send({ error: 'client_closed' }); // 连接已断，仅为结束 Fastify 回复
        return;
      }
      if (error instanceof OperationFingerprintConflictError) {
        // 同操作键但关键输入不同：诚实拒绝，不静默返回不匹配音频（调用方换新操作身份重试）
        await reply.code(409).send({ error: 'operation_conflict', operation_id: error.operationId, differs: error.mismatches });
        return;
      }
      if (error instanceof ProviderError) {
        // P6 §10.2：provider 失败不静默——脱敏分类入日志（不含凭据/上游正文）
        logger.warn('synthesize_provider_failed', { ...errorFields(error), message: String(error.message).slice(0, 120), ...(parsed.data.operation_id ? { operation_id: parsed.data.operation_id } : {}) });
        await reply.code(502).send({ error: error.code, message: error.message });
        return;
      }
      logger.warn('synthesize_route_failed', errorFields(error));
      await reply.code(500).send({ error: 'internal' });
    } finally {
      reply.raw.off('close', onClose);
    }
  });

  app.get('/v1/voice/messages/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const record = await voice.getVoiceMessage({ id });
    if (!record) {
      await reply.code(404).send({ error: 'not_found' });
      return;
    }
    await reply.send(serializeAsset(record));
  });

  app.get('/v1/voice/messages', async (request, reply) => {
    const parsed = listQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      await reply.code(400).send({ error: 'invalid_query', details: zodDetails(parsed.error) });
      return;
    }
    const { items } = await voice.listVoiceMessages({
      conversationId: parsed.data.conversation_id,
      messageId: parsed.data.message_id,
      direction: parsed.data.direction,
      fromMs: parsed.data.from ? Date.parse(parsed.data.from) : undefined,
      toMs: parsed.data.to ? Date.parse(parsed.data.to) : undefined,
      limit: parsed.data.limit
    });
    await reply.send({ items: items.map(serializeAsset) });
  });
}

export function serializeAsset(record: {
  id: string;
  conversationId: string | null;
  messageId: string | null;
  direction: string;
  voiceProfile: string;
  audioFormat: string;
  sampleRate: number;
  durationMs: number;
  language: string | null;
  emotion: string | null;
  text: string | null;
  ttsScript: string | null;
  transcript: string | null;
  createdAt: number;
  audioUrl: string;
}): Record<string, unknown> {
  return {
    id: record.id,
    conversation_id: record.conversationId,
    message_id: record.messageId,
    direction: record.direction,
    voice_profile: record.voiceProfile,
    audio_format: record.audioFormat,
    sample_rate: record.sampleRate,
    duration_ms: record.durationMs,
    language: record.language,
    emotion: record.emotion,
    text: record.text,
    tts_script: record.ttsScript,
    transcript: record.transcript,
    created_at: new Date(record.createdAt).toISOString(),
    audio_url: record.audioUrl
  };
}

function guessAudioFormat(contentType: string): string {
  const cleaned = contentType.toLowerCase().split(';')[0].trim();
  if (cleaned.includes('webm')) return 'webm';
  if (cleaned.includes('ogg')) return 'ogg';
  if (cleaned.includes('mp4') || cleaned.includes('m4a')) return 'm4a';
  if (cleaned.includes('wav')) return 'wav';
  if (cleaned.includes('mpeg') || cleaned.includes('mp3')) return 'mp3';
  return 'webm'; // 浏览器 MediaRecorder 默认容器
}

function zodDetails(error: z.ZodError): { path: string; message: string }[] {
  return error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
}
