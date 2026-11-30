/**
 * Voice Profile 加载器：data/voices/*.json 是音色档案来源（空音色可回退环境变量）。
 * 禁止把 Voice ID 写死在业务代码（规范第 8/47 节）。
 */
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ProviderError,
  SIREN_EMOTIONS,
  type ProviderKind,
  type SirenEmotion,
  type VoiceProfile,
  type VoiceRecipe
} from '@siren/contracts';

const DEFAULT_PROFILE_FILE = '.default-profile';
const PROFILE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export const PROVIDER_KINDS: readonly ProviderKind[] = ['volc', 'elevenlabs', 'local', 'mock'];

/** provider 名称里允许带括号注释（如 "volc(seed-2.0-bidi)"），兼容性只看括号前的主体 */
function providerFamily(name: string): string {
  return name.split('(')[0].trim();
}

/**
 * 档案属于本次操作所用的 TTS provider，从不属于 ASR provider。
 * profile.provider 与实际选中的 provider 必须一致：不一致时明确失败，不沿旧默认值回落。
 */
export function assertTtsProfileCompatible(profile: VoiceProfile, activeProviderName?: string): void {
  if (!activeProviderName) return; // 直接注入的 providers 可以不带运行元数据
  const actual = providerFamily(activeProviderName);
  if (actual === 'mock') return; // Mock 生成合成音频，不消费供应商音色 ID
  if (profile.provider !== actual) {
    throw new ProviderError('provider_unavailable', actual,
      `voice profile provider ${profile.provider} is incompatible with configured TTS provider ${actual}`);
  }
  if (actual === 'local' && !profile.recipe) {
    // 本地 provider 缺少音色来源映射：不能靠 provider 侧缓存或默认音色顶上
    throw new ProviderError('provider_unavailable', 'local',
      `voice profile ${profile.id} has no recipe: the local provider needs a persisted voice source`);
  }
}

export class VoiceProfileRegistry {
  private readonly profiles = new Map<string, VoiceProfile>();
  /** 各 Provider 的环境变量回退音色 */
  private readonly fallbackVoiceIds: Partial<Record<ProviderKind, string>>;
  /** 档案目录（持久化写回用） */
  private dir: string | null = null;

  private pendingSave: Promise<void> = Promise.resolve();
  private selectedDefault: string | undefined;

  constructor(fallbackVoiceIds: Partial<Record<ProviderKind, string>> = {}, private readonly configuredDefault?: string) {
    this.fallbackVoiceIds = fallbackVoiceIds;
  }

  loadSync(profiles: VoiceProfile[]): void {
    for (const profile of profiles) this.profiles.set(profile.id, profile);
  }

  async loadFromDir(dir: string): Promise<{ loaded: number; warnings: string[] }> {
    const warnings: string[] = [];
    let entries: string[] = [];
    this.dir = dir;
    try {
      entries = await readdir(dir);
    } catch {
      return { loaded: 0, warnings: [`voices dir not readable: ${dir}`] };
    }
    if (entries.includes(DEFAULT_PROFILE_FILE)) {
      const id = (await readFile(join(dir, DEFAULT_PROFILE_FILE), 'utf8')).trim();
      if (!PROFILE_ID.test(id)) throw new Error('invalid saved default voice profile');
      this.selectedDefault = id;
    }
    for (const entry of entries.filter((name) => name.endsWith('.json')).sort()) {
      try {
        const raw = JSON.parse(await readFile(join(dir, entry), 'utf8'));
        const profile = validateProfile(raw);
        if (this.profiles.has(profile.id)) {
          warnings.push(`duplicate voice profile id: ${profile.id}`);
          continue;
        }
        this.profiles.set(profile.id, profile);
      } catch (error) {
        warnings.push(`invalid voice profile ${entry}: ${(error as Error).message}`);
      }
    }
    return { loaded: this.profiles.size, warnings };
  }

  get(id: string | undefined, fallbackId: string): VoiceProfile {
    const target = id ?? fallbackId;
    const profile = this.profiles.get(target);
    if (!profile) {
      throw new Error(`voice profile not found: ${target} (available: ${[...this.profiles.keys()].join(', ') || 'none'})`);
    }
    return profile;
  }

  has(id: string): boolean {
    return this.profiles.has(id);
  }

  list(): VoiceProfile[] {
    return [...this.profiles.values()];
  }

  defaultProfileId(): string | undefined {
    return this.selectedDefault ?? this.configuredDefault ?? this.profiles.keys().next().value;
  }

  /** profile.voiceId 为空时回退环境变量音色 */
  resolveVoiceId(profile: VoiceProfile): string {
    return profile.voiceId || this.fallbackVoiceIds[profile.provider] || '';
  }

  /**
   * 声音设计产物入库：新建或推进既有档案的版本（声音身份 = 档案 id + 版本）。
   * 档案正本在这里；provider 侧的 voice_id / 编码音色只是可重建的缓存。
   */
  upsert(profile: VoiceProfile): VoiceProfile {
    const next = this.nextVersion(profile);
    this.profiles.set(next.id, next);
    return next;
  }

  private nextVersion(profile: VoiceProfile): VoiceProfile {
    const existing = this.profiles.get(profile.id);
    return { ...profile, version: (existing?.version ?? profile.version ?? 0) + 1 };
  }

