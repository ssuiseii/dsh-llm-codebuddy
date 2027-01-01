/**
 * Durable OAuth token storage, owner-only on disk.
 *
 * The store lives in the harness home (`$DSH_HOME`, resolved via the same
 * `@deepseek-ai/dsh-home-paths` the harness uses) rather than in the plugin
 * package, so a reinstall does not sign the user out. Writes are atomic
 * (write-temp-then-rename) because the login CLI and a running harness can
 * both write: a torn file would strand the user with an unreadable credential
 * and no way to tell that from "never logged in".
 *
 * Several accounts can be stored at once with one of them active, so hitting
 * one account's limit is a switch rather than a sign-out/sign-in round trip.
 * The file keeps its original path; a file written before multi-account
 * support holds a single credential and reads as a one-account store whose
 * only account is active, so upgrading needs no fresh sign-in. The next
 * write persists the multi-account shape.
 *
 * @module dsh-llm-codebuddy/storage
 */

import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'
import { randomBytes } from 'node:crypto'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { resolveSite } from './constants.js'
import type { CodeBuddySiteId } from './constants.js'

/** The persisted shape of one account; `auth` and `account` are always written together. */
export interface CodeBuddyStorage {
  /**
   * The deployment this credential was issued by; a file predating sites has
   * none and {@link loadStorage} fills in the default.
   */
  site: CodeBuddySiteId
  auth: {
    accessToken: string
    /** Absolute expiry in epoch ms. */
    expiresAt: number
    refreshToken: string
    /** Absolute refresh-token expiry in epoch ms. */
    refreshExpiresAt: number
    domain: string
  }
  account: {
    uid: string
    nickname: string
    /** Tencent user identity number (e.g. QQ openid), when the account discloses one. */
    uin?: string
    enterpriseId?: string
    /** Enterprise display name, when the account is an enterprise tenant. */
    enterpriseName?: string
    /** Enterprise user name (the account's name within the tenant). */
    enterpriseUserName?: string
    departmentFullName?: string
  }
}

/**
 * The multi-account document persisted on disk. Accounts keep insertion
 * order — the settings list and the fallback after removing the active
 * account both read that order — and each account's identity is derived
 * from its own fields by {@link accountIdOf} rather than stored beside it,
 * so the two can never disagree.
 */
export interface CodeBuddyAccountStore {
  version: 2
  /** Id of the account requests authenticate as, or null when none is stored. */
  activeId: string | null
  accounts: CodeBuddyStorage[]
}

/** One stored account with its derived id and whether it is the active one. */
export interface CodeBuddyAccountEntry {
  id: string
  storage: CodeBuddyStorage
  active: boolean
}

/**
 * Stable identity of one stored account.
 *
 * Site and enterprise are part of the identity because the same uid can
 * exist on both deployments, and as a personal and an enterprise sign-in on
 * one deployment; keying on uid alone would let those overwrite each other.
 * Parts are escaped so a separator inside one part cannot forge another
 * account's id.
 * @param storage - the credential to identify.
 * @returns the account id.
 */
export function accountIdOf(storage: CodeBuddyStorage): string {
  return [storage.site, storage.account.uid, storage.account.enterpriseId ?? '']
    .map(part => encodeURIComponent(part))
    .join(':')
}

/**
 * Absolute path of the credential file.
 *
 * Resolved through `@deepseek-ai/dsh-home-paths` so it tracks the harness's
 * own home precedence (configured path > `$DSH_HOME` > `~/.dsh`) and never
 * diverges into a separately-computed home. `DSH_CODEBUDDY_AUTH_FILE`
 * remains as an explicit escape hatch for tests and relocations.
 */
export function getStoragePath(): string {
  const override = process.env.DSH_CODEBUDDY_AUTH_FILE
  if (override !== undefined && override.length > 0) return override
  return dshHomePath('codebuddy-auth.json')
}

