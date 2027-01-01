import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  accountIdOf,
  clearStorage,
  getStoragePath,
  listAccounts,
  loadStorage,
  removeAccount,
  saveStorage,
  switchAccount,
  updateStorage,
} from '../src/storage.js'
import type { CodeBuddyStorage } from '../src/storage.js'

let home: string
let credentialPath: string

/** A complete credential, with any field overridable per test. */
function credential(over: Partial<CodeBuddyStorage> = {}): CodeBuddyStorage {
  return {
    site: 'cn',
    auth: {
      accessToken: 'access-1',
      expiresAt: 1_700_000_000_000,
      refreshToken: 'refresh-1',
      refreshExpiresAt: 1_700_100_000_000,
      domain: 'corp.example',
    },
    account: { uid: 'uid-1', nickname: 'Nick' },
    ...over,
  }
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'codebuddy-storage-'))
  credentialPath = join(home, 'nested', 'codebuddy-auth.json')
  // The escape hatch exists precisely so tests and relocations can point the
  // store somewhere else; set it before any call reads the path.
  process.env['DSH_CODEBUDDY_AUTH_FILE'] = credentialPath
})

afterEach(async () => {
  delete process.env['DSH_CODEBUDDY_AUTH_FILE']
  await rm(home, { recursive: true, force: true })
})

describe('getStoragePath', () => {
  it('honors the explicit override', () => {
    expect(getStoragePath()).toBe(credentialPath)
  })

  it('ignores an empty override so an unset variable is not "root"', () => {
    process.env['DSH_CODEBUDDY_AUTH_FILE'] = ''
    expect(getStoragePath()).not.toBe('')
    expect(getStoragePath()).toContain('codebuddy-auth.json')
  })
})

describe('saveStorage / loadStorage', () => {
  it('round-trips a credential', async () => {
    const original = credential()
    await saveStorage(original)
    await expect(loadStorage()).resolves.toEqual(original)
  })

  it('round-trips the enterprise account fields', async () => {
    const original = credential({
      site: 'intl',
      account: {
        uid: 'uid-2',
        nickname: 'Corporate Nick',
        uin: '12345',
        enterpriseId: 'ent-9',
        enterpriseName: 'Example Corp',
        enterpriseUserName: 'nick.corp',
        departmentFullName: 'R&D/Platform',
      },
    })
    await saveStorage(original)
    await expect(loadStorage()).resolves.toEqual(original)
  })

  it('creates the containing directory', async () => {
    await saveStorage(credential())
    await expect(stat(credentialPath)).resolves.toBeDefined()
  })

  it('writes owner-only permissions and no temp file is left behind', async () => {
    await saveStorage(credential())
    const stats = await stat(credentialPath)
    expect(stats.mode & 0o777).toBe(0o600)
    const leftovers = (await readdir(join(home, 'nested'))).filter(name => name !== 'codebuddy-auth.json')
    expect(leftovers).toEqual([])
  })

  it('writes indented JSON, not a single line', async () => {
    await saveStorage(credential())
    const raw = await readFile(credentialPath, 'utf-8')
    expect(raw).toContain('\n  "version": 2')
    expect(JSON.parse(raw)).toMatchObject({
      version: 2,
      activeId: accountIdOf(credential()),
      accounts: [{ site: 'cn' }],
    })
  })

  it('replaces an existing credential atomically', async () => {
    await saveStorage(credential())
    const next = credential({ account: { uid: 'uid-2', nickname: 'Second' } })
    await saveStorage(next)
    await expect(loadStorage()).resolves.toEqual(next)
  })

  it('leaves the existing credential intact when the new write fails', async () => {
    // The write is temp-then-rename, so a failed save must not touch the file
    // that is already on disk. Writing in place would unlink the live
    // credential on failure and strand the user with no way to tell that from
    // "never logged in".
    await saveStorage(credential())
    const before = await readFile(credentialPath, 'utf-8')

    // Fail the temp write by making its directory read-only for this attempt.
    const directory = join(home, 'nested')
    await chmod(directory, 0o500)
    try {
      await expect(saveStorage(credential({ account: { uid: 'uid-2', nickname: 'Second' } })))
        .rejects.toBeDefined()
    } finally {
      await chmod(directory, 0o700)
    }

    await expect(readFile(credentialPath, 'utf-8')).resolves.toBe(before)
    await expect(loadStorage()).resolves.toEqual(credential())
  })
})