  /**
   * 持久化声音档案到 data/voices/<id>.json（原子写回，重启后可复用）。
   * 未通过 loadFromDir 绑定目录时只更新内存注册表。
   */
  async persist(profile: VoiceProfile): Promise<VoiceProfile> {
    const validated = validateProfile(profile);
    const dir = this.dir;
    if (!dir) return this.upsert(validated);
    if (!PROFILE_ID.test(validated.id)) {
      throw new Error(`invalid voice profile id for persistence: ${validated.id}`);
    }
    // 语音条及新通话只有在同版档案原子写回成功后，才可读到新声线。
    return this.enqueueSave(async () => {
      const next = this.nextVersion(validated);
      await this.writeAtomically(dir, `${next.id}.json`, JSON.stringify(next, null, 2));
      this.profiles.set(next.id, next);
      return next;
    });
  }

  setDefaultProfile(profile: VoiceProfile): Promise<VoiceProfile> {
    return this.enqueueSave(async () => {
      if (!PROFILE_ID.test(profile.id)) throw new Error('invalid default voice profile id');
      if (this.profiles.get(profile.id) !== profile) {
        throw new ProviderError('provider_busy', 'local', 'voice profile changed during selection');
      }
      if (this.selectedDefault !== profile.id) {
        if (this.dir) await this.writeAtomically(this.dir, DEFAULT_PROFILE_FILE, profile.id);
        this.selectedDefault = profile.id;
      }
      return profile;
    });
  }

  private enqueueSave<T>(work: () => Promise<T>): Promise<T> {
    const save = this.pendingSave.then(work);
    this.pendingSave = save.then(() => undefined, () => undefined);
    return save;
  }

  private async writeAtomically(dir: string, name: string, contents: string): Promise<void> {
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, `.${name}.${process.pid}.tmp`);
    try {
      await writeFile(tmp, contents + '\n', 'utf8');
      await rename(tmp, join(dir, name));
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

export function validateProfile(raw: unknown): VoiceProfile {
  if (typeof raw !== 'object' || raw === null) throw new Error('profile must be an object');
  const record = raw as Record<string, unknown>;
  const id = requireString(record, 'id');
  const displayName = requireString(record, 'displayName');
  const language = typeof record.language === 'string' ? record.language : 'zh-CN';
  const provider = requireProvider(record.provider);
  const defaultEmotion = validateEmotion(record.defaultEmotion, 'neutral');
  const defaultSpeed = typeof record.defaultSpeed === 'number' ? record.defaultSpeed : 1.0;
  const emotionMap = validateEmotionMap(record.emotionMap);
  const recipe = validateRecipe(record.recipe);
  const version = typeof record.version === 'number' && Number.isInteger(record.version) && record.version >= 0 ? record.version : 0;
  const defaultDirection = typeof record.defaultDirection === 'string' && record.defaultDirection.trim() ? record.defaultDirection.trim() : undefined;
  return {
    id,
    displayName,
    language,
    provider,
    voiceId: typeof record.voiceId === 'string' ? record.voiceId : '',
    defaultEmotion,
    defaultSpeed,
    version,
    ...(emotionMap ? { emotionMap } : {}),
    ...(recipe ? { recipe } : {}),
    ...(defaultDirection ? { defaultDirection } : {})
  };
}

function requireString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0) throw new Error(`field "${key}" must be a non-empty string`);
  return value;
}

function requireProvider(value: unknown): ProviderKind {
  if (typeof value === 'string' && (PROVIDER_KINDS as readonly string[]).includes(value)) return value as ProviderKind;
  throw new Error(`field "provider}" must be one of ${PROVIDER_KINDS.join(' | ')}`);
}

function validateRecipe(value: unknown): VoiceRecipe | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object') throw new Error('field "recipe" must be an object');
  const record = value as Record<string, unknown>;
  if (record.kind === 'design') {
    return {
      kind: 'design',
      description: requireString(record, 'description'),
      seed: requireInteger(record.seed, 'recipe.seed'),
      modelRevision: requireString(record, 'modelRevision'),
      referenceAssetId: requireString(record, 'referenceAssetId'),
      referenceText: requireString(record, 'referenceText')
    };
  }
  if (record.kind === 'clone') {
    return {
      kind: 'clone',
      modelRevision: requireString(record, 'modelRevision'),
      referenceAssetId: requireString(record, 'referenceAssetId'),
      referenceText: requireString(record, 'referenceText')
    };
  }
  throw new Error('field "recipe.kind" must be design | clone');
}

function requireInteger(value: unknown, key: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error(`field "${key}" must be an integer`);
  return value;
}

function validateEmotion(value: unknown, fallback: SirenEmotion): SirenEmotion {
  if (typeof value !== 'string') return fallback;
  return (SIREN_EMOTIONS as readonly string[]).includes(value) ? (value as SirenEmotion) : fallback;
}

function validateEmotionMap(value: unknown): VoiceProfile['emotionMap'] | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const out: NonNullable<VoiceProfile['emotionMap']> = {};
  for (const [emotion, params] of Object.entries(value as Record<string, unknown>)) {
    if (!(SIREN_EMOTIONS as readonly string[]).includes(emotion)) continue;
    if (typeof params !== 'object' || params === null) continue;
    out[emotion as SirenEmotion] = params as Record<string, number | string>;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
