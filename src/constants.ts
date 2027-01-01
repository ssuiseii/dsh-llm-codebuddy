/**
 * Fixed CodeBuddy service facts.
 *
 * These are protocol constants rather than user configuration: the endpoint is
 * where the OAuth handshake and the model catalog both live, and the version
 * strings are what the service expects a plugin client to identify itself as.
 *
 * @module dsh-llm-codebuddy/constants
 */

/** The provider route this plugin registers on `ctx.llm`. */
export const CODEBUDDY_PROVIDER = 'codebuddy'

/** Display name shown in model selectors and settings surfaces. */
export const CODEBUDDY_DISPLAY_NAME = 'CodeBuddy'

/**
 * The CodeBuddy deployments this plugin can sign in to, by service root.
 *
 * The two hosts run the same service but hold *separate accounts*, so the
 * site is picked at sign-in and recorded with the credential.
 */
export const CODEBUDDY_SITES = {
  cn: 'https://copilot.tencent.com',
  intl: 'https://www.codebuddy.ai',
} as const

/** One of the deployments in {@link CODEBUDDY_SITES}. */
export type CodeBuddySiteId = keyof typeof CODEBUDDY_SITES

/** The site assumed when a credential does not name one. */
export const DEFAULT_SITE_ID: CodeBuddySiteId = 'cn'

/**
 * Whether a value names a known site.
 *
 * Site ids arrive from disk and over RPC, so an unknown one is possible.
 * @param value - the candidate site id.
 * @returns true when the value is a known site id.
 */
export function isSiteId(value: unknown): value is CodeBuddySiteId {
  return typeof value === 'string' && Object.hasOwn(CODEBUDDY_SITES, value)
}

/**
 * Resolve a value to a usable site, falling back to {@link DEFAULT_SITE_ID}.
 * @param value - the candidate site id.
 * @returns the value when known, otherwise the default site.
 */
export function resolveSite(value: unknown): CodeBuddySiteId {
  return isSiteId(value) ? value : DEFAULT_SITE_ID
}

/**
 * The service root for a site.
 * @param site - the site id.
 * @returns the endpoint origin, with no trailing slash.
 */
export function endpointOf(site: CodeBuddySiteId): string {
  return CODEBUDDY_SITES[site]
}

/** Version this client reports on the meter plane. */
export const CODEBUDDY_IDE_VERSION = '5.1.1'

/** The user-agent this client reports on the meter plane. */
export const CODEBUDDY_IDE_USER_AGENT =
  `CodeBuddyIDE/${CODEBUDDY_IDE_VERSION} CodeBuddy/${CODEBUDDY_IDE_VERSION}`

/**
 * The upstream CLI release whose chat and catalog user-agent this client
 * mirrors. Update this one value when that release moves.
 */
export const CODEBUDDY_CLI_VERSION = '2.193.0'

/**
 * Build the upstream CLI user-agent around an existing value.
 *
 * The platform and product segments come first, in that order, unless the
 * existing value already starts with both. An extension is appended unless
 * the existing value already ends with it. Segments and extension are kept
 * whole; only the duplicate checks split them into whitespace tokens.
 * @param existing - a user-agent already present on the request.
 * @param extension - an optional suffix segment.
 * @returns the merged `User-Agent` header value.
 */
export function buildCodeBuddyUserAgent(existing = '', extension = ''): string {
  const existingTrimmed = existing.trim()
  const existingTokens = existingTrimmed === '' ? [] : existingTrimmed.split(/\s+/)
  const segments = [
    `CLI/${CODEBUDDY_CLI_VERSION}`,
    `CodeBuddy/${CODEBUDDY_CLI_VERSION}`,
  ]
  const segmentTokens = segments.flatMap(segment => segment.trim().split(/\s+/)).filter(Boolean)
  const extensionTrimmed = extension.trim()
  const extensionTokens = extensionTrimmed === '' ? [] : extensionTrimmed.split(/\s+/)
  const hasSegmentPrefix = segmentTokens.length > 0
    && existingTokens.length >= segmentTokens.length
    && segmentTokens.every((token, index) => existingTokens[index] === token)
  const hasExtensionSuffix = extensionTokens.length > 0
    && existingTokens.length >= extensionTokens.length
    && extensionTokens.every(
      (token, index) => existingTokens[existingTokens.length - extensionTokens.length + index] === token,
    )
  return [
    ...hasSegmentPrefix ? [] : segments,
    ...existingTrimmed === '' ? [] : [existingTrimmed],
    ...hasExtensionSuffix || extensionTrimmed === '' ? [] : [extensionTrimmed],
  ].join(' ')
}

/** The user-agent reported on the chat and catalog planes. */
export const CODEBUDDY_CLI_USER_AGENT = buildCodeBuddyUserAgent()

/**
 * Context capacity assumed for a model the catalog does not describe at all.
 *
 * This is a convention, not a CodeBuddy-provided figure: the service discloses
 * `maxAllowedSize` per model and offers no global default to fall back on.
 * Listed models are therefore never sized from this — an entry that withholds
 * its capacity is dropped from the listing instead. It applies only to an id
 * named explicitly that the catalog does not list, where something must be
 * assumed to resolve the route at all.
 */
export const DEFAULT_CONTEXT_WINDOW = 128_000

/** Output cap assumed for an unlisted model; a convention, as above. */
export const DEFAULT_MAX_TOKENS = 32_000

/** Default maximum provider idle time while one stream read is outstanding. */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000

/** Longest `Retry-After` the default policy waits out. */
export const DEFAULT_RETRY_AFTER_CEILING_MS = 30_000

/** How long the browser login flow waits for the user to finish, in ms. */
export const LOGIN_TIMEOUT_MS = 10 * 60 * 1000

/** Poll interval while waiting for the browser login to complete, in ms. */
export const LOGIN_POLL_INTERVAL_MS = 1_000

/** Browser login not finished. */
export const CODE_AUTH_PENDING = 11217

/** No quota available. */
export const CODE_NO_QUOTA = 14018

/** No team quota available. */
export const CODE_NO_TEAM_QUOTA = 14019