describe('loadStorage — rejected files', () => {
  it('reports absence when nothing was ever written', async () => {
    await expect(loadStorage()).resolves.toBeUndefined()
  })

  it('reports absence for a group- or world-readable file', async () => {
    // A credential another host user could read is treated as absent: the
    // next login rewrites it owner-only, which is the self-healing remedy.
    await saveStorage(credential())
    await chmod(credentialPath, 0o644)
    await expect(loadStorage()).resolves.toBeUndefined()
  })

  it('reports absence for a group-readable file', async () => {
    await saveStorage(credential())
    await chmod(credentialPath, 0o640)
    await expect(loadStorage()).resolves.toBeUndefined()
  })

  it('reports absence for corrupt JSON rather than throwing', async () => {
    await mkdir(join(home, 'nested'), { recursive: true })
    await writeFile(credentialPath, '{ not json', { mode: 0o600 })
    await expect(loadStorage()).resolves.toBeUndefined()
  })

  it('reports absence for a document missing the access token', async () => {
    await mkdir(join(home, 'nested'), { recursive: true })
    const broken = { ...credential(), auth: { domain: 'd' } }
    await writeFile(credentialPath, JSON.stringify(broken), { mode: 0o600 })
    await expect(loadStorage()).resolves.toBeUndefined()
  })

  it('reports absence for a document missing the account uid', async () => {
    await mkdir(join(home, 'nested'), { recursive: true })
    const broken = { ...credential(), account: { nickname: 'no uid' } }
    await writeFile(credentialPath, JSON.stringify(broken), { mode: 0o600 })
    await expect(loadStorage()).resolves.toBeUndefined()
  })

  it('reports absence for a JSON null document', async () => {
    await mkdir(join(home, 'nested'), { recursive: true })
    await writeFile(credentialPath, 'null', { mode: 0o600 })
    await expect(loadStorage()).resolves.toBeUndefined()
  })
})

describe('loadStorage — normalization', () => {
  it('defaults the site of a credential written before sites existed', async () => {
    await mkdir(join(home, 'nested'), { recursive: true })
    const legacy = credential()
    const { site: _site, ...withoutSite } = legacy
    await writeFile(credentialPath, JSON.stringify(withoutSite), { mode: 0o600 })
    const loaded = await loadStorage()
    expect(loaded?.site).toBe('cn')
  })

  it('resolves an unknown site to the default', async () => {
    await mkdir(join(home, 'nested'), { recursive: true })
    await writeFile(credentialPath, JSON.stringify({ ...credential(), site: 'mars' }), { mode: 0o600 })
    await expect(loadStorage()).resolves.toMatchObject({ site: 'cn' })
  })

  it('trims empty optional account fields so no surface renders a blank row', async () => {
    // Older credentials can carry `uin: ""` from the wire; every consumer
    // tests `=== undefined`, so the load is where that is normalized.
    await mkdir(join(home, 'nested'), { recursive: true })
    await writeFile(credentialPath, JSON.stringify({
      ...credential(),
      account: { uid: 'u', nickname: 'N', uin: '', enterpriseId: '', enterpriseName: '', enterpriseUserName: '', departmentFullName: '' },
    }), { mode: 0o600 })

    const loaded = await loadStorage()
    expect(loaded?.account).toEqual({ uid: 'u', nickname: 'N' })
  })

  it('keeps the non-empty optional fields while trimming the empty ones', async () => {
    await mkdir(join(home, 'nested'), { recursive: true })
    await writeFile(credentialPath, JSON.stringify({
      ...credential(),
      account: { uid: 'u', nickname: 'N', uin: '', enterpriseId: 'ent' },
    }), { mode: 0o600 })
    await expect(loadStorage()).resolves.toMatchObject({ account: { uid: 'u', nickname: 'N', enterpriseId: 'ent' } })
  })
})

describe('clearStorage', () => {
  it('removes the stored credential', async () => {
    await saveStorage(credential())
    await clearStorage()
    await expect(loadStorage()).resolves.toBeUndefined()
  })

  it('treats an already-absent file as the desired end state', async () => {
    await expect(clearStorage()).resolves.toBeUndefined()
    await expect(clearStorage()).resolves.toBeUndefined()
  })
})

