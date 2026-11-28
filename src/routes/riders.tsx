// The riders screen: one page, two tabs — Friends and All riders.
//
// It was two pages. `/friends` carried a rider's own list in four sections and
// `/riders` carried the roster of everyone, and a rider looking for a person had
// to know which of the two to open. Ziad's call, 2026-08-27 (#179).
//
// **THIS REVERSES A RECORDED DECISION, and the old one is struck rather than
// left standing to be re-discovered.** src/views/layout.tsx put Friends under
// the account menu on the grounds that "/riders is the roster — everyone — and
// this is the rider's own list, which is a different question about a different
// set of people". That is true and it is not the point: both are lists of riders
// with buttons beside them, and one place to look beats two correct places.
//
// TWO URLS, ONE PAGE, DELIBERATELY. `/friends` still renders — the friend-request
// and friend-accepted emails both link to it, and a redirect would have been a
// second thing to keep in step with them. It simply opens on the Friends tab.
// `/riders` opens there too; a search, or `?tab=all`, opens the roster.
//
// **MOST ACTIVE IS NOT HERE AND ITS ABSENCE IS A DECISION.** #179 named a third
// tab ranking riders by rides, points and legs. Building it is easy and that is
// not what it costs: the lede on this page promises "names and handles only",
// and a leaderboard publishes every rider's activity to every other rider. That
// is a data-exposure question rather than a UI one, so it is split out rather
// than smuggled in behind a tab.
//
// The friendship VERBS stay in routes/friends.tsx. This file decides what to
// show; that one decides what may be done.
import { leaderboard, type BoardRow } from '../leaderboard/service'
import { METRICS, METRIC_LABEL, toMetric } from '../leaderboard/policy'
import { unitsFor } from '../views/prefs'
import { distanceFromMiles, distanceUnit } from '../views/units'
import { Hono } from 'hono'
import type { Context } from 'hono'
import { and, eq, ne, sql } from 'drizzle-orm'
import { db } from '../db/index'
import { userProfiles, users } from '../db/schema'
import { currentUser, requireActive, type AuthEnv } from '../auth/middleware'
import { allow, clientIp } from '../auth/ratelimit'
import {
  listBlocked,
  listFriends,
  listIncoming,
  listSent,
  notBlockedWith,
  viewsOf,
  type RiderCard,
} from '../friends/service'
import { followViewsOf } from '../follows/service'
import { FriendActions } from '../views/friend-actions'
import { FriendForm } from '../views/friend-form'
import { FollowForm } from '../views/follow-form'
import { raw } from 'hono/html'
import { avatarSrc, initialsOf, page } from '../views/layout'
import { tourAssets } from '../views/tour-assets'
import { asset } from '../views/assets'

export const riderRoutes = new Hono<AuthEnv>()

