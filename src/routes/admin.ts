import { Hono } from 'hono'
import { afterResponse, type AppContext, type HonoEnv } from '../context'
import { requireOwner, requireStaff, sameOrigin } from '../auth/middleware'
import { validatePasswordStrength } from '../auth/staff-session'
import { isDryRun } from '../env'
import { auditStatement } from '../domain/audit'
import { memberCardView, requireMember } from '../domain/members'
import { manualAdjust, reviewAllRanks } from '../domain/points'
import { listRanks } from '../domain/ranks'
import {
  ASSET_MAX_BYTES,
  assetExists,
  deleteUnusedAssets,
  getPublicDesign,
  getShopDesign,
  isColor,
  RICH_MENU_ID_RE,
  saveAsset,
  shopDesignStatements,
  type ShopDesign,
} from '../domain/design'
import { getSettings, settingsStatements, type Settings } from '../domain/settings'
import { harnessConfigProblem } from '../harness/client'
import { processOutbox, retryFailed } from '../harness/dispatcher'
import { enqueueSyncStatement } from '../harness/outbox'
import { hashPassword, newId } from '../lib/crypto'
import { badRequest, conflict, isConstraintError, notFound } from '../lib/errors'
import { jstMonthStartDate, jstMonthStartIso } from '../lib/time'
import { asObject, bool, int, reqInt, reqStr, str } from '../lib/validate'

export const adminRoutes = new Hono<HonoEnv>()

// 管理画面のAPIはすべてオーナー権限。スタッフはスタッフ画面のAPIだけ使える。
adminRoutes.use('*', sameOrigin, requireStaff, requireOwner)

const json = async (c: AppContext) => asObject(await c.req.json().catch(() => null))
const nowOf = (c: AppContext) => c.get('deps').now()

// ---------------- ダッシュボード ----------------

adminRoutes.get('/dashboard', async c => {
  const db = c.env.DB
  const now = nowOf(c)
  const monthIso = jstMonthStartIso(now)
  const monthDate = jstMonthStartDate(now)
  const one = <T>(sql: string, ...binds: unknown[]) => db.prepare(sql).bind(...binds).first<T>()
  const [members, newMembers, earned, redeemed, visits, sales, ranks, outbox] = await Promise.all([
    one<{ n: number }>('SELECT COUNT(*) AS n FROM members'),
    one<{ n: number }>('SELECT COUNT(*) AS n FROM members WHERE created_at >= ?', monthIso),
    one<{ n: number }>("SELECT COALESCE(SUM(points), 0) AS n FROM point_transactions WHERE type = 'earn' AND created_at >= ?", monthIso),
    one<{ n: number }>("SELECT COALESCE(-SUM(points), 0) AS n FROM point_transactions WHERE type = 'redeem' AND created_at >= ?", monthIso),
    one<{ n: number }>('SELECT COUNT(*) AS n FROM visits WHERE visit_date >= ?', monthDate),
    one<{ n: number }>("SELECT COALESCE(SUM(amount_yen), 0) AS n FROM point_transactions WHERE type = 'earn' AND reversed_by IS NULL AND created_at >= ?", monthIso),
    db
      .prepare(
        'SELECT r.id, r.name, COUNT(m.id) AS members FROM ranks r LEFT JOIN members m ON m.rank_id = r.id GROUP BY r.id ORDER BY r.sort_order',
      )
      .all(),
    db.prepare("SELECT status, COUNT(*) AS n FROM harness_outbox WHERE status IN ('pending', 'failed') GROUP BY status").all<{ status: string; n: number }>(),
  ])
  return c.json({
    monthStart: monthDate,
    members: members?.n ?? 0,
    newMembersThisMonth: newMembers?.n ?? 0,
    pointsEarnedThisMonth: earned?.n ?? 0,
    pointsRedeemedThisMonth: redeemed?.n ?? 0,
    visitsThisMonth: visits?.n ?? 0,
    salesThisMonth: sales?.n ?? 0,
    rankDistribution: ranks.results,
    harness: {
      dryRun: isDryRun(c.env),
      pending: outbox.results.find(r => r.status === 'pending')?.n ?? 0,
      failed: outbox.results.find(r => r.status === 'failed')?.n ?? 0,
    },
  })
})

// ---------------- 会員 ----------------

