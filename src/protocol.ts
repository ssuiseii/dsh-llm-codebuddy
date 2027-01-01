/**
 * Browser/Host contract for the CodeBuddy Remote namespace.
 *
 * This module is runtime-neutral: both halves share these data-only
 * request/response types without pulling Host code into the browser bundle.
 */

import type { CodeBuddySiteId } from './constants.js'

/**
 * One stored account as the settings page renders it. Display facts only:
 * tokens never cross to the browser, and `expired` is the local
 * refresh-token expiry check, not a probe of the account.
 */
export interface CodeBuddyAccountView {
  id: string
  nickname: string
  uid: string
  site: CodeBuddySiteId
  active: boolean
  expired: boolean
  enterpriseId?: string
  enterpriseName?: string
}

/** Current CodeBuddy authentication state. */
export interface CodeBuddyAuthStatus {
  loggedIn: boolean
  expired?: boolean
  nickname?: string
  uid?: string
  uin?: string
  domain?: string
  enterpriseId?: string
  enterpriseName?: string
  enterpriseUserName?: string
  departmentFullName?: string
  /** Id of the active account, present whenever an account is stored. */
  activeId?: string
  /**
   * Every stored account, present whenever one is stored — including when
   * the active one is expired, so the page can offer switching away from it.
   */
  accounts?: CodeBuddyAccountView[]
}

/** Outcome of a switch request; an unknown id switches nothing. */
export interface CodeBuddySwitchResult {
  switched: boolean
  activeId?: string
  nickname?: string
}

/** Outcome of a remove request; an unknown id removes nothing. */
export interface CodeBuddyRemoveResult {
  removed: boolean
  /** The account active after the removal, or null when none remains. */
  activeId?: string | null
}

/** Browser-login handshake returned by `startLogin`. */
export interface CodeBuddyLoginStart {
  authUrl: string
  state: string
}

/** Browser-login polling result. */
export interface CodeBuddyLoginPoll {
  done: boolean
  nickname?: string
}

/** One client-safe metering window. */
export interface CodeBuddyUsageWindow {
  name: string
  used?: number
  limit?: number
  usedPercent?: number
  resetsAt?: string
}

/** Usage projection returned to the browser. */
export interface CodeBuddyUsageResult {
  loggedIn: boolean
  windows: CodeBuddyUsageWindow[]
  primary?: CodeBuddyUsageWindow
}

/** Client-facing facts for one active model promotion. */
export interface CodeBuddyPromotionView {
  color: string
  label: string
  text?: string
  discountedRate?: string
}

/** One model-catalog entry returned to the browser. */
export interface CodeBuddyModelEntry {
  id: string
  name: string
  credits?: string
  tags?: string[]
  description?: string
  promotion?: CodeBuddyPromotionView
}

/** Model-catalog projection returned to the browser. */
export interface CodeBuddyModelsResult {
  loggedIn: boolean
  models: CodeBuddyModelEntry[]
}

/** Request and response types for every endpoint on the private channel. */
export interface CodeBuddyRpcMap {
  status: { request: Record<string, never>, response: CodeBuddyAuthStatus }
  startLogin: { request: { site: CodeBuddySiteId }, response: CodeBuddyLoginStart }
  pollLogin: { request: { state: string }, response: CodeBuddyLoginPoll }
  cancelLogin: { request: { state: string }, response: void }
  logout: { request: Record<string, never>, response: void }
  switchAccount: { request: { id: string }, response: CodeBuddySwitchResult }
  removeAccount: { request: { id: string }, response: CodeBuddyRemoveResult }
  usage: { request: Record<string, never>, response: CodeBuddyUsageResult }
  models: { request: Record<string, never>, response: CodeBuddyModelsResult }
  reportLocale: { request: { tag: string }, response: void }
}

export type CodeBuddyRpcEndpoint = keyof CodeBuddyRpcMap
export type CodeBuddyRpcRequest<K extends CodeBuddyRpcEndpoint> = CodeBuddyRpcMap[K]['request']
export type CodeBuddyRpcResponse<K extends CodeBuddyRpcEndpoint> = CodeBuddyRpcMap[K]['response']
