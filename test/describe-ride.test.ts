// The Describe a ride sign: three states from one component, one drawing shared
// with the builder's launcher, and the wiring that makes `?ask=1` open the window.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { DescribeRide, NEEDS_KEY, ROADBOT_SVG } from '../src/views/roadbot'
import { wordsFor } from '../src/views/vocab'

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
const w = wordsFor({ vehicle: 'motorcycle', power: 'gas', jargon: {} })
const html = (door: 'ready' | 'off' | null) => String(DescribeRide({ w, door }))

describe('DescribeRide', () => {
  it('opens the builder with Roadbot up when a key answers', () => {
    const h = html('ready')
    expect(h).toContain('href="/builder?ask=1"')
    expect(h).toContain('Describe a ride')
    expect(h).toContain('<svg')
    expect(h).not.toContain('is-off')
  })

  it('is grayed and leads to Robots with no key', () => {
    const h = html('off')
    expect(h).toContain('class="btn btn-sign btn-roadbot is-off"')
    expect(h).toContain('href="/robots#ai"')
    expect(h).toContain(NEEDS_KEY)
  })

  it('is not drawn where there is no Roadbot', () => {
    expect(html(null)).toBe('')
  })
})

describe('the wiring', () => {
  const chat = read('public/js/agent-chat.js')

  it('draws the same robot as the launcher', () => {
    expect(chat).toContain(ROADBOT_SVG)
  })

  it('is read by the builder, and sits beside all three Plan buttons', () => {
    expect(chat).toContain('here.searchParams.get("ask") === "1"')
    expect(read('src/routes/home.tsx').match(/<DescribeRide /g)).toHaveLength(2)
    expect(read('src/routes/rides.tsx').match(/<DescribeRide /g)).toHaveLength(1)
    expect(read('style/_chrome.scss')).toContain('.btn.btn-sign.btn-roadbot:not([hidden])')
  })
})
