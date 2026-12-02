/**
 * 声音档案与声音设计 REST 路由（执行稿 §15，受内部 Bearer 鉴权保护）：
 *   GET  /v1/voice-profiles             查看档案列表、当前 TTS 能力与推理队列状态
 *   POST /v1/voice-profiles/design      按自然语言描述设计新音色、落持久资产并登记本地缓存
 *   POST /v1/voice-profiles/:id/rebuild 从持久参考音频重建本地 provider 缓存
 *   POST /v1/voice-profiles/:id/preview 固定音色 + 语气方向试音（返回 audio/wav + 元数据头）
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { ProviderError, SIREN_EMOTIONS } from '@siren/contracts';
import type { TtsScheduler, VoiceDesignService } from '@siren/voice-core';

const callContext = z.object({ call_id: z.string().min(1).max(128).optional() });
const designBody = callContext.extend({
  profile_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  display_name: z.string().min(1).max(64),
  description: z.string().min(2).max(500),
  sample_text: z.string().min(2).max(200),
  seed: z.number().int().min(0).max(2_147_483_647).optional(),
  default_direction: z.string().min(1).max(200).optional(),
  default_emotion: z.enum(SIREN_EMOTIONS).optional(),
  language: z.string().min(2).max(16).optional()
});

const previewBody = z.object({
  text: z.string().min(1).max(300),
  direction: z.string().min(1).max(200).optional(),
  emotion: z.enum(SIREN_EMOTIONS).optional()
});

export interface VoiceProfileRoutesDeps {
  voiceDesign: VoiceDesignService;
  ttsScheduler: TtsScheduler;
  activeTts: string;
}

export function registerVoiceProfileRoutes(app: FastifyInstance, deps: VoiceProfileRoutesDeps): void {
  app.get('/v1/voice-profiles', async (_request, reply) => {
    await reply.code(200).send({
      active_tts: deps.activeTts,
      default_profile_id: deps.voiceDesign.defaultProfileId() ?? null,
      capabilities: deps.voiceDesign.capabilities(),
      tts_queue: deps.ttsScheduler.pending(),
      profiles: deps.voiceDesign.listProfiles().map((p) => ({
        id: p.id,
        display_name: p.displayName,
        language: p.language,
        provider: p.provider,
        version: p.version ?? 0,
        default_emotion: p.defaultEmotion,
        default_direction: p.defaultDirection ?? null,
        has_recipe: Boolean(p.recipe),
        recipe: p.recipe ? {
          kind: p.recipe.kind,
          model_revision: p.recipe.modelRevision,
          reference_asset_id: p.recipe.referenceAssetId,
          ...(p.recipe.kind === 'design' ? { description: p.recipe.description, seed: p.recipe.seed } : {})
        } : null
      }))
    });
  });

  app.post('/v1/voice-profiles/design', async (request, reply) => {
    const parsed = designBody.safeParse(request.body ?? {});
    if (!parsed.success) {
      await reply.code(400).send({ error: 'invalid_body', details: parsed.error.issues.map((i) => i.message) });
      return;
    }
    const cancel = new AbortController();
    const onClose = (): void => { if (!reply.raw.writableEnded) cancel.abort(); };
    reply.raw.on('close', onClose);
    try {
      const result = await deps.voiceDesign.designAndSave({
        profileId: parsed.data.profile_id,
        callId: parsed.data.call_id,
        displayName: parsed.data.display_name,
        description: parsed.data.description,
        sampleText: parsed.data.sample_text,
        seed: parsed.data.seed,
        defaultDirection: parsed.data.default_direction,
        defaultEmotion: parsed.data.default_emotion,
        language: parsed.data.language
      }, cancel.signal);
      await reply.code(201).send({
        profile: {
          id: result.profile.id,
          display_name: result.profile.displayName,
          provider: result.profile.provider,
          version: result.profile.version ?? 1,
          default_direction: result.profile.defaultDirection ?? null
        },
        reference_asset_id: result.referenceAssetId,
        duration_ms: result.durationMs,
        capabilities: result.capabilities
      });
    } catch (error) {
      if (cancel.signal.aborted) {
        await reply.code(499).send({ error: 'client_closed' });
        return;
      }
      await sendVoiceDesignError(reply, error);
    } finally {
      reply.raw.off('close', onClose);
    }
  });

  app.post('/v1/voice-profiles/:id/default', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const selected = await deps.voiceDesign.setDefaultProfile(id);
      return reply.send({ default_profile_id: selected.id, version: selected.version ?? 0 });
    } catch (error) {
      return sendVoiceDesignError(reply, error);
    }
  });

  app.post('/v1/voice-profiles/:id/rebuild', async (request, reply) => {
    const { id } = request.params as { id: string };
    const context = callContext.safeParse(request.body ?? {});
    if (!context.success) return reply.code(400).send({ error: 'invalid_body' });
    const cancel = new AbortController();
    const onClose = (): void => { if (!reply.raw.writableEnded) cancel.abort(); };
    reply.raw.on('close', onClose);
    try {
      const updated = await deps.voiceDesign.rebuildVoice(id, cancel.signal, context.data.call_id);
      await reply.code(200).send({
        profile_id: updated.id,
        version: updated.version ?? 1,
        provider: updated.provider,
        rebuilt: true
      });
    } catch (error) {
      if (cancel.signal.aborted) {
        await reply.code(499).send({ error: 'client_closed' });
        return;
      }
      await sendVoiceDesignError(reply, error);
    } finally {
      reply.raw.off('close', onClose);
    }
  });

  app.post('/v1/voice-profiles/:id/preview', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = previewBody.safeParse(request.body ?? {});
    if (!parsed.success) {
      await reply.code(400).send({ error: 'invalid_body', details: parsed.error.issues.map((i) => i.message) });
      return;
    }
    const cancel = new AbortController();
    const onClose = (): void => { if (!reply.raw.writableEnded) cancel.abort(); };
    reply.raw.on('close', onClose);
    try {
      const preview = await deps.voiceDesign.previewVoice({
        profileId: id,
        text: parsed.data.text,
        direction: parsed.data.direction,
        emotion: parsed.data.emotion
      }, cancel.signal);
      await reply
        .code(200)
        .header('content-type', 'audio/wav')
        .header('x-siren-duration-ms', String(preview.durationMs))
        .header('x-siren-completeness', preview.completeness)
        .header('x-siren-profile-version', String(preview.profileVersion))
        .send(preview.audioWav);
    } catch (error) {
      if (cancel.signal.aborted) {
        await reply.code(499).send({ error: 'client_closed' });
        return;
      }
      await sendVoiceDesignError(reply, error);
    } finally {
      reply.raw.off('close', onClose);
    }
  });
}

async function sendVoiceDesignError(reply: FastifyReply, error: unknown): Promise<void> {
  if (error instanceof ProviderError) {
    const status = error.code === 'provider_busy' ? 409 : error.code === 'provider_not_ready' || error.code === 'provider_unavailable' ? 503 : 502;
    await reply.code(status).send({ error: error.code, provider: error.provider, message: error.message });
    return;
  }
  const message = error instanceof Error ? error.message : 'voice design failed';
  const status = message.includes('voice profile not found') ? 404 : 500;
  await reply.code(status).send({ error: status === 404 ? 'voice_profile_not_found' : 'voice_design_failed', message });
}