const plural = (n: number, word: string) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`

type Tab = 'friends' | 'all' | 'active'

/** A roster row. Exactly what a public profile shows, which is the whole rule —
 *  the face included, since a profile page shows that too. */
type RosterRow = RiderCard

/**
 * A RIDER IS A CARD, IN A SIZE THE RIDER PICKS PER SECTION (#341). Ziad's
 * call, 2026-09-13: a face, the name, the handle and the verb, on a grid —
 * large, medium or small, chosen by the segmented control over each section
 * and remembered per section per browser under `routeloop.riderCards` (the
 * drawer's rule: localStorage, restored by an inline script before the page
 * settles so the grid does not reflow on load). Medium is the default.
 *
 * The face is the account chip's rule: the upload first, then the provider
 * picture, then initials on a tinted disc. `avatarSrc` already knew where a
 * face lives; the lists simply never asked for one.
 */
const SIZES = ['lg', 'md', 'sm'] as const
type CardSize = (typeof SIZES)[number]
const SIZE_LABEL: Record<CardSize, string> = { lg: 'Large', md: 'Medium', sm: 'Small' }
const DEFAULT_SIZE: CardSize = 'md'

function RiderFace({ rider }: { rider: RiderCard }) {
  const src = avatarSrc(rider)
  return src ? (
    <img class="rider-face" src={src} alt="" loading="lazy" />
  ) : (
    <span class="rider-face is-initials" aria-hidden="true">
      {initialsOf(rider.displayName) || '?'}
    </span>
  )
}

function RiderCardItem({ rider, children }: { rider: RiderCard; children?: unknown }) {
  return (
    <li class="rider-card">
      <a class="rider-card-who" href={`/@${rider.username}`}>
        <RiderFace rider={rider} />
        <span class="rider-card-name">
          <span class="rider-display">{rider.displayName}</span>
          <span class="rider-handle">@{rider.username}</span>
        </span>
      </a>
      <div class="rider-card-acts">{children}</div>
    </li>
  )
}

/**
 * The grid and its switch. `name` is the section's key in localStorage and the
 * value the switch and the inline restore both read, so the two cannot drift.
 * `role="group"` with `aria-pressed` rather than a radiogroup, the Route | Ride
 * pill's reasoning: a radiogroup promises arrow-key roving this does not do.
 */
function RiderCards({
  name,
  riders,
  children,
}: {
  name: string
  riders: RiderCard[]
  children: (r: RiderCard) => unknown
}) {
  return (
    <div class="rider-cards-block" data-cards={name}>
      <div class="card-size" role="group" aria-label="Card size">
        {SIZES.map((size) => (
          <button type="button" data-size={size} aria-pressed={size === DEFAULT_SIZE ? 'true' : 'false'}>
            {SIZE_LABEL[size]}
          </button>
        ))}
      </div>
      <ul class={`rider-cards rider-cards--${DEFAULT_SIZE}`}>
        {riders.map((r) => (
          <RiderCardItem rider={r}>{children(r)}</RiderCardItem>
        ))}
      </ul>
    </div>
  )
}

/**
 * Sizes back before first paint. Inline and at the end of the body for the
 * reason FOLD_RESTORE in layout.tsx is: the elements have to exist, and a
 * deferred script arrives a frame after the grid has already drawn at medium.
 */
const CARDS_RESTORE = `<script>(function(){try{var s=JSON.parse(localStorage.getItem("routeloop.riderCards")||"{}");var b=document.querySelectorAll("[data-cards]");for(var i=0;i<b.length;i++){var z=s[b[i].getAttribute("data-cards")];if(z!=="lg"&&z!=="md"&&z!=="sm")continue;var u=b[i].querySelector(".rider-cards");u.className="rider-cards rider-cards--"+z;var k=b[i].querySelectorAll(".card-size button");for(var j=0;j<k.length;j++)k[j].setAttribute("aria-pressed",k[j].getAttribute("data-size")===z?"true":"false");}}catch(e){}})();</script>`

function Section({
  name,
  title,
  note,
  riders,
  children,
}: {
  name: string
  title: string
  note?: string
  riders: RiderCard[]
  children: (r: RiderCard) => unknown
}) {
  if (riders.length === 0) return null
  return (
    <section class="friend-section">
      <h2>
        {title} <span class="friend-count">{riders.length}</span>
      </h2>
      {note && <p class="lede">{note}</p>}
      <RiderCards name={name} riders={riders}>
        {children}
      </RiderCards>
    </section>
  )
}

/**
 * The roster query.
 *
 * Three predicates that are each load-bearing and each easy to leave out:
 * `deletion_requested_at is null` keeps a leaving rider off the list from the
 * moment they ask; `notBlockedWith` drops BOTH halves of every blocked pair,
 * without which the roster is a way around a block and the search box is a way
 * around it by name; and `ne(id, me)` keeps a rider from being offered a friend
 * button beside their own name.
 *
 * Capped at 200 with no pager, which is what the search box is for.
 *
 * It shows exactly what a public profile shows and nothing more — display name
 * and handle — because it is the same question asked in bulk. Anything a rider
 * has not chosen to publish stays off both. In particular no email, which is
 * what separates this from /admin.
 */
async function loadRoster(meId: number, q: string): Promise<RosterRow[]> {
  const rows = await db
    .select({
      id: users.id,
      displayName: users.displayName,
      username: users.username,
      avatarUrl: users.avatarUrl,
      avatarBytes: sql<number>`coalesce(${userProfiles.avatarBytes}, 0)`,
    })
    .from(users)
    .leftJoin(userProfiles, eq(userProfiles.userId, users.id))
    .where(
      and(
        q
          ? sql`${users.status} = 'active' and ${users.username} is not null
                and ${users.deletionRequestedAt} is null
                and (lower(${users.username}) like lower(${'%' + q + '%'})
                     or lower(${users.displayName}) like lower(${'%' + q + '%'}))`
          : sql`${users.status} = 'active' and ${users.username} is not null
                and ${users.deletionRequestedAt} is null`,
        // The guided tour's seeded guide riders are on a real roster and must
        // not be on this one: they are not people to befriend.
        eq(users.isGuide, false),
        notBlockedWith(meId),
        ne(users.id, meId),
      ),
    )
    .orderBy(users.displayName)
    .limit(200)
  return rows.map((r) => ({ ...r, username: r.username! }))
}

/**
 * One render for both URLs.
 *
 * BOTH PANELS ARE IN THE DOM AND `hidden` HIDES ONE, which is the pattern
 * public/js/tabs.js implements and the dashboard already uses — the panels are
 * cheap (four small friend queries and one capped roster), and a tab that
 * fetched would need a loading state, an error state and a client module for a
 * page load nobody notices. It also means the page works with JavaScript off:
 * the strip is buttons, so with no script the first panel shows and the other
 * is reachable by its own URL, which is why both tabs still have one.
 */
async function ridersPage(c: Context<AuthEnv>, tab: Tab) {
  const me = currentUser(c)
  const q = (c.req.query('q') ?? '').trim().slice(0, 30)
  // A search is an answer to "which tab did you want", so it wins over the
  // route's own default. Otherwise a rider searching from the roster would be
  // handed back their friends list with their query still in the box.
  const qt = c.req.query('tab')
  const active: Tab = q ? 'all' : qt === 'all' || qt === 'friends' || qt === 'active' ? qt : tab
  const metric = toMetric(c.req.query('metric'))
  const back = `/riders?tab=${active}${q ? `&q=${encodeURIComponent(q)}` : ''}`
  // Each tab's own address, written into the bar on a switch by tabs.js. A search
  // belongs to All riders and a metric to Most active, so only those tabs keep them.
  const tabHref = (t: Tab) =>
    `/riders?tab=${t}${q && t === 'all' ? `&q=${encodeURIComponent(q)}` : ''}${t === 'active' && metric !== 'miles' ? `&metric=${metric}` : ''}`

  const [incoming, friends, sent, blocked, roster, board, mine, units] = await Promise.all([
    listIncoming(me.id),
    listFriends(me.id),
    listSent(me.id),
    listBlocked(me.id),
    loadRoster(me.id, q),
    leaderboard(me.id, metric),
    db
      .select({ on: userProfiles.onLeaderboard })
      .from(userProfiles)
      .where(eq(userProfiles.userId, me.id))
      .limit(1),
    unitsFor(c),
  ])
  const listed = mine[0]?.on ?? false
  const figure = (r: BoardRow) =>
    metric === 'rides'
      ? plural(r.rides, 'public ride')
      : metric === 'stops'
        ? plural(r.stops, 'stop')
        : `${Math.round(distanceFromMiles(r.miles, units)).toLocaleString('en-US')} ${distanceUnit(units)}`

  const [views, followed] = await Promise.all([
    viewsOf(
      me.id,
      roster.map((r) => r.id),
    ),
    followViewsOf(
      me.id,
      roster.map((r) => r.id),
    ),
  ])

  const on = (t: Tab) => t === active
  const noFriends = incoming.length + friends.length + sent.length + blocked.length === 0

  const body = (
    <>
      <h1>Riders</h1>
      <p class="lede">
        Everyone planning here, and the ones you ride with. Names and handles only—anything else is on a rider’s own
        profile, and only if they put it there. Riding with a club? <a href="/clubs">Clubs</a>&nbsp;are here.
      </p>

      <div class="page-tabs" role="tablist" aria-label="Riders" data-tabs>
        <button
          type="button"
          class={`page-tab${on('friends') ? ' is-active' : ''}`}
          role="tab"
          id="tab-friends"
          data-href={tabHref('friends')}
          aria-controls="panel-friends"
          aria-selected={on('friends') ? 'true' : 'false'}
          tabindex={on('friends') ? undefined : -1}
        >
          Friends <span class="tab-count">{friends.length}</span>
        </button>
        <button
          type="button"
          class={`page-tab${on('all') ? ' is-active' : ''}`}
          role="tab"
          id="tab-all"
          data-href={tabHref('all')}
          aria-controls="panel-all"
          aria-selected={on('all') ? 'true' : 'false'}
          tabindex={on('all') ? undefined : -1}
        >
          All riders <span class="tab-count">{roster.length}</span>
        </button>
        <button
          type="button"
          class={`page-tab${on('active') ? ' is-active' : ''}`}
          role="tab"
          id="tab-active"
          data-href={tabHref('active')}
          aria-controls="panel-active"
          aria-selected={on('active') ? 'true' : 'false'}
          tabindex={on('active') ? undefined : -1}
        >
          Most active
        </button>
      </div>

      <div
        class="page-tabpanel"
        id="panel-friends"
        role="tabpanel"
        aria-labelledby="tab-friends"
        tabindex={0}
        hidden={!on('friends')}
      >
        <p class="lede">
          A friend can see any ride you set to <strong>Friends</strong>, and take a copy of&nbsp;one.
        </p>

        {/* Incoming first, and above the friends list rather than below it: it
            is the only section here that is waiting on the rider to do
            something. */}
        <Section name="incoming" title="Waiting on you" riders={incoming}>
          {(r) => (
            <>
              <FriendForm verb="accept" handle={r.username} label="Accept" back={back} />
              <FriendForm
                verb="remove"
                handle={r.username}
                label="Decline"
                back={back}
                variant="btn-sign btn-regulatory"
              />
            </>
          )}
        </Section>

        <Section name="friends" title="Your friends" riders={friends}>
          {(r) => <FriendForm verb="remove" handle={r.username} label="Unfriend" back={back} variant="btn-quiet" />}
        </Section>

        <Section name="sent" title="Asked" note="Sent and not yet answered." riders={sent}>
          {(r) => <FriendForm verb="remove" handle={r.username} label="Withdraw" back={back} variant="btn-quiet" />}
        </Section>

        {/* Only riders THIS rider blocked. Nobody is ever shown who blocked them
            — a list that told you would be the notification a block must never
            be. */}
        <Section
          name="blocked"
          title="Blocked"
          note="They cannot find you on the roster, and neither can you find them."
          riders={blocked}
        >
          {(r) => <FriendForm verb="unblock" handle={r.username} label="Unblock" back={back} variant="btn-quiet" />}
        </Section>

        {noFriends && (
          <p class="empty">
            Nobody yet. Find someone under <strong>All riders</strong> and ask.
          </p>
        )}
      </div>

      <div
        class="page-tabpanel"
        id="panel-all"
        role="tabpanel"
        aria-labelledby="tab-all"
        tabindex={0}
        hidden={!on('all')}
      >
        {/* The form GETs /riders and carries the tab with it, so the results
            come back on the tab the rider was looking at rather than on the
            page's default. */}
        <form class="rider-search" method="get" action="/riders">
          <input type="hidden" name="tab" value="all" />
          <label class="visually-hidden" for="rider-q">
            Search riders
          </label>
          <input id="rider-q" name="q" type="search" maxlength={30} placeholder="Search by name or handle" value={q} />
          <button class="btn" type="submit">
            Search
          </button>
        </form>
        {roster.length > 0 ? (
          <RiderCards name="all" riders={roster}>
            {(r) => (
              <>
                <FriendActions handle={r.username} view={views.get(r.id) ?? 'none'} back={back} />
                <FollowForm handle={r.username} view={followed.get(r.id) ?? 'none'} back={back} />
              </>
            )}
          </RiderCards>
        ) : (
          <p class="empty">{q ? 'Nobody matches that.' : 'Nobody else here yet.'}</p>
        )}
      </div>
      <div
        class="page-tabpanel"
        id="panel-active"
        role="tabpanel"
        aria-labelledby="tab-active"
        tabindex={0}
        hidden={!on('active')}
      >
        <p class="lede">
          Only riders who chose to be listed, counting their public rides.{' '}
          {listed ? 'You are on it; change that' : 'To join, tick the box'} on your <a href="/profile">Profile</a>&nbsp;tab.
        </p>
        <nav class="explore-tabs board-metrics" aria-label="Rank by">
          {METRICS.map((m) => (
            <a
              class={`board-metric${m === metric ? ' is-on' : ''}`}
              href={`/riders?tab=active&metric=${m}`}
              aria-current={m === metric ? 'page' : undefined}
            >
              {METRIC_LABEL[m]}
            </a>
          ))}
        </nav>
        {board.length > 0 ? (
          <RiderCards name="active" riders={board}>
            {(r) => {
              const row = r as BoardRow
              return (
                <span class={`board-figure${row.id === me.id ? ' is-me' : ''}`}>
                  <b>#{row.rank}</b> {figure(row)}
                </span>
              )
            }}
          </RiderCards>
        ) : (
          <p class="empty">Nobody has asked to be listed yet.</p>
        )}
      </div>
      {raw(CARDS_RESTORE)}
    </>
  ).toString()

  return c.html(
    page({
      title: 'Riders',
      user: me,
      bodyClass: 'content-page riders-page',
      body,
      navKey: 'riders',
      // The tour visits this page, so it carries the tour's assets while one
      // is running and nothing extra otherwise.
      head: tourAssets(me).head,
      scripts: `<script src="${asset('/js/tabs.js')}" defer></script>\n  <script src="${asset('/js/riders.js')}" defer></script>\n  ${tourAssets(me).scripts}`,
    }),
  )
}

// Signed-in only. Not because the data is sensitive — it is all on the public
// profiles already — but because an anonymous bulk list of every account is a
// scraping target with no upside. The rate limit is on the roster half and
// stays where it was.
riderRoutes.get('/riders', requireActive, async (c) => {
  if (!allow('roster', clientIp(c.req.raw.headers), { max: 60 })) {
    return c.text('Slow down a moment.', 429)
  }
  return ridersPage(c, 'friends')
})

// Kept, not redirected: both friendship emails link here.
riderRoutes.get('/friends', requireActive, async (c) => ridersPage(c, 'friends'))
