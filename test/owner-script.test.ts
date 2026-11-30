import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { verifyPassword } from '../src/lib/crypto'

describe('scripts/create-owner.mjs のパスワード形式', () => {
  it('Node の pbkdf2Sync で作ったハッシュを Worker 側で検証できる', async () => {
    const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    const salt = randomBytes(16)
    const hash = pbkdf2Sync('owner-password-xyz', salt, 100000, 32, 'sha256')
    const stored = `pbkdf2-sha256$100000$${b64url(salt)}$${b64url(hash)}`
    expect(await verifyPassword('owner-password-xyz', stored)).toBe(true)
    expect(await verifyPassword('wrong-password', stored)).toBe(false)
  })
})
