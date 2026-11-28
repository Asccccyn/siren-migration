/**
 * Siren 结构化事件名与延迟采集点（规范第 38/39 节）。
 */

export const LATENCY_MARKS = [
  'speech_end',
  'asr_final',
  'llm_first_token',
  'first_sentence_ready',
  'tts_first_chunk',
  'audio_play_request',
  // C11：首个正文（非 filler）音频下发时刻——filler 不再污染正文首音口径
  'content_audio_play_request',
  'turn_end'
] as const;

export type LatencyMark = (typeof LATENCY_MARKS)[number];

export type SirenEventName =
  | 'server_started'
  | 'server_stopped'
  | 'config_warning'
  | 'tmp_cleaned'
  | 'voice_asset_created'
  | 'voice_asset_idempotent_hit'
  | 'user_voice_stored'
  | 'asr_batch_completed'
  | 'tts_batch_completed'
  | 'call_created'
  | 'call_started'
  | 'call_ended'
  | 'turn_started'
  | 'turn_completed'
  | 'turn_interrupted'
  | 'turn_failed'
  | 'llm_first_token'
  | 'tts_first_audio'
  | 'asr_partial'
  | 'asr_final'
  | 'filler_played'
  | 'tts_stream_fallback_batch'
  | 'core_bridge_error'
  | 'mcp_tool_called'
  | 'ws_client_connected'
  | 'ws_client_closed'
  | 'ws_backpressure_overflow'
  | 'object_store_put'
  | 'object_store_get'
  // 语音升级（2026-11-27）
  | 'call_event_emitted'
  | 'call_event_delivery_failed'
  | 'input_endpoint_decision'
  | 'input_endpoint_degraded'
  | 'output_discarded'
  | 'output_backpressure'
  | 'tts_slot_wait_timeout'
  | 'proactive_opportunity'
  | 'environment_observation'
  | 'environment_coverage_gap';
