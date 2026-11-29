/**
 * 腾讯云实时语音识别的连接 URL 与签名（官方协议）：
 * - 参数按字典序排序，拼成不含协议的地址作为签名原文：
 *   `asr.cloud.tencent.com/asr/v2/<appid>?k1=v1&k2=v2...`
 * - `Base64(HmacSHA1(签名原文, SecretKey))`，再 urlencode（+、= 必须编码）
 * 除 signature 外的所有参数都参与签名，所以热词等可选参数必须在签名前就放进去。
 */
import { createHmac, randomInt, randomUUID } from 'node:crypto';

export interface TencentSignParams {
  appId: string;
  secretId: string;
  secretKey: string;
  /** 不含协议与查询串，如 asr.cloud.tencent.com/asr/v2 */
  endpoint: string;
  engineModelType: string;
  /** 签名有效期（秒）；须大于 0 且小于 90 天 */
  ttlS: number;
  /** 临时热词表："热词|权重" 列表（权重 1–11；100 为强制类，默认不用） */
  hotwords?: string[];
  hotwordWeight?: number;
  hotwordId?: string;
}

export const TENCENT_HOTWORD_WEIGHT = { min: 1, max: 11 } as const;
/** 单个热词 ≤30 字符（最多 10 个汉字），临时热词表最多 128 个 */
const HOTWORD_MAX_ITEMS = 128;

function hasControlChar(word: string): boolean {
  for (const ch of word) if (ch.charCodeAt(0) < 0x20) return true;
  return false;
}

/** 组装 hotword_list："热词|权重,热词|权重"；没有合法热词时返回 undefined */
export function buildHotwordList(hotwords: string[] | undefined, weight = 5): string | undefined {
  if (!hotwords || hotwords.length === 0) return undefined;
  const clamped = Math.min(TENCENT_HOTWORD_WEIGHT.max, Math.max(TENCENT_HOTWORD_WEIGHT.min, Math.round(weight)));
  const parts: string[] = [];
  for (const raw of hotwords) {
    const word = raw.trim().replace(/[|,\s，]/g, '');
    const han = (word.match(/\p{Script=Han}/gu) ?? []).length;
    if (!word || word.length > 30 || han > 10 || hasControlChar(word)) continue;
    if (parts.length >= HOTWORD_MAX_ITEMS) break;
    parts.push(`${word}|${clamped}`);
  }
  return parts.length > 0 ? parts.join(',') : undefined;
}

export function buildSignedUrl(
  params: TencentSignParams,
  voiceId: string,
  nowS: number = Math.floor(Date.now() / 1000),
  nonce: number = randomInt(1, 2_000_000_000)
): string {
  const entries: Array<[string, string]> = [
    ['secretid', params.secretId],
    ['timestamp', String(nowS)],
    ['expired', String(nowS + Math.max(1, Math.min(params.ttlS, 90 * 24 * 3600 - 1)))],
    ['nonce', String(nonce)],
    ['engine_model_type', params.engineModelType],
    ['voice_id', voiceId],
    ['voice_format', '1'], // pcm
    ['needvad', '1'], // 长音频自动断句
    ['filter_modal', '0'] // 保留语气词（交棒判断需要"嗯、让我想想"这类内容）
  ];
  const hotwordList = buildHotwordList(params.hotwords, params.hotwordWeight);
  if (hotwordList) entries.push(['hotword_list', hotwordList]);
  else if (params.hotwordId) entries.push(['hotword_id', params.hotwordId]);
  // C02：与腾讯官方 SDK（format_sign_string/sign）一致——签名原文用未 URL 编码的原始键值按字典序拼接，
  // 传输 URL 的查询串单独做 encodeURIComponent（否则含中文姓名热词时签名与服务端校验不一致）。
  const sorted = entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const rawJoined = sorted.map(([key, value]) => `${key}=${value}`).join('&');
  const encodedJoined = sorted.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&');
  const scheme = params.endpoint.startsWith('ws://') ? 'ws' : 'wss';
  const endpoint = params.endpoint.replace(/^wss?:\/\//, '');
  const signText = `${endpoint}/${params.appId}?${rawJoined}`;
  const signature = createHmac('sha1', params.secretKey).update(signText).digest('base64');
  return `${scheme}://${endpoint}/${encodeURIComponent(params.appId)}?${encodedJoined}&signature=${encodeURIComponent(signature)}`;
}

export function newVoiceId(): string {
  return randomUUID().replace(/-/g, '');
}

export interface TencentFlashSignParams {
  appId: string;
  secretId: string;
  secretKey: string;
  /** 完整或不含协议的地址，如 https://asr.cloud.tencent.com/asr/flash/v1 */
  endpointUrl: string;
  engineType: string;
  voiceFormat: string;
  hotwordId?: string;
  filterModal?: 0 | 1 | 2;
  firstChannelOnly?: 0 | 1;
  wordInfo?: 0 | 1 | 2;
}

/**
 * 腾讯云录音文件识别极速版（asr/flash/v1）签名：
 * - 所有 query 参数按参数名 ASCII 字典序拼接；
 * - 签名原文：`POST<host><path>/<appid>?<sortedQuery>`；
 * - Authorization 头：`Base64(HmacSHA1(签名原文, SecretKey))`（不 URLencode）。
 */
export function buildFlashSignedRequest(
  params: TencentFlashSignParams,
  nowS: number = Math.floor(Date.now() / 1000)
): { url: string; authorization: string; engineType: string } {
  const query = new URLSearchParams();
  query.set('engine_type', params.engineType);
  query.set('filter_modal', String(params.filterModal ?? 0));
  query.set('first_channel_only', String(params.firstChannelOnly ?? 1));
  if (params.hotwordId) query.set('hotword_id', params.hotwordId);
  query.set('secretid', params.secretId);
  query.set('timestamp', String(nowS));
  query.set('voice_format', params.voiceFormat);
  query.set('word_info', String(params.wordInfo ?? 0));

  const sorted = [...query.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const rawJoined = sorted.map(([key, value]) => `${key}=${value}`).join('&');
  const encodedJoined = sorted.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&');
  const trimmed = params.endpointUrl.replace(/\/$/, '');
  const scheme = trimmed.startsWith('http://') ? 'http' : 'https';
  const endpointNoScheme = trimmed.replace(/^https?:\/\//, '');
  const rawPathWithApp = `${endpointNoScheme}/${params.appId}`;
  const encodedPathWithApp = `${endpointNoScheme}/${encodeURIComponent(params.appId)}`;
  const signText = `POST${rawPathWithApp}?${rawJoined}`;
  const authorization = createHmac('sha1', params.secretKey).update(signText).digest('base64');
  return {
    url: `${scheme}://${encodedPathWithApp}?${encodedJoined}`,
    authorization,
    engineType: params.engineType
  };
}
