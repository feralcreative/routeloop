// Roadbot with no key is grayed, not gone. The rule is pure; the wiring is three
// files that have to agree on one attribute, pinned here as text because nothing
// else runs the builder page.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { roadbotUsable } from '../src/agent/policy'

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')

describe('roadbotUsable', () => {
  it('is false with no stored key and no free tier', () => {
    expect(roadbotUsable({ storedKeys: 0, freeConfigured: false })).toBe(false)
  })
  it('is true with a key of either provider, or both', () => {
    expect(roadbotUsable({ storedKeys: 1, freeConfigured: false })).toBe(true)
    expect(roadbotUsable({ storedKeys: 2, freeConfigured: false })).toBe(true)
  })
  it('is true on a free tier with no key', () => {
    expect(roadbotUsable({ storedKeys: 0, freeConfigured: true })).toBe(true)
  })
})

describe('the grayed window', () => {
  const builder = read('src/routes/builder.ts')
  const chat = read('public/js/agent-chat.js')
  const scss = read('style/_builder.scss')

  it('is stamped by the server and read by the script and the stylesheet', () => {
    expect(builder).toContain(`data-ready="\${prefs.roadbot ? 'yes' : 'no'}"`)
    expect(chat).toContain('win.dataset.ready !== "no"')
    expect(scss).toContain('.ask-window[data-ready="no"]')
    expect(scss).toMatch(/\.map-ask \{[\s\S]*?&\.is-off \{/)
  })

  it('disables the box and the button, and links to where a key is added', () => {
    expect(builder).toMatch(/id="ask-input"[^>]*\$\{off\}/)
    expect(builder).toMatch(/id="ask-send"\$\{off\}/)
    expect(builder).toContain('<a href="/robots#ai">')
    expect(read('src/views/account-page.tsx')).toContain('<section class="setting-topic" id="ai">')
  })

  it('does not reopen a grayed window unasked, and keeps the link', () => {
    expect(chat).toContain('if (open && ready) setOpen(true, false);')
    // The script's copy of the line links to the same place the server's does.
    expect(chat).toContain('a.href = "/robots#ai";')
  })

  it('follows the status both ways, on every look', () => {
    expect(read('src/routes/agent.ts')).toContain("needsKey: answer.reason === 'off'")
    expect(chat).toContain('setReady(!s.needsKey);')
    expect(chat).not.toContain('let looked')
  })
})