function memberFilter(q: Record<string, string | undefined>) {
  const where: string[] = []
  const binds: unknown[] = []
  if (q.q) {
    where.push('(m.display_name LIKE ? OR m.id LIKE ?)')
    const like = `%${q.q.replace(/[%_]/g, '')}%`
    binds.push(like, `${q.q.replace(/[%_]/g, '')}%`)
  }
  if (q.rankId) {
    where.push('m.rank_id = ?')
    binds.push(q.rankId)
  }
  if (q.storeId) {
    where.push('EXISTS (SELECT 1 FROM visits v WHERE v.member_id = m.id AND v.store_id = ?)')
    binds.push(q.storeId)
  }
  if (q.lastVisitFrom && /^\d{4}-\d{2}-\d{2}$/.test(q.lastVisitFrom)) {
    where.push('m.last_visit_date >= ?')
    binds.push(q.lastVisitFrom)
  }
  if (q.lastVisitTo && /^\d{4}-\d{2}-\d{2}$/.test(q.lastVisitTo)) {
    where.push('m.last_visit_date <= ?')
    binds.push(q.lastVisitTo)
  }
  if (q.harnessStatus && ['unknown', 'linked', 'not_found'].includes(q.harnessStatus)) {
    where.push('m.harness_status = ?')
    binds.push(q.harnessStatus)
  }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', binds }
}

const MEMBER_COLUMNS = `m.id, m.display_name AS displayName, m.balance, m.rank_id AS rankId, r.name AS rankName,
  m.visit_count_total AS visitCountTotal, m.purchase_total AS purchaseTotal, m.last_visit_date AS lastVisitDate,
  m.harness_status AS harnessStatus, m.created_at AS createdAt`

adminRoutes.get('/members', async c => {
  const q = c.req.query()
  const page = Math.max(1, Number(q.page) || 1)
  const pageSize = 50
  const f = memberFilter(q)
  const db = c.env.DB
  const [list, count] = await Promise.all([
    db
      .prepare(
        `SELECT ${MEMBER_COLUMNS} FROM members m JOIN ranks r ON r.id = m.rank_id ${f.sql}
         ORDER BY m.last_visit_date DESC NULLS LAST, m.created_at DESC LIMIT ? OFFSET ?`,
      )
      .bind(...f.binds, pageSize, (page - 1) * pageSize)
      .all(),
    db.prepare(`SELECT COUNT(*) AS n FROM members m ${f.sql}`).bind(...f.binds).first<{ n: number }>(),
  ])
  return c.json({ items: list.results, total: count?.n ?? 0, page, pageSize })
})

/** CSVの値。表計算ソフトで数式として実行されないよう、=+-@ で始まる値には ' を付ける。 */
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : String(v)
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

