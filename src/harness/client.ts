/**
 * L Harness本体APIへの接続。会員カードの他のコードは、この HarnessPort だけを使う。
 *
 * SDKは資料の指定どおり @line-harness/sdk@0.24.0 に固定している。
 * 0.24.0 には次の3つがないため、同じL Harness本体のHTTP APIを直接呼んで補う（LINEのAPIは呼ばない）:
 *   - friends.findByLineUserId   → GET /api/friends?lineUserId=...&lineAccountId=...
 *   - addTag/removeTag の冪等キー → POST/DELETE /api/friends/:id/tags(/:tagId) + Idempotency-Key
 *   - sendMessage の冪等キー      → POST /api/friends/:id/messages + Idempotency-Key
 * 新しいSDKが公開されたら、下の「補完」部分を SDK の呼び出しに置き換える。
 */
import { LineHarness, LineHarnessError } from '@line-harness/sdk'
import type { AppEnv } from '../env'

export interface HarnessFriend {
  id: string
  lineUserId: string
  lineAccountId: string | null
  isFollowing: boolean
  tagIds: string[]
}

export interface HarnessPort {
  findFriendByLineUserId(lineUserId: string): Promise<HarnessFriend | null>
  getFriend(friendId: string): Promise<HarnessFriend | null>
  addTag(friendId: string, tagId: string, idempotencyKey: string): Promise<void>
  removeTag(friendId: string, tagId: string, idempotencyKey: string): Promise<void>
  setMetadata(friendId: string, fields: Record<string, unknown>): Promise<void>
  sendText(friendId: string, text: string, idempotencyKey: string): Promise<void>
  /** その友だちだけにリッチメニューを設定する（SDK friends.setRichMenu） */
  setRichMenu(friendId: string, richMenuId: string): Promise<void>
  /** 個別のリッチメニューを外し、お店共通のメニューに戻す（SDK friends.removeRichMenu） */
  removeRichMenu(friendId: string): Promise<void>
}

/** L Harness呼び出しの失敗。retryable=false は自動再送しても直らないもの。 */
export class HarnessCallError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly code: string | null,
    readonly retryable: boolean,
  ) {
    super(message)
    this.name = 'HarnessCallError'
  }
}

interface RawFriend {
  id: string
  lineUserId: string
  lineAccountId?: string | null
  isFollowing: boolean
  tags?: { id: string }[]
}

function toFriend(f: RawFriend): HarnessFriend {
  return {
    id: f.id,
    lineUserId: f.lineUserId,
    lineAccountId: f.lineAccountId ?? null,
    isFollowing: f.isFollowing,
    tagIds: (f.tags ?? []).map(t => t.id),
  }
}

function classify(status: number, code: string | null, requiresReview: boolean): boolean {
  if (requiresReview) return false // 送信の確認が必要。自動で再送しない（L Harnessのドキュメントどおり）
  if (status === 401 || status === 403) return false // APIキー・権限の設定ミス
  if (status === 422) return false // 同じキーで別の内容
  if (status === 409 && code === 'line_delivery_requires_review') return false
  return status === 408 || status === 409 || status === 429 || status >= 500
}

function wrapSdkError(err: unknown): never {
  if (err instanceof LineHarnessError) {
    throw new HarnessCallError(`${err.endpoint}: ${err.message}`, err.status, null, classify(err.status, null, false))
  }
  throw new HarnessCallError(String(err instanceof Error ? err.message : err), null, null, true)
}

export function harnessConfigProblem(env: AppEnv): string | null {
  if (!env.LINE_HARNESS_API_KEY) return 'LINE_HARNESS_API_KEY が設定されていません。'
  if (!env.LINE_ACCOUNT_ID) return 'LINE_ACCOUNT_ID が設定されていません。'
  let url: URL
  try {
    url = new URL(env.LINE_HARNESS_API_URL)
  } catch {
    return 'LINE_HARNESS_API_URL が正しいURLではありません。'
  }
  if (url.hostname === 'your-line-harness.example.com') return 'LINE_HARNESS_API_URL を本体のURLに変更してください。'
  if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
    return 'LINE_HARNESS_API_URL は https にしてください。'
  }
  return null
}

/** 接続設定が足りないときは null（確認モードでは「友だち未確認」として計画だけ記録する）。 */
// 友だち探索の上限（100人 × 20ページ = 2,000人）。Workers の1回あたりの外部呼び出し数を抑えるため
const FRIEND_SCAN_PAGE_SIZE = 100
const FRIEND_SCAN_MAX_PAGES = 20

