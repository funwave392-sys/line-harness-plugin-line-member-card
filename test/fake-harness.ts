import { HarnessCallError, type HarnessFriend, type HarnessPort } from '../src/harness/client'

/** L Harness SDK / API の偽物。呼び出しを記録し、失敗を注入できる。冪等キーの再生も本体と同じように扱う。 */
export class FakeHarness implements HarnessPort {
  friends = new Map<string, HarnessFriend>()
  metadata = new Map<string, Record<string, unknown>>()
  messages: { friendId: string; text: string; key: string }[] = []
  calls: string[] = []
  private usedKeys = new Set<string>()
  /** メソッド名ごとに、次の n 回を失敗させる */
  failures = new Map<string, { count: number; status: number }>()

  addFriend(lineUserId: string, id = `friend-${lineUserId.slice(1, 9)}`, accountId = 'acc-1'): HarnessFriend {
    const f: HarnessFriend = { id, lineUserId, lineAccountId: accountId, isFollowing: true, tagIds: [] }
    this.friends.set(id, f)
    return f
  }

  failNext(method: keyof HarnessPort, count: number, status = 503) {
    this.failures.set(method, { count, status })
  }

  private maybeFail(method: string) {
    this.calls.push(method)
    const f = this.failures.get(method)
    if (f && f.count > 0) {
      f.count--
      throw new HarnessCallError(`${method}: HTTP ${f.status}`, f.status, null, f.status >= 500 || f.status === 429)
    }
  }

  async findFriendByLineUserId(lineUserId: string) {
    this.maybeFail('findFriendByLineUserId')
    return [...this.friends.values()].find(f => f.lineUserId === lineUserId) ?? null
  }

  async getFriend(friendId: string) {
    this.maybeFail('getFriend')
    const f = this.friends.get(friendId)
    return f ? { ...f, tagIds: [...f.tagIds] } : null
  }

  async addTag(friendId: string, tagId: string, key: string) {
    this.maybeFail('addTag')
    if (this.usedKeys.has(`tag:${friendId}:${key}`)) return
    this.usedKeys.add(`tag:${friendId}:${key}`)
    const f = this.friends.get(friendId)
    if (!f) throw new HarnessCallError('not found', 404, null, true)
    if (!f.tagIds.includes(tagId)) f.tagIds.push(tagId)
  }

  async removeTag(friendId: string, tagId: string, key: string) {
    this.maybeFail('removeTag')
    if (this.usedKeys.has(`tag:${friendId}:${key}`)) return
    this.usedKeys.add(`tag:${friendId}:${key}`)
    const f = this.friends.get(friendId)
    if (!f) throw new HarnessCallError('not found', 404, null, true)
    f.tagIds = f.tagIds.filter(t => t !== tagId)
  }

  async setMetadata(friendId: string, fields: Record<string, unknown>) {
    this.maybeFail('setMetadata')
    this.metadata.set(friendId, { ...(this.metadata.get(friendId) ?? {}), ...fields })
  }

  async sendText(friendId: string, text: string, key: string) {
    this.maybeFail('sendText')
    if (this.usedKeys.has(`msg:${friendId}:${key}`)) return
    this.usedKeys.add(`msg:${friendId}:${key}`)
    this.messages.push({ friendId, text, key })
  }

  /** 友だちごとの個別リッチメニュー（ないものは共通メニュー） */
  richMenus = new Map<string, string>()

  async setRichMenu(friendId: string, richMenuId: string) {
    this.maybeFail('setRichMenu')
    if (!this.friends.has(friendId)) throw new HarnessCallError('not found', 404, null, true)
    this.richMenus.set(friendId, richMenuId)
  }

  async removeRichMenu(friendId: string) {
    this.maybeFail('removeRichMenu')
    if (!this.friends.has(friendId)) throw new HarnessCallError('not found', 404, null, true)
    this.richMenus.delete(friendId)
  }
}