/**
 * Whether a path is readable by its owner only.
 *
 * Mirrors the owner-only check `@deepseek-ai/dsh-credentials-local` makes
 * before loading its own credential document: any group or other read/write
 * bit set means the file is exposed, and the check fails. Windows has no
 * POSIX mode, so the check is skipped there — protection is whatever the
 * create and replace APIs expressed, as on dsh-credentials-local.
 * @param path - the credential file path.
 * @returns true when the file is absent (nothing to protect yet) or exists
 *   with owner-only permission; false when it exists and is exposed.
 */
async function isOwnerOnly(path: string): Promise<boolean> {
  if (process.platform === 'win32') return true
  let mode: number
  try {
    mode = (await fs.stat(path)).mode
  } catch {
    // Absent is not an exposure; the caller treats it as "no credential".
    return true
  }
  // 0o077 = group + other read/write/execute bits.
  return (mode & 0o077) === 0
}

/**
 * Drop account string fields that are empty strings, treating them as absent.
 *
 * Older credentials written before {@link normalizeAccount} can carry
 * `uin: ""` (and other empty optional strings) from the wire; this trims them
 * so every downstream consumer's `=== undefined` check holds without each
 * needing its own empty-string guard.
 * @param storage - the parsed credential.
 * @returns the credential with empty optional account fields removed.
 */
function trimEmptyAccountFields(storage: CodeBuddyStorage): CodeBuddyStorage {
  const a = storage.account
  const pick = (v: string | undefined): string | undefined =>
    v === undefined || v.length === 0 ? undefined : v
  const account: CodeBuddyStorage['account'] = {
    uid: a.uid,
    nickname: a.nickname,
    ...pick(a.uin) === undefined ? {} : { uin: a.uin },
    ...pick(a.enterpriseId) === undefined ? {} : { enterpriseId: a.enterpriseId },
    ...pick(a.enterpriseName) === undefined ? {} : { enterpriseName: a.enterpriseName },
    ...pick(a.enterpriseUserName) === undefined ? {} : { enterpriseUserName: a.enterpriseUserName },
    ...pick(a.departmentFullName) === undefined ? {} : { departmentFullName: a.departmentFullName },
  }
  return { site: storage.site, auth: storage.auth, account }
}

/**
 * Validate and normalize one parsed credential, or reject it.
 * @param parsed - the raw JSON value.
 * @returns the credential, or `undefined` when it cannot authenticate anyone.
 */
function parseCredential(parsed: unknown): CodeBuddyStorage | undefined {
  if (parsed === null || typeof parsed !== 'object') return undefined
  const candidate = parsed as Omit<CodeBuddyStorage, 'site'> & { site?: unknown }
  if (candidate.auth?.accessToken === undefined) return undefined
  if (candidate.account?.uid === undefined) return undefined
  return trimEmptyAccountFields({
    ...candidate,
    site: resolveSite(candidate.site),
  })
}

/** An empty store: the shape every absent or unusable file reads as. */
function emptyStore(): CodeBuddyAccountStore {
  return { version: 2, activeId: null, accounts: [] }
}

/**
 * Normalize a parsed document into a store.
 *
 * A document without the multi-account envelope is the single credential
 * older versions wrote; it becomes a one-account store with that account
 * active. Inside an envelope, entries that cannot authenticate anyone are
 * dropped, duplicates of one account keep the last entry, and an activeId
 * naming no stored account falls back to the first account, so a hand-edited
 * or torn document degrades to a usable store instead of a signed-out one.
 * @param parsed - the raw JSON value.
 * @returns the normalized store.
 */