describe('multiple accounts', () => {
  const first = () => credential()
  const second = () => credential({
    site: 'intl',
    auth: {
      accessToken: 'access-2',
      expiresAt: 1_700_000_000_000,
      refreshToken: 'refresh-2',
      refreshExpiresAt: 1_700_100_000_000,
      domain: 'other.example',
    },
    account: { uid: 'uid-2', nickname: 'Second' },
  })

  it('keeps the first account when a second signs in, and activates the second', async () => {
    await saveStorage(first())
    await saveStorage(second())
    const entries = await listAccounts()
    expect(entries.map(entry => [entry.storage.account.uid, entry.active])).toEqual([
      ['uid-1', false],
      ['uid-2', true],
    ])
    await expect(loadStorage()).resolves.toEqual(second())
  })

  it('replaces a re-signed-in account in place instead of duplicating it', async () => {
    await saveStorage(first())
    await saveStorage(second())
    const refreshed = credential({
      auth: { ...first().auth, accessToken: 'access-1b', refreshToken: 'refresh-1b' },
    })
    await saveStorage(refreshed)
    const entries = await listAccounts()
    expect(entries).toHaveLength(2)
    await expect(loadStorage()).resolves.toEqual(refreshed)
  })

  it('keeps the same uid on both sites and as personal/enterprise apart', async () => {
    await saveStorage(credential({ account: { uid: 'same', nickname: 'CN' } }))
    await saveStorage(credential({ site: 'intl', account: { uid: 'same', nickname: 'Intl' } }))
    await saveStorage(credential({ account: { uid: 'same', nickname: 'Corp', enterpriseId: 'ent-1' } }))
    expect(await listAccounts()).toHaveLength(3)
  })

  it('switches the active account and back', async () => {
    await saveStorage(first())
    await saveStorage(second())
    await expect(switchAccount(accountIdOf(first()))).resolves.toEqual(first())
    await expect(loadStorage()).resolves.toEqual(first())
    await expect(switchAccount(accountIdOf(second()))).resolves.toEqual(second())
    await expect(loadStorage()).resolves.toEqual(second())
  })

  it('changes nothing when switching to an unknown id', async () => {
    await saveStorage(first())
    const before = await readFile(credentialPath, 'utf-8')
    await expect(switchAccount('cn:nobody:')).resolves.toBeUndefined()
    await expect(readFile(credentialPath, 'utf-8')).resolves.toBe(before)
    await expect(loadStorage()).resolves.toEqual(first())
  })

  it('updates refreshed tokens without moving the active pointer', async () => {
    await saveStorage(first())
    await saveStorage(second())
    const refreshedFirst = credential({
      auth: { ...first().auth, accessToken: 'access-1b', refreshToken: 'refresh-1b' },
    })
    await expect(updateStorage(refreshedFirst)).resolves.toBe(true)
    // Still signed in as the second account; the first carries fresh tokens.
    await expect(loadStorage()).resolves.toEqual(second())
    await switchAccount(accountIdOf(first()))
    await expect(loadStorage()).resolves.toEqual(refreshedFirst)
  })

  it('does not resurrect an account removed while its refresh was in flight', async () => {
    await saveStorage(first())
    await saveStorage(second())
    await removeAccount(accountIdOf(first()))
    await expect(updateStorage(first())).resolves.toBe(false)
    expect((await listAccounts()).map(entry => entry.storage.account.uid)).toEqual(['uid-2'])
  })

  it('falls back to the remaining account when the active one is removed', async () => {
    await saveStorage(first())
    await saveStorage(second())
    await expect(removeAccount(accountIdOf(second()))).resolves.toBe(true)
    await expect(loadStorage()).resolves.toEqual(first())
  })

  it('leaves the active account alone when another is removed', async () => {
    await saveStorage(first())
    await saveStorage(second())
    await expect(removeAccount(accountIdOf(first()))).resolves.toBe(true)
    await expect(loadStorage()).resolves.toEqual(second())
  })

  it('reports signed out and removes the file when the last account goes', async () => {
    await saveStorage(first())
    await expect(removeAccount(accountIdOf(first()))).resolves.toBe(true)
    await expect(loadStorage()).resolves.toBeUndefined()
    await expect(stat(credentialPath)).rejects.toBeDefined()
    await expect(removeAccount(accountIdOf(first()))).resolves.toBe(false)
  })

  it('signs out of the active account only, landing on the next stored one', async () => {
    await saveStorage(first())
    await saveStorage(second())
    await clearStorage()
    await expect(loadStorage()).resolves.toEqual(first())
    await clearStorage()
    await expect(loadStorage()).resolves.toBeUndefined()
  })

  it('loses neither the switch nor the refreshed tokens when they race', async () => {
    await saveStorage(first())
    await saveStorage(second())
    const refreshedSecond = credential({
      ...second(),
      auth: { ...second().auth, accessToken: 'access-2b', refreshToken: 'refresh-2b' },
    })
    // A refresh of the outgoing account completing alongside the switch:
    // serialization must keep both the new active pointer and the tokens.
    await Promise.all([
      switchAccount(accountIdOf(first())),
      updateStorage(refreshedSecond),
    ])
    await expect(loadStorage()).resolves.toEqual(first())
    await switchAccount(accountIdOf(second()))
    await expect(loadStorage()).resolves.toEqual(refreshedSecond)
  })

  it('reads a legacy single-credential file as the active account and migrates on write', async () => {
    await mkdir(join(home, 'nested'), { recursive: true })
    await writeFile(credentialPath, JSON.stringify(first()), { mode: 0o600 })
    await expect(loadStorage()).resolves.toEqual(first())
    expect(await listAccounts()).toEqual([
      { id: accountIdOf(first()), storage: first(), active: true },
    ])
    await saveStorage(second())
    const parsed = JSON.parse(await readFile(credentialPath, 'utf-8')) as { version?: unknown }
    expect(parsed.version).toBe(2)
    expect(await listAccounts()).toHaveLength(2)
    const stats = await stat(credentialPath)
    expect(stats.mode & 0o777).toBe(0o600)
  })

  it('drops unusable entries and repairs a dangling active pointer', async () => {
    await mkdir(join(home, 'nested'), { recursive: true })
    await writeFile(credentialPath, JSON.stringify({
      version: 2,
      activeId: 'cn:gone:',
      accounts: [{ broken: true }, first()],
    }), { mode: 0o600 })
    await expect(loadStorage()).resolves.toEqual(first())
  })
})
