import { render } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { api, ApiError } from '../shared/api'
import { currentStaff, doLogout, LoginForm, type StaffUser } from '../shared/login'
import '../shared/style.css'
import { Dashboard } from './pages/dashboard'
import { HarnessPage } from './pages/harness'
import { AuditPage } from './pages/audit'
import { MemberDetail, Members } from './pages/members'
import { RanksPage } from './pages/ranks'
import { DesignPage } from './pages/design'
import { SettingsPage } from './pages/settings'
import { StaffStoresPage } from './pages/staff'

type Tab = 'dashboard' | 'members' | 'ranks' | 'design' | 'settings' | 'staff' | 'audit' | 'harness' | 'password'

const TABS: [Tab, string][] = [
  ['dashboard', 'ダッシュボード'],
  ['members', '会員'],
  ['ranks', 'ランク設定'],
  ['design', 'デザイン'],
  ['settings', 'ポイント設定'],
  ['staff', '店舗・スタッフ'],
  ['audit', '操作ログ'],
  ['harness', 'L Harness連携'],
]

function PasswordPage() {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  return (
    <div class="card" style={{ maxWidth: 480 }}>
      <h2 style={{ marginTop: 0 }}>パスワード変更</h2>
      <label>現在のパスワード</label>
      <input type="password" autocomplete="current-password" value={current} onInput={e => setCurrent((e.target as HTMLInputElement).value)} />
      <label>新しいパスワード（10文字以上）</label>
      <input type="password" autocomplete="new-password" value={next} onInput={e => setNext((e.target as HTMLInputElement).value)} />
      {msg && <div class={msg.ok ? 'success' : 'error'}>{msg.text}</div>}
      <p />
      <button
        class="primary"
        onClick={async () => {
          try {
            await api('/auth/password', { body: { currentPassword: current, newPassword: next } })
            setMsg({ ok: true, text: '変更しました。もう一度ログインしてください。' })
            setTimeout(() => location.reload(), 1500)
          } catch (e) {
            setMsg({ ok: false, text: e instanceof ApiError ? e.message : String(e) })
          }
        }}
      >
        変更する
      </button>
    </div>
  )
}

function Shell({ staff }: { staff: StaffUser }) {
  const initial = (location.hash.slice(1).split('/')[0] as Tab) || 'dashboard'
  const [tab, setTab] = useState<Tab>(initial)
  const [memberId, setMemberId] = useState<string | null>(location.hash.startsWith('#members/') ? location.hash.split('/')[1] : null)

  const go = (t: Tab, id: string | null = null) => {
    setTab(t)
    setMemberId(id)
    history.replaceState(null, '', `#${t}${id ? `/${id}` : ''}`)
    window.scrollTo(0, 0)
  }

  if (staff.role !== 'owner') {
    return (
      <div class="wrap">
        <div class="error">管理画面はオーナーだけが使えます。スタッフの方は <a href="/staff/">スタッフ画面</a> をお使いください。</div>
        <button onClick={doLogout}>ログアウト</button>
      </div>
    )
  }

  return (
    <div>
      <div class="topbar">
        <div class="wrap-wide">
          <span class="title">会員カード 管理</span>
          <a href="/staff/" class="muted">スタッフ画面</a>
          <button class="small" onClick={() => go('password')}>パスワード</button>
          <button class="small" onClick={doLogout}>ログアウト</button>
        </div>
      </div>
      <div class="wrap-wide">
        <div class="tabs">
          {TABS.map(([t, label]) => (
            <button class={tab === t ? 'active' : ''} onClick={() => go(t)}>
              {label}
            </button>
          ))}
        </div>
        {tab === 'dashboard' && <Dashboard go={go} />}
        {tab === 'members' && !memberId && <Members open={id => go('members', id)} />}
        {tab === 'members' && memberId && <MemberDetail id={memberId} back={() => go('members')} />}
        {tab === 'ranks' && <RanksPage />}
        {tab === 'design' && <DesignPage />}
        {tab === 'settings' && <SettingsPage />}
        {tab === 'staff' && <StaffStoresPage me={staff} />}
        {tab === 'audit' && <AuditPage />}
        {tab === 'harness' && <HarnessPage openMember={id => go('members', id)} />}
        {tab === 'password' && <PasswordPage />}
        <p class="muted center">{staff.displayName}（{staff.loginId}）でログイン中</p>
      </div>
    </div>
  )
}

function App() {
  const [staff, setStaff] = useState<StaffUser | null | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    currentStaff().then(setStaff).catch(e => setError(String(e)))
  }, [])
  if (error) return <div class="wrap"><div class="error">{error}</div></div>
  if (staff === undefined) return <div class="wrap center muted">読み込み中…</div>
  if (staff === null) return <LoginForm title="会員カード 管理画面" onLogin={setStaff} />
  return <Shell staff={staff} />
}

render(<App />, document.getElementById('app')!)