adminRoutes.get('/members.csv', async c => {
  const f = memberFilter(c.req.query())
  const { results } = await c.env.DB.prepare(
    `SELECT ${MEMBER_COLUMNS} FROM members m JOIN ranks r ON r.id = m.rank_id ${f.sql} ORDER BY m.created_at LIMIT 20000`,
  )
    .bind(...f.binds)
    .all<Record<string, unknown>>()
  const header = ['会員ID', '表示名', 'ランク', 'ポイント残高', '来店回数(累計)', '購入金額(累計)', '最終来店日', '登録日時', 'L Harness連携']
  const statusLabel: Record<string, string> = { linked: '連携済み', not_found: '友だちにいない', unknown: '未確認' }
  const lines = [header.map(csvCell).join(',')]
  for (const r of results) {
    lines.push(
      [r.id, r.displayName, r.rankName, r.balance, r.visitCountTotal, r.purchaseTotal, r.lastVisitDate, r.createdAt, statusLabel[String(r.harnessStatus)]]
        .map(csvCell)
        .join(','),
    )
  }
  const now = nowOf(c)
  await auditStatement(c.env.DB, c.get('actor'), 'members.csv_exported', {}, { rows: results.length, filter: c.req.query() }, now.toISOString()).run()
  // Excelで文字化けしないよう UTF-8 BOM を付ける
  return new Response('﻿' + lines.join('\r\n') + '\r\n', {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="members-${now.toISOString().slice(0, 10)}.csv"`,
      'Cache-Control': 'no-store',
    },
  })
})

adminRoutes.get('/members/:id', async c => {
  const db = c.env.DB
  const member = await requireMember(db, c.req.param('id'))
  const [card, txs, rankChanges, outbox] = await Promise.all([
    memberCardView(db, member, nowOf(c)),
    db
      .prepare(
        `SELECT t.id, t.created_at AS createdAt, t.type, t.amount_yen AS amountYen, t.points, t.balance_after AS balanceAfter,
           t.multiplier_pct AS multiplierPct, t.reason, s.name AS storeName, st.display_name AS staffName, st.login_id AS staffLoginId
         FROM point_transactions t LEFT JOIN stores s ON s.id = t.store_id LEFT JOIN staff st ON st.id = t.staff_id
         WHERE t.member_id = ? ORDER BY t.created_at DESC, t.rowid DESC LIMIT 200`,
      )
      .bind(member.id)
      .all(),
    db
      .prepare(
        `SELECT rc.created_at AS createdAt, f.name AS fromName, t.name AS toName, rc.direction, rc.reason,
           rc.visits_12m AS visits12m, rc.purchase_12m AS purchase12m
         FROM rank_changes rc JOIN ranks f ON f.id = rc.from_rank_id JOIN ranks t ON t.id = rc.to_rank_id
         WHERE rc.member_id = ? ORDER BY rc.created_at DESC LIMIT 100`,
      )
      .bind(member.id)
      .all(),
    db
      .prepare(
        `SELECT id, kind, trigger, status, attempts, last_error AS lastError, result, created_at AS createdAt, updated_at AS updatedAt
         FROM harness_outbox WHERE member_id = ? ORDER BY created_at DESC LIMIT 30`,
      )
      .bind(member.id)
      .all(),
  ])
  return c.json({
    member: {
      ...card,
      lineUserId: member.lineUserId,
      createdAt: member.createdAt,
      harness: { status: member.harnessStatus, friendId: member.harnessFriendId, checkedAt: member.harnessCheckedAt },
    },
    transactions: txs.results,
    rankChanges: rankChanges.results,
    harnessJobs: outbox.results.map(j => ({ ...j, result: j.result ? JSON.parse(String(j.result)) : null })),
  })
})

/** ポイントの手動調整（理由は必須） */
adminRoutes.post('/members/:id/adjust', async c => {
  const body = await json(c)
  const points = reqInt(body.points, '調整ポイント', { min: -10_000_000, max: 10_000_000 })
  const reason = reqStr(body.reason, '理由', { max: 200 })
  const memberId = c.req.param('id')
  const result = await manualAdjust(c.env.DB, c.get('actor'), memberId, points, reason, nowOf(c))
  const deps = c.get('deps')
  afterResponse(c, () => processOutbox(c.env, deps.harness(c.env), deps.now(), { memberId }))
  return c.json(result)
})

/** L Harnessへの反映をやり直す */
adminRoutes.post('/members/:id/resync', async c => {
  const member = await requireMember(c.env.DB, c.req.param('id'))
  const nowIso = nowOf(c).toISOString()
  await c.env.DB.batch([
    enqueueSyncStatement(c.env.DB, member.id, 'admin_resync', nowIso),
    auditStatement(c.env.DB, c.get('actor'), 'member.harness_resync', { type: 'member', id: member.id }, null, nowIso),
  ])
  const deps = c.get('deps')
  afterResponse(c, () => processOutbox(c.env, deps.harness(c.env), deps.now(), { memberId: member.id }))
  return c.json({ ok: true })
})

// ---------------- ランク設定 ----------------

adminRoutes.get('/ranks', async c => {
  const [ranks, settings] = await Promise.all([listRanks(c.env.DB), getSettings(c.env.DB)])
  return c.json({ ranks, combination: settings.rankCombination })
})

adminRoutes.put('/ranks', async c => {
  const body = await json(c)
  if (!Array.isArray(body.ranks)) throw badRequest('invalid_ranks', 'ランクの内容が正しくありません。')
  const db = c.env.DB
  const before = await listRanks(db)
  const nowIso = nowOf(c).toISOString()
  const stmts: D1PreparedStatement[] = []
  const after: unknown[] = []
  for (const raw of body.ranks as unknown[]) {
    const r = asObject(raw)
    const id = reqStr(r.id, 'ランクID', { max: 32 })
    if (!before.some(b => b.id === id)) throw badRequest('unknown_rank', `ランク ${id} はありません。`)
    const next = {
      id,
      name: reqStr(r.name, 'ランク名', { max: 30 }),
      minVisits: int(r.minVisits, '来店回数の条件', { min: 0, max: 100000, optional: true }) ?? null,
      minPurchase: int(r.minPurchase, '購入金額の条件', { min: 0, max: 1_000_000_000, optional: true }) ?? null,
      multiplierPct: reqInt(r.multiplierPct, 'ポイント倍率', { min: 100, max: 1000 }),
      harnessTagId: str(r.harnessTagId, 'L HarnessのタグID', { max: 100, optional: true }) ?? null,
      harnessRichMenuId: richMenuId(r.harnessRichMenuId),
    }
    after.push(next)
    stmts.push(
      db
        .prepare(
          'UPDATE ranks SET name = ?, min_visits = ?, min_purchase = ?, multiplier_pct = ?, harness_tag_id = ?, harness_rich_menu_id = ?, updated_at = ? WHERE id = ?',
        )
        .bind(next.name, next.minVisits, next.minPurchase, next.multiplierPct, next.harnessTagId, next.harnessRichMenuId, nowIso, id),
    )
  }
  // リッチメニューを変えたランクの会員は、L Harnessで切り替え直す（送信待ちに積む。同じ会員は1件にまとまる）
  const menuChanged = (after as { id: string; harnessRichMenuId: string | null }[])
    .filter(a => (before.find(b => b.id === a.id)?.harnessRichMenuId ?? null) !== a.harnessRichMenuId)
    .map(a => a.id)
  if (menuChanged.length > 0) stmts.push(enqueueSyncForRanksStatement(db, menuChanged, nowIso))
  let combination: Settings['rankCombination'] | undefined
  if (body.combination !== undefined) {
    if (body.combination !== 'or' && body.combination !== 'and') throw badRequest('invalid_combination', '条件の組み合わせは or / and です。')
    combination = body.combination
    stmts.push(...settingsStatements(db, { rankCombination: combination }, nowIso))
  }
  stmts.push(auditStatement(db, c.get('actor'), 'ranks.updated', {}, { before, after, combination }, nowIso))
  await db.batch(stmts)
  if (menuChanged.length > 0) {
    const deps = c.get('deps')
    afterResponse(c, () => processOutbox(c.env, deps.harness(c.env), deps.now(), { limit: 100 }))
  }
  return c.json({ ranks: await listRanks(db), combination: (await getSettings(db)).rankCombination, richMenuResync: menuChanged })
})

function richMenuId(v: unknown): string | null {
  const s = str(v, 'リッチメニューID', { max: 80, optional: true }) ?? null
  if (s === null || s === '') return null
  if (!RICH_MENU_ID_RE.test(s)) {
    throw badRequest('invalid_rich_menu_id', 'リッチメニューIDは「richmenu-」で始まる英数字です（L Harnessのリッチメニュー画面に表示されます）。')
  }
  return s
}

/** 指定ランクの会員（L Harnessの友だちとつながっている人と、個別メニューが付いている人）をまとめて送信待ちに積む */
function enqueueSyncForRanksStatement(db: D1Database, rankIds: string[], nowIso: string) {
  return db
    .prepare(
      `INSERT OR IGNORE INTO harness_outbox (id, member_id, kind, payload, trigger, status, attempts, next_attempt_at, created_at, updated_at)
       SELECT lower(hex(randomblob(16))), id, 'sync_member', '{}', 'design_change', 'pending', 0, ?, ?, ?
       FROM members
       WHERE rank_id IN (${rankIds.map(() => '?').join(',')})
         AND (harness_status = 'linked' OR harness_rich_menu_applied IS NOT NULL)`,
    )
    .bind(nowIso, nowIso, nowIso, ...rankIds)
}

/** 今すぐ全会員のランクを見直す（設定変更の後などに） */
adminRoutes.post('/ranks/review', async c => {
  const deps = c.get('deps')
  const result = await reviewAllRanks(c.env.DB, deps.now(), 'manual_review', c.get('actor'))
  afterResponse(c, () => processOutbox(c.env, deps.harness(c.env), deps.now(), { limit: 100 }))
  return c.json(result)
})

// ---------------- ポイント設定・連携の設定 ----------------

adminRoutes.get('/settings', async c => {
  return c.json({
    settings: await getSettings(c.env.DB),
    environment: {
      dryRun: isDryRun(c.env),
      harnessConfigProblem: harnessConfigProblem(c.env),
      lineAccountId: c.env.LINE_ACCOUNT_ID || null,
      webhookEnabled: c.env.HARNESS_WEBHOOK_ENABLED === 'true',
      qrTtlSeconds: Number(c.env.QR_TTL_SECONDS ?? 300),
    },
  })
})

adminRoutes.put('/settings', async c => {
  const body = await json(c)
  const patch: Partial<Settings> = {}
  if (body.yenPerPoint !== undefined) patch.yenPerPoint = reqInt(body.yenPerPoint, '何円で1ポイント', { min: 1, max: 100000 })
  if (body.redeemMaxPerTx !== undefined) patch.redeemMaxPerTx = reqInt(body.redeemMaxPerTx, '1回の利用上限', { min: 1, max: 10_000_000 })
  if (body.rankupMessageEnabled !== undefined) patch.rankupMessageEnabled = bool(body.rankupMessageEnabled, 'お知らせ')
  if (body.rankupMessageTemplate !== undefined) {
    patch.rankupMessageTemplate = reqStr(body.rankupMessageTemplate, 'お知らせの文面', { max: 500 })
  }
  if (Object.keys(patch).length === 0) throw badRequest('nothing_to_update', '変更する項目がありません。')
  const db = c.env.DB
  const before = await getSettings(db)
  const nowIso = nowOf(c).toISOString()
  await db.batch([
    ...settingsStatements(db, patch, nowIso),
    auditStatement(db, c.get('actor'), 'settings.updated', {}, { before, patch }, nowIso),
  ])
  return c.json({ settings: await getSettings(db) })
})

// ---------------- デザイン ----------------

adminRoutes.get('/design', async c => {
  const db = c.env.DB
  const [shop, preview, ranks] = await Promise.all([getShopDesign(db), getPublicDesign(db), listRanks(db)])
  return c.json({
    shop,
    preview,
    ranks: ranks.map(r => ({
      id: r.id,
      name: r.name,
      cardLabel: r.cardLabel ?? '',
      cardColorFrom: r.cardColorFrom ?? '#5b6473',
      cardColorTo: r.cardColorTo ?? '#2f3540',
      cardTextColor: r.cardTextColor ?? '#ffffff',
      cardImageId: r.cardImageId,
      benefits: r.benefits ?? '',
    })),
    liffId: c.env.LIFF_ID || null,
  })
})

adminRoutes.put('/design', async c => {
  const body = await json(c)
  const db = c.env.DB
  const now = nowOf(c)
  const nowIso = now.toISOString()
  const color = (v: unknown, field: string) => {
    if (!isColor(v)) throw badRequest('invalid_color', `${field}は #rrggbb の形で指定してください。`)
    return v.toLowerCase()
  }
  const imageRef = async (v: unknown, field: string): Promise<string | null> => {
    if (v === null || v === undefined || v === '') return null
    const id = reqStr(v, field, { max: 64 })
    if (!(await assetExists(db, id))) throw badRequest('unknown_image', `${field}の画像が見つかりません。もう一度アップロードしてください。`)
    return id
  }

  const stmts: D1PreparedStatement[] = []
  const patch: Partial<ShopDesign> = {}
  if (body.shop !== undefined) {
    const s = asObject(body.shop)
    patch.shopName = str(s.shopName, 'お店の名前', { max: 40, optional: true }) ?? ''
    patch.logoId = await imageRef(s.logoId, 'ロゴ')
    patch.primaryColor = color(s.primaryColor, 'メインの色')
    patch.backgroundColor = color(s.backgroundColor, '背景の色')
    stmts.push(...shopDesignStatements(db, patch, nowIso))
  }
  const before = await listRanks(db)
  const rankPatches: unknown[] = []
  if (body.ranks !== undefined) {
    if (!Array.isArray(body.ranks)) throw badRequest('invalid_ranks', 'ランクの内容が正しくありません。')
    for (const raw of body.ranks as unknown[]) {
      const r = asObject(raw)
      const id = reqStr(r.id, 'ランクID', { max: 32 })
      if (!before.some(b => b.id === id)) throw badRequest('unknown_rank', `ランク ${id} はありません。`)
      const next = {
        id,
        cardLabel: str(r.cardLabel, 'カードの表示名', { max: 30, optional: true }) || null,
        cardColorFrom: color(r.cardColorFrom, 'カードの色（左上）'),
        cardColorTo: color(r.cardColorTo, 'カードの色（右下）'),
        cardTextColor: color(r.cardTextColor, 'カードの文字色'),
        cardImageId: await imageRef(r.cardImageId, 'カードの背景画像'),
        benefits: str(r.benefits, '特典の説明', { max: 1000, optional: true }) || null,
      }
      rankPatches.push(next)
      stmts.push(
        db
          .prepare(
            `UPDATE ranks SET card_label = ?, card_color_from = ?, card_color_to = ?, card_text_color = ?, card_image_id = ?, benefits = ?, updated_at = ?
             WHERE id = ?`,
          )
          .bind(next.cardLabel, next.cardColorFrom, next.cardColorTo, next.cardTextColor, next.cardImageId, next.benefits, nowIso, id),
      )
    }
  }
  if (stmts.length === 0) throw badRequest('nothing_to_update', '変更する項目がありません。')
  stmts.push(auditStatement(db, c.get('actor'), 'design.updated', {}, { shop: patch, ranks: rankPatches }, nowIso))
  await db.batch(stmts)
  afterResponse(c, () => deleteUnusedAssets(db, now))
  return c.json({ shop: await getShopDesign(db), preview: await getPublicDesign(db) })
})

/** デザイン用の画像を受け取る（本文はそのまま画像データ）。保存したら id を返す。 */
adminRoutes.post('/design/assets', async c => {
  const len = Number(c.req.header('Content-Length') ?? 0)
  if (len > ASSET_MAX_BYTES) throw badRequest('image_too_large', '画像は500KB以下にしてください。')
  const buf = new Uint8Array(await c.req.arrayBuffer())
  const nowIso = nowOf(c).toISOString()
  const saved = await saveAsset(c.env.DB, buf, nowIso)
  await auditStatement(c.env.DB, c.get('actor'), 'design.asset_uploaded', {}, { id: saved.id, size: saved.size, type: saved.contentType }, nowIso).run()
  return c.json({ id: saved.id, url: `/api/assets/${saved.id}`, size: saved.size })
})

// ---------------- 店舗 ----------------

adminRoutes.get('/stores', async c => {
  const { results } = await c.env.DB.prepare(
    'SELECT id, name, is_active AS isActive, created_at AS createdAt FROM stores ORDER BY created_at',
  ).all()
  return c.json({ items: results })
})

adminRoutes.post('/stores', async c => {
  const body = await json(c)
  const name = reqStr(body.name, '店舗名', { max: 50 })
  const id = newId()
  const nowIso = nowOf(c).toISOString()
  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO stores (id, name, is_active, created_at, updated_at) VALUES (?, ?, 1, ?, ?)').bind(id, name, nowIso, nowIso),
    auditStatement(c.env.DB, c.get('actor'), 'store.created', { type: 'store', id }, { name }, nowIso),
  ])
  return c.json({ id }, 201)
})

