// The rules of Routeloop's minimal OAuth 2.1 server, which exists for one client
// kind: a remote MCP connector (Claude, ChatGPT, the MCP Inspector) acting as a
// rider. PURE; service.ts is the only module here that touches a table.
//
// PUBLIC CLIENTS ONLY, PKCE S256 ALWAYS. A connector registers itself dynamically
// and holds no secret worth the name, so the code verifier is what proves the
// party redeeming a code is the party that asked for it. `plain` is refused.
import { createHash } from 'node:crypto'

export const CODE_TTL_MS = 10 * 60 * 1000
export const ACCESS_TTL_MS = 60 * 60 * 1000
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const MAX_REDIRECT_URIS = 5

/**
 * Where a code may be sent. https anywhere, or http to this machine only, which
 * is what a desktop client and the Inspector listen on. Anything else (a custom
 * scheme, a fragment, embedded credentials) is refused, because a redirect URI is
 * where a rider's authorization lands.
 */
export function validRedirectUri(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 2000) return false
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  if (u.hash || u.username || u.password) return false
  if (u.protocol === 'https:') return true
  return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]')
}

/** base64url(SHA-256(verifier)), the S256 transform from RFC 7636. */
export const s256 = (verifier: string) => createHash('sha256').update(verifier).digest('base64url')

/** RFC 7636: 43 to 128 characters from the unreserved set. */
export const validVerifier = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9._~-]{43,128}$/.test(v)
export const validChallenge = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{43,128}$/.test(v)

/** The redirect back to the client, carrying either a code or an error. */
export function redirectWith(uri: string, params: Record<string, string | undefined>): string {
  const u = new URL(uri)
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v)
  return u.toString()
}

// SCOPES (#435). Three, and every tool needs exactly one: `read` looks at rides
// and at Routeloop's own knowledge, `search` spends a Google place search or a
// routed leg without changing anything, `write` proposes and saves changes.
// Ordered, so a stored or returned scope string has one spelling.
export const SCOPES = ['read', 'search', 'write'] as const
export type Scope = (typeof SCOPES)[number]

const isScope = (s: string): s is Scope => (SCOPES as readonly string[]).includes(s)
const ordered = (set: Set<Scope>) => SCOPES.filter((s) => set.has(s))

export const scopeString = (scopes: readonly Scope[]) => ordered(new Set(scopes)).join(' ')

/**
 * The scopes an authorization request is asking for, or null when it names none
 * this server has. NO `scope` AT ALL IS EVERYTHING, which is what every client
 * connected before scopes existed sent and what the consent page then describes.
 * A name this server does not know is dropped (RFC 6749 lets a server grant less
 * than was asked). `read` rides along with any grant: a client that can search or
 * edit and cannot read the ride it is acting on can do neither.
 */
export function parseScope(raw: unknown): Scope[] | null {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) return [...SCOPES]
  if (typeof raw !== 'string' || raw.length > 200) return null
  const known = new Set(raw.trim().split(/\s+/).filter(isScope))
  if (known.size === 0) return null
  known.add('read')
  return ordered(known)
}

/** A stored grant. NULL IS A TOKEN FROM BEFORE SCOPES, which could do everything. */
export function storedScopes(raw: string | null | undefined): Scope[] {
  if (raw === null || raw === undefined) return [...SCOPES]
  return ordered(new Set(raw.split(' ').filter(isScope)))
}

/**
 * A refresh may ask for less than the grant and never for more (RFC 6749 section
 * 6). Absent means the same again. Null is a request for something not held.
 */
export function narrowScope(held: readonly Scope[], raw: unknown): Scope[] | null {
  if (raw === undefined || raw === null || raw === '') return [...held]
  const asked = parseScope(raw)
  if (!asked || asked.some((s) => !held.includes(s))) return null
  return asked
}

/** The scope one tool needs, from what it declares it does (Capability in
 *  src/agent/tools.ts, taken structurally so this module imports nothing). */
export function scopeOf(cap: {
  mutates: boolean
  writes?: boolean
  spends?: { search?: number; leg?: number }
}): Scope {
  if (cap.mutates || cap.writes) return 'write'
  if (cap.spends?.search || cap.spends?.leg) return 'search'
  return 'read'
}

// THE RESOURCE (RFC 8707, #435). A token is issued FOR the MCP endpoint and is
// good nowhere else. Compared as URLs, not strings, so a trailing slash or an
// upper-case host is the same resource; a query or a fragment is not.
function canonicalResource(raw: string): string | null {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  if (u.search || u.hash || u.username || u.password) return null
  return u.origin + u.pathname.replace(/\/+$/, '')
}

/** Whether a client's `resource` parameter names this server's resource. */
export function resourceMatches(raw: unknown, resource: string): boolean {
  return typeof raw === 'string' && raw.length <= 2000 && canonicalResource(raw) === canonicalResource(resource)
}

/** Whether a stored token may be presented at `resource`. NULL IS A TOKEN FROM
 *  BEFORE THE BINDING, issued when this was the only resource there was. */
export function tokenGoodAt(stored: string | null | undefined, resource: string): boolean {
  return stored === null || stored === undefined || resourceMatches(stored, resource)
}
