// Bugzap on stage and prod: the rule that decides what a page emits, the identity token
// the server signs, and the text pins that hold the deploy wiring in step. See
// src/views/bugzap.ts for the design.
import { describe, expect, it } from 'vitest'
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { BUGZAP_TOKEN_TTL_S, bugzapClaims, bugzapSnippet, signBugzapIdentity } from '../src/views/bugzap'
import { BUGZAP_SITE_KEY, isBugzapSecret, isBugzapSiteKey } from '../src/config'

const SITE = 'bz_pk_0123456789abcdefghijkl'
const SECRET = 'bz_sk_0123456789abcdefghijklmnopqrstuv'
const NOW = 1_800_000_000
const RIDER = { id: 42, displayName: 'Sam Okafor', email: 'sam@example.com' }

const read = (p: string) => readFileSync(join(__dirname, '..', p), 'utf8')
const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
const initOf = (html: string) => JSON.parse(/Bugzap\('init',(.*?)\);<\/script>/.exec(html)![1]!)

describe('the shape checks', () => {
  it('admits the shipped site key and nothing that could close a tag', () => {
    expect(isBugzapSiteKey(BUGZAP_SITE_KEY)).toBe(true)
    expect(isBugzapSiteKey(SECRET)).toBe(false)
    expect(isBugzapSecret(SECRET)).toBe(true)
    for (const bad of ['', 'bz_pk_short', `${SITE}"`, `${SITE}</script>`, ` ${SITE}`]) {
      expect(isBugzapSiteKey(bad)).toBe(false)
      expect(isBugzapSecret(bad)).toBe(false)
    }
  })
})

