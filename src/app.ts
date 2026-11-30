import { Hono } from 'hono'
import { afterResponse, type Deps, type HonoEnv } from './context'
import { verifyLiffIdTokenWithLine } from './auth/liff'
import { createHarnessPort } from './harness/client'
import { processOutbox } from './harness/dispatcher'
import { handleHarnessWebhook } from './harness/webhook'
import { AppError } from './lib/errors'
import { adminRoutes } from './routes/admin'
import { authRoutes } from './routes/auth'
import { integrationRoutes } from './routes/integrations'
import { liffRoutes } from './routes/liff'
import { staffRoutes } from './routes/staff'

export const defaultDeps: Deps = {
  harness: env => createHarnessPort(env),
  verifyLiffIdToken: verifyLiffIdTokenWithLine,
  now: () => new Date(),
}

export function createApp(deps: Deps = defaultDeps) {
  const app = new Hono<HonoEnv>()

  app.use('*', async (c, next) => {
    c.set('deps', deps)
    await next()
    if (c.req.path.startsWith('/api/')) {
      // デザイン画像（/api/assets/:id）は中身が変わるとIDが変わるので、自分で付けたキャッシュ指定を残す
      if (!(c.req.path.startsWith('/api/assets/') && c.res.ok)) c.header('Cache-Control', 'no-store')
      c.header('X-Content-Type-Options', 'nosniff')
      c.header('Referrer-Policy', 'no-referrer')
    }
  })

  app.onError((err, c) => {
    if (err instanceof AppError) {
      return c.json({ error: { code: err.code, message: err.message, ...err.extra } }, err.status)
    }
    console.error(JSON.stringify({ event: 'unhandled_error', path: c.req.path, error: String(err) }))
    return c.json({ error: { code: 'internal_error', message: 'エラーが発生しました。時間をおいてお試しください。' } }, 500)
  })

  app.get('/health', c => c.json({ status: 'ok', plugin: 'line-member-card' }))
  app.get('/', c => c.redirect('/admin/', 302))

  app.route('/api/integrations', integrationRoutes)
  app.route('/api/auth', authRoutes)
  app.route('/api', liffRoutes)
  app.route('/api/staff', staffRoutes)
  app.route('/api/admin', adminRoutes)

  /** L Harnessの送信Webhook（friend_add）。HARNESS_WEBHOOK_ENABLED="true" のときだけ。 */
  app.post('/api/harness/webhook', async c => {
    if (c.env.HARNESS_WEBHOOK_ENABLED !== 'true') return c.json({ error: { code: 'not_found', message: 'Not Found' } }, 404)
    const raw = await c.req.text()
    if (raw.length > 64 * 1024) throw new AppError(413, 'too_large', '本文が大きすぎます。')
    const port = deps.harness(c.env)
    const outcome = await handleHarnessWebhook(c.env, port, raw, c.req.raw.headers, deps.now())
    if (outcome.handled && outcome.memberId) {
      const memberId = outcome.memberId
      afterResponse(c, () => processOutbox(c.env, port, deps.now(), { memberId }))
    }
    return c.json({ ok: true, ...outcome })
  })

  app.all('/api/*', c => c.json({ error: { code: 'not_found', message: 'Not Found' } }, 404))

  return app
}