adminRoutes.patch('/stores/:id', async c => {
  const body = await json(c)
  const id = c.req.param('id')
  const store = await c.env.DB.prepare('SELECT * FROM stores WHERE id = ?').bind(id).first()
  if (!store) throw notFound('店舗が見つかりません。')
  const name = str(body.name, '店舗名', { max: 50, optional: true })
  const isActive = body.isActive === undefined ? undefined : bool(body.isActive, '有効')
  const nowIso = nowOf(c).toISOString()
  await c.env.DB.batch([
    c.env.DB
      .prepare('UPDATE stores SET name = COALESCE(?, name), is_active = COALESCE(?, is_active), updated_at = ? WHERE id = ?')
      .bind(name ?? null, isActive === undefined ? null : isActive ? 1 : 0, nowIso, id),
    auditStatement(c.env.DB, c.get('actor'), isActive === false ? 'store.suspended' : 'store.updated', { type: 'store', id }, { name, isActive }, nowIso),
  ])
  return c.json({ ok: true })
})

// ---------------- スタッフ ----------------

adminRoutes.get('/staff', async c => {
  const db = c.env.DB
  const [staff, links] = await Promise.all([
    db
      .prepare(
        'SELECT id, login_id AS loginId, display_name AS displayName, role, is_active AS isActive, created_at AS createdAt FROM staff ORDER BY created_at',
      )
      .all<Record<string, unknown>>(),
    db.prepare('SELECT staff_id, store_id FROM staff_stores').all<{ staff_id: string; store_id: string }>(),
  ])
  return c.json({
    items: staff.results.map(s => ({ ...s, storeIds: links.results.filter(l => l.staff_id === s.id).map(l => l.store_id) })),
  })
})