describe('bugzapSnippet', () => {
  it('emits nothing where it is not deployed', () => {
    expect(
      bugzapSnippet({ deployed: false, guests: true, siteKey: SITE, secret: SECRET, user: RIDER, nowS: NOW }),
    ).toBe('')
  })

  it('emits nothing for a malformed site key', () => {
    expect(
      bugzapSnippet({ deployed: true, guests: true, siteKey: '</script>', secret: SECRET, user: RIDER, nowS: NOW }),
    ).toBe('')
  })

  it('leaves the identity key out with no secret, so every visitor is a guest', () => {
    const html = bugzapSnippet({ deployed: true, guests: true, siteKey: SITE, secret: '', user: RIDER, nowS: NOW })
    expect(initOf(html)).toEqual({ site: SITE })
    expect(html).toContain('<script async src="https://bugzap.app/v1/bugzap.js"></script>')
  })

  it('emits nothing with no secret where guests are off, which is prod', () => {
    for (const secret of ['', 'bz_sk_short']) {
      expect(bugzapSnippet({ deployed: true, guests: false, siteKey: SITE, secret, user: RIDER, nowS: NOW })).toBe('')
    }
    const html = bugzapSnippet({ deployed: true, guests: false, siteKey: SITE, secret: SECRET, user: null, nowS: NOW })
    expect(initOf(html)).toEqual({ site: SITE, identity: null })
  })

  it('sends null for a signed-out visitor, which hides the launcher', () => {
    const html = bugzapSnippet({ deployed: true, guests: true, siteKey: SITE, secret: SECRET, user: null, nowS: NOW })
    expect(initOf(html)).toEqual({ site: SITE, identity: null })
  })

  it('signs a token for the signed-in rider and never emits the secret', () => {
    const html = bugzapSnippet({ deployed: true, guests: true, siteKey: SITE, secret: SECRET, user: RIDER, nowS: NOW })
    expect(html).not.toContain(SECRET)
    const [h, p, s] = (initOf(html).identity as string).split('.') as [string, string, string]
    expect(decode(h)).toEqual({ alg: 'HS256', typ: 'JWT' })
    expect(decode(p)).toEqual({
      sub: '42',
      email: 'sam@example.com',
      name: 'Sam Okafor',
      iat: NOW,
      exp: NOW + BUGZAP_TOKEN_TTL_S,
    })
    expect(s).toBe(createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url'))
  })

  it('puts nothing a rider typed into the markup outside the signed token', () => {
    const user = { id: 7, displayName: '</script><script>alert(1)</script>', email: null }
    const html = bugzapSnippet({ deployed: true, guests: true, siteKey: SITE, secret: SECRET, user, nowS: NOW })
    expect(html).not.toContain('alert')
    expect(html.match(/<\/script>/g)).toHaveLength(2)
  })
})

describe('bugzapClaims', () => {
  it('stays inside the lifetime Bugzap asks for', () => {
    expect(BUGZAP_TOKEN_TTL_S).toBeLessThanOrEqual(24 * 60 * 60)
  })

  it('leaves out a name or an address Bugzap would refuse the whole token over', () => {
    const claims = bugzapClaims({ id: 1, displayName: 'x'.repeat(101), email: 'not an address' }, NOW)
    expect(claims).toEqual({ sub: '1', iat: NOW, exp: NOW + BUGZAP_TOKEN_TTL_S })
    expect(bugzapClaims({ id: 1, displayName: '  ', email: null }, NOW)).not.toHaveProperty('name')
  })

  it('signs every claim, so a changed address breaks the signature', () => {
    const a = signBugzapIdentity(bugzapClaims(RIDER, NOW), SECRET)
    const b = signBugzapIdentity(bugzapClaims({ ...RIDER, email: 'other@example.com' }, NOW), SECRET)
    expect(a.split('.')[2]).not.toBe(b.split('.')[2])
  })
})

describe('the wiring', () => {
  it('is emitted by page() with both opt-outs', () => {
    expect(read('src/views/layout.tsx')).toContain(
      'bugzapMarkup({ enabled: opts.analytics !== false && opts.bugzap !== false, user: opts.user ?? null })',
    )
  })

  it('stays out of the two pages Keep stores, so no token is cached', () => {
    expect(read('src/routes/go.tsx')).toContain('bugzap: false,')
    expect(read('src/routes/roadbook.tsx')).toContain('bugzap: false,')
    // The only two HTML pages a kept copy holds. A third needs the opt-out too.
    const urlsOf = /function urlsOf\(m\) \{([\s\S]*?)\n  \}/.exec(read('public/js/keep.js'))?.[1] ?? ''
    expect(urlsOf.match(/m\.\w+/g)).toEqual(['m.pageUrl', 'm.roadbookUrl', 'm.files'])
  })

  it('masks a freshly minted invitation link out of screenshots', () => {
    expect(read('src/routes/invites.tsx')).toMatch(/class="invite-link"[^>]*data-bugzap-mask/)
  })

  it('is gated on stage and prod, and never on a dev server', () => {
    expect(read('src/views/bugzap.ts')).toContain('deployed: IS_STAGE || IS_PROD,')
    expect(read('src/views/bugzap.ts')).toContain('guests: IS_STAGE,')
    expect(read('src/config.ts')).toContain('export const IS_PROD = !IS_DEV && !IS_STAGE')
  })

  it('is named on the privacy page, since prod sends a rider\u2019s report to it', () => {
    expect(read('src/content/privacy.html')).toContain('<strong>Bugzap</strong>')
  })

  it('sends the secret, optional, and does not require it', () => {
    const sh = read('utils/deploy/deploy.sh')
    expect(sh).toContain('"BUGZAP_SIGNING_SECRET=${BUGZAP_SIGNING_SECRET:-}"')
    const required = /REMOTE_ENV_KEYS="([\s\S]*?)"/.exec(sh)?.[1] ?? ''
    expect(required).not.toContain('BUGZAP_SIGNING_SECRET')
  })

  it('reaches both colors through compose', () => {
    const compose = read('docker-compose.prod.yml')
    expect(compose.match(/^\s+BUGZAP_SIGNING_SECRET: \$\{BUGZAP_SIGNING_SECRET:-\}$/gm)).toHaveLength(2)
  })

  it('is documented in .env.example', () => {
    expect(read('.env.example')).toContain('# BUGZAP_SIGNING_SECRET=')
  })
})
