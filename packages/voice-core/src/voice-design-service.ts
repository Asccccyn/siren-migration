/**
 * 声音设计、编码重建与试音服务（执行稿 §15）：
 * - 声音档案正本在 Siren 的 VoiceProfileRegistry（config/voices/*.json）+ 持久参考音频资产
 *   （VoiceAssetsRepository + ObjectStore），不按通话临时文件清理；
 * - 本地推理服务的 providerVoiceId 只是可重建缓存，重启或清理缓存后可由参考音频 + 参考文本重建；
 * - 所有合成 / 设计 / 编码 / 试音均经统一 TtsScheduler 共享同一本地推理槽；
 *   活动通话期间不新启动长时间占槽的 voice_design / voice_encode（自动保持可见等待）；
 * - 没有任何跨 provider 回退：当前 provider 不支持声音设计时明确拒绝。
 */
import { createHash, randomUUID } from 'node:crypto';
import { buildWav, pcmDurationMs } from '@siren/audio';
import {
  ProviderError,
  type BatchTtsProvider,
  type SirenEmotion,
  type TtsCompleteness,
  type VoiceCapabilities,
  type VoiceDesignProvider,
  type VoiceProfile
} from '@siren/contracts';
import type { ObjectStore, VoiceAssetsRepository } from '@siren/storage';
import type { Logger } from '@siren/telemetry';
import { buildObjectKey } from './asset-keys.ts';
import type { TtsScheduler } from './tts-scheduler.ts';
import { assertTtsProfileCompatible, type VoiceProfileRegistry } from './voice-profile.ts';

export interface VoiceDesignServiceDeps {
  voiceDesign: VoiceDesignProvider | null;
  tts: BatchTtsProvider;
  activeTtsName: string;
  ttsScheduler: TtsScheduler;
  profiles: VoiceProfileRegistry;
  assetsRepo: VoiceAssetsRepository;
  store: ObjectStore;
  logger: Logger;
}

export interface DesignAndSaveParams {
  callId?: string;
  profileId: string;
  displayName: string;
  description: string;
  sampleText: string;
  seed?: number;
  defaultDirection?: string;
  defaultEmotion?: SirenEmotion;
  language?: string;
}

export interface DesignAndSaveResult {
  profile: VoiceProfile;
  referenceAssetId: string;
  durationMs: number;
  capabilities: VoiceCapabilities;
}

export interface PreviewVoiceResult {
  audioWav: Buffer;
  durationMs: number;
  sampleRate: number;
  completeness: TtsCompleteness;
  profileVersion: number;
}

export class VoiceDesignService {
  private readonly log: Logger;

  constructor(private readonly deps: VoiceDesignServiceDeps) {
    this.log = deps.logger.child({ component: 'voice-design' });
  }

  capabilities(): VoiceCapabilities {
    if (!this.deps.voiceDesign) {
      return { voiceDesign: false, voiceClone: false, direction: false, taggedDirection: false };
    }
    return this.deps.voiceDesign.capabilities();
  }

  defaultProfileId(): string | undefined {
    return this.deps.profiles.defaultProfileId();
  }

  async setDefaultProfile(id: string): Promise<VoiceProfile> {
    const profile = this.deps.profiles.get(id, id);
    assertTtsProfileCompatible(profile, this.deps.activeTtsName);
    if (profile.provider !== 'local' || !profile.voiceId || !profile.recipe) {
      throw new ProviderError('provider_not_ready', 'local', 'select a saved Breeze voice');
    }
    const asset = this.deps.assetsRepo.findById(profile.recipe.referenceAssetId);
    if (!asset || asset.completeness !== 'complete' || !await this.deps.store.exists(asset.objectKey)) {
      throw new ProviderError('provider_not_ready', 'local', 'the voice reference audio is unavailable');
    }
    return this.deps.profiles.setDefaultProfile(profile);
  }

  listProfiles(): VoiceProfile[] {
    return this.deps.profiles.list();
  }