function parseRole(v: unknown): 'owner' | 'staff' {
  if (v !== 'owner' && v !== 'staff') throw badRequest('invalid_role', '権限は owner / staff です。')
  return v
}

function parseStoreIds(v: unknown): string[] {
  if (!Array.isArray(v) || v.some(x => typeof x !== 'string')) throw badRequest('invalid_stores', '店舗の指定が正しくありません。')
  return [...new Set(v as string[])].slice(0, 100)
}

adminRoutes.post('/staff', async c => {
  const body = await json(c)
  const loginId = reqStr(body.loginId, 'ログインID', { min: 3, max: 64, pattern: /^[A-Za-z0-9._@-]+$/ })
  const displayName = reqStr(body.displayName, '表示名', { max: 50 })
  const password = reqStr(body.password, 'パスワード', { max: 200 })
  const problem = validatePasswordStrength(password)
  if (problem) throw badRequest('weak_password', problem)
  const role = parseRole(body.role)
  const storeIds = body.storeIds === undefined ? [] : parseStoreIds(body.storeIds)
  const id = newId()
  const db = c.env.DB
  const nowIso = nowOf(c).toISOString()
  try {
    await db.batch([
      db
        .prepare(
          'INSERT INTO staff (id, login_id, display_name, password_hash, role, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
        )
        .bind(id, loginId, displayName, await hashPassword(password), role, nowIso, nowIso),
      ...storeIds.map(s => db.prepare('INSERT INTO staff_stores (staff_id, store_id) SELECT ?, id FROM stores WHERE id = ?').bind(id, s)),
      auditStatement(db, c.get('actor'), 'staff.created', { type: 'staff', id }, { loginId, displayName, role, storeIds }, nowIso),
    ])
  } catch (err) {
    if (isConstraintError(err, 'login_id')) throw conflict('login_id_taken', 'このログインIDはすでに使われています。')
    throw err
  }
  return c.json({ id }, 201)
})

