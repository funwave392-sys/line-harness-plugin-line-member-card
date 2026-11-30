import { useState } from 'preact/hooks'
import { api, dateTime } from '../../shared/api'
import type { StaffUser } from '../../shared/login'
import { ErrorBox, errText, useApi } from '../ui'

interface Store {
  id: string
  name: string
  isActive: number
}

interface Staff {
  id: string
  loginId: string
  displayName: string
  role: 'owner' | 'staff'
  isActive: number
  storeIds: string[]
  createdAt: string
}

export function StaffStoresPage({ me }: { me: StaffUser }) {
  const stores = useApi<{ items: Store[] }>('/admin/stores')
  const staff = useApi<{ items: Staff[] }>('/admin/staff')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [storeName, setStoreName] = useState('')
  const [form, setForm] = useState({ loginId: '', displayName: '', password: '', role: 'staff' as 'owner' | 'staff', storeIds: [] as string[] })

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setMsg(null)
    try {
      await fn()
      setMsg({ ok: true, text: ok })
      await Promise.all([stores.reload(), staff.reload()])
    } catch (e) {
      setMsg({ ok: false, text: errText(e) })
    }
  }

  const activeStores = stores.data?.items ?? []
  const storeName_ = (id: string) => activeStores.find(s => s.id === id)?.name ?? id

  return (
    <div>
      {msg && <div class={msg.ok ? 'success' : 'error'}>{msg.text}</div>}
      <ErrorBox error={stores.error ?? staff.error} />

      <div class="card">
        <h2 style={{ marginTop: 0 }}>店舗</h2>
        <div class="table-wrap">
          <table>
            <thead><tr><th>店舗名</th><th>状態</th><th /></tr></thead>
            <tbody>
              {activeStores.map(s => (
                <tr>
                  <td>{s.name}</td>
                  <td>{s.isActive ? '利用中' : '停止中'}</td>
                  <td>
                    <button class="small" onClick={() => {
                      const name = prompt('新しい店舗名', s.name)
                      if (name) void run(() => api(`/admin/stores/${s.id}`, { method: 'PATCH', body: { name } }), '店舗名を変更しました。')
                    }}>名前変更</button>{' '}
                    <button class={`small ${s.isActive ? 'danger' : ''}`} onClick={() =>
                      run(() => api(`/admin/stores/${s.id}`, { method: 'PATCH', body: { isActive: !s.isActive } }), s.isActive ? '停止しました。' : '再開しました。')
                    }>{s.isActive ? '停止' : '再開'}</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div class="row" style={{ marginTop: 10 }}>
          <input class="grow" placeholder="新しい店舗名" value={storeName} onInput={e => setStoreName((e.target as HTMLInputElement).value)} style={{ maxWidth: 320 }} />
          <button disabled={!storeName.trim()} onClick={() => run(async () => {
            await api('/admin/stores', { body: { name: storeName } })
            setStoreName('')
          }, '店舗を追加しました。')}>店舗を追加</button>
        </div>
      </div>

      <div class="card">
        <h2 style={{ marginTop: 0 }}>スタッフ</h2>
        <p class="muted">オーナー：管理画面とスタッフ画面のすべて。スタッフ：スタッフ画面（QR読み取り・加算・利用）だけ。割り当てた店舗でだけ操作できます。</p>
        <div class="table-wrap">
          <table>
            <thead><tr><th>表示名</th><th>ログインID</th><th>権限</th><th>店舗</th><th>状態</th><th>登録</th><th /></tr></thead>
            <tbody>
              {(staff.data?.items ?? []).map(s => (
                <tr>
                  <td>{s.displayName}</td>
                  <td>{s.loginId}</td>
                  <td>{s.role === 'owner' ? 'オーナー' : 'スタッフ'}</td>
                  <td class="wrap-cell">{s.role === 'owner' ? 'すべて' : s.storeIds.map(storeName_).join('、') || '(なし)'}</td>
                  <td>{s.isActive ? '利用中' : '停止中'}</td>
                  <td>{dateTime(s.createdAt)}</td>
                  <td>
                    {s.id !== me.id && (
                      <>
                        <button class={`small ${s.isActive ? 'danger' : ''}`} onClick={() =>
                          run(() => api(`/admin/staff/${s.id}`, { method: 'PATCH', body: { isActive: !s.isActive } }), s.isActive ? '停止しました（ログイン中の端末も切断）。' : '再開しました。')
                        }>{s.isActive ? '停止' : '再開'}</button>{' '}
                        <button class="small" onClick={() =>
                          run(() => api(`/admin/staff/${s.id}`, { method: 'PATCH', body: { role: s.role === 'owner' ? 'staff' : 'owner' } }), '権限を変更しました。')
                        }>{s.role === 'owner' ? 'スタッフにする' : 'オーナーにする'}</button>{' '}
                      </>
                    )}
                    <button class="small" onClick={() => {
                      const password = prompt('新しいパスワード（10文字以上）')
                      if (password) void run(() => api(`/admin/staff/${s.id}`, { method: 'PATCH', body: { password } }), 'パスワードを再設定しました。')
                    }}>パスワード再設定</button>{' '}
                    {s.role === 'staff' && (
                      <button class="small" onClick={() => {
                        const names = prompt(`担当店舗をカンマ区切りで（${activeStores.map(x => x.name).join('、')}）`, s.storeIds.map(storeName_).join(','))
                        if (names === null) return
                        const ids = names.split(/[,、]/).map(n => n.trim()).filter(Boolean).map(n => activeStores.find(x => x.name === n)?.id).filter((x): x is string => !!x)
                        void run(() => api(`/admin/staff/${s.id}`, { method: 'PATCH', body: { storeIds: ids } }), '担当店舗を変更しました。')
                      }}>店舗</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <h3>スタッフを追加</h3>
        <div class="grid">
          <div><label>ログインID（英数字）</label><input value={form.loginId} onInput={e => setForm(f => ({ ...f, loginId: (e.target as HTMLInputElement).value }))} /></div>
          <div><label>表示名</label><input value={form.displayName} onInput={e => setForm(f => ({ ...f, displayName: (e.target as HTMLInputElement).value }))} /></div>
          <div><label>初期パスワード（10文字以上）</label><input type="password" autocomplete="new-password" value={form.password} onInput={e => setForm(f => ({ ...f, password: (e.target as HTMLInputElement).value }))} /></div>
          <div>
            <label>権限</label>
            <select value={form.role} onChange={e => setForm(f => ({ ...f, role: (e.target as HTMLSelectElement).value as 'owner' | 'staff' }))}>
              <option value="staff">スタッフ</option>
              <option value="owner">オーナー</option>
            </select>
          </div>
        </div>
        {form.role === 'staff' && (
          <div>
            <label>担当店舗</label>
            <div class="row">
              {activeStores.filter(s => s.isActive).map(s => (
                <label class="row" style={{ margin: 0, color: 'var(--text)' }}>
                  <input type="checkbox" checked={form.storeIds.includes(s.id)} onChange={e => {
                    const on = (e.target as HTMLInputElement).checked
                    setForm(f => ({ ...f, storeIds: on ? [...f.storeIds, s.id] : f.storeIds.filter(x => x !== s.id) }))
                  }} />
                  {s.name}
                </label>
              ))}
            </div>
          </div>
        )}
        <p />
        <button class="primary" disabled={!form.loginId || !form.displayName || !form.password} onClick={() => run(async () => {
          await api('/admin/staff', { body: form })
          setForm({ loginId: '', displayName: '', password: '', role: 'staff', storeIds: [] })
        }, 'スタッフを追加しました。')}>追加する</button>
      </div>
    </div>
  )
}