  /**
   * 声音设计完整闭环：
   * 1) 经统一调度器调用 designVoice 生成参考音频；
   * 2) 将参考音频 WAV 写入 Siren 持久资产（非通话临时缓存）；
   * 3) 经统一调度器调用 encodeVoice 在本地服务登记可重建的 voiceId；
   * 4) 原子持久化 VoiceProfile（带 recipe + 递增 version）。
   */
  async designAndSave(params: DesignAndSaveParams, signal?: AbortSignal): Promise<DesignAndSaveResult> {
    const designer = this.requireDesigner();
    const designed = await this.deps.ttsScheduler.run(
      { source: 'voice_design', callId: params.callId },
      signal,
      (runSignal) => designer.designVoice({
        description: params.description,
        sampleText: params.sampleText,
        seed: params.seed
      }, runSignal)
    );

    // D14：只有参考音频确实完整（completeness === 'complete' 且非空）才能登记为可重建音色；
    // frame_limit 截断或无结束依据的样本绝不得以 complete 落库并编码！
    const designCompleteness = designed.completeness ?? 'complete';
    if (designed.audio.length === 0 || designCompleteness !== 'complete') {
      throw new ProviderError(
        'tts_failed',
        'local',
        `voice design reference audio incomplete (${designCompleteness}); shorten sampleText or retry`
      );
    }

    const wav = buildWav(designed.audio, designed.sampleRate);
    const durationMs = pcmDurationMs(designed.audio.length, designed.sampleRate);
    const assetId = `vref_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const objectKey = buildObjectKey('voice-ref', params.profileId, 'wav', assetId);
    const checksum = createHash('sha256').update(wav).digest('hex');
    await this.deps.store.put(objectKey, wav, 'audio/wav');
    this.deps.assetsRepo.insert({
      id: assetId,
      conversationId: null,
      messageId: null,
      callId: null,
      turnId: null,
      direction: 'assistant',
      voiceProfile: params.profileId,
      provider: 'local',
      providerVoiceId: null,
      audioFormat: 'wav',
      sampleRate: designed.sampleRate,
      durationMs,
      language: params.language ?? 'zh-CN',
      emotion: params.defaultEmotion ?? 'warm',
      text: designed.sampleText,
      ttsScript: null,
      transcript: designed.sampleText,
      objectKey,
      checksum,
      completeness: 'complete',
      modelRevision: designed.modelRevision,
      profileVersion: null,
      expression: params.defaultDirection ?? null,
      createdAt: Date.now()
    });

    const encoded = await this.deps.ttsScheduler.run(
      { source: 'voice_encode', callId: params.callId },
      signal,
      (runSignal) => designer.encodeVoice({
        audio: designed.audio,
        sampleRate: designed.sampleRate,
        referenceText: designed.sampleText
      }, runSignal)
    );

    const saved = await this.deps.profiles.persist({
      id: params.profileId,
      displayName: params.displayName,
      language: params.language ?? 'zh-CN',
      provider: 'local',
      voiceId: encoded.providerVoiceId,
      defaultEmotion: params.defaultEmotion ?? 'warm',
      defaultSpeed: 1.0,
      ...(params.defaultDirection ? { defaultDirection: params.defaultDirection } : {}),
      recipe: {
        kind: 'design',
        description: designed.description,
        seed: designed.seed,
        modelRevision: designed.modelRevision,
        referenceAssetId: assetId,
        referenceText: designed.sampleText
      }
    });

    this.log.info('voice_profile_designed', {
      profile_id: saved.id,
      version: saved.version,
      reference_asset_id: assetId,
      duration_ms: durationMs
    });

    return {
      profile: saved,
      referenceAssetId: assetId,
      durationMs,
      capabilities: designer.capabilities()
    };
  }

  /**
   * 从 Siren 持久参考资产重建本地服务侧的 voiceId 缓存（重启或缓存失效后恢复同一音色身份）。
   */
  async rebuildVoice(profileId: string, signal?: AbortSignal, callId?: string): Promise<VoiceProfile> {
    const designer = this.requireDesigner();
    const profile = this.deps.profiles.get(profileId, profileId);
    assertTtsProfileCompatible(profile, this.deps.activeTtsName);
    if (!profile.recipe) {
      throw new ProviderError('provider_unavailable', 'local', `voice profile ${profileId} has no recipe to rebuild`);
    }
    const asset = this.deps.assetsRepo.findById(profile.recipe.referenceAssetId);
    if (!asset) {
      throw new ProviderError('provider_unavailable', 'local', `reference asset missing: ${profile.recipe.referenceAssetId}`);
    }
    const wavBytes = await this.deps.store.get(asset.objectKey);
    if (!wavBytes) {
      throw new ProviderError('provider_unavailable', 'local', `reference audio bytes missing: ${asset.objectKey}`);
    }
    // 跳过标准 44 字节 WAV 头取回 PCM16（或直接回退全字节）
    const pcm = wavBytes.length > 44 && wavBytes.subarray(0, 4).toString('ascii') === 'RIFF' ? wavBytes.subarray(44) : wavBytes;
    const encoded = await this.deps.ttsScheduler.run(
      { source: 'voice_encode', callId },
      signal,
      (runSignal) => designer.encodeVoice({
        audio: pcm,
        sampleRate: asset.sampleRate,
        referenceText: profile.recipe!.referenceText
      }, runSignal)
    );
    const updated = await this.deps.profiles.persist({ ...profile, voiceId: encoded.providerVoiceId });
    this.log.info('voice_profile_rebuilt', { profile_id: updated.id, version: updated.version });
    return updated;
  }

  /**
   * 用固定档案和指定语气试音（经统一推理槽，不与通话争抢并发，不另开播放路径）。
   */
  async previewVoice(
    params: { profileId: string; text: string; direction?: string; emotion?: SirenEmotion },
    signal?: AbortSignal
  ): Promise<PreviewVoiceResult> {
    const profile = this.deps.profiles.get(params.profileId, params.profileId);
    assertTtsProfileCompatible(profile, this.deps.activeTtsName);
    const result = await this.deps.ttsScheduler.run(
      { source: 'preview' },
      signal,
      (runSignal) => this.deps.tts.synthesize({
        text: params.text,
        profile,
        style: {
          emotion: params.emotion ?? profile.defaultEmotion,
          speed: profile.defaultSpeed,
          ...(params.direction ? { direction: params.direction } : {})
        },
        format: 'pcm'
      }, runSignal)
    );
    const audioWav = result.format === 'pcm' ? buildWav(result.audio, result.sampleRate) : result.audio;
    return {
      audioWav,
      durationMs: result.durationMs,
      sampleRate: result.sampleRate,
      completeness: result.completeness ?? 'unconfirmed',
      profileVersion: profile.version ?? 0
    };
  }

  private requireDesigner(): VoiceDesignProvider {
    if (!this.deps.voiceDesign) {
      throw new ProviderError('provider_unavailable', this.deps.activeTtsName, 'active TTS provider does not support voice design');
    }
    return this.deps.voiceDesign;
  }
}