export function createHarnessPort(env: AppEnv, fetchImpl: typeof fetch = fetch): HarnessPort | null {
  if (harnessConfigProblem(env)) return null
  const apiUrl = env.LINE_HARNESS_API_URL.replace(/\/$/, '')
  // 貼り付け時に混ざりやすい前後の空白・改行を取り除く
  const apiKey = env.LINE_HARNESS_API_KEY!.trim()
  const accountId = env.LINE_ACCOUNT_ID
  const sdk = new LineHarness({ apiUrl, apiKey, lineAccountId: accountId, timeout: 10_000 })

  // ---- 補完: SDK 0.24.0 にない呼び出し ----
  async function call(method: string, path: string, body?: unknown, idempotencyKey?: string): Promise<unknown> {
    const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey
    let res: Response
    try {
      res = await fetchImpl(`${apiUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      })
    } catch (err) {
      throw new HarnessCallError(`${method} ${path}: ${String(err)}`, null, null, true)
    }
    let json: { success?: boolean; data?: unknown; error?: string; code?: string; requiresReview?: boolean } = {}
    try {
      json = (await res.json()) as typeof json
    } catch {
      // 本文なし
    }
    if (!res.ok) {
      const code = json.code ?? null
      throw new HarnessCallError(
        `${method} ${path}: HTTP ${res.status}${json.error ? ` ${json.error}` : ''}`,
        res.status,
        code,
        classify(res.status, code, json.requiresReview === true),
      )
    }
    return json.data
  }

  return {
    async findFriendByLineUserId(lineUserId) {
      // L Harness 0.24.x は lineUserId の絞り込みを無視して一覧を返すため、ページをたどって完全一致を探す。
      // 同じプロバイダーの別アカウントでは LINEユーザーID が同じになるので、アカウントIDも完全一致を求める
      for (let page = 0; page < FRIEND_SCAN_MAX_PAGES; page++) {
        const q = new URLSearchParams({
          lineUserId,
          lineAccountId: accountId,
          limit: String(FRIEND_SCAN_PAGE_SIZE),
          offset: String(page * FRIEND_SCAN_PAGE_SIZE),
        })
        const data = (await call('GET', `/api/friends?${q}`)) as
          | { items?: RawFriend[]; hasNextPage?: boolean }
          | undefined
        const items = data?.items ?? []
        const match = items.find(f => f.lineUserId === lineUserId && f.lineAccountId === accountId)
        if (match) return toFriend(match)
        const more = data?.hasNextPage ?? items.length === FRIEND_SCAN_PAGE_SIZE
        if (!more || items.length === 0) return null
      }
      throw new HarnessCallError(
        `友だちが ${FRIEND_SCAN_MAX_PAGES * FRIEND_SCAN_PAGE_SIZE} 人を超えるため、LINEユーザーIDで探しきれませんでした。`,
        null,
        'friend_scan_limit',
        false,
      )
    },
    async getFriend(friendId) {
      try {
        return toFriend((await sdk.friends.get(friendId)) as unknown as RawFriend)
      } catch (err) {
        if (err instanceof LineHarnessError && err.status === 404) return null
        wrapSdkError(err)
      }
    },
    async addTag(friendId, tagId, key) {
      await call('POST', `/api/friends/${encodeURIComponent(friendId)}/tags`, { tagId }, key)
    },
    async removeTag(friendId, tagId, key) {
      await call('DELETE', `/api/friends/${encodeURIComponent(friendId)}/tags/${encodeURIComponent(tagId)}`, undefined, key)
    },
    async setMetadata(friendId, fields) {
      try {
        await sdk.friends.setMetadata(friendId, fields)
      } catch (err) {
        wrapSdkError(err)
      }
    },
    async sendText(friendId, text, key) {
      await call('POST', `/api/friends/${encodeURIComponent(friendId)}/messages`, { messageType: 'text', content: text }, key)
    },
    async setRichMenu(friendId, richMenuId) {
      try {
        await sdk.friends.setRichMenu(friendId, richMenuId)
      } catch (err) {
        wrapSdkError(err)
      }
    },
    async removeRichMenu(friendId) {
      try {
        await sdk.friends.removeRichMenu(friendId)
      } catch (err) {
        wrapSdkError(err)
      }
    },
  }
}
