// Roadbot's mark, and the Describe a ride sign that carries it.
//
// THE SIGN SITS BESIDE EVERY "Plan a ride" (2026-11-28): Plan opens an empty
// builder, Describe opens the same builder with Roadbot's window up and the
// caret in it (`?ask=1`, read by agent-chat.js). Yellow with a black legend, the
// launcher's own field, so the sign and the button it leads to read as one thing.
//
// WITH NO KEY IT IS GRAYED AND LEADS TO ROBOTS, the builder's rule for the
// launcher: a grayed control still says why and where to fix it. Where this
// server offers no assistant at all it is not drawn.
import { raw } from 'hono/html'
import { aWd, type Words } from './vocab'

/** The drawing, in currentColor. agent-chat.js inlines the same one for the
 *  launcher; test/describe-ride.test.ts holds the two together. */
export const ROADBOT_SVG =
  '<svg viewBox="0 0 1000 1000" fill="none" aria-hidden="true"><path d="M906.213 393.068V160.163C936.742 147.853 958.333 118.007 958.333 82.9832C958.333 36.871 921.013 -0.400146 874.95 -0.400146C828.935 -0.400146 791.567 36.871 791.567 82.9344C791.567 117.958 813.158 147.755 843.688 160.114V315.301C754.052 223.223 633.153 166.317 499.8 166.317C366.447 166.317 245.598 223.224 155.913 315.351V160.164C186.442 147.806 207.985 118.008 207.985 82.9844C207.985 36.8722 170.714 -0.398894 124.65 -0.398894C78.6354 -0.398894 41.3155 36.8723 41.3155 82.9357C41.3155 117.96 62.9067 147.757 93.3876 160.115V393.071C34.5753 481.925 -0.399902 590.562 -0.399902 708.184C-0.399902 869.436 223.565 1000 499.8 1000C776.136 1000 1000 869.436 1000 708.184C1000 590.51 964.976 481.916 906.213 393.068ZM499.8 791.565C327.081 791.565 187.175 754.245 187.175 708.231C187.175 610.535 211.012 522.119 249.7 458.131C416.617 515.771 595.538 511.618 749.9 458.131C788.588 522.121 812.425 610.542 812.425 708.231C812.425 754.245 672.432 791.565 499.8 791.565Z" fill="currentColor"/><path d="M708.233 656.111C708.233 684.931 684.933 708.183 656.113 708.183C627.292 708.183 603.992 684.931 603.992 656.111C603.992 627.291 627.292 603.99 656.113 603.99C684.933 603.99 708.233 627.291 708.233 656.111Z" fill="currentColor"/><path d="M395.558 656.111C395.558 684.931 372.258 708.183 343.486 708.183C314.666 708.183 291.414 684.931 291.414 656.111C291.414 627.291 314.715 603.99 343.486 603.99C372.306 603.99 395.558 627.291 395.558 656.111Z" fill="currentColor"/></svg>'

export const NEEDS_KEY = 'Roadbot needs your own key. Add one under Robots.'

/** `ready`: a key answers. `off`: none stored. `null`: no assistant on this server. */
export type RoadbotDoor = 'ready' | 'off' | null

export function DescribeRide({ w, door }: { w: Words; door: RoadbotDoor }) {
  if (!door) return <></>
  const label = `Describe ${aWd(w, 'journey')}`
  return door === 'ready' ? (
    <a class="btn btn-sign btn-roadbot" href="/builder?ask=1">
      {raw(ROADBOT_SVG)}
      {label}
    </a>
  ) : (
    <a
      class="btn btn-sign btn-roadbot is-off"
      href="/robots#ai"
      title={NEEDS_KEY}
      aria-label={`${label}. ${NEEDS_KEY}`}
    >
      {raw(ROADBOT_SVG)}
      {label}
    </a>
  )
}
