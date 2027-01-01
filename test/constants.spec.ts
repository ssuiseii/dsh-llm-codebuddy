import { describe, expect, it } from 'vitest'
import {
  CODEBUDDY_CLI_USER_AGENT,
  CODEBUDDY_CLI_VERSION,
  CODEBUDDY_IDE_USER_AGENT,
  CODEBUDDY_SITES,
  DEFAULT_SITE_ID,
  buildCodeBuddyUserAgent,
  endpointOf,
  isSiteId,
  resolveSite,
} from '../src/constants.js'

describe('site identity', () => {
  it('names both supported deployments by service root', () => {
    expect(CODEBUDDY_SITES).toEqual({
      cn: 'https://copilot.tencent.com',
      intl: 'https://www.codebuddy.ai',
    })
  })

  it('defaults to the China site', () => {
    expect(DEFAULT_SITE_ID).toBe('cn')
  })

  it('accepts only the known site ids', () => {
    expect(isSiteId('cn')).toBe(true)
    expect(isSiteId('intl')).toBe(true)
    expect(isSiteId('us')).toBe(false)
    expect(isSiteId('')).toBe(false)
    expect(isSiteId(undefined)).toBe(false)
    expect(isSiteId(null)).toBe(false)
    expect(isSiteId(0)).toBe(false)
  })

  it('does not mistake inherited object members for site ids', () => {
    // A site id read from disk or RPC could be any string; `Object.hasOwn`
    // is what keeps `constructor` from resolving as a deployment.
    expect(isSiteId('constructor')).toBe(false)
    expect(isSiteId('toString')).toBe(false)
  })

  it('resolves an unknown site to the default', () => {
    expect(resolveSite('intl')).toBe('intl')
    expect(resolveSite('nope')).toBe('cn')
    expect(resolveSite(undefined)).toBe('cn')
    expect(resolveSite({ site: 'intl' })).toBe('cn')
  })

  it('maps a site to an origin without a trailing slash', () => {
    expect(endpointOf('cn')).toBe('https://copilot.tencent.com')
    expect(endpointOf('intl')).toBe('https://www.codebuddy.ai')
    expect(endpointOf('cn').endsWith('/')).toBe(false)
  })
})

describe('buildCodeBuddyUserAgent', () => {
  it('builds the exact upstream CLI user-agent', () => {
    expect(CODEBUDDY_CLI_VERSION).toBe('2.193.0')
    expect(buildCodeBuddyUserAgent()).toBe('CLI/2.193.0 CodeBuddy/2.193.0')
    expect(CODEBUDDY_CLI_USER_AGENT).toBe('CLI/2.193.0 CodeBuddy/2.193.0')
  })

  it('keeps the IDE agent on the meter plane', () => {
    expect(CODEBUDDY_IDE_USER_AGENT).toBe('CodeBuddyIDE/5.1.1 CodeBuddy/5.1.1')
  })

  it('merges an existing user-agent between the segments and extension', () => {
    expect(buildCodeBuddyUserAgent('Example/1.0', 'Extension/2.0')).toBe(
      'CLI/2.193.0 CodeBuddy/2.193.0 Example/1.0 Extension/2.0',
    )
  })

  it('does not duplicate an existing segment prefix or extension suffix', () => {
    expect(buildCodeBuddyUserAgent(
      'CLI/2.193.0 CodeBuddy/2.193.0 Example/1.0 Extension/2.0',
      'Extension/2.0',
    )).toBe('CLI/2.193.0 CodeBuddy/2.193.0 Example/1.0 Extension/2.0')
  })
})