function parseStore(parsed: unknown): CodeBuddyAccountStore {
  if (parsed === null || typeof parsed !== 'object') return emptyStore()
  const document = parsed as { version?: unknown, activeId?: unknown, accounts?: unknown }
  if (document.version !== 2 || !Array.isArray(document.accounts)) {
    const legacy = parseCredential(parsed)
    return legacy === undefined
      ? emptyStore()
      : { version: 2, activeId: accountIdOf(legacy), accounts: [legacy] }
  }
  const accounts: CodeBuddyStorage[] = []
  for (const entry of document.accounts) {
    const credential = parseCredential(entry)
    if (credential === undefined) continue
    const id = accountIdOf(credential)
    const existing = accounts.findIndex(account => accountIdOf(account) === id)
    if (existing >= 0) accounts[existing] = credential
    else accounts.push(credential)
  }
  const named = typeof document.activeId === 'string' ? document.activeId : null
  const activeId = named !== null && accounts.some(account => accountIdOf(account) === named)
    ? named
    : accounts.length > 0 ? accountIdOf(accounts[0]!) : null
  return { version: 2, activeId, accounts }
}

/**
 * Read the whole store from disk.
 *
 * Before any byte is read, the file's mode is checked: a credential that
 * other users on the host could read is treated as absent rather than used,
 * so a file that lost its owner-only mode (a bad manual chmod, a copy from
 * elsewhere) is never loaded. Treating it as absent also self-heals — the
 * next login rewrites the file with `0o600`. A missing file, a corrupt one,
 * and an insecurely-permissioned one are deliberately the same answer: all
 * mean "there is nothing safe here to authenticate with", and the login flow
 * is the fix for each.
 * @returns the store, empty when absent or unusable.
 */
async function readStore(): Promise<CodeBuddyAccountStore> {
  const path = getStoragePath()
  try {
    if (!(await isOwnerOnly(path))) return emptyStore()
    const raw = await fs.readFile(path, 'utf-8')
    return parseStore(JSON.parse(raw) as unknown)
  } catch {
    return emptyStore()
  }
}

/**
 * Persist the store atomically with owner-only permissions.
 *
 * An empty store removes the file instead of writing an empty document, so
 * "signed out" keeps the on-disk shape it always had: no file.
 * @param store - the store to persist.
 */
async function writeStore(store: CodeBuddyAccountStore): Promise<void> {
  const path = getStoragePath()
  if (store.accounts.length === 0) {
    await fs.unlink(path).catch(() => {
      // Already absent is the desired end state.
    })
    return
  }
  await fs.mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await fs.writeFile(temp, JSON.stringify(store, null, 2), { encoding: 'utf-8', mode: 0o600 })
    await fs.rename(temp, path)
  } catch (error) {
    await fs.unlink(temp).catch(() => {
      // The write already failed; a missing temp file adds no information.
    })
    throw error
  }
  await fs.chmod(path, 0o600).catch(() => {
    // Filesystems without POSIX modes (Windows, some network mounts) cannot
    // narrow permissions; the credential is still written.
  })
}

/**
 * In-process serialization for read-modify-write operations.
 *
 * Every mutation reads the whole store, changes one account or the active
 * pointer, and writes it back. Two mutations interleaved in one process —
 * a token refresh landing while the user switches account — would each
 * write the snapshot they started from and silently revert the other.
 * Chaining them makes each mutation start from the previous one's result.
 * The login CLI is a separate process and stays outside this guard; its
 * writes are whole-file atomic, so the worst case there is a lost update,
 * never a torn file.
 */
let mutationQueue: Promise<unknown> = Promise.resolve()

/**
 * Run one store mutation after every earlier mutation settles.
 * @param mutate - the read-modify-write operation.
 * @returns its result.
 */
function serialized<T>(mutate: () => Promise<T>): Promise<T> {
  const run = mutationQueue.then(mutate, mutate)
  // The queue itself must never stay rejected, or one failed write would
  // poison every later mutation.
  mutationQueue = run.then(() => undefined, () => undefined)
  return run
}

/**
 * Insert or replace one account in a store, keeping its position.
 * @param store - the store being mutated.
 * @param storage - the credential to upsert.
 * @returns the account id.
 */
function upsert(store: CodeBuddyAccountStore, storage: CodeBuddyStorage): string {
  const id = accountIdOf(storage)
  const existing = store.accounts.findIndex(account => accountIdOf(account) === id)
  if (existing >= 0) store.accounts[existing] = storage
  else store.accounts.push(storage)
  return id
}

