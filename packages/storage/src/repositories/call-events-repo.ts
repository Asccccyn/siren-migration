/**
 * call_events 仓储（2026-11-27，协议 v3）：通话事件正本。
 * event_id 唯一：同一真实事件只落一次；delivered_at 为空=尚未被宿主确认入队（重启后补投）。
 */
import type { CallEvent } from '@siren/contracts';
import type { SqliteDatabase } from '../sqlite.ts';

interface EventRow {
  event_id: string;
  type: string;
  call_id: string | null;
  invite_id: string | null;
  conversation_id: string;
  at: string;
  state_version: number;
  initiator: string;
  reason: string | null;
  payload_json: string;
  created_at: number;
  delivered_at: number | null;
}

export class CallEventsRepository {
  constructor(private readonly db: SqliteDatabase) {}

  /** 返回 false=同一 event_id 已存在（幂等） */
  insert(event: CallEvent): boolean {
    try {
      this.db
        .prepare(
          `INSERT INTO call_events (event_id, type, call_id, invite_id, conversation_id, at, state_version, initiator, reason, payload_json, created_at, delivered_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
        )
        .run(
          event.event_id,
          event.type,
          event.call_id,
          event.invite_id ?? null,
          event.conversation_id,
          event.at,
          event.state_version,
          event.initiator,
          event.reason ?? null,
          JSON.stringify(eventPayload(event)),
          Date.now()
        );
      return true;
    } catch (error) {
      if ((error as { code?: string }).code === 'SQLITE_CONSTRAINT_PRIMARYKEY') return false;
      throw error;
    }
  }

  markDelivered(eventId: string, at: number): void {
    this.db.prepare('UPDATE call_events SET delivered_at = ? WHERE event_id = ?').run(at, eventId);
  }

  listUndelivered(limit: number): CallEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM call_events WHERE delivered_at IS NULL ORDER BY created_at, rowid LIMIT ?')
      .all(limit) as EventRow[];
    return rows.map(rowToEvent);
  }
}

function eventPayload(event: CallEvent): Record<string, unknown> {
  return {
    had_session: event.had_session,
    output_ready: event.output_ready,
    observation: event.observation ?? null
  };
}

function rowToEvent(row: EventRow): CallEvent {
  const payload = JSON.parse(row.payload_json) as { had_session?: boolean; output_ready?: boolean; observation?: CallEvent['observation'] };
  return {
    event_id: row.event_id,
    type: row.type as CallEvent['type'],
    call_id: row.call_id,
    invite_id: row.invite_id ?? undefined,
    conversation_id: row.conversation_id,
    at: row.at,
    state_version: row.state_version,
    initiator: row.initiator as CallEvent['initiator'],
    reason: row.reason ?? undefined,
    had_session: payload.had_session,
    output_ready: payload.output_ready,
    observation: payload.observation ?? undefined
  };
}
