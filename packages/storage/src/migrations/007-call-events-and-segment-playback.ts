/**
 * 语音升级（2026-11-27，协议 v3）：通话事件正本 + 逐片段播放事实 + 资产来源字段。
 * 只新增表/列，不改写旧行；旧通话没有片段行=unknown。
 */
export const MIGRATION_007 = `
CREATE TABLE IF NOT EXISTS call_events (
  event_id       TEXT PRIMARY KEY,
  type           TEXT NOT NULL,
  call_id        TEXT,
  invite_id      TEXT,
  conversation_id TEXT NOT NULL,
  at             TEXT NOT NULL,
  state_version  INTEGER NOT NULL,
  initiator      TEXT NOT NULL,
  reason         TEXT,
  payload_json   TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  delivered_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_call_events_undelivered ON call_events (delivered_at, created_at);
CREATE INDEX IF NOT EXISTS idx_call_events_call ON call_events (call_id, created_at);

CREATE TABLE IF NOT EXISTS call_segment_playback (
  call_id       TEXT NOT NULL REFERENCES call_sessions (id),
  turn_id       TEXT NOT NULL,
  sequence      INTEGER NOT NULL,
  attempt_id    TEXT,
  total_samples INTEGER,
  played_samples INTEGER NOT NULL DEFAULT 0,
  state         TEXT NOT NULL,
  completeness  TEXT,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (turn_id, sequence)
);

ALTER TABLE voice_assets ADD COLUMN model_revision TEXT;
ALTER TABLE voice_assets ADD COLUMN profile_version INTEGER;
ALTER TABLE voice_assets ADD COLUMN expression TEXT;
`;
