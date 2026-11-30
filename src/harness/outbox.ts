/**
 * L Harnessへの送信待ちに積む処理。会員の変更と同じ D1 batch に入れるので、
 * 「ポイントは増えたのに送信待ちに入っていない」状態にならない。
 * 実際の送信は dispatcher.ts が行う（失敗してもポイント操作には影響しない）。
 */
import { newId } from '../lib/crypto'

export type OutboxTrigger =
  | 'member_created'
  | 'transaction'
  | 'manual_adjust'
  | 'rank_review'
  | 'relink'
  | 'webhook_friend_add'
  | 'admin_resync'
  | 'design_change'

/**
 * メタデータの書き込みとランクタグの付け外し。中身は送る直前の会員の最新状態で作るため、
 * 同じ会員の送信待ちは1件にまとめる（部分ユニークインデックス + INSERT OR IGNORE）。
 */
export function enqueueSyncStatement(db: D1Database, memberId: string, trigger: OutboxTrigger, nowIso: string) {
  return db
    .prepare(
      `INSERT OR IGNORE INTO harness_outbox (id, member_id, kind, payload, trigger, status, attempts, next_attempt_at, created_at, updated_at)
       VALUES (?, ?, 'sync_member', '{}', ?, 'pending', 0, ?, ?, ?)`,
    )
    .bind(newId(), memberId, trigger, nowIso, nowIso, nowIso)
}

export interface RankupMessagePayload {
  rankChangeId: string
  text: string
}

/** ランクアップのお知らせ。文面は積んだ時点で確定し、再送でも同じ文面・同じ冪等キーを使う。 */
export function enqueueRankupMessageStatement(
  db: D1Database,
  memberId: string,
  payload: RankupMessagePayload,
  trigger: OutboxTrigger,
  nowIso: string,
) {
  return db
    .prepare(
      `INSERT INTO harness_outbox (id, member_id, kind, payload, trigger, status, attempts, next_attempt_at, created_at, updated_at)
       VALUES (?, ?, 'rankup_message', ?, ?, 'pending', 0, ?, ?, ?)`,
    )
    .bind(newId(), memberId, JSON.stringify(payload), trigger, nowIso, nowIso, nowIso)
}
