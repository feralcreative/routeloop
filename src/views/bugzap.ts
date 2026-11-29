// Bugzap, the pin-feedback widget, on every page of STAGE and PROD and never
// in development. It went on stage first, 2026-11-28, where a build is looked
// over before it ships; prod took the same embed and the same site key a day
// later, beside its own feedback form. A laptop's origin is not on the Bugzap
// site's allowlist, so a dev server emits nothing. The allowlist must name each
// deployed origin exactly, or the widget loads and every report is refused.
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
// PROD NEVER TAKES GUESTS. With no valid secret the embed is absent there,
// because a guest embed offers the launcher to every signed-out visitor on the
// internet and the privacy page says it is shown to signed-in riders.
//
// THREE STATES, AND THE `identity` KEY IS WHAT TELLS THEM APART TO THE WIDGET:
//   no secret, stage       → the key is ABSENT, and every visitor is a guest
//   no secret, prod        → no embed at all
//   secret, signed in      → a token
//   secret, signed out     → null, and the launcher stays hidden
// Absent and null are different on purpose; see docs/embed.md in the Bugzap repo.
import { createHmac } from 'node:crypto'
import { BUGZAP_SIGNING_SECRET, BUGZAP_SITE_KEY, IS_PROD, IS_STAGE, isBugzapSecret, isBugzapSiteKey } from '../config'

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
 * The embed, or '' where it is not deployed. The init options go through JSON with
 * `<` and `>` escaped, which is what Bugzap's embed doc asks for; the site key
 * and the secret have to pass their shape checks first, so a malformed value
 * emits nothing rather than a broken widget.
 */
export function bugzapSnippet(i: {
  deployed: boolean
  /** Whether a missing secret falls back to guest reports. Stage only. */
  guests: boolean
  siteKey: string
  secret: string
  user: BugzapUser | null
  nowS: number
}): string {
  if (!i.deployed || !isBugzapSiteKey(i.siteKey)) return ''
  const init: { site: string; identity?: string | null } = { site: i.siteKey }
  if (!isBugzapSecret(i.secret)) {
    if (!i.guests) return ''
  } else {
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
    deployed: IS_STAGE || IS_PROD,
    guests: IS_STAGE,
    siteKey: BUGZAP_SITE_KEY,
    secret: BUGZAP_SIGNING_SECRET,
    user: opts.user,
    nowS: Math.floor(Date.now() / 1000),
  })
}
