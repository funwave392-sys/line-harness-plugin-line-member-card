/** Workerの環境変数・バインディング。secret は wrangler secret / .dev.vars で設定する。 */
export interface AppEnv {
  DB: D1Database
  ASSETS?: Fetcher
  LINE_HARNESS_API_URL: string
  LINE_ACCOUNT_ID: string
  DRY_RUN: string
  LIFF_ID: string
  LINE_LOGIN_CHANNEL_ID: string
  QR_TTL_SECONDS?: string
  HARNESS_WEBHOOK_ENABLED?: string
  /** サーバー同士で呼ぶポイントAPI（モバイルオーダーなど）を有効にするか。"true" のときだけ。 */
  POINTS_API_ENABLED?: string
  // secrets
  /** ポイントAPIの署名鍵（32文字以上。QR・セッションとは別の値） */
  POINTS_API_SECRET?: string
  LINE_HARNESS_API_KEY?: string
  QR_SIGNING_SECRET?: string
  SESSION_SECRET?: string
  HARNESS_WEBHOOK_SECRET?: string
  /** ローカル専用。localhost からの要求だけで有効。 */
  DEV_FAKE_LIFF?: string
}

export function isDryRun(env: AppEnv): boolean {
  // "false" と明示したときだけ書き込む。打ち間違いは確認モード扱い。
  return env.DRY_RUN !== 'false'
}

export function requireSecret(env: AppEnv, name: 'QR_SIGNING_SECRET' | 'SESSION_SECRET'): string {
  const value = env[name]
  if (!value || value.length < 32) {
    throw new Error(`${name} を32文字以上でsecretに設定してください。`)
  }
  return value
}