/**
 * Read the active account's credential.
 * @returns the credential, or `undefined` when no account is stored.
 */
export async function loadStorage(): Promise<CodeBuddyStorage | undefined> {
  const store = await readStore()
  return store.accounts.find(account => accountIdOf(account) === store.activeId)
}

/**
 * Every stored account, in stored order, with the active one marked.
 *
 * Entries carry full credentials, tokens included; callers that face the
 * browser must project the safe fields themselves.
 * @returns the account entries.
 */
export async function listAccounts(): Promise<CodeBuddyAccountEntry[]> {
  const store = await readStore()
  return store.accounts.map(storage => {
    const id = accountIdOf(storage)
    return { id, storage, active: id === store.activeId }
  })
}

/**
 * Persist a credential and make its account the active one.
 *
 * This is the login write: signing in again as a stored account replaces
 * its tokens in place rather than duplicating it, and other stored accounts
 * are untouched.
 * @param storage - the credential to persist.
 */
export async function saveStorage(storage: CodeBuddyStorage): Promise<void> {
  await serialized(async () => {
    const store = await readStore()
    store.activeId = upsert(store, storage)
    await writeStore(store)
  })
}

/**
 * Persist refreshed tokens for an account without changing which is active.
 *
 * A refresh can complete after the user switched to another account; the
 * rotated tokens belong to the refreshed account and must land there
 * without pulling the active pointer back. An account removed while its
 * refresh was in flight stays removed: resurrecting it would undo the
 * sign-out the user just asked for.
 * @param storage - the refreshed credential.
 * @returns whether the account was still stored and updated.
 */
export async function updateStorage(storage: CodeBuddyStorage): Promise<boolean> {
  return serialized(async () => {
    const store = await readStore()
    const id = accountIdOf(storage)
    const existing = store.accounts.findIndex(account => accountIdOf(account) === id)
    if (existing < 0) return false
    store.accounts[existing] = storage
    await writeStore(store)
    return true
  })
}

/**
 * Make a stored account the active one.
 * @param id - the account id to activate.
 * @returns the now-active credential, or `undefined` when no stored account
 *   has that id; an unknown id changes nothing on disk.
 */
export async function switchAccount(id: string): Promise<CodeBuddyStorage | undefined> {
  return serialized(async () => {
    const store = await readStore()
    const target = store.accounts.find(account => accountIdOf(account) === id)
    if (target === undefined) return undefined
    store.activeId = id
    await writeStore(store)
    return target
  })
}

/**
 * Remove one stored account.
 *
 * Removing the active account hands the active pointer to the first
 * remaining account, so signing out of one account lands on another stored
 * one instead of a signed-out page; removing the last account removes the
 * file.
 * @param id - the account id to remove.
 * @returns whether an account was removed.
 */
export async function removeAccount(id: string): Promise<boolean> {
  return serialized(async () => {
    const store = await readStore()
    const existing = store.accounts.findIndex(account => accountIdOf(account) === id)
    if (existing < 0) return false
    store.accounts.splice(existing, 1)
    if (store.activeId === id) {
      store.activeId = store.accounts.length > 0 ? accountIdOf(store.accounts[0]!) : null
    }
    await writeStore(store)
    return true
  })
}

/**
 * Remove the active account, if any — the sign-out write.
 *
 * Other stored accounts survive and the first of them becomes active, so
 * signing out is per-account rather than all-or-nothing.
 */
export async function clearStorage(): Promise<void> {
  await serialized(async () => {
    const store = await readStore()
    if (store.accounts.length === 0) {
      // Still remove the file: an unusable document reads as an empty store
      // and sign-out is the remedy that clears it.
      await writeStore(store)
      return
    }
    const activeId = store.activeId ?? accountIdOf(store.accounts[0]!)
    store.accounts = store.accounts.filter(account => accountIdOf(account) !== activeId)
    store.activeId = store.accounts.length > 0 ? accountIdOf(store.accounts[0]!) : null
    await writeStore(store)
  })
}
