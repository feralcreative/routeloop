// Bugzap, the pin-feedback widget, on every page of STAGE and nowhere else.
// Stage is where a build is looked over before it ships, so that is where a
// tester should be able to pin a note to the thing that is wrong; prod has its
// own feedback form and a laptop's origin is not on the Bugzap site's allowlist.
//
// TWO HALVES, RULE FROM QUERY, the views/analytics.ts arrangement. Everything
// above `bugzapMarkup()` is a function of its arguments and is what
// test/bugzap.test.ts pins; that one function reads the config.
//
// THE IDENTITY IS SIGNED HERE AND THE SECRET NEVER REACHES A PAGE. Bugzap has no
// reporter accounts: the host's server vouches for whoever is signed in with an
// HS256 token over `sub`, `name`, `email`, `iat`, and `exp`, signed with the
// site's `bz_sk_…` secret. Only the token and the public `bz_pk_…` key are
// emitted. Every claim is inside the signature, so nobody with devtools can
// swap in another rider's address.
//
// THREE STATES, AND THE `identity` KEY IS WHAT TELLS THEM APART TO THE WIDGET:
//   no secret configured   → the key is ABSENT, and every visitor is a guest
//   secret, signed in      → a token
//   secret, signed out     → null, and the launcher stays hidden
// Absent and null are different on purpose; see docs/embed.md in the Bugzap repo.
import { createHmac } from 'node:crypto'
import { BUGZAP_SIGNING_SECRET, BUGZAP_SITE_KEY, IS_STAGE, isBugzapSecret, isBugzapSiteKey } from '../config'

/** Bugzap asks for 24 hours or less and refuses anything over seven days. */
export const BUGZAP_TOKEN_TTL_S = 24 * 60 * 60

const SCRIPT_SRC = 'https://bugzap.app/v1/bugzap.js'

export type BugzapUser = { id: number; displayName?: string | null; email?: string | null }

export type BugzapClaims = { sub: string; email?: string; name?: string; iat: number; exp: number }

const b64url = (v: string | Buffer): string => Buffer.from(v).toString('base64url')

/**
 * The claims for one rider, held to the shapes Bugzap's verifier accepts: a
 * token carrying a name over 100 characters or an address it cannot parse is
 * refused whole, so an odd value is left out rather than sent.
 */
export function bugzapClaims(user: BugzapUser, nowS: number): BugzapClaims {
  const name = (user.displayName ?? '').trim()
  const email = (user.email ?? '').trim()
  return {
    sub: String(user.id),
    ...(email.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(email) && { email }),
    ...(name !== '' && name.length <= 100 && { name }),
    iat: nowS,
    exp: nowS + BUGZAP_TOKEN_TTL_S,
  }
}

/** An HS256 JWT, byte for byte what `signIdentity()` in Bugzap's own core makes. */
export function signBugzapIdentity(claims: BugzapClaims, secret: string): string {
  const unsigned = `${b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64url(JSON.stringify(claims))}`
  return `${unsigned}.${b64url(createHmac('sha256', secret).update(unsigned).digest())}`
}

/**
 * The embed, or '' anywhere but stage. The init options go through JSON with
 * `<` and `>` escaped, which is what Bugzap's embed doc asks for; the site key
 * and the secret have to pass their shape checks first, so a malformed value
 * emits nothing rather than a broken widget.
 */
export function bugzapSnippet(i: {
  stage: boolean
  siteKey: string
  secret: string
  user: BugzapUser | null
  nowS: number
}): string {
  if (!i.stage || !isBugzapSiteKey(i.siteKey)) return ''
  const init: { site: string; identity?: string | null } = { site: i.siteKey }
  if (isBugzapSecret(i.secret)) {
    init.identity = i.user ? signBugzapIdentity(bugzapClaims(i.user, i.nowS), i.secret) : null
  }
  const json = JSON.stringify(init).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')
  return `<script>window.Bugzap=window.Bugzap||function(){(window.Bugzap.q=window.Bugzap.q||[]).push(arguments)};Bugzap('init',${json});</script>
<script async src="${SCRIPT_SRC}"></script>`
}

// --- Wired -------------------------------------------------------------------

/**
 * What page() emits at the tail of <body>. `enabled: false` covers two kinds of
 * page. One whose PATH is a secret, the analytics opt-out: a report records the
 * address it was filed from, and the invite page's path is the token. And one
 * whose HTML is stored, `bugzap: false` on PageOpts: Keep on this phone writes
 * the on-the-road page and the roadbook into Cache Storage, and a token in that
 * copy would outlive the sign-in it vouches for.
 */
export function bugzapMarkup(opts: { enabled?: boolean; user: BugzapUser | null }): string {
  if (opts.enabled === false) return ''
  return bugzapSnippet({
    stage: IS_STAGE,
    siteKey: BUGZAP_SITE_KEY,
    secret: BUGZAP_SIGNING_SECRET,
    user: opts.user,
    nowS: Math.floor(Date.now() / 1000),
  })
}