adminRoutes.patch('/staff/:id', async c => {
  const body = await json(c)
  const id = c.req.param('id')
  const db = c.env.DB
  const actor = c.get('actor')
  const target = await db.prepare('SELECT * FROM staff WHERE id = ?').bind(id).first<{ id: string; role: string }>()
  if (!target) throw notFound('スタッフが見つかりません。')
  const displayName = str(body.displayName, '表示名', { max: 50, optional: true })
  const role = body.role === undefined ? undefined : parseRole(body.role)
  const isActive = body.isActive === undefined ? undefined : bool(body.isActive, '有効')
  const storeIds = body.storeIds === undefined ? undefined : parseStoreIds(body.storeIds)
  const password = str(body.password, 'パスワード', { max: 200, optional: true })
  if (password) {
    const problem = validatePasswordStrength(password)
    if (problem) throw badRequest('weak_password', problem)
  }
  // 自分自身を停止・降格すると誰も管理できなくなるため禁止
  if (id === actor.id && (isActive === false || role === 'staff')) {
    throw badRequest('cannot_lock_self', '自分自身の停止・オーナー権限の解除はできません。別のオーナーで操作してください。')
  }
  const nowIso = nowOf(c).toISOString()
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        'UPDATE staff SET display_name = COALESCE(?, display_name), role = COALESCE(?, role), is_active = COALESCE(?, is_active), updated_at = ? WHERE id = ?',
      )
      .bind(displayName ?? null, role ?? null, isActive === undefined ? null : isActive ? 1 : 0, nowIso, id),
  ]
  if (password) stmts.push(db.prepare('UPDATE staff SET password_hash = ? WHERE id = ?').bind(await hashPassword(password), id))
  if (storeIds) {
    stmts.push(db.prepare('DELETE FROM staff_stores WHERE staff_id = ?').bind(id))
    for (const s of storeIds) stmts.push(db.prepare('INSERT INTO staff_stores (staff_id, store_id) SELECT ?, id FROM stores WHERE id = ?').bind(id, s))
  }
  // 停止・権限変更・パスワード再設定のときは、そのスタッフのログインを切る
  if (isActive === false || role !== undefined || password) stmts.push(db.prepare('DELETE FROM staff_sessions WHERE staff_id = ?').bind(id))
  stmts.push(
    auditStatement(
      db,
      actor,
      isActive === false ? 'staff.suspended' : 'staff.updated',
      { type: 'staff', id },
      { displayName, role, isActive, storeIds, passwordReset: !!password },
      nowIso,
    ),
  )
  await db.batch(stmts)
  return c.json({ ok: true })
})

