import type { Context } from 'hono'
import type { VerifyLiffIdToken } from './auth/liff'
import type { Actor } from './domain/audit'
import type { AppEnv } from './env'
import type { HarnessPort } from './harness/client'

/** テストで差し替えられる外部依存 */
export interface Deps {
  harness(env: AppEnv): HarnessPort | null
  verifyLiffIdToken: VerifyLiffIdToken
  now(): Date
}

export type HonoEnv = {
  Bindings: AppEnv
  Variables: {
    deps: Deps
    actor: Actor
    memberId: string
    /** ポイントAPI：署名を確かめた本文 */
    rawBody: string
  }
}

export type AppContext = Context<HonoEnv>

/** レスポンス後にL Harnessへの送信を進める（失敗してもポイント操作の結果には影響しない） */
export function afterResponse(c: AppContext, task: () => Promise<unknown>): void {
  const p = task().catch(err => console.error(JSON.stringify({ event: 'background_task_failed', error: String(err) })))
  try {
    c.executionCtx.waitUntil(p)
  } catch {
    // テストなど executionCtx がない環境
  }
}