// ---------------- 操作ログ ----------------

adminRoutes.get('/audit', async c => {
  const page = Math.max(1, Number(c.req.query('page')) || 1)
  const { results } = await c.env.DB.prepare(
    `SELECT a.id, a.created_at AS createdAt, a.staff_login_id AS staffLoginId, st.display_name AS staffName,
       a.action, a.target_type AS targetType, a.target_id AS targetId, a.detail
     FROM audit_logs a LEFT JOIN staff st ON st.id = a.staff_id ORDER BY a.created_at DESC, a.rowid DESC LIMIT 100 OFFSET ?`,
  )
    .bind((page - 1) * 100)
    .all<Record<string, unknown>>()
  return c.json({ items: results.map(r => ({ ...r, detail: r.detail ? JSON.parse(String(r.detail)) : null })), page })
})

// ---------------- L Harness連携 ----------------

adminRoutes.get('/harness', async c => {
  const db = c.env.DB
  const status = c.req.query('status')
  const filter = status && ['pending', 'processing', 'sent', 'dry_run', 'skipped', 'failed'].includes(status) ? status : null
  const [counts, jobs, notFoundCount] = await Promise.all([
    db.prepare('SELECT status, COUNT(*) AS n FROM harness_outbox GROUP BY status').all<{ status: string; n: number }>(),
    db
      .prepare(
        `SELECT o.id, o.member_id AS memberId, m.display_name AS displayName, o.kind, o.trigger, o.status, o.attempts,
           o.last_error AS lastError, o.result, o.next_attempt_at AS nextAttemptAt, o.created_at AS createdAt, o.updated_at AS updatedAt
         FROM harness_outbox o LEFT JOIN members m ON m.id = o.member_id
         ${filter ? 'WHERE o.status = ?' : ''} ORDER BY o.updated_at DESC LIMIT 100`,
      )
      .bind(...(filter ? [filter] : []))
      .all<Record<string, unknown>>(),
    db.prepare("SELECT COUNT(*) AS n FROM members WHERE harness_status = 'not_found'").first<{ n: number }>(),
  ])
  let apiHost: string | null = null
  try {
    apiHost = new URL(c.env.LINE_HARNESS_API_URL).host
  } catch {
    apiHost = null
  }
  return c.json({
    config: {
      dryRun: isDryRun(c.env),
      problem: harnessConfigProblem(c.env),
      apiHost,
      lineAccountId: c.env.LINE_ACCOUNT_ID || null,
      webhookEnabled: c.env.HARNESS_WEBHOOK_ENABLED === 'true',
    },
    counts: Object.fromEntries(counts.results.map(r => [r.status, r.n])),
    membersNotFound: notFoundCount?.n ?? 0,
    jobs: jobs.results.map(j => ({ ...j, result: j.result ? JSON.parse(String(j.result)) : null })),
  })
})

/** 失敗分の再送（ids を省くと失敗分すべて） */
adminRoutes.post('/harness/retry', async c => {
  const body = await json(c)
  const ids = body.ids === undefined ? undefined : parseStoreIds(body.ids)
  const deps = c.get('deps')
  const now = deps.now()
  const count = await retryFailed(c.env.DB, now, ids)
  await auditStatement(c.env.DB, c.get('actor'), 'harness.retried', {}, { count, ids: ids ?? 'all_failed' }, now.toISOString()).run()
  const summary = await processOutbox(c.env, deps.harness(c.env), deps.now(), { limit: 50 })
  return c.json({ requeued: count, summary })
})

/** 送信待ちを今すぐ処理する */
adminRoutes.post('/harness/process', async c => {
  const deps = c.get('deps')
  const summary = await processOutbox(c.env, deps.harness(c.env), deps.now(), { limit: 100 })
  return c.json({ summary })
})
