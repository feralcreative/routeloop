// The ride builder. State mirrors the /api/rides payload: ride meta plus an
// ordered array of routes, each one ordered points and road-routed legs.
//
// Every route is drawn at once, always. The slider only changes which is
// emphasized — seeing the whole ride on one map is the point of the app.
(function () {
  "use strict";

  // The interpunct data delimiter, mirroring SEP in src/views/sep.ts.
    // test/sep.test.ts holds the three copies together.
  const SEP = "\u2002\u00b7\u2002";
  const {
    esc,
    initMap,
    fitTo,
    onMapClick,
    panTo,
    addRouteLayers,
    removeRouteLayers,
    updateRouteTrack,
    setRouteDim,
    setRouteGhost,
    setLegHighlight,
    setMomentOverlay,
    setSearchPreview,
    highlightSearchPreview,
    mapBounds,
    setBedtimeMarks,
    setMeetApproaches,
    highlightMeetApproaches,
    clearLegHighlight,
    onRouteShapeDrag,
    consumeShapeClick,
    addMarker,
    removeMarker,
    onMarkerDragEnd,
    mapCenter,
    viewportCircle,
    containerPixel,
    markerElement,
    initPanelToggle,
    initPanelResize,
  } = window.TBMap;

  initPanelToggle(() => state.map);
  initPanelResize(() => state.map);

  // The time model is shared with the viewer, so the two can never disagree about
  // a given moment. See ride-time.js.
  const {
    legIsEstimated,
    legDurationS,
    routeIsEstimated,
    routeStoppedS,
    routeElapsedS,
    routeStartS,
    elapsedToPointS,
    clockMoment,
    routeSpan,
    rideSpan,
    rideSegments,
    segmentsTotalS,
    momentAtOffset,
    offsetAtMoment,
    activeAt,
    activeAtMoment,
    fmtMoment: fmtMomentRaw,
  } = window.TBTime;

  // ride-time.js is PURE and reads no DOM, so the rider's date format and clock
  // are handed to it (#270).
  const fmtMoment = (s) => fmtMomentRaw(s, window.TBFmt && window.TBFmt.timePrefs());

  // Twistiness is computed here, not read from the ride: the stored figure is
    // whatever the geometry was at the last save, and this panel has to be right
    // while stops are still moving. See twist.js.
  const { routeTwistiness, twistLabel, twistRank, twistScale } = window.TBTwist;

  // Category-vs-name detection and the place-type to role map. See place-query.js.
  const QUERY = window.TBQuery;

  // Pure drag-to-shape arithmetic — see route-shape.js.
  const { legAtVertex, nearestVertexIndex, viaInsertIndex, pointAtDistance, snapToTrack } = window.TBShape;
  const { sliceBetween, circlePath, haversineM, rejoinSpans } = window.TBShape;

  // Turning a SortableJS drop into a position in route.points — see drag-index.js.
  const DRAG = window.TBDragIndex;

  const MILE = 1609.344;

  // Miles or kilometers — units.js, mirroring src/views/units.ts.
  const UNITS = window.TBUnits ? window.TBUnits.toUnits(window.TB.units) : "imperial";
  const distUnit = window.TBUnits ? window.TBUnits.distanceUnit(UNITS) : "mi";

  // Cumulative and since-refuel distance — route-distance.js. Meters throughout;
  // the unit is the rider's and is applied at display.
  const DIST = window.TBDistance;

  // Cutting a route in two — route-split.js. The uid minter is passed in, so a
  // carried point's identity is this file's to mint.
  const SPLIT = window.TBSplit;

  // How far off the route a place is — corridor.js. The spending lives below.
  const CORRIDOR = window.TBCorridor;

  // Where the rider would be at a scrubbed moment, and the fuel left there.
  const RANGE = window.TBRange;

  /** Meters as the rider's unit, whole: panel distances are read at a glance
   *  against a tank, so a decimal is noise. */
  const fmtDist = (m) => Math.round(window.TBUnits.distanceFrom(m, UNITS)) + " " + distUnit;
  const MAX_ROUTES = 31; // matches MAX_ROUTES in src/maps/ride-graph.ts
    // Mirrors MAX_POINTS / MAX_STOPS in src/maps/ride-graph.ts: one cap over the
    // list plus a ceiling on routing anchors, since promoting 400 POIs would be
    // 399 Directions calls.
  const MAX_POINTS = 400;
  const MAX_STOPS = 200;
  const MAX_LINKS = 5;

  // A point's durable identity. Mirrors newUid() in src/maps/uid.ts — same
    // alphabet and length, or the save 400s.
    //
    // Minted on the CLIENT because a rider can type a confirmation number into a
    // stop before any save. getRandomValues over Math.random: a repeat inside one
    // save violates the per-route unique index. Bytes at or above 252 are
    // discarded, or 256 % 36 biases the first four symbols.
  const UID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
  // The group every ride starts with. Named rather than blank because it renders
    // in a <select>, where an unnamed option is a row nobody can aim at.
  function seedGroup() {
    return { uid: uid(), name: "Group 1", color: ROUTE_COLORS[0] };
  }

  function uid() {
    let out = "";
    while (out.length < 12) {
      const buf = new Uint8Array(12);
      crypto.getRandomValues(buf);
      for (const b of buf) {
        if (b >= 252) continue;
        out += UID_ALPHABET[b % 36];
        if (out.length === 12) break;
      }
    }
    return out;
  }

  // A point as it is born. `details: null` rather than {} so "nothing filled in"
    // has one representation, matching what the server stores and sends back.
  /**
        * A ROUTE MUST KEEP A STOP, and this is the one place that rule is applied.
        *
        * `routeSchema` refuses a route with no stop and `payload()` cannot send one,
        * so a route that loses its last one can never be saved again (#233).
        *
        * It was five hand-written copies until 2026-09-03 and addRoute() was the one
        * without it: its seed had no `kind`, `kind` defaults to `poi`, and addPoint()
        * promotes nothing on a non-empty route — so every route after the first had
        * no stop and every save of that ride failed forever.
        */
  function ensureRouteHasStop(route) {
    if (route && route.points.length > 0 && stopsOf(route).length === 0) route.points[0].kind = "stop";
    return route;
  }

  // The place's own street address from Google, or "" for a point dropped on the
    // map — nothing geocodes one after the fact. PUBLIC; the owner-only address a
    // rider types lives on `details`.
  function newPoint(lng, lat, name, address) {
    return {
      // THE BASELINE TYPE. A point is a POI until promoted, so nothing is decided at
          // creation — the moment a rider knows least about the place they dropped.
      kind: "poi",
      lat: +lat.toFixed(6),
      lng: +lng.toFixed(6),
      name: name || "",
      address: address || "",
      description: "",
      roles: [],
      durationMin: null,
      // Time only a LATE group spends, meaningful on a meeting point alone. Null is
          // not zero: null is nobody set any.
      slackMin: null,
      uid: uid(),
      details: null,
    };
  }

  // --- One ordered list -----------------------------------------------------
    //
    // A route holds ONE array, `points`, in the rider's order; `kind` says only
    // whether they mean to STOP there. It replaced `route.stops`/`route.pois`,
    // where stopness was which array an object sat in and a POI had no order.
    //
    // ONE INDEX SPACE: `legs[i]` joins `points[i]` to `points[i+1]` whatever kind
    // either end is, so a point's position IS its leg index.
    //
    // stopsOf() survives for what genuinely counts stops: the row numbering, the
    // at-least-one-stop guard, and an alternate group's endpoints.
  const stopsOf = (route) => route.points.filter((pt) => pt.kind === "stop");

  // The rider's saved places, loaded once. In memory rather than re-fetched per
    // keystroke — one bounded list, and matching locally is free. A failure is
    // silent: saved places are an accelerant, not a dependency.
  let savedPlaces = [];
  async function loadSavedPlaces() {
    try {
      const res = await fetch("/api/places");
      if (!res.ok) return;
      const data = await res.json();
      savedPlaces = (data.sections || []).flatMap((sec) =>
        (sec.places || []).map((pl) => ({ ...pl, groupName: sec.group ? sec.group.name : "" })),
      );
    } catch (e) {
      console.warn("[builder] saved places unavailable:", e);
    }
  }

  // Substring match on name, group and address. From ONE character rather than
    // three: the Google search waits because each call is billed; this is free.
  function matchSavedPlaces(q) {
    const needle = q.trim().toLowerCase();
    if (!needle) return [];
    return savedPlaces
      .filter((pl) => (pl.name + " " + (pl.groupName || "") + " " + (pl.address || "")).toLowerCase().includes(needle))
      .slice(0, 5);
  }

  // The client half of placeToStop() in src/places/policy.ts. A saved place is
    // COPIED into the ride and keeps no reference back. Only the DURABLE half of
    // the details travels: a phone number is a fact about the place, a
    // confirmation number about one trip.
  function stopFromPlace(pl) {
    const durable = Boolean(pl.phone || pl.address || (pl.links || []).length);
    const pt = newPoint(pl.lng, pl.lat, pl.name, pl.address);
    pt.roles = (pl.roles || []).slice();
    if (durable) {
      pt.details = {
        ...blankDetails(),
        phone: pl.phone || "",
        address: pl.address || "",
        links: (pl.links || []).map((l) => ({ ...l })),
      };
    }
    return pt;
  }

  // Saves a stop into the rider's library, sending only the DURABLE half of its
    // details — the rest would put last September's booking on every future ride.
  async function savePointAsPlace(point) {
    if (!point) return;
    if (!point.name.trim()) return toast("Give the stop a name first", true);
    const d = point.details || {};
    try {
      const res = await fetch("/api/places", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: point.name.trim(),
          lat: point.lat,
          lng: point.lng,
          roles: point.roles || [],
          phone: d.phone || "",
          address: d.address || "",
          links: (d.links || []).filter((l) => l.url),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return toast(data.error || "Could not save that place", true);
      // Pushed into the in-memory list rather than re-fetched, so the place is
      // searchable on the next keystroke.
      savedPlaces.push({ ...data, groupName: "" });
      toast("Saved to your places");
    } catch (e) {
      toast("Could not save that place", true);
    }
  }

  function blankDetails() {
    return { confirmation: "", checkInAt: null, checkOutAt: null, phone: "", address: "", links: [], notes: "" };
  }

  // Which detail fields a stop shows, keyed off its roles: fourteen inputs for a
    // gas stop is how a feature stops being used. Notes and links are on
    // everything, and a roleless stop gets the FULL set — one with fields hidden
    // looks broken.
  const LODGING_ROLES = ["hotel", "camp"];
  const TABLE_ROLES = ["food", "coffee", "drinks", "grocery"];
  function detailFieldsFor(roles) {
    const has = (set) => (roles || []).some((r) => set.indexOf(r) >= 0);
    const base = ["notes", "links"];
    if (has(LODGING_ROLES)) return ["confirmation", "checkInAt", "checkOutAt", "phone", "address"].concat(base);
    if (has(TABLE_ROLES)) return ["confirmation", "checkInAt", "phone", "address"].concat(base);
    if (!roles || roles.length === 0) {
      return ["confirmation", "checkInAt", "checkOutAt", "phone", "address"].concat(base);
    }
    return ["phone", "address"].concat(base);
  }

  // Anything filled in at all — what badges the row, so a rider sees which stops
  // carry detail without opening each one.
  function hasDetails(d) {
    if (!d) return false;
    return Boolean(
      d.confirmation || d.checkInAt || d.checkOutAt || d.phone || d.address || d.notes || (d.links || []).length,
    );
  }
  // Matches MAX_VIAS_PER_LEG, which the save enforces. Refusing the 21st here is
    // the difference between being told now and a whole ride failing to save later.
  const MAX_VIAS_PER_LEG = 20;

  // Injected by the page shell from src/maps/palette.ts. The importer colors a
    // folder import's routes server-side, so the palette cannot live only here.
  const ROUTE_COLORS = window.TB.routeColors;

  // How the dwell field reads — 'hours', 'hm' or 'minutes'. DISPLAY only:
    // point.durationMin is integer minutes whatever this says, which keeps every
    // export, the roadbook and the timeline out of it. Read once at load.
  const DUR = window.TBDuration;
  const durFormat = DUR.toFormat(window.TB.durationFormat);

  // WHETHER THIS RIDER MAY WRITE. A hint, never the gate — the server refuses a
    // PUT from anybody below `edit` (#190). Defaults TRUE on a missing value: the
    // new-ride page has no roster, and an older cached page must keep working.
  const CAN_EDIT = window.TB.canEdit !== false;

  // WHETHER THIS RIDER MAY PROPOSE A CHANGE. `suggest` is what an invitation
    // grants, so it is the common case for a non-owner: edit locally, press
    // Suggest, the owner takes it or leaves it. Nothing is saved to the ride.
  const CAN_SUGGEST = window.TB.perm === "suggest" || CAN_EDIT;

  // Alternates: the numbering, the active-route filter and the ride rollup. The
    // builder resolves locally to keep the panel, the map and the totals agreeing
    // before the next round trip; the server resolves again on save and wins.
  const ALT = window.TBAlt;

  const newRoute = (color) => ({
    title: "",
    color: color || ROUTE_COLORS[0],
    startAt: null,
    endAt: null,
    // Session-only: see inferEndManual(). Never part of payload().
    endManual: false,
    // The route's durable identity, minted here as a point's is; mirror of
        // `routes.uid`. Votes on an alternate are keyed by it, so a route that loses
        // its uid loses its votes silently.
    uid: uid(),
    // WHOSE DAY THIS IS, by subgroup uid. Null means everyone rides it, which a new
        // route always is: tagging one is done to a route that already exists.
    subgroupUid: null,
    // Alternates. A new route is always plain — grouping is done to routes that
        // already exist. See src/maps/alts.ts for why the group id is not stable
        // across a save.
    altGroup: null,
    altActive: true,
    // What this route asks of the router (#29). Null is no preference; the server
        // normalizes {} to null, so the column holds one spelling of it.
    routePrefs: null,
    // One ordered list of both kinds — see One ordered list above.
    points: [],
    legs: [],
  });

  // THE NAME A RIDE HAS BEFORE ANYBODY NAMES IT. A ride used to be unsaveable
    // without a title, so autosave never fired and a rider who dropped three pins
    // and closed the tab lost all three to a naming rule. Visible and pre-filled
    // rather than a placeholder, which would leave `title` genuinely empty and
    // still be refused server-side; the field selects itself on focus.
  const UNTITLED = "Untitled ride";

  // Built before the state literal so the seed's uid can be the main group in the
    // same breath: `primarySubgroup` may never be null.
  const SEED_GROUP = seedGroup();

  const state = {
    map: null,
    // Which row has its category picker open, or null. In state rather than the DOM
        // because picking a category changes the point's KIND, which renumbers every
        // stop after it — so the row is re-rendered, and a picker living in a
        // `hidden` attribute would slam shut after every tap.
    rolesOpen: null,
    // Which gap has its add-row open, or null. `at` indexes route.points: 0 is
        // before the first, and route.points.length is the bottom row.
    insertAt: null,
    rideId: window.TB.rideId || null,
    // WHAT THIS BUILDER'S WORK IS BASED ON. Compared server-side; a mismatch means
        // somebody else wrote to this ride since it was loaded, and the save is
        // refused. Null on a ride never loaded from the server, which the server
        // reads as unchecked.
    rev: null,
    // What each route looked like when this builder last saw it, as {uid: hash},
        // so the server merges per route instead of refusing the whole ride because
        // somebody renamed route 4.
        //
        // THE WHOLE SET, not a field on each route. A route this rider DELETED is
        // absent from the payload, and its base hash is the only thing separating
        // "I deleted this" from "somebody else added this".
    routeBase: {},
    // Set when a save is refused as stale. It STOPS THE AUTOSAVE LOOP: a retry
    // is not a recovery here, it is a second attempt to overwrite whatever the
    // other rider just wrote. Cleared only by reloading the ride.
    conflict: false,
    // The public slug, for the Riders tab's link out to the roster page. Null
    // until the first save mints one — showViewLink() is where it lands, because
    // that is already the one place a slug reaches this file.
    slug: window.TB.slug || null,
    meta: {
      title: "",
      description: "",
      visibility: "private",
      external_url: "",
      // SUBGROUPS ARE RIDE-LEVEL — several routes reference one and a rider is
      // assigned to one across the whole ride. Each is {uid, name, color}; the uid is
      // minted here because the server's ids do not exist until the first save.
      //
      // A RIDE ALWAYS HAS AT LEAST ONE, SEEDED RATHER THAN ASKED FOR. Ziad's call,
      // 2026-09-03: planning a route means a rider is riding it, which is a group of
      // one. The empty list was what made every group feature read as opt-in
      // machinery.
      subgroups: [SEED_GROUP],
      // THE MAIN GROUP, and it is never null. Whose clock is pinned and whose
      // road the other groups join — one setting since #239, see
      // rides.primary_subgroup_id. A uid, always pointing at a group that
      // exists.
      primarySubgroup: SEED_GROUP.uid,
      // Dead since #239 and read by nothing; kept on the payload so a save does
      // not clear a column older rides may still carry.
      trunkSubgroup: null,
      // Which event is pinned: "departure", "meet" or "arrival".
      timeAnchor: "departure",
      // WHEN THE RIDER WANTS TO BE LOOKING FOR A BED, minutes from midnight, or null
      // for "they have not said" — most rides. A wall clock at the departure point.
      stopByMin: null,
      // WHICH VEHICLE THIS RIDE IS FOR (#321), or null for the rider's own default.
      // Every rider-facing string in this file follows it through TBVocab.
      vehicle: null,
      power: null,
    },
    routes: [newRoute()],
    // WHICH FEATURE OWNS THE MAP'S PREVIEW DOTS — "search", "meet" or null.
    // The last proposal is held whole, so taking one group's meeting point can
    // re-render the sections for the groups still undecided.
    meet: null,
    // The sentence about the decision just made, held because the panel showing it
    // is rebuilt whenever a route changes.
    meetNote: "",
    // `setSearchPreview` is one slot and two features draw into it, so the one that
    // did not put them there must not clear them: see hideSearchResults.
    previewOwner: null,
    // The active route, a plain index into state.routes: where a map click puts a
    // stop and which route is emphasized. NOT a filter — every route is on screen.
    // It was a 0..N slider where 0 meant "all routes"; the off-by-one and the
    // null-means-all case went with it.
    active: 0,
    // The timeline's position in epoch seconds, or null for "no moment chosen".
    // When set it decides everything emphasized — the route containing it and the
    // leg being ridden. The route slider does not compete: moving it picks a new
    // moment (that route's start), so there is one model and two ways to drive it.
    moment: null,
    // WHAT THE TIMELINE SPANS: "route" (the active one) or "ride".
        //
        // Route by default, which fixes two reports. #222: stretched over a 72-hour
        // ride the slider spends most of its travel on overnights. #214: the lit route
        // was whichever one the MOMENT fell in, so clicking into route 3 left it
        // dimmed. Scoped to the active route the two cannot disagree.
        //
        // Session-only: a way of looking at the ride for a minute, not a preference.
    timeScope: "route",
    // #50's search scope. FALSE searches near the route's last point, TRUE along the
    // whole line within CORRIDOR_MI. Session-only and shared across routes.
    // #229's fuel ring. Session-only, ride-wide, and on by default — a rider who
    // finds a 300-mile circle in the way turns it off.
    ringOn: true,
    corridorOn: false,
    // HOW MUCH FURTHER OUT OF THEIR WAY A JOINING GROUP MAY BE SENT, in miles, for
    // the next meeting-point press. Session-only: it is how the planner is asking
    // right now. SEEDED FROM THE RIDER'S PREFERENCE (#370), which the dial renders
    // from too, so the box and the state agree before anybody touches either.
    maxDivertMi: window.TB.maxDivertMi || 10,
    // Who is on which route, resolved server-side. NULL until it loads — a line that
    // guessed "everyone" would flicker to the truth on exactly the routes where the
    // truth is interesting. Not in the payload: reconciled by uid like votes.
    routeRiders: null,
    // markers[r] = { stops: [{marker, el}], pois: [{marker, el}] }
    markers: [],
    // WHICH DAY IS WAITING FOR A MAP CLICK, or null. One value rather than a boolean
    // plus a route index: two fields can disagree, and here the disagreement puts a
    // stop on the wrong route silently. Every armed button re-derives from this.
    arm: null,
    dirty: false,
    // A flush is in flight. Declared rather than sprung into existence by the first
    // assignment, because autosave READS it before any save has run.
    saving: false,
    layersReady: false,
    layerCount: 0, // how many route layers are currently on the map
    legSeq: [], // legSeq[r][i]—stale routing responses are dropped
        // SELECT MODE, or null when off:
        //   { scope: "route" | "point", routes: Set<int>, points: Set<"route:kind:i"> }
        //
        // ON state, DELIBERATELY NOT ON A ROUTE OR A POINT: snapshot() reads only
        // state.meta and state.routes, so a sibling key here can never ride into the
        // undo stack, where a `selected` flag on a route would.
        //
        // Points are keyed "routeIndex:kind:i", never held as references — restore
        // builds fresh objects. Indices are safe because every bulk action, undo and
        // structural render clears the selection.
    select: null,
  };

  const $ = (id) => document.getElementById(id);

  // WHICH ROUTE EDITS LAND ON — the last route the rider touched, and all it
    // decides is where a map click puts a new stop. It was a 0..N slider where 0
    // meant "All routes"; the null case, which left edits nowhere to land, went
    // with it. Clamped rather than allowed to go stale: deleting route 3 of 3 must
    // leave the index pointing at a route that exists.
  const activeIndex = () => {
    if (!state.routes.length) return null;
    return Math.max(0, Math.min(state.routes.length - 1, state.active | 0));
  };
  // Kept under their old names because eighteen call sites read them and none
  // cared which route it was, only that it was the one being edited.
  const editIndex = activeIndex;
  const focusedIndex = activeIndex;
  const editRoute = () => {
    const r = activeIndex();
    return r == null ? null : state.routes[r];
  };

  // Makes a route active. Cheap and idempotent, because every row and section
  // handler calls it first — which is what lets the edit handlers go on reading
  // editIndex() unchanged.
  function setActive(r) {
    const next = Math.max(0, Math.min(state.routes.length - 1, r | 0));
    if (state.active === next) return;
    state.active = next;
    // THE MOMENT FOLLOWS THE ROUTE, and in route scope it has to: the slider is
        // about to be re-ranged and a moment from the last route is off the end of its
        // travel. A moment already inside the new route is kept.
        //
        // Ride scope is deliberately NOT clamped — its job is to look across the ride,
        // and yanking the thumb because the rider clicked a name field is the jump
        // this split from goToRoute() exists to avoid.
    if (state.timeScope === "route" && state.moment != null) {
      const span = routeSpan(state.routes[next]);
      if (!span) state.moment = null;
      else if (state.moment < span.from || state.moment > span.to) state.moment = span.from;
    }
    markActiveSection();
    renderTimeline();
    applyFocus();
    renderRailRoutes();
    renderTotals();
    // The active route IS what this rider is working on, so it is the claim. Every
    // handler already calls setActive, so the claim needs no second set of hooks.
    LIVE.claim(state.routes[next] && state.routes[next].uid);
  }

  // Reads the route off whatever was clicked. Every .route-section and .point-row
  // carries data-route, so one lookup covers both.
  function setActiveFromEl(el) {
    const host = el && el.closest("[data-route]");
    if (host) setActive(Number(host.dataset.route));
  }

  // --- Toast + status -------------------------------------------------------

  let toastTimer = null;
  function toast(msg, isError) {
    let el = $("tb-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "tb-toast";
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.className = isError ? "error" : "";
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 3500);
  }

  // Reached only when something slipped past the disabled controls — a stale
    // Kept as the backstop for "there is no route at all", the only way editIndex()
    // returns null now: a ride always has at least one route, so it fires for
    // nothing. It used to cover the slider's "All routes" position.
  function noRouteYet() {
    toast("Add a route first", true);
  }

  // Undo/redo and the crash draft. The logic is in builder-history.js so it can be
  // tested without a DOM; this is the wiring.
  const HIST = window.TBHistory;
  const history_ = HIST.createHistory();
  let draftTimer = null;
  let draftFailed = false;

  // Called at the TOP of every content mutation, before the change lands —
  // markDirty() runs after. `coalesce` is a stable key for a run of keystrokes on
  // one field, so typing a name is one undo step rather than one per letter.
  function beginEdit(label, coalesce) {
    history_.push(HIST.snapshot(state), label, coalesce);
    renderHistoryButtons();
  }

  function renderHistoryButtons() {
    const u = $("undo");
    const r = $("redo");
    if (!u || !r) return;
    u.disabled = !history_.canUndo();
    r.disabled = !history_.canRedo();
    u.title = history_.canUndo() ? "Undo " + history_.undoLabel() : "Nothing to undo";
    r.title = history_.canRedo() ? "Redo " + history_.redoLabel() : "Nothing to redo";
  }

  // The ride name is a TEXTAREA, so its height is ours to set. Resetting to
    // "auto" first is load-bearing: scrollHeight reports the larger of the content
    // and the current box, so without it the field grows and never shrinks. The
    // two-line ceiling is a max-height in _builder.scss, so the type size and the
    // clamp cannot drift apart.
  function fitTitle() {
    const el = $("ride-title");
    if (!el) return;
    el.style.height = "auto";
    el.style.height = el.scrollHeight + "px";
  }

  // There is no single render() — this is the sequence init() runs, plus the three
  // inputs no render function touches (written only by loadExisting), which would
  // otherwise keep showing pre-undo text.
  function renderEverything() {
    // FIRST, before anything renders a word: it tells TBVocab which vehicle the
    // strings below are for.
    renderVehicle();
    rebuildLayers();
    renderMarkers();
    renderRoutes();
    refreshDerived();
    $("ride-title").value = state.meta.title;
    $("ride-description").value = state.meta.description;
    setFieldValue("ride-visibility", state.meta.visibility);
    renderStopBy();
    // Undo can shorten the name as easily as lengthen it, and the field notices
    // neither on its own.
    fitTitle();
  }

  function applyUndo(dir) {
    const entry = dir === "redo" ? history_.redo(HIST.snapshot(state)) : history_.undo(HIST.snapshot(state));
    if (!entry) return;
    HIST.restore(state, entry.snap);
    // The selection is keyed by index and the arrays have just been replaced, so
    // every key may now name something else. Dropped rather than remapped: there
    // is no honest remapping of "the third stop of route 2" across an undo that
    // removed route 1.
    state.select = null;
    renderEverything();
    renderSelectBar();
    renderHistoryButtons();
    markDirty();
    toast((dir === "redo" ? "Redid " : "Undid ") + entry.label);
  }

  // Debounced rather than on a timer: a localStorage write of this size is
  // sub-millisecond, so a minute would only buy a minute of lost work.
  function queueDraft() {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => {
      const ok = HIST.Draft.write(state.rideId, state);
      // Silence would be the worst outcome: a rider who believes a draft exists and
      // finds nothing after a crash. Say it once, not every 2s.
      if (!ok && !draftFailed) {
        draftFailed = true;
        toast("This ride is too big to keep a recovery copy—save often", true);
      }
    }, 2000);
  }

  // Sets a field that MAY NOT EXIST. The visibility select renders for the owner
    // only, so every read and write tolerates absence. Not hypothetical: an
    // unguarded `.addEventListener` threw during init(), which unwound before the
    // ride loaded, and a member opening a shared ride got a blank map called
    // "Untitled".
  function setFieldValue(id, value) {
    const el = $(id);
    if (el) el.value = value;
  }

  // The two vehicle selects follow state and TBVocab follows them: every string
  // here goes through W()/Ws(), so a change is a re-render away from every label
  // agreeing. `""` is "my default".
  function renderVehicle() {
    setFieldValue("ride-vehicle", state.meta.vehicle || "");
    setFieldValue("ride-power", state.meta.power || "");
    if (window.TBVocab) window.TBVocab.setRide({ vehicle: state.meta.vehicle, power: state.meta.power });
  }

  // What the app calls things (#321). Falls back to the motorcycle words when
  // vocab.js is absent, which is what every string here read before.
  const W = (id) => (window.TBVocab ? window.TBVocab.w(id) : FALLBACK_WORDS[id][0]);
  const Ws = (id) => (window.TBVocab ? window.TBVocab.many(id) : FALLBACK_WORDS[id][1]);
  const Wc = (id) => cap(W(id));
  const Wsc = (id) => cap(Ws(id));
  const fuelOff = () => !!(window.TBVocab && window.TBVocab.off("fuel"));
  const FALLBACK_WORDS = {
    journey: ["ride", "rides"],
    travel: ["riding", "riding"],
    vehicle: ["bike", "bikes"],
    person: ["rider", "riders"],
    storage: ["paddock", "paddocks"],
    curvy: ["twisty", "twisty"],
    route: ["route", "routes"],
    roadbook: ["roadbook", "roadbooks"],
    fuel: ["gas", "gas"],
    refuel: ["fill up", "fill up"],
    tank: ["tank", "tanks"],
    station: ["gas station", "gas stations"],
    dry: ["runs dry", "runs dry"],
    highway: ["highway", "highways"],
  };
  function cap(s) {
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
  }
  function an(word) {
    return (/^[aeiou]/i.test(word) ? "an " : "a ") + word;
  }

  function markDirty() {
    // THE READ-ONLY BUILDER STOPS HERE, and this is the only place it needs to.
        // Every edit funnels through markDirty, so nothing goes dirty and no autosave
        // arms — rather than attempting a save and being refused, which shows a rider
        // an error for something they were never allowed to do.
        //
        // A SUGGESTER IS THE EXCEPTION AND STILL GOES NO FURTHER: their edits live in
        // `state` so there is something to propose, but there is nothing to save.
    if (!CAN_EDIT) {
      if (CAN_SUGGEST) renderSuggestBar();
      return;
    }
    state.dirty = true;
    editSeq++;
    setSaveStatus("dirty");
    queueDraft();
    queueAutosave();
  }

  // --- Autosave -------------------------------------------------------------
    //
    // There is no Save button. A flush is a plain PUT of the whole ride, affordable
    // because it makes NO billable Maps call — the money is in the routing request,
    // which keeps its own debounce in computeLeg().
    //
    // Two timers, and the second is the one that matters: an idle debounce alone
    // has no upper bound, so dragging a stop around for four minutes never saves.
    // The ceiling fires regardless of activity, from the first edit after a clean
    // state.
  const AUTOSAVE_IDLE_MS = 3000;
  const AUTOSAVE_MAX_MS = 20000;
  // After a failed flush. Long enough not to hammer a server that is down, short
  // enough that a dropped connection recovers on its own.
  const AUTOSAVE_RETRY_MS = 15000;

  let idleTimer = null;
  let ceilingTimer = null;
  let retryTimer = null;

  // WHICH EDITS A COMPLETED SAVE ACTUALLY COVERS, and getting this wrong is silent
    // data loss rather than a visible bug.
    //
    // payload() serializes when the fetch STARTS, so a keystroke during the round
    // trip is not in that request — but the response says "saved", and clearing
    // state.dirty marks that keystroke saved. Every later flush then returns early
    // on `!state.dirty` and it is never sent, reading "Saved" throughout.
    //
    // markDirty() bumps editSeq; save() records it before the fetch and compares
    // after. (A boolean set by flushNow() was the first version and missed the
    // common case: typing does not call flushNow().)
  let editSeq = 0;
  // Bumped whenever ANOTHER rider's route is installed by onRemoteSave(). editSeq
  // counts only this rider's edits, so an assistant proposal built from a snapshot
  // taken before a collaborator's save would otherwise pass agentApply()'s check
  // and replace their route with the older copy.
  let remoteSeq = 0;

  // Why a flush cannot happen, in the rider's words, or null. save() used to
    // enforce these with a toast and a focus jump, which is wrong for autosave: a
    // rider who has not typed a title is mid-task, not in error.
    //
    // A ride that has never been saved and carries no points is NOT STARTED rather
    // than blocked — #290, where creating a ride and typing its name brought up the
    // save-failure modal three seconds later.
    //
    // GATED ON `rideId` AND NOT ON THE POINTS ALONE: a ride that HAS been saved and
    // is then emptied cannot save either, and there the rider has a real deletion
    // that is not persisting, so going quiet would hide it.
  function notStartedYet() {
    return !state.rideId && !state.routes.some((r) => r.points.length > 0);
  }

  function saveBlockReason() {
    // NO TITLE CHECK. An unnamed ride saves as UNTITLED — blocking it was the bug
        // rather than the safeguard. A ride with no points still cannot save.
        // A NEVER-SAVED RIDE NEVER REACHES THIS — flushNow() returns at notStartedYet()
        // first. What is left is a stored ride emptied of every point.
    if (!state.routes.some((r) => r.points.length > 0)) return "Needs a stop";
    // A ROUTE WITH POINTS BUT NO STOP IS THE #233 SHAPE, CAUGHT HERE SO THE MESSAGE
        // CAN NAME THE ROUTE. The server refuses it as `routes.1: a route needs at
        // least one stop` — an index a rider cannot count to, in a box that
        // ellipsizes it. ensureRouteHasStop() means the builder can no longer CREATE
        // this shape, so it fires for a ride that was already broken.
    const noStop = state.routes.find((r) => r.points.length > 0 && stopsOf(r).length === 0);
    if (noStop) {
      return routeLabel(state.routes.indexOf(noStop)) + " has no stop—give a point a category, or make one a stop";
    }
    return null;
  }

  function queueAutosave() {
    clearTimeout(retryTimer);
    retryTimer = null;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(flushNow, AUTOSAVE_IDLE_MS);
    // Armed once per dirty run — re-arming on every keystroke would make it a second
    // idle timer and give back the unbounded case it closes.
    if (!ceilingTimer) ceilingTimer = setTimeout(flushNow, AUTOSAVE_MAX_MS);
  }

  async function flushNow() {
    clearTimeout(idleTimer);
    clearTimeout(ceilingTimer);
    idleTimer = ceilingTimer = null;
    if (!state.dirty) return;
    // Every path back into a save goes through here, so one check covers the idle
    // timer, the ceiling timer, the retry timer and an explicit flush.
    if (state.conflict) return;
    // Coalesce rather than queue: two overlapping PUTs of the same ride would race
    // to write the same thing. save() re-queues itself from the editSeq comparison.
    if (state.saving) return;
    // NOT STARTED IS NOT BLOCKED — see notStartedYet(). Deliberately sets no status:
    // the readout is already on "Unsaved changes", and `blocked` reaches the live
    // region and the error dialog, which is the #290 modal by another door.
    if (notStartedYet()) return;
    const blocked = saveBlockReason();
    if (blocked) {
      setSaveStatus("blocked", blocked);
      // No timer. The condition can only clear through an edit and every edit calls
      // markDirty(), so re-arming would be a spin loop. This is the one path that
      // deliberately stops trying.
      return;
    }
    await save();
  }

  /**
        * Moves this ride to the recycle bin and leaves.
        *
        * NO CONFIRMATION, deliberately: the bin holds it for thirty days with a button
        * to put it back, so the bin IS the confirmation.
        *
        * CLEARING dirty AND saving IS THE LOAD-BEARING PART. The beforeunload guard
        * and the visibilitychange flush both key off those flags, so leaving them set
        * means a "leave site?" prompt and one last PUT at a binned ride, which 404s
        * and flashes a save error at somebody who has already left.
        */
  async function deleteRide() {
    if (!state.rideId) return;
    const res = await fetch("/api/maps/" + state.rideId, { method: "DELETE" });
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      setSaveStatus("error", (data && data.error) || "Could not delete this " + W("journey") + ".");
      return;
    }
    state.dirty = false;
    state.saving = false;
    // The list, not the dashboard: a rider who just binned a ride wants to see it
    // gone, and the bin tab that can undo it is on that page.
    window.location.href = "/rides";
  }

  // --- Save status ----------------------------------------------------------

  // One state name in, one fixed-footprint readout out. The width is reserved in
    // CSS for the longest string here, so it cannot reflow what sits beside it.
    // One payload route, in this file's own shape.
    //
    // EXTRACTED SO THE LIVE REFRESH CANNOT DRIFT FROM THE LOAD: two mappings would
    // diverge quietly, and only for routes that came in over the channel.
  function routeFromPayload(r, i) {
    return {
      // `|| uid()` rather than assuming one is there: a ride saved before this has
      // none in flight, and a route carrying undefined would send it straight back
      // and churn its uid on every save, losing its votes each time.
      uid: r.uid || uid(),
      // `?? null` for symmetry with altGroup below — there is no falsy uid, but the
      // two fields are read the same way.
      subgroupUid: r.subgroupUid ?? null,
      title: r.title || "",
      color: r.color || ROUTE_COLORS[(i || 0) % ROUTE_COLORS.length],
      startAt: r.startAt || null,
      endAt: r.endAt || null,
      endManual: false,
      // The other half of payload()'s round-trip. Omitting these is how a rider's
      // alternate grouping works until they reload and is then silently gone, with
      // the mileage jumping to match. `?? null` because 0 is a real group id.
      altGroup: r.altGroup ?? null,
      altActive: r.altActive ?? true,
      // Omitting this is how an avoid-highways route quietly goes back on the
      // interstate: the next save would post no preference and every leg would
      // re-route to the fast road, on a save made for some other reason.
      routePrefs: r.routePrefs ?? null,
      // One ordered list. A payload from before 2026-08-23 cannot reach this —
      // loadRidePayload is the only source and it changed with the schema.
      points: r.points || [],
      legs: r.legs || [],
    };
  }

  // --- The live channel -----------------------------------------------------
    //
    // Who else is in this ride, what they are working on, and when a route changes
    // under us. EventSource rather than a socket: everything is one-directional
    // except the claim, an ordinary POST. Server half is src/routes/live.ts.
    //
    // **NOTHING HERE PROTECTS ANY WORK.** A claim is a courtesy that stops two
    // riders picking up the same route by accident; the route hash checked on every
    // save is what prevents loss, and it needs no connection.
  const LIVE = (function () {
    let source = null;
    let claimed = null;
    let riders = [];

    // A route another rider is holding, as {routeUid: name}. Empty whenever the
    // channel is not connected, which makes the feature invisible rather than
    // broken when it is off.
    const heldBy = {};

    function rebuildHeld() {
      for (const k in heldBy) delete heldBy[k];
      for (const r of riders) {
        if (r.routeUid && r.riderId !== window.TB.riderId) heldBy[r.routeUid] = r.name;
      }
      renderPresence();
    }

    function renderPresence() {
      const el = $("live-presence");
      if (!el) return;
      const others = riders.filter((r) => r.riderId !== window.TB.riderId);
      if (others.length === 0) {
        el.textContent = "";
        el.hidden = true;
        return;
      }
      el.hidden = false;
      // Names only, and the route they are on. The rung is deliberately not shown:
      // canSeePerms is the owner's business and a presence strip is seen by everybody.
      el.textContent =
        others.length === 1
          ? others[0].name + (others[0].routeUid ? " is editing a route" : " is here")
          : others.length + " other " + Ws("person") + " here";
      el.title = others.map((r) => r.name).join(", ");
    }

    function connect() {
      if (!state.rideId || source) return;
      try {
        source = new EventSource("/api/rides/" + state.rideId + "/live");
      } catch (e) {
        return;
      }
      source.addEventListener("presence", (e) => {
        try {
          riders = JSON.parse(e.data);
        } catch (_) {
          return;
        }
        rebuildHeld();
        // Re-assert after a reconnect: the server forgets every claim when the stream
        // drops, so a rider would silently stop holding the route they are working on.
        if (claimed) send(claimed);
      });
      source.addEventListener("routes", (e) => {
        let msg;
        try {
          msg = JSON.parse(e.data);
        } catch (_) {
          return;
        }
        // Our own save, arriving back. The response already rebased us. UNLESS AN
        // ASSISTANT MADE IT: an MCP client saves as this rider from somewhere else,
        // so this tab has never seen the change and has to take it like anybody's.
        if (msg.by === window.TB.riderId && !msg.agent) return;
        onRemoteSave(msg);
      });
      // EventSource reconnects on its own — closing here would turn a blip into a
      // permanent disconnect.
    }

    function send(routeUid) {
      if (!state.rideId) return;
      fetch("/api/rides/" + state.rideId + "/live/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ routeUid: routeUid }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (!d) return;
          if (d.presence) {
            riders = d.presence;
            rebuildHeld();
          }
        })
        .catch(() => {});
    }

    return {
      start: connect,
      claim(routeUid) {
        const next = routeUid || null;
        if (next === claimed) return;
        claimed = next;
        send(next);
      },
      heldBy,
      stop() {
        if (source) source.close();
        source = null;
      },
    };
  })();

  // What another rider's save means for this builder. A route is refreshed in
    // place only when this rider is not editing it and has nothing unsaved touching
    // it; anything else is left alone and reported, because patching state under a
    // rider mid-edit is data loss where nothing is deleted and what they were
    // looking at changes. One route at a time rather than reloading the ride — a
    // big payload is megabytes and the autosave fires every three seconds.
  async function onRemoteSave(msg) {
    const changed = (msg.routes || []).filter((d) => state.routeBase[d.uid] !== d.hash);
    if (changed.length === 0) return;

    const mine = state.routes[state.active] && state.routes[state.active].uid;
    const refreshable = [];
    let blocked = false;

    // A REFRESH RE-RENDERS THE WHOLE ROUTE LIST, AND THAT EATS A FOCUSED FIELD:
        // #188 again. state.dirty does not cover it, because `change` fires on BLUR and
        // a rider mid-word is still clean. So if the caret is anywhere in the route
        // list, nothing is taken and the panel just says it is behind.
    const focused = document.activeElement;
    const typing = focused && focused.closest && focused.closest("#route-list");
    for (const d of changed) {
      const at = state.routes.findIndex((x) => x.uid === d.uid);
      // A route this builder has never seen has no position to be spliced into, so it
      // is a reload rather than a refresh. EXCEPT FROM AN ASSISTANT, whose add_route
      // always appends, so the end of the list IS its position.
      if (at === -1 && !(msg.agent && !state.dirty && !typing)) {
        blocked = true;
        continue;
      }
      // The route under the rider's hands, or unsaved work anywhere: either way this
      // builder holds something the server has not got. An assistant's save skips
      // the first test: it is this rider's own work, made from another window.
      if ((d.uid === mine && !msg.agent) || state.dirty || typing) {
        blocked = true;
        continue;
      }
      refreshable.push({ uid: d.uid, at: at, hash: d.hash });
    }

    for (const r of refreshable) {
      try {
        const res = await fetch("/api/rides/" + state.rideId + "/route/" + encodeURIComponent(r.uid));
        if (!res.ok) {
          blocked = true;
          continue;
        }
        const body = await res.json();
        if (!body.route) {
          blocked = true;
          continue;
        }
        // Re-read the index: an await happened and the route may have moved. Splicing
        // at a stale index replaces the wrong one.
        let at = state.routes.findIndex((x) => x.uid === r.uid);
        if (at === -1 && msg.agent && !state.dirty) {
          at = state.routes.length;
          state.legSeq[at] = [];
        } else if (at === -1) {
          blocked = true;
          continue;
        }
        // Still not mid-edit, and still clean — both can have changed in flight.
        const nowMine = state.routes[state.active] && state.routes[state.active].uid;
        if (state.dirty || (r.uid === nowMine && !msg.agent)) {
          blocked = true;
          continue;
        }
        state.routes[at] = routeFromPayload(body.route, at);
        state.routes[at].endManual = inferEndManual(state.routes[at]);
        remoteSeq++;
        // Rebase, or the next save sends this route with its pre-refresh hash and the
        // merge reads it as contested.
        if (r.hash) state.routeBase[r.uid] = r.hash;
      } catch (e) {
        blocked = true;
      }
    }

    if (refreshable.length > 0) {
      // The render half of renderEverything, without the three form inputs: those
      // belong to the ride, nothing here changed them, and rewriting a field the
      // rider may be in is the defect above by another route.
      rebuildLayers();
      renderMarkers();
      renderRoutes();
      refreshDerived();
    }

    // Something changed that could not be taken safely. Do NOT stop the autosave
    // unless this rider has work at stake: a stale VIEW is not a stale WRITE.
    if (blocked) {
      if (state.dirty) {
        state.conflict = true;
        setSaveStatus("conflict");
      } else {
        setSaveStatus("stale");
      }
    }
  }

  const SAVE_TEXT = {
    new: "Not saved yet",
    dirty: "Unsaved changes",
    saving: "Saving…",
    saved: "Saved",
    error: "Not saved",
    // Nothing of this rider's is at risk, but what is on screen is behind — hence a
    // softer wording than `conflict`.
    stale: "Someone else changed this " + W("journey") + "—reload to see it",
    // Deliberately says what to DO. The server has refused work still in front of
    // them and the only safe move is to reload and redo it, which beats leaving
    // them pressing a save that will never be attempted again.
    conflict: "Someone else edited this " + W("journey") + "—reload to see their changes",
  };

  // --- Errors that need saying properly -------------------------------------
    //
    // #233. A save failure went to the status readout and nowhere else: a fixed box
    // that ellipsizes, so `routes.1: a route needs at least one stop` reached the
    // screen as "routes.1: a route n…".
    //
    // ONCE PER DISTINCT MESSAGE, NOT PER ATTEMPT: the autosave retries on a timer
    // and a failing save keeps failing. The memory resets on the next clean save.
  let lastErrorSeen = null;

  const ERROR_TITLES = {
    error: "This " + W("journey") + " did not save",
    conflict: "Someone else edited this " + W("journey"),
    stale: "Someone else changed this " + W("journey"),
    blocked: "This " + W("journey") + " cannot be saved yet",
  };

  // THE HOUSE MODAL, ON A DIALOG ELEMENT. `.modal--error` adds only what a
    // <dialog> needs — see _modal.scss.
    //
    // BOTH BUTTONS CARRY `.btn`, WHICH THEY DID NOT: `.btn-quiet` alone sets three
    // colors and no padding, and the rule that sets those is nested inside
    // `.builder-panel`, which this dialog is not. The pair rendered as raw UA
    // buttons on every failure.
    //
    // TWO CLASSES OF SIGN: Dismiss is the green guide sign, Reload the amber
    // warning sign, because it is the one action that can lose work still on
    // screen — ranked by what each RISKS, not by which is recommended.
  function errorDialog() {
    let el = $("tb-error");
    if (el) return el;
    el = document.createElement("dialog");
    el.id = "tb-error";
    el.className = "modal modal--error";
    // showModal() gives it role=dialog and aria-modal; the heading is the only thing
    // it cannot work out itself.
    el.setAttribute("aria-labelledby", "tb-error-title");
    el.innerHTML =
      '<h2 id="tb-error-title"></h2>' +
      '<div class="modal-body">' +
      '<p class="modal-error-msg"></p>' +
      '<p class="modal-error-note"></p>' +
      "</div>" +
      '<div class="modal-error-acts">' +
      '<button type="button" class="btn btn-sign btn-warning" data-error-reload>Reload</button>' +
      '<button type="button" class="btn" data-error-close>Dismiss</button>' +
      "</div>";
    document.body.appendChild(el);
    el.querySelector("[data-error-close]").addEventListener("click", () => closeErrorDialog());
    el.querySelector("[data-error-reload]").addEventListener("click", () => location.reload());
    return el;
  }

  function closeErrorDialog() {
    const el = $("tb-error");
    if (!el) return;
    if (typeof el.close === "function" && el.open) el.close();
    else el.removeAttribute("open");
  }

  /**
      * Show a failure in full, at a size that can hold it. The Reload button is
      * offered only where reloading is the actual remedy — on a plain save error the
      * work is still in the panel and in the recovery draft, and reloading is the one
      * thing that would lose it.
      */
  function showErrorDialog(kind, text) {
    const el = errorDialog();
    el.dataset.kind = kind;
    el.querySelector("#tb-error-title").textContent = ERROR_TITLES[kind] || ERROR_TITLES.error;
    el.querySelector(".modal-error-msg").textContent = text || SAVE_TEXT[kind] || "";
    // WHAT IS AT RISK, WHICH IS THE QUESTION A RIDER ACTUALLY HAS. A save error is
    // alarming and usually harmless, and saying so is the difference between a
    // dialog that helps and one that only interrupts.
    el.querySelector(".modal-error-note").textContent =
      kind === "conflict" || kind === "stale"
        ? "Reload to see their version. Anything you have changed since will need doing again."
        : "Your work is still here and a recovery copy is saved in this browser. Routeloop will keep trying.";
    const reload = el.querySelector("[data-error-reload]");
    reload.hidden = !(kind === "conflict" || kind === "stale");
    if (typeof el.showModal === "function") {
      if (!el.open) el.showModal();
    } else {
      el.setAttribute("open", "");
    }
  }

  function setSaveStatus(name, text) {
    const el = $("save-status");
    if (!el) return;
    const msg = text || SAVE_TEXT[name] || "";
    el.dataset.state = name;
    el.querySelector(".save-text").textContent = msg;
    // A server message is arbitrary length and the readout is a fixed box, so the
    // visible text ellipsizes and the whole thing lives here.
    el.title = msg;
    // Only states a rider needs told about reach the live region: the dirty/saving/
    // saved cycle runs several times a minute and announcing it would make the
    // panel unusable with a screen reader on.
    if (name === "error" || name === "blocked" || name === "conflict" || name === "stale") {
      $("save-announce").textContent = msg;
      // #233. The readout ellipsizes, so a server message longer than a few words
      // reached the rider as its first fragment. ONCE PER DISTINCT MESSAGE, since a
      // failing save keeps failing; `lastErrorSeen` clears on the next clean save.
      if (msg !== lastErrorSeen) {
        lastErrorSeen = msg;
        showErrorDialog(name, msg);
      }
      // A way back IN: a dismissed dialog is otherwise unrecoverable and the box still
      // cannot show the message.
      const d = $("save-detail");
      if (d) d.hidden = false;
    } else {
      const d = $("save-detail");
      if (d) d.hidden = true;
      if (name === "saved") {
        $("save-announce").textContent = "";
        // A clean save is what makes the NEXT failure new again.
        lastErrorSeen = null;
        if (conditions) conditions.load();
        // The first save of a new ride is when it gets an id to ask with.
        if (roadReports) roadReports.load();
        else initRoadReports();
        closeErrorDialog();
      }
    }
  }

  // --- Routing --------------------------------------------------------------

  function straightLeg(a, b, vias) {
    // Placeholder while the real route is in flight (and the NoRoute fallback the
    // server accepts — its distance is the haversine truth). durationS stays 0
    // because we do not know it: a number fabricated here would persist as though
    // the router had returned it. legDurationS() estimates at the point of use.
    const geometry = [a, ...(vias || []), b];
    return { geometry, distanceM: Math.round(haversineTrack(geometry)), durationS: 0, viaPoints: vias || [] };
  }

  // Every route arrives with exactly points−1 legs, whatever it was stored as.
    //
    // A CSV import has NO geometry, so it lands with N points and zero legs, which
    // the payload rejects — a rider could open a CSV import and watch every
    // autosave fail. Filled with straight legs, free and synchronous: NO routing
    // request here, because routing every leg on open silently spends money.
  function fillMissingLegs(route) {
    const pts = route.points;
    const want = Math.max(0, pts.length - 1);
    if (route.legs.length === want) return;
    // Trim first: more legs than pairs cannot be saved either, and a leg with no
    // pair of points has nothing to be about.
    route.legs.length = Math.min(route.legs.length, want);
    for (let i = 0; i < want; i++) {
      if (route.legs[i]) continue;
      const a = pts[i];
      const b = pts[i + 1];
      route.legs[i] = straightLeg([a.lng, a.lat], [b.lng, b.lat], []);
    }
  }

  function haversineTrack(coords) {
    let m = 0;
    for (let i = 1; i < coords.length; i++) {
      const [lng1, lat1] = coords[i - 1];
      const [lng2, lat2] = coords[i];
      const rad = Math.PI / 180;
      const dLat = (lat2 - lat1) * rad;
      const dLng = (lng2 - lng1) * rad;
      const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
      m += 2 * 6371008.8 * Math.asin(Math.sqrt(a));
    }
    return m;
  }

  // Through our own origin rather than Google directly: the Routes key is
  // IP-restricted. The proxy also caches, which matters because dragging a stop
  // re-requests the same pair on every frame and Routes bills per call.
  async function directions(a, b, vias, prefs) {
    // OMITTED WHEN NOTHING IS SET, rather than an object of falses: the proxy keys
    // its cache on the preferences, so a route with none has to send the request it
    // sent before #29 or every cached leg misses and re-bills.
    const body = { origin: a, destination: b, vias: vias || [] };
    const set = prefsBody(prefs);
    if (set) body.prefs = set;
    const res = await fetch("/api/route", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      // THE STATUS RIDES ALONG. Every failure used to be reported as "no road route
            // for that leg", which blames the road for a 401. That cost a long debugging
            // session: an account at `status = 'pending'` 403s every leg, the map drew
            // straight lines, and nothing on screen said why.
      const err = new Error((data && data.error) || "no route found (" + res.status + ")");
      err.status = res.status;
      throw err;
    }
    return {
      geometry: data.geometry,
      distanceM: data.distanceM,
      durationS: data.durationS,
      viaPoints: vias || [],
    };
  }

  // A SHAPING POINT IS PULLED ONTO THE ROAD THE ROUTER ACTUALLY CHOSE, AFTER the
    // response rather than before the request. A via is dropped wherever the pointer
    // landed and Routes snaps it to whatever is nearest, so the road returned is not
    // always the one the rider pointed at.
    //
    // The returned geometry IS the road, so projecting onto it costs nothing. The
    // trade-off to state rather than treat as a bug: the HANDLE MOVES once the
    // response lands. Snapping first instead is snapToRoads, billable per drag.
    //
    // Vias are walked IN ORDER with each one's segment as the next one's floor, or
    // two snap out of order and the leg doubles back. It reports whether anything
    // MOVED, because a fast response can land after the autosave has gone.
  function snapVias(leg) {
    const vias = leg && leg.viaPoints;
    if (!vias || !vias.length || !leg.geometry || leg.geometry.length < 2) return false;
    let moved = false;
    let floor = 0;
    for (let i = 0; i < vias.length; i++) {
      const hit = snapToTrack(leg.geometry, vias[i], floor);
      if (!hit) break;
      floor = hit.segmentIndex;
      if (hit.lngLat[0] !== vias[i][0] || hit.lngLat[1] !== vias[i][1]) {
        vias[i] = hit.lngLat;
        moved = true;
      }
    }
    return moved;
  }

  // What to tell the rider when a leg does not come back. It is drawn straight
    // either way, but WHY decides whether there is anything they can do: "no road
    // route" is the only one of these about the route, and reporting a session or
    // service failure as a routing one sends them off to move their stops when they
    // should be reloading the page.
  function legErrorText(e) {
    const s = e && e.status;
    if (s === 401) return "Signed out—reload the page. The leg is drawn straight until then";
    if (s === 403) return "Your account cannot route yet—the leg is drawn straight";
    if (s === 422) return "No road route for that leg—drawn straight, its time is estimated";
    if (s === 503) return "Routing is not configured—legs are drawn straight";
    if (s >= 500) return "Routing is unavailable right now—the leg is drawn straight";
    return "Could not route that leg—drawn straight, its time is estimated";
  }

  // Recomputes leg i of route r, joining points[i] to points[i+1]; `i` indexes
    // route.points directly. RETURNS A PROMISE THAT SETTLES WHEN THE ROAD IS REAL,
    // and every early exit returns a settled one — fire-and-forget is still the
    // normal use, but syncing departures to an arrival needs the ROUTED duration.
  function computeLeg(r, i) {
    const route = state.routes[r];
    if (!route) return Promise.resolve();
    const pts = route.points;
    if (!pts[i] || !pts[i + 1]) return Promise.resolve();
    const a = [pts[i].lng, pts[i].lat];
    const b = [pts[i + 1].lng, pts[i + 1].lat];
    const vias = (route.legs[i] && route.legs[i].viaPoints) || [];
    route.legs[i] = straightLeg(a, b, vias);
    renderTrack(r);
    refreshDerived();

    // Two points in the same place have no route between them, and asking is both a
    // billable request and a guaranteed 422 — surfacing as "no road route for that
    // leg" for a leg the rider never asked to route. The straight leg above is
    // already right. Reachable since duplicate-a-point, which puts the copy on top.
    if (!vias.length && a[0] === b[0] && a[1] === b[1]) return Promise.resolve();

    if (!state.legSeq[r]) state.legSeq[r] = [];
    const seq = (state.legSeq[r][i] = (state.legSeq[r][i] || 0) + 1);
    return directions(a, b, vias, route.routePrefs)
      .then((leg) => {
        // The route may have been deleted or reordered while this was in flight.
        if (state.routes[r] !== route) return;
        if (state.legSeq[r][i] !== seq || !route.legs[i]) return;
        route.legs[i] = leg;
        // Onto the road, now that there is one. renderMarkers() rather than
        // renderTrack() alone, because the handles are what move.
        if (snapVias(leg)) {
          renderMarkers();
          markDirty();
        }
        renderTrack(r);
        refreshDerived();
      })
      .catch((e) => {
        console.warn("[builder] directions:", e.status || "", e.message);
        toast(legErrorText(e), true);
      });
  }

  // Also returns a promise, with the same caveat: normally called for its effect.
  function computeLegsAround(r, indices) {
    const n = state.routes[r].points.length - 1;
    return Promise.all([...new Set(indices)].filter((i) => i >= 0 && i < n).map((i) => computeLeg(r, i)));
  }

  // --- Map rendering --------------------------------------------------------

  // The concatenated track, plus where each leg lands in it. Deliberately the same
    // walk the server does, down to dropping *any* consecutive duplicate rather than
    // only the joints — otherwise a span computed here and one computed there would
    // disagree on the same ride. spans[i] lines up with legs[i]; a leg with no
    // geometry gets null rather than shifting everything after it.
  function trackAndSpans(r) {
    const track = [];
    const spans = [];
    for (const leg of state.routes[r].legs) {
      if (!leg.geometry || leg.geometry.length === 0) {
        spans.push(null);
        continue;
      }
      let startIndex = -1;
      for (const pt of leg.geometry) {
        const last = track[track.length - 1];
        if (!last || last[0] !== pt[0] || last[1] !== pt[1]) track.push(pt);
        if (startIndex < 0) startIndex = track.length - 1;
      }
      spans.push({ startIndex, endIndex: track.length - 1 });
    }
    return { track, spans };
  }

  const fullTrack = (r) => trackAndSpans(r).track;

  function renderTrack(r) {
    if (!state.layersReady) return;
    updateRouteTrack(state.map, r, fullTrack(r));
  }

  // Layers are keyed by route index, so a delete or reorder invalidates every key
  // at or after it. Rebuilding all of them is O(routes) on a list capped at 31 and
  // removes a whole class of stale-layer bug.
  function rebuildLayers() {
    if (!state.map) return;
    for (let i = 0; i < state.layerCount; i++) removeRouteLayers(state.map, i);
    state.routes.forEach((route, r) => {
      addRouteLayers(state.map, r, fullTrack(r), route.color, { shapeable: true });
    });
    state.layerCount = state.routes.length;
    state.layersReady = true;
    applyFocus();
  }

  // The only thing the active route does to the map: every route stays drawn and
    // the others are dimmed. There is no "dim nothing" state — something is always
    // active, because a map click has to land somewhere. With a moment chosen the
    // timeline decides instead, and a moment in the overnight gap belongs to no
    // route, so everything dims — what "nobody is riding right now" looks like.
  function applyFocus() {
    if (!state.map) return;
    const a = activeNow();
    // THE ROUTE BEING EDITED IS THE LIT ONE. ALWAYS. It used to be the route the
        // MOMENT fell in, which is the same answer until a rider scrubs and then clicks
        // into a different route, leaving the one they were editing dimmed. That was
        // #214. The rule matters in ride scope, where the slider deliberately does not
        // move when a rider clicks a row.
        //
        // Consequence stated rather than treated as a bug: a moment in the overnight
        // gap no longer dims every route. This is an editor.
    const lit = focusedIndex();
    state.routes.forEach((route, r) => {
      const dim = lit !== null && r !== lit;
      const ghost = route.altGroup != null && !route.altActive;
      setRouteDim(state.map, r, dim);
      // Set every pass rather than once when a route is grouped: rebuildLayers()
      // recreates the entry on every add, delete, reorder and recolor.
      setRouteGhost(state.map, r, ghost);
      const m = state.markers[r];
      if (!m) return;
      m.points.forEach(({ el }) => {
        // A ghost stays quiet even while focused — the rider clicked into it to edit
        // it, which is precisely when they need to see it is the one that does not
        // count.
        el.style.opacity = ghost ? "0.25" : dim ? "0.35" : "";
      });
    });

    // The engine drops the highlight whenever a track is repathed, so this is a
    // re-apply. ONLY ON THE LIT ROUTE: in ride scope the moment can sit on a route
    // the rider is not editing, and a bright leg across a route dimmed to 0.25
    // reads as neither state.
    const onLitRoute = a && a.routeIndex != null && a.routeIndex === lit;

    // WHERE THE RIDER WOULD BE, on WHATEVER ROUTE THE MOMENT FALLS ON — deliberately
    // not gated on onLitRoute the way the highlight is. A dot is a discrete overlay
    // with no such ambiguity, and suppressing it would make ride scope show nothing
    // for most of its travel.
    paintMoment(a);

    const leg = onLitRoute && a.legIndex != null ? state.routes[a.routeIndex].legs[a.legIndex] : null;
    if (!leg) {
      clearLegHighlight(state.map);
      return;
    }
    const span = trackAndSpans(a.routeIndex).spans[a.legIndex];
    if (span) setLegHighlight(state.map, a.routeIndex, span.startIndex, span.endIndex);
    else clearLegHighlight(state.map);
  }

  /**
      * The moment dot, the fuel ring around it, and where the tank runs dry.
      *
      * THE RING'S RADIUS IS THE FUEL LEFT — range minus miles since the last fill —
      * so it shrinks as the rider scrubs and refills at every pump.
      */
  function paintMoment(a) {
    // BEFORE THE SLIDER IS TOUCHED, STAND AT THE START OF THE ROUTE. `state.moment`
        // is null until a rider drags, so this used to draw nothing: the ring, the E
        // markers and the closed stretch were invisible on load, hiding the whole
        // feature behind a gesture nobody was told to make.
        //
        // `state.moment` is deliberately NOT seeded instead — the readout's "from – to"
        // line and the absent highlight are the correct rendering of "no moment
    // chosen", and this only decides where to draw the overlay.
    const at = a || { routeIndex: focusedIndex(), pointIndex: 0, legIndex: null, legFraction: null };
    const route = at.routeIndex != null ? state.routes[at.routeIndex] : null;
    if (!route) return setMomentOverlay(state.map, null);
    a = at;
    const track = fullTrack(a.routeIndex);
    if (!track.length) return setMomentOverlay(state.map, null);

    const cum = DIST.cumulativeM(route);
    const distM = RANGE.distanceAtMoment(route, a, cum);
    if (distM == null) return setMomentOverlay(state.map, null);
    const here = pointAtDistance(track, distM);
    if (!here) return setMomentOverlay(state.map, null);

    // Null is the ordinary case: a rider with no bike on file has no range. The dot
    // is still where they would be. A pedal ride has neither a role nor a range
    // (#446), and draws the dot alone.
    const role = fuelRole();
    const range = rangeM();
    // ONE SWITCH FOR THE WHOLE FUEL OVERLAY. `state.ringOn` gated only the ring
    // until 2026-08-31, so turning it off left the E markers and the closed stretch
    // on the map — most of the red. The moment dot is not behind it, because where
    // the rider is is not a fuel fact.
    const on = state.ringOn && role != null;
    const carry = on ? routeCarries()[a.routeIndex] || 0 : 0;
    const reach = on ? RANGE.fuelReachM(route, distM, cum, role, range, carry) : null;
    // ONE MARKER PER TANKFUL, not just the next one — see dryDistancesM().
    const walls = on
      ? RANGE.dryDistancesM(route, distM, cum, role, range, carry)
          .map((d) => pointAtDistance(track, d))
          .filter(Boolean)
      : [];
    // The stretch the rider cannot make, from the wall to the next pump — one
    // statement with the wall, so it is drawn on the same condition.
    const gap = on ? RANGE.dryStretch(route, distM, cum, role, range, carry) : null;
    setMomentOverlay(
      state.map,
      here,
      walls,
      ringPath(here, track, distM, reach),
      gap && sliceBetween(track, gap.from, gap.to),
      // GREEN THROUGH THE FIRST HALF OF THE TANK, amber past it, red from three
      // quarters: the ring is the one part of the fuel overlay that is a quantity
      // rather than a verdict. Computed even when the overlay is off.
      RANGE.ringTone(RANGE.tankUsed(route, distM, cum, role, range, carry)),
    );
  }

  /**
        * The ring itself, as a closed path: a circle around the rider whose radius is
        * the straight line to the furthest point on the route their fuel reaches, so
        * its edge is a PLACE rather than a number and collapses as they arrive.
        *
        * A PATH RATHER THAN A RADIUS because the edge is dotted, and
        * google.maps.Circle has no dash support.
        *
        * MEASURED TO THE REACH POINT, NOT TO THE WALL. Drawing it from the wall is
        * what made the ring disappear for good after a rider's last refuel.
        */
  function ringPath(here, track, distM, reachM) {
    // No `state.ringOn` check: `reachM` is already null when the overlay is off, and
    // one switch read in two places is one that can be half-flipped.
    if (reachM == null || reachM <= distM) return null;
    const at = pointAtDistance(track, reachM);
    return at ? circlePath(here, haversineM(here, at)) : null;
  }

  function clearMarkers() {
    state.markers.forEach((m) => {
      m.points.forEach(({ marker }) => removeMarker(marker));
      // Vias came later than the other two. A kind renderMarkers creates and this
      // forgets does not error — it leaves the old handles on the map, so every
      // redraw stacks another set on the last.
      (m.vias || []).forEach(({ marker }) => removeMarker(marker));
    });
    state.markers = [];
  }

  // ONE MAKER FOR BOTH KINDS. `i` indexes route.points; the kind decides only the
  // marker's CSS class and whether a drag has legs to invalidate.
  function makePointMarker(r, point, i) {
    const el = markerElement(point, state.routes[r].color, point.kind);
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      // Clicking a marker on a dimmed route makes that route active, so the map's
      // emphasis follows the click. Every route's rows are on screen now, so this is
      // no longer what makes the row reachable.
      if (editIndex() !== r) goToRoute(r);
      focusRow(point.kind, i, r);
    });
    const marker = addMarker(state.map, [point.lng, point.lat], el, { draggable: true });
    onMarkerDragEnd(marker, ([lng, lat]) => {
      const route = state.routes[r];
      beginEdit(point.kind === "stop" ? "move stop" : "move POI");
      point.lng = +lng.toFixed(6);
      point.lat = +lat.toFixed(6);
      // BOTH KINDS BEND THE ROAD. Dragging a POI used to cost nothing because a POI
      // anchored no leg; it anchors the two either side now. Their shaping points go
      // with them — a via belongs to the pair of points its leg used to join.
      if (route.legs[i - 1]) route.legs[i - 1].viaPoints = [];
      if (route.legs[i]) route.legs[i].viaPoints = [];
      computeLegsAround(r, [i - 1, i]);
      markDirty();
    });
    return { marker, el };
  }

  // --- Drag to shape --------------------------------------------------------

  // A shaping point is a hint about which road to take, not a place anyone is
    // going: smaller handle, no row in the stop list, no place in the numbering.
    // ONE PATH FOR BOTH SURFACES, so the map handle and the pane row cannot
    // disagree about what removing one does.
  function removeVia(r, legIndex, viaIndex) {
    const leg = state.routes[r] && state.routes[r].legs[legIndex];
    if (!leg || !leg.viaPoints || !leg.viaPoints[viaIndex]) return;
    beginEdit("remove shaping point");
    leg.viaPoints.splice(viaIndex, 1);
    computeLeg(r, legIndex);
    renderMarkers();
    renderRouteList(r);
    markDirty();
  }

  function makeViaMarker(r, legIndex, viaIndex, v) {
    const el = markerElement({ name: "" }, state.routes[r].color, "via");
    el.title = "Shaping point—drag to move, click to remove";
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      removeVia(r, legIndex, viaIndex);
    });
    const marker = addMarker(state.map, [v[0], v[1]], el, { draggable: true });
    onMarkerDragEnd(marker, ([lng, lat]) => {
      beginEdit("move shaping point");
      state.routes[r].legs[legIndex].viaPoints[viaIndex] = [+lng.toFixed(6), +lat.toFixed(6)];
      computeLeg(r, legIndex);
      renderMarkers();
      markDirty();
      // No renderRouteList: the row says nothing about WHERE a shaping point is, and
      // rebuilding the list would cost the rider whatever field they had focused.
    });
    return { marker, el };
  }

  // Called once per drop, with a vertex index into the route's flat track.
  function shapeAt({ id: r, vertexIndex, edgeForward, lngLat }) {
    const route = state.routes[r];
    if (!route) return;
    const { track, spans } = trackAndSpans(r);
    const legIndex = legAtVertex(spans, vertexIndex, edgeForward);
    if (legIndex == null || !route.legs[legIndex]) return;

    const leg = route.legs[legIndex];
    const vias = leg.viaPoints || (leg.viaPoints = []);
    if (vias.length >= MAX_VIAS_PER_LEG) {
      return toast("Up to " + MAX_VIAS_PER_LEG + " shaping points per leg", true);
    }

    beginEdit("shape route");
    // Order is the route: appending one that belongs in the middle makes the leg
    // double back on itself.
    const at = viaInsertIndex(track, spans[legIndex], vias, vertexIndex);
    vias.splice(at, 0, [+lngLat[0].toFixed(6), +lngLat[1].toFixed(6)]);
    computeLeg(r, legIndex);
    renderMarkers();
    // The pane gains a row for it. Without this the drag reshaped the road and the
    // list said nothing, which is the report this row exists for.
    renderRouteList(r);
    markDirty();
  }

  // --- Stopping for the night ------------------------------------------------
    //
    // #220's other half, and the planner's own words: "I like to stop by four, so
    // where should I be looking?" Every piece already existed — this is the wiring,
    // not a new mechanism.

  /** A track's own length. corridorRun() needs it to space its samples, and the
   *  bedtime stretch is a slice rather than a whole route, so nothing has already
   *  measured it. */
  function trackLengthM(track) {
    let m = 0;
    for (let i = 1; i < track.length; i++) {
      m += haversineM(track[i - 1][1], track[i - 1][0], track[i][1], track[i][0]);
    }
    return m;
  }

  /** How wide "around four" is, in minutes of riding either side. A constant for
   *  the reason CORRIDOR_MI is one: it is a preference about how much slack a
   *  bedtime has, not a decision to be made afresh on every search. */
  const STOP_BY_WINDOW_MIN = 45;

  /** "16:00" → 960. Empty, half-typed or nonsense → null, which is what the
   *  column means by null: the rider has not said. */
  function minutesFromTimeValue(v) {
    const m = /^(\d{1,2}):(\d{2})/.exec(String(v || ""));
    if (!m) return null;
    const min = Number(m[1]) * 60 + Number(m[2]);
    return min >= 0 && min <= 1439 ? min : null;
  }

  /** 960 → "16:00", for the input. */
  function timeValueFromMinutes(min) {
    if (min == null) return "";
    return String(Math.floor(min / 60)).padStart(2, "0") + ":" + String(min % 60).padStart(2, "0");
  }

  function renderStopBy() {
    setFieldValue("ride-stop-by", timeValueFromMinutes(state.meta.stopByMin));
    const clear = $("ride-stop-by-clear");
    // Hidden rather than disabled when there is nothing to clear: a control that is
    // always present and never works reads as a bug.
    if (clear) clear.hidden = state.meta.stopByMin == null;
  }

  /**
   * Where each route will be when the clock reads the rider's bedtime. One entry
   * per route that HAS an answer: an undated route has no clock and a route that
   * finishes before the hour never reaches it. Both are ordinary.
   */
  // MEMOIZED, BECAUSE THE ROUTE LIST ASKS ONCE PER ROW: each uncached call walks
  // every route's whole track. Cleared from refreshDerived() and the setting's own
  // handler; a stale answer at worst puts the offer one row out.
  // The shortest text any place search sends to Google. Two, not three: "76" and
  // "BP" are whole brand names, and three made them unsearchable.
  const MIN_QUERY = 2;

  let stopByCache = null;

  function stopByPoints() {
    if (stopByCache) return stopByCache;
    const min = state.meta.stopByMin;
    if (min == null) return (stopByCache = []);
    const out = [];
    state.routes.forEach((route, r) => {
      if (ALT.isLosingAlt && ALT.isLosingAlt(route)) return;
      const moment = clockMoment(route, min);
      if (!moment || !moment.at) return;
      // The same two the fuel overlay uses: a marker placed by different arithmetic
      // from the moment dot would drift from it on the same route.
      const track = fullTrack(r);
      if (!track.length) return;
      const cum = DIST.cumulativeM(route);
      const distM = RANGE.distanceAtMoment(route, moment.at, cum);
      if (distM == null) return;
      const at = pointAtDistance(track, distM);
      if (!at) return;
      // The last point the rider passes BEFORE the moment. `activeAt` reports either
      // a point or a leg; on a leg, the point before it is the leg's own index.
      const atPoint = moment.at.pointIndex != null ? moment.at.pointIndex : moment.at.legIndex;
      out.push({ routeIndex: r, at, distM, offsetS: moment.offsetS, track, cum, atPoint });
    });
    return (stopByCache = out);
  }

  /** The stretch of road the rider could reasonably stop along, as a track. */
  function stopByStretch(entry) {
    const route = state.routes[entry.routeIndex];
    const windowS = STOP_BY_WINDOW_MIN * 60;
    const from = TIMEDIST(route, entry, -windowS);
    const to = TIMEDIST(route, entry, windowS);
    return sliceBetween(entry.track, from, to);
  }

  /** The distance along the route `deltaS` seconds either side of bedtime. Time
   *  in, distance out — not proportional on a route with a two-hour lunch in it,
   *  which is why this walks the schedule rather than scaling miles. */
  function TIMEDIST(route, entry, deltaS) {
    const offset = Math.max(0, Math.min(routeElapsedS(route), entry.offsetS + deltaS));
    const at = activeAt(route, offset);
    const d = RANGE.distanceAtMoment(route, at, entry.cum);
    return d == null ? entry.distM : d;
  }

  /** Draw the bedtime markers, or clear them. */
  function paintStopBy() {
    if (!state.map) return;
    const spots = stopByPoints().map((e) => ({
      lngLat: e.at,
      label: routeLabel(e.routeIndex) + " · " + fmtClockMin(state.meta.stopByMin) + " · start looking here",
    }));
    setBedtimeMarks(state.map, spots);
  }

  /** 960 → "4:00 PM", in the rider's own date format and clock rather than the
   *  24-hour string the input stores. It used to pass `undefined` and so used the
   *  browser's locale (#270); TBFmt reads both off <html>. */
  function fmtClockMin(min) {
    if (min == null) return "";
    // An arbitrary UTC date carrying that time of day, formatted in UTC — a wall
    // clock must not be re-read in the browser's zone.
    var pref = (window.TBFmt && window.TBFmt.timePrefs()) || {};
    return new Date(Date.UTC(2000, 0, 1, Math.floor(min / 60), min % 60)).toLocaleTimeString(pref.locale, {
      timeStyle: "short",
      hour12: pref.hour12,
      timeZone: "UTC",
    });
  }

  /** When the rider arrives at point `i`: "11:42 AM", or "" on an undated route.
   *  The departure is a wall clock carried as UTC, so this formats in UTC like
   *  fmtClockMin. A "+1d" marks an arrival past midnight. */
  function arrivalLabel(route, i) {
    const startS = route ? routeStartS(route) : null;
    if (startS == null) return "";
    const toS = elapsedToPointS(route, i);
    if (toS == null) return "";
    const atS = startS + toS;
    var pref = (window.TBFmt && window.TBFmt.timePrefs()) || {};
    const clock = new Date(atS * 1000).toLocaleTimeString(pref.locale, {
      timeStyle: "short",
      hour12: pref.hour12,
      timeZone: "UTC",
    });
    const days = Math.floor(atS / 86400) - Math.floor(startS / 86400);
    return days > 0 ? clock + " +" + days + "d" : clock;
  }

  /** Refill every row's arrival in place. Never a re-render, which would cost a
   *  rider the dwell field they are typing in (#188). */
  function patchArrivals() {
    document.querySelectorAll(".point-row[data-route]").forEach((row) => {
      const span = row.querySelector(".row-dist-eta");
      if (!span) return;
      span.textContent = arrivalLabel(state.routes[Number(row.dataset.route)], Number(row.dataset.i));
    });
  }

  function renderMarkers() {
    clearMarkers();
    state.markers = state.routes.map((route, r) => ({
      points: route.points.map((pt, i) => makePointMarker(r, pt, i)),
      // One handle per shaping point, so a via can be moved or taken back out.
      vias: route.legs.flatMap((leg, li) => (leg.viaPoints || []).map((v, vi) => makeViaMarker(r, li, vi, v))),
    }));
    applyFocus();
  }

  // --- Mutations ------------------------------------------------------------

  // `routeIndex` defaults to the active route, which is what a map click means.
    // `prebuilt` is how a saved place enters the ride.
    // THE ONE CREATION PATH, and everything that reaches it produces a POI.
    //
    // EXCEPT THE FIRST POINT OF A ROUTE, promoted on the spot and tagged `start`, so
    // a rider who drops one pin and saves gets a route rather than a validation
    // error. The only implicit promotion in the app.
    //
    // EVERY POINT IS ROUTED TO, whatever its kind, which is why adding a POI is a
    // Routes request. `at` defaults to the end.
  function addPoint(lng, lat, name, routeIndex, prebuilt, at) {
    const r = routeIndex == null ? editIndex() : routeIndex;
    if (r == null || !state.routes[r]) return noRouteYet();
    const route = state.routes[r];
    if (route.points.length >= MAX_POINTS) return toast("Point limit reached (" + MAX_POINTS + ")", true);
    const oldLen = route.points.length;
    const where = at == null ? oldLen : Math.max(0, Math.min(at, oldLen));
    beginEdit("add point");
    const pt = prebuilt || newPoint(lng, lat, name);
    const first = oldLen === 0;
    if (first) {
      pt.kind = "stop";
      // Only when the caller has not said otherwise — the home seed and a saved place
      // both bring their own.
      if (!(pt.roles || []).length) pt.roles = ["start"];
    } else {
      // TAGGED MEANS STOPPING, the same rule the category picker follows: a point
      // arriving with roles was found by searching for a KIND of place. Untagged
      // still lands as a POI, which is every map click and plain name search.
      pt.kind = (pt.roles || []).length ? "stop" : "poi";
    }
    // A STOP LANDING MID-LEG SPLITS ITS SHAPING POINTS BY POSITION (#444), each to
    // the half of the leg it lies on, read off the old leg before it is replaced.
    const split =
      !first && where > 0 && where < oldLen && route.legs[where - 1]
        ? window.TBShape.splitViasAt(route.legs[where - 1].geometry, route.legs[where - 1].viaPoints, [pt.lng, pt.lat])
        : null;
    if (split) route.legs[where - 1].viaPoints = split[0];
    route.points.splice(where, 0, pt);

    // ONE NEW LEG, wherever the point landed. A route with N points has N−1 legs, so
        // splicing a placeholder in at `where` puts the two legs needing recomputation
        // at `where - 1` and `where`; appending is the same operation at `oldLen`.
        // ROUTED, and the promise is handed back for takeMeet, which syncs departures
        // against an ARRIVAL time and cannot use the straight placeholder.
    let routed = Promise.resolve();
    if (!first) {
      route.legs.splice(
        Math.min(where, route.legs.length),
        0,
        straightLeg([pt.lng, pt.lat], [pt.lng, pt.lat], split ? split[1] : []),
      );
      state.legSeq[r] = [];
      routed = computeLegsAround(r, [where - 1, where]);
    }
    // The slot has been used, so it closes — left open, the next render would put a
    // second field mid-route.
    state.insertAt = null;
    renderTrack(r);
    renderMarkers();
    // renderRouteList(r), not renderList(): renderList redraws the ACTIVE route, and
    // a search row can add to a route that is not it.
    renderRouteList(r);
    refreshDerived();
    markDirty();
    return routed;
  }

  /**
         * Swaps the PLACE under an existing point and keeps everything written on it.
         * Every row's name field is a search box, because the only way to put a
         * different place at stop 3 used to be deleting it.
         *
         * WHAT SURVIVES: the uid (so comments, votes and private details stay
         * attached), the kind, the dwell, both notes boxes and the roles. Roles and
         * details are FILLED FROM the pick only when the point has none; a roleless
         * POI that takes a category IS promoted.
         *
         * WHAT MOVES: name, address and coordinates. Both neighboring legs lose their
         * shaping points, one end of each pair having moved, and are routed again.
         *
         * `key` is the typing step's coalesce key, so the typed text and the pick fold
         * into ONE undo step.
         */
  function replacePoint(r, i, lng, lat, name, pt, key) {
    const route = state.routes[r];
    const point = route && route.points[i];
    if (!point) return;
    beginEdit("replace point", key);
    point.name = name || "";
    point.lng = +lng.toFixed(6);
    point.lat = +lat.toFixed(6);
    point.address = (pt && pt.address) || "";
    if (!(point.roles || []).length && pt && (pt.roles || []).length) {
      point.roles = pt.roles.slice();
      point.kind = "stop";
    }
    if (!point.details && pt && pt.details) point.details = pt.details;
    if (route.legs[i - 1]) route.legs[i - 1].viaPoints = [];
    if (route.legs[i]) route.legs[i].viaPoints = [];
    computeLegsAround(r, [i - 1, i]);
    renderTrack(r);
    renderMarkers();
    renderRouteList(r);
    refreshDerived();
    markDirty();
  }

  /**
        * Promotes a POI to a stop, or demotes a stop back to a POI.
        *
        * A FLAG FLIP AND NOTHING ELSE: every point anchors a leg whatever its kind, so
        * no leg is rebuilt, no shaping point dropped and no Routes request made. It
        * used to rebuild the legs either side and throw away the rider's shaping work
        * on both, because the STOP SEQUENCE changed.
        */
  function setPointKind(i, kind) {
    const r = editIndex();
    if (r == null) return;
    const route = state.routes[r];
    const pt = route.points[i];
    if (!pt || pt.kind === kind) return;
    if (kind === "stop" && stopsOf(route).length >= MAX_STOPS) {
      return toast("Stop limit reached (" + MAX_STOPS + ")", true);
    }
    // The last stop of a route cannot be demoted: the save would 400 and payload()
    // would drop the route whole.
    if (kind === "poi" && stopsOf(route).length <= 1) {
      return toast("A route needs at least one stop", true);
    }
    beginEdit(kind === "stop" ? "make a stop" : "make a POI");
    pt.kind = kind;
    // DEMOTING CLEARS THE CATEGORIES, because a category is what says the rider means
    // to stop — left in place they would contradict the kind, and anything
    // re-deriving one from the other would promote the point straight back.
    // Promoting adds none: "make this a stop" is the path for a stop with no reason.
    if (kind === "poi") pt.roles = [];
    // No leg work and no renderTrack: the road is identical either side of this.
    renderMarkers();
    renderRouteList(r);
    refreshDerived();
    markDirty();
  }

  // --- Arming a map click ---------------------------------------------------
    //
    // "+ Stop" cannot place anything on its own: a button in a list has no
    // coordinates, so it arms the NEXT map click for that route. The removed
    // panel-wide pair had the same mechanism and read as "add something" while being
    // a mode switch, nowhere near the route it affected.
    // True when THIS row is the armed one; an insert row and the route's bottom row
    // are different affordances on the same route.
  function isArmed(r, at) {
    const slot = at == null ? null : at;
    return state.arm === r && state.armAt === slot;
  }

  function armPlace(r, at) {
    const slot = at == null ? null : at;
    // A second press disarms. The button is the only affordance that can be armed,
    // so it has to be the one that disarms too — an escape key is not discoverable.
    if (isArmed(r, slot)) return disarmPlace();
    if (!state.routes[r]) return;
    if (state.routes[r].points.length >= MAX_POINTS) return toast("Point limit reached (" + MAX_POINTS + ")", true);
    state.arm = r;
    state.armAt = slot;
    // The armed route becomes the working route, so everything keying off "where the
    // rider is" agrees with what is about to happen.
    setActive(r);
    paintArm();
    toast(
      slot == null
        ? "Click the map to add a stop to " + routeLabel(r)
        : "Click the map to insert a point into " + routeLabel(r),
    );
  }

  // Returns whether it did anything, so the Escape chain can tell "I handled it"
  // from "nothing was armed" without reading state twice.
  function disarmPlace() {
    if (state.arm == null) return false;
    state.arm = null;
    state.armAt = null;
    paintArm();
    return true;
  }

  // Painted rather than re-rendered: renderRouteList() would take the focus ring
  // with it, and arming is not an edit — it must not touch the undo history or
  // mark the ride dirty. addRowHtml() reads state.arm itself.
  function paintArm() {
    document.querySelectorAll(".add-place-btn").forEach((b) => {
      const on = Number(b.dataset.route) === state.arm;
      b.classList.toggle("is-armed", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
    document.body.classList.toggle("is-arming", state.arm != null);
  }

  // `i` indexes route.points, and EVERY kind leaves a hole — a POI is ridden
  // through, so removing one joins its neighbors the same way a stop does.
  function deletePoint(i) {
    const r = editIndex();
    if (r == null) return;
    const route = state.routes[r];
    const pt = route.points[i];
    if (!pt) return;
    beginEdit(pt.kind === "stop" ? "delete stop" : "delete POI");
    route.points.splice(i, 1);
    // A ROUTE MUST KEEP A STOP, AND THIS WAS THE ONE DELETE PATH WITHOUT THE GUARD:
        // removing a route's last stop from the row menu left a route of nothing but
        // POIs, refused by the API and unrepairable by further editing, because
        // addPoint only promotes on an EMPTY route. #233 through the last door.
        //
        // The rule stays; what changed is that the rider can never be made to satisfy
        // it by hand. The first surviving point becomes the anchor.
    ensureRouteHasStop(route);

    if (route.legs.length) {
      const pts = route.points;
      // Remove the legs that touched point i, then bridge the gap: one leg at either
      // end of the route, two in the middle.
      const from = Math.max(0, i - 1);
      const bridging = i > 0 && i < pts.length;
      // THE SHAPING POINTS SURVIVE THE POINT. A via belongs to the pair its leg joins,
            // and deleting one in the MIDDLE merges two pairs into one whose ends both
            // survive, so the vias are carried across in order. The opposite of a MOVE,
            // where one end has physically moved. At either end of the route there is no
            // merge, so those vias go with the point.
      const carried = bridging
        ? [
            ...((route.legs[from] && route.legs[from].viaPoints) || []),
            ...((route.legs[from + 1] && route.legs[from + 1].viaPoints) || []),
          ]
        : [];
      route.legs.splice(from, bridging ? 2 : 1);
      state.legSeq[r] = [];
      if (bridging) {
        // Two full legs can carry more vias than one leg may hold. Truncating is the
        // only option that still deletes the point, and it is said out loud.
        if (carried.length > MAX_VIAS_PER_LEG) {
          carried.length = MAX_VIAS_PER_LEG;
          toast("Kept the first " + MAX_VIAS_PER_LEG + " shaping points on the joined leg", true);
        }
        route.legs.splice(from, 0, straightLeg([pts[i - 1].lng, pts[i - 1].lat], [pts[i].lng, pts[i].lat], carried));
        computeLeg(r, from);
      }
    }
    renderTrack(r);
    renderMarkers();
    renderList();
    refreshDerived();
    markDirty();
  }

  // Copy a point, placed straight after the one it came from. The roles array is
  // COPIED, not shared: the aliasing would reach back through the undo stack.
  function duplicatePoint(kind, i) {
    const r = editIndex();
    if (r == null) return noRouteYet();
    const route = state.routes[r];
    const list = route.points;
    const src = list[i];
    if (!src) return;
    const cap = MAX_POINTS;
    if (list.length >= cap) return toast((kind === "stop" ? "Stop" : "POI") + " limit reached (" + cap + ")", true);

    beginEdit("duplicate " + kind);
    // A FRESH uid and a deep copy of details. The uid because two points sharing one
    // violates the per-route unique index, and the client and database would then
    // disagree about which copy owns the details. The deep copy because a shared
    // details object means typing into one copy edits both.
    const copy = {
      ...src,
      roles: (src.roles || []).slice(),
      uid: uid(),
      details: src.details ? { ...src.details, links: (src.details.links || []).map((l) => ({ ...l })) } : null,
    };
    list.splice(i + 1, 0, copy);

    // A point inserted at i+1 sits on top of its original, so the leg into it is
    // zero length and the one out is the original's old leg; both ends are
    // recomputed rather than guessed. This used to index the LEG array with a
    // points index, already wrong for any route with a POI ahead of the copy.
    route.legs.splice(i, 0, straightLeg([src.lng, src.lat], [src.lng, src.lat]));
    state.legSeq[r] = [];
    computeLegsAround(r, [i - 1, i, i + 1]);
    renderTrack(r);
    renderMarkers();
    renderList();
    refreshDerived();
    markDirty();
  }

  // MOVE a point to an arbitrary index, which is what a drag produces; movePoint
    // below steps one place at a time. A leg joins consecutive POINTS, so ANY move
    // changes the road: every leg from the one before the earlier index through the
    // one after the later is refilled, rather than recomputing the whole route.
  function reorderPoint(from, to) {
    if (from === to) return;
    const r = editIndex();
    if (r == null) return;
    const route = state.routes[r];
    if (from < 0 || from >= route.points.length || to < 0 || to >= route.points.length) return;

    beginEdit("move point");
    const [moved] = route.points.splice(from, 1);
    route.points.splice(to, 0, moved);

    // Legs lo..hi are the ones whose ends moved: the leg arriving at the earlier
    // index through the one leaving the later. `+ 1` here cleared the shaping points
    // on the leg after that too, whose two ends had not moved at all.
    const lo = Math.min(from, to) - 1;
    const hi = Math.max(from, to);
    const idx = [];
    for (let k = lo; k <= hi; k++) {
      // Shaping points belong to the pair the leg used to join, so they are
      // meaningless once either end changes.
      if (route.legs[k]) route.legs[k].viaPoints = [];
      idx.push(k);
    }
    computeLegsAround(r, idx);
    renderTrack(r);
    renderMarkers();
    renderList();
    refreshDerived();
    markDirty();
  }

  // The grip's arrow keys, which replaced the row menu's Move up / Move down. `i`
  // indexes route.points and both kinds get it — a POI has an order to change.
  function movePoint(i, dir) {
    const r = editIndex();
    if (r == null) return;
    const route = state.routes[r];
    const j = i + dir;
    if (j < 0 || j >= route.points.length) return;
    reorderPoint(i, j);
  }

  // --- Routes -----------------------------------------------------------------

  // Makes a route active AND puts the timeline on its opening moment. setActive()
    // is the cheap version every row handler calls; this is for a deliberate "work
    // on this route now". The split matters: moving the timeline is a visible jump,
    // and doing it whenever a rider clicked into a name field would yank the view.
  function goToRoute(r) {
    setActive(r);
    const route = state.routes[activeIndex()];
    state.moment = route ? routeStartS(route) : null;
    applyFocus();
    refreshDerived();
  }

  function addRoute() {
    if (state.routes.length >= MAX_ROUTES) return toast("Route limit reached (" + MAX_ROUTES + ")", true);
    beginEdit("add route");
    // THE LAST ROUTE THAT COUNTS, not the last section on screen: if the ride ends
    // with a pair of alternates, the last row might be the one the rider decided
    // against, which would start the new route in the wrong place and evening.
    const counted = ALT.activeRoutes(state.routes);
    const prev = counted[counted.length - 1];
    const route = newRoute(ROUTE_COLORS[state.routes.length % ROUTE_COLORS.length]);

    // A route begins where the last one ended, or every new route starts with a
    // search for a place already on the map. The last POINT, not the last stop: a
    // route finishing at a viewpoint ends at the viewpoint.
    const lastPts = prev ? prev.points : [];
    const last = lastPts[lastPts.length - 1];
    if (last) {
      // THROUGH newPoint(), NOT A BARE OBJECT LITERAL. The hand-built version predated
      // `kind` and so became wrong silently when the stop/POI split made it default
      // to `poi`; it also carried no `uid`, which ensureUids() minted fresh on every
      // save, so nothing could reference this point across one.
      route.points.push(newPoint(last.lng, last.lat, last.name));
      // The route's first point is a stop, as it is when a rider drops one on an empty
      // route. Without this the seeded route has no stop, adding more never promotes
      // anything, and the ride cannot be saved at all.
      ensureRouteHasStop(route);
    }

    // And it begins the morning after the last one finished. The previous route is
    // synced first because its end may be derived. A route with no times seeds
    // nothing — nothing invents a date for a ride the rider never dated.
    if (prev) {
      syncEnd(prev);
      route.startAt = nextMorningAfter(prev.endAt);
    }

    state.routes.push(route);
    renderRoutes();
    goToRoute(state.routes.length - 1); // work on the new route
    rebuildLayers();
    renderMarkers();
    markDirty();
  }

  /**
        * Cut the route in two at point i, dropping the new route in right after it.
        *
        * The arithmetic is route-split.js; here is the part that needs the rest of the
        * ride — a color that is not the one above it, a clock seeded off the route it
        * now follows, and the layer rebuild a changed route count forces.
        *
        * MAX_ROUTES IS CHECKED BEFORE beginEdit, so a refused split pushes no undo
        * step.
        */
  function splitRouteHere(r, i) {
    const route = state.routes[r];
    if (!route) return;
    if (state.routes.length >= MAX_ROUTES) return toast("Route limit reached (" + MAX_ROUTES + ")", true);
    if (!SPLIT.canSplitAt(route, i)) {
      return toast("A route has to keep at least one leg on each side of a split", true);
    }

    beginEdit("split route");
    const cut = SPLIT.splitRouteAt(route, i, uid);

    // A COLOR THAT IS NOT ITS NEIGHBOR'S. Seeding off state.routes.length the way
    // addRoute does would repeat a hue once routes have been deleted, and two
    // adjacent routes in one color is the case the palette exists to prevent.
    const used = new Set(state.routes.map((d) => d.color));
    cut.second.color =
      ROUTE_COLORS.find((c) => !used.has(c)) || ROUTE_COLORS[state.routes.length % ROUTE_COLORS.length];

    // The second route begins the morning after the first ends, and the first one's
    // end has just changed, so it is resynced before being read.
    state.routes.splice(r, 1, cut.first, cut.second);
    syncEnd(cut.first);
    if (cut.first.startAt) cut.second.startAt = nextMorningAfter(cut.first.endAt);

    renderRoutes();
    rebuildLayers();
    renderMarkers();
    refreshDerived();
    markDirty();
    // The rider's attention is on the new route: they asked where one ended.
    goToRoute(r + 1);
  }

  function deleteRoute() {
    // GUARDS BEFORE beginEdit, not after. All four of these had it the other way
    // round, so refusing to delete a ride's last route still pushed an undo step —
    // the rider then pressed undo and nothing visible happened.
    if (state.routes.length <= 1) return toast(cap(an(W("journey"))) + " needs at least one " + W("route"), true);
    const r = editIndex();
    if (r == null) return noRouteYet();
    beginEdit("delete route");
    state.routes.splice(r, 1);
    state.legSeq.splice(r, 1);
    // Deleting one of a pair leaves a group of one, which is not a group. The server
    // would repair it on the next save; doing it here means the panel, the map and
    // the totals agree immediately.
    ALT.resolveAltGroups(state.routes);
    // Clamped, not preserved: deleting the last route would leave the active index
    // one past the end, clamped on every read while the highlight sat on nothing.
    state.active = Math.min(r, state.routes.length - 1);
    renderRoutes();
    rebuildLayers();
    renderMarkers();
    refreshDerived();
    markDirty();
  }

  // Ride the route backwards. Every leg has to be RE-REQUESTED, not reversed in
  // place: geometry is directional, and one-way streets, divided carriageways and
  // turn restrictions mean the way back is not the way out drawn backwards. That
  // is one Routes call per leg, which is why a long route asks first.
  /**
        * Toggle one routing preference on a route, and re-route it (#29).
        *
        * PATCHED IN PLACE, NEVER RE-RENDERED: renderRouteList() would destroy whatever
        * the rider is typing — #188 from a control with nothing to do with contents.
        *
        * RE-ROUTES EVERY LEG, because that is what the toggle MEANS: the preference
        * with the old roads drawn is a lie on the map and a wrong number in every
        * total. It bills a Routes call per leg, so it asks first.
        */
  function togglePref(r, btn) {
    const route = state.routes[r];
    if (!route) return;
    const key = btn.dataset.pref;
    if (!key) return;

    const legCount = Math.max(0, route.points.length - 1);
    const turningOn = !(route.routePrefs && route.routePrefs[key]);
    if (
      legCount > 12 &&
      !window.confirm("Changing this re-routes all " + legCount + " legs of this route. Continue?")
    ) {
      return;
    }

    beginEdit("routing preference");
    const next = Object.assign({}, route.routePrefs);
    if (turningOn) next[key] = true;
    else delete next[key];
    // Null rather than {} for an empty set, so the route matches what the server will
    // store and the two cannot disagree about whether it changed.
    route.routePrefs = prefsBody(next);

    btn.classList.toggle("is-on", turningOn);
    btn.setAttribute("aria-pressed", turningOn ? "true" : "false");

    if (legCount) {
      state.legSeq[r] = [];
      computeLegsAround(
        r,
        Array.from({ length: legCount }, (_, i) => i),
      );
    }
    markDirty();
    const label = ROUTE_PREFS.find((p) => p.key === key);
    toast(
      (turningOn ? "Avoiding " : "No longer avoiding ") +
        (label ? label.label.toLowerCase() : "that") +
        " on " +
        routeLabel(r) +
        (legCount ? "—re-routing" : ""),
    );
  }

  function reverseRoute() {
    const r = editIndex();
    if (r == null) return noRouteYet();
    const route = state.routes[r];
    // POINTS, not stops. A route of three POIs draws a road and has something to
    // reverse; counting stops would say there was nothing there.
    if (route.points.length < 2) return toast("Nothing to reverse yet", true);

    const legCount = Math.max(0, route.points.length - 1);
    // A rider reads this string in a dialog, so it is one a find-and-replace must
    // not quietly rewrite.
    if (legCount > 12 && !window.confirm("Reversing re-routes all " + legCount + " legs of this route. Continue?"))
      return;

    // Every guard and the confirm are behind us, so the route is certainly changing.
    beginEdit("reverse route");
    // REVERSE THE WHOLE LIST, both kinds. A POI has a place in the order now, and
    // a route ridden backwards passes its viewpoints in the opposite order too —
    // leaving them where they were would strand each one beside the wrong leg.
    route.points.reverse();

    // A stop tagged as the start is the finish now. Nothing else about a role
    // has a direction — a gas stop is a gas stop either way round.
    route.points.forEach((s) => {
      s.roles = (s.roles || []).map((role) => (role === "start" ? "finish" : role === "finish" ? "start" : role));
    });

    // Not reversed: legs and their shaping points are both directional and both
    // stale. Dropping them wholesale is cheaper than reasoning about which
    // survive, and computeLeg refills them from the new stop order.
    route.legs = [];
    state.legSeq[r] = [];

    renderTrack(r);
    renderMarkers();
    renderList();
    computeLegsAround(
      r,
      Array.from({ length: legCount }, (_, i) => i),
    );
    refreshDerived();
    markDirty();
    toast(routeLabel(r) + " reversed");
  }

  // --- Select mode ----------------------------------------------------------
    //
    // Checkboxes on every peer and a bar offering what can be done to the set. TWO
    // SCOPES, NEVER BOTH: "delete the selected" has to mean routes or points, so
    // opening one closes the other.
  const pointKey = (r, kind, i) => r + ":" + kind + ":" + i;

  function startSelect(scope) {
    closeMenu();
    state.select = { scope, routes: new Set(), points: new Set() };
    renderRoutes();
    renderSelectBar();
  }

  function endSelect() {
    if (!state.select) return;
    state.select = null;
    renderRoutes();
    renderSelectBar();
  }

  const selectedRoutes = () => [...(state.select?.routes ?? [])].sort((a, b) => a - b);

  // Grouped by route and sorted DESCENDING within each, the order a caller must
  // splice in — ascending is off by one more with every removal, silently.
  function selectedPointsByRoute() {
    const byRoute = new Map();
    for (const key of state.select?.points ?? []) {
      const [r, kind, i] = key.split(":");
      const route = Number(r);
      if (!byRoute.has(route)) byRoute.set(route, []);
      byRoute.get(route).push({ kind, i: Number(i) });
    }
    for (const list of byRoute.values()) list.sort((a, b) => b.i - a.i);
    return byRoute;
  }

  const selectedPointCount = () => state.select?.points.size ?? 0;

  function renderSelectBar() {
    const bar = $("select-bar");
    if (!bar) return;
    const sel = state.select;
    if (!sel) {
      bar.hidden = true;
      bar.innerHTML = "";
      return;
    }
    const isRoute = sel.scope === "route";
    const n = isRoute ? sel.routes.size : sel.points.size;
    const noun = isRoute ? (n === 1 ? "route" : "routes") : n === 1 ? "point" : "points";
    // Disabled rather than hidden at n === 0, so the bar is the same shape the
    // moment it opens as once something is ticked.
    const off = n === 0 ? " disabled" : "";
    const routeBtns =
      '<button type="button" data-sel="group"' +
      (sel.routes.size < 2 ? " disabled" : "") +
      ">Group as alternatives</button>" +
      '<button type="button" data-sel="duplicate"' +
      off +
      ">Duplicate</button>";
    const pointBtns =
      '<label class="sel-move">Move to <select data-sel="move-to">' +
      '<option value="">route…</option>' +
      state.routes.map((_, r) => '<option value="' + r + '">' + esc(routeNumber(r)) + "</option>").join("") +
      "</select></label>";
    bar.hidden = false;
    bar.innerHTML =
      '<span class="sel-count">' +
      n +
      " " +
      noun +
      " selected</span>" +
      '<button type="button" data-sel="all">All</button>' +
      '<button type="button" data-sel="none"' +
      off +
      ">None</button>" +
      (isRoute ? routeBtns : pointBtns) +
      '<button type="button" class="is-danger" data-sel="delete"' +
      off +
      ">Delete</button>" +
      '<button type="button" data-sel="done">Done</button>';
  }

  // Group the selected routes as alternatives of one another — the entry point for
  // the whole alternates feature.
  function groupSelectedAsAlts() {
    const rows = selectedRoutes();
    if (rows.length < 2) return toast("Pick at least two routes", true);
    if (rows.some((r) => state.routes[r].altGroup != null)) {
      return toast("One of those is already an alternative—ungroup it first", true);
    }
    // A WARNING, NOT A REFUSAL. An alternate is two paths sharing a start and an
    // end, which route-level grouping cannot enforce: alternates finishing in
    // different towns leave the following route starting with a hole. The rider may
    // know what they mean.
    const gap = endpointGap(rows);
    beginEdit("group as alternatives");
    const id = Math.max(-1, ...state.routes.map((d) => (d.altGroup == null ? -1 : d.altGroup))) + 1;
    rows.forEach((r, k) => {
      state.routes[r].altGroup = id;
      state.routes[r].altActive = k === 0;
    });
    ALT.resolveAltGroups(state.routes);
    endSelect();
    rebuildLayers();
    renderMarkers();
    refreshDerived();
    markDirty();
    if (gap) toast(gap, true);
    else toast(rows.length + " routes are now alternatives—only the first counts");
  }

  // The message for a group whose members do not start and end together, or null.
  // Compared against the first selected route, the one that becomes active.
  function endpointGap(rows) {
    // The first and last POINTS of each candidate: where a route starts and ends is
    // where its road does, and both ends anchor a leg whatever kind they are.
    const ends = rows.map((r) => {
      const pts = state.routes[r].points;
      return pts.length ? { first: pts[0], last: pts[pts.length - 1] } : null;
    });
    const base = ends[0];
    if (!base) return null;
    const far = (a, b) => a && b && haversineMi(a, b) > 0.06; // ~100 m, as the importer uses
    for (let k = 1; k < ends.length; k++) {
      const e = ends[k];
      if (!e) continue;
      if (far(base.first, e.first) || far(base.last, e.last)) {
        return "Those alternatives do not start and end in the same place—whichever you ride, the next route may not join up.";
      }
    }
    return null;
  }

  function haversineMi(a, b) {
    const R = 3958.7613;
    const rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad;
    const dLng = (b.lng - a.lng) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  // ONE beginEdit FOR THE WHOLE BATCH, in every one of these. Looping over
  // deleteRoute() would push an undo step per route, leaving the rider pressing
  // undo four times to put back one action.
  function deleteSelectedRoutes() {
    const rows = selectedRoutes();
    if (!rows.length) return;
    if (rows.length >= state.routes.length)
      return toast(cap(an(W("journey"))) + " needs at least one " + W("route"), true);
    beginEdit("delete routes");
    // Descending, so each splice cannot shift the index of one still to come.
    [...rows].reverse().forEach((r) => {
      state.routes.splice(r, 1);
      state.legSeq.splice(r, 1);
    });
    state.active = Math.min(state.active, state.routes.length - 1);
    ALT.resolveAltGroups(state.routes);
    endSelect();
    rebuildLayers();
    renderMarkers();
    refreshDerived();
    markDirty();
    toast(rows.length + " routes deleted");
  }

  function duplicateSelectedRoutes() {
    const rows = selectedRoutes();
    if (!rows.length) return;
    if (state.routes.length + rows.length > MAX_ROUTES) return toast("Route limit reached (" + MAX_ROUTES + ")", true);
    beginEdit("duplicate routes");
    // Descending again: each insertion shifts everything after it, so going
    // backwards leaves the indices still to come untouched.
    [...rows].reverse().forEach((r) => {
      const src = state.routes[r];
      state.routes.splice(r + 1, 0, {
        ...src,
        title: src.title ? src.title + " (copy)" : "",
        // A FRESH uid, or the spread copies the original's and the save fails
        // uq_route_ride_uid.
        uid: uid(),
        altGroup: null,
        altActive: true,
        points: src.points.map((pt) => ({ ...pt, roles: (pt.roles || []).slice() })),
        legs: src.legs.map((l) => ({ ...l, viaPoints: (l.viaPoints || []).slice() })),
      });
      state.legSeq.splice(r + 1, 0, []);
    });
    ALT.resolveAltGroups(state.routes);
    endSelect();
    rebuildLayers();
    renderMarkers();
    refreshDerived();
    markDirty();
    toast(rows.length + " routes duplicated");
  }

  // Rebuild a route's legs after some points have gone, keeping every leg the
    // removal did not touch and carrying the shaping points of the ones it did onto
    // the leg that replaces them. Call with the point count and leg array as they
    // were BEFORE the splices; returns the leg indices now holding a placeholder.
    //
    // It replaced `route.legs = []` and a re-route of everything, which lost a
    // rider's shaping work and paid for twenty-nine requests to be told the other
    // roads had not changed.
  function rejoinRouteLegs(route, beforeLegs, beforePoints, removed) {
    const stale = [];
    let trimmed = false;
    route.legs = rejoinSpans(beforePoints, removed).map((span, j) => {
      const whole = span.from === span.to && beforeLegs[span.from];
      if (whole) return whole;
      const vias = [];
      for (let k = span.from; k <= span.to; k++) {
        if (beforeLegs[k]) vias.push(...(beforeLegs[k].viaPoints || []));
      }
      if (vias.length > MAX_VIAS_PER_LEG) {
        vias.length = MAX_VIAS_PER_LEG;
        trimmed = true;
      }
      const a = route.points[j];
      const b = route.points[j + 1];
      stale.push(j);
      return straightLeg([a.lng, a.lat], [b.lng, b.lat], vias);
    });
    return { stale, trimmed };
  }

  function deleteSelectedPoints() {
    const byRoute = selectedPointsByRoute();
    const n = selectedPointCount();
    if (!n) return;
    // Every point removed drops the legs either side and re-requests one, so a big
    // selection is real money and a visibly empty map while it runs. Same threshold
    // as reverseRoute's confirm; a POI costs exactly what a stop costs.
    if (n > 12 && !window.confirm("Deleting " + n + " points re-routes the legs around each. Continue?")) return;
    beginEdit("delete points");
    const stale = new Map();
    let trimmed = false;
    for (const [r, list] of byRoute) {
      const route = state.routes[r];
      if (!route) continue;
      const beforeLegs = route.legs;
      const beforePoints = route.points.length;
      // Already sorted descending by selectedPointsByRoute().
      list.forEach((p) => route.points.splice(p.i, 1));
      // A ROUTE MUST KEEP A STOP. A selection can take every stop and leave the POIs,
      // which the API refuses and payload() drops the route for, so the first
      // survivor is promoted.
      ensureRouteHasStop(route);
      const out = rejoinRouteLegs(
        route,
        beforeLegs,
        beforePoints,
        list.map((p) => p.i),
      );
      stale.set(r, out.stale);
      trimmed = trimmed || out.trimmed;
      state.legSeq[r] = [];
    }
    const touched = [...byRoute.keys()];
    endSelect();
    rebuildLayers();
    renderMarkers();
    touched.forEach((r) => {
      const idx = stale.get(r);
      if (idx && idx.length) computeLegsAround(r, idx);
    });
    if (trimmed) toast("Some legs kept only the first " + MAX_VIAS_PER_LEG + " shaping points", true);
    refreshDerived();
    markDirty();
    toast(n + " points deleted");
  }

  function moveSelectedPoints(toRoute) {
    const byRoute = selectedPointsByRoute();
    const n = selectedPointCount();
    const dst = state.routes[toRoute];
    if (!n || !dst) return;
    beginEdit("move points");
    const moved = [];
    const stale = new Map();
    let trimmed = false;
    for (const [r, list] of byRoute) {
      const route = state.routes[r];
      if (!route || r === toRoute) continue;
      const beforeLegs = route.legs;
      const beforePoints = route.points.length;
      list.forEach((p) => {
        const [pt] = route.points.splice(p.i, 1);
        if (pt) moved.push({ kind: p.kind, pt });
      });
      // Same rule as the bulk delete: moving every stop out of a route leaves one the
      // save refuses, so the first point left behind becomes the anchor.
      ensureRouteHasStop(route);
      // And the same re-join: a leg between two points that both stayed behind is the
      // same road, shaping points and all.
      const out = rejoinRouteLegs(
        route,
        beforeLegs,
        beforePoints,
        list.map((p) => p.i),
      );
      stale.set(r, out.stale);
      trimmed = trimmed || out.trimmed;
      state.legSeq[r] = [];
    }
    // Reversed, because each route's list was spliced descending.
    const dstBase = dst.points.length;
    moved.reverse().forEach(({ pt }) => dst.points.push(pt));
    // And the destination, which can be a route whose points all arrived as POIs.
    ensureRouteHasStop(dst);
    // The arrivals land on the END of the destination, so every leg it already had
    // still joins the two points it always joined — only the leg reaching the first
    // arrival and the legs among them are new. That keeps the destination's own
    // shaping points and spends no request on a road that has not changed.
    dst.legs.length = Math.min(dst.legs.length, Math.max(0, dstBase - 1));
    fillMissingLegs(dst);
    state.legSeq[toRoute] = [];
    const dstStale = [];
    for (let k = Math.max(0, dstBase - 1); k < dst.points.length - 1; k++) dstStale.push(k);
    stale.set(toRoute, dstStale);
    const touched = new Set([...byRoute.keys(), toRoute]);
    endSelect();
    setActive(toRoute);
    rebuildLayers();
    renderMarkers();
    touched.forEach((r) => {
      const idx = stale.get(r);
      if (idx && idx.length) computeLegsAround(r, idx);
    });
    if (trimmed) toast("Some legs kept only the first " + MAX_VIAS_PER_LEG + " shaping points", true);
    refreshDerived();
    markDirty();
    toast(moved.length + " points moved to " + routeLabel(toRoute));
  }

  // Copy a whole route, inserted straight after the original. The legs come across
    // as they are: same stops in the same order, so asking the router again costs a
    // call per leg to be told so. Every array is COPIED — a shared `roles` would
    // have a role added to the copy appear on the original. This is what "make an
    // alternate" is built on.
  function duplicateRoute(r) {
    if (state.routes.length >= MAX_ROUTES) return toast("Route limit reached (" + MAX_ROUTES + ")", true);
    const src = state.routes[r];
    if (!src) return;
    beginEdit("duplicate route");
    const copy = {
      ...src,
      title: src.title ? src.title + " (copy)" : "",
      // A FRESH uid, or the spread carries the original's and the save fails
      // uq_route_ride_uid.
      uid: uid(),
      // The copy is NOT part of its original's group, or duplicating one alternate
      // would silently make a third member of a group nobody was asked about.
      altGroup: null,
      altActive: true,
      points: src.points.map((pt) => ({ ...pt, roles: (pt.roles || []).slice() })),
      legs: src.legs.map((l) => ({ ...l, viaPoints: (l.viaPoints || []).slice() })),
    };
    state.routes.splice(r + 1, 0, copy);
    state.legSeq.splice(r + 1, 0, []);
    ALT.resolveAltGroups(state.routes);
    setActive(r + 1);
    renderRoutes();
    rebuildLayers();
    renderMarkers();
    refreshDerived();
    markDirty();
    toast("Duplicated to " + routeLabel(r + 1));
  }

  // Choose a different member of a group as the one being ridden. `altActive` is a
  // flag rather than the group's first route simply winning, because promoting
  // must not reorder the ride and renumber every route after it.
  function promoteAlt(r) {
    const route = state.routes[r];
    if (!route || route.altGroup == null || route.altActive) return;
    beginEdit("choose alternative");
    state.routes.forEach((d) => {
      if (d.altGroup === route.altGroup) d.altActive = false;
    });
    route.altActive = true;
    ALT.resolveAltGroups(state.routes);
    renderRoutes();
    renderMarkers();
    refreshDerived();
    markDirty();
    toast("Now " + W("travel") + " " + routeLabel(r));
  }

  // Break a group apart: every member becomes an ordinary route again and starts
  // counting toward the ride. Without it the feature is a trap.
  function ungroupAlts(r) {
    const route = state.routes[r];
    if (!route || route.altGroup == null) return;
    beginEdit("ungroup alternatives");
    const group = route.altGroup;
    let n = 0;
    state.routes.forEach((d) => {
      if (d.altGroup !== group) return;
      d.altGroup = null;
      d.altActive = true;
      n++;
    });
    ALT.resolveAltGroups(state.routes);
    renderRoutes();
    renderMarkers();
    refreshDerived();
    markDirty();
    toast(n + " routes are separate routes again");
  }

  function moveRoute(dir) {
    const r = editIndex();
    if (r == null) return noRouteYet();
    const j = r + dir;
    // At either end there is nothing to do, and an undo step for it means the
    // rider's next undo silently spends itself on a no-op.
    if (j < 0 || j >= state.routes.length) return;
    beginEdit("move route");
    const a = state.routes;
    [a[r], a[j]] = [a[j], a[r]];
    const s = state.legSeq;
    [s[r], s[j]] = [s[j] || [], s[r] || []];
    state.active = j;
    renderRoutes();
    rebuildLayers();
    renderMarkers();
    markDirty();
  }

  // THE NUMBER IS THE POSITION AND THE NAME IS THE NAME. They used to be one
    // field, so naming a route REPLACED its number — and a route called "Route 2"
    // dragged into third place cannot be corrected, the text being the title.
    // NOT `r + 1`: a ride whose routes 3 and 4 are two ways to do one Thursday has
    // four sections and is a three-route ride, so active routes number 1..N and a
    // losing alternate takes its group's number with a letter — 3, 3b, 3c.
    // Recomputed per call, because it depends on every other route.
  const routeNumber = (r) => ALT.routeOrdinal(state.routes, r);
  const routeName = (r) => (state.routes[r] && state.routes[r].title) || "";

  // For prose — toasts, the timeline readout, the totals line.
  function routeLabel(r) {
    const name = routeName(r);
    return name ? Wc("route") + " " + routeNumber(r) + SEP + name : Wc("route") + " " + routeNumber(r);
  }

  // EVERY ROUTE, RENDERED AT ONCE, replacing the slider that showed one and hid
  // the rest. Structure is rebuilt here; VALUES are not written back on every
  // keystroke, which is why typing in a route title does not lose the caret — so
  // this is called only when the SET of routes changes.
  function renderRoutes() {
    const host = $("route-list");
    if (!host) return;
    // AN OPEN SLOT DOES NOT SURVIVE A STRUCTURAL REBUILD. This runs when points are
        // deleted, reordered, moved between routes or a route is added, all of which
        // shift the indices the slot is expressed in. Closing it is honest; silently
        // pointing somewhere else is not. renderRouteList() deliberately does NOT do
        // this, which is what lets opening a slot render itself.
    state.insertAt = null;
    // Same reasoning: {route, i} stops meaning the row the rider was looking at the
    // moment a delete or reorder shifts the indices.
    state.rolesOpen = null;
    const open = openSections();
    host.innerHTML = state.routes.map((route, r) => routeSectionHtml(route, r, open)).join("");
    state.routes.forEach((_, r) => renderRouteList(r));
    markActiveSection();
    renderRailRoutes();
    $("route-empty-hint").hidden = state.routes.length > 0;
    // One Sortable per route list, all in the same group, so a stop can be dragged
    // from one route into another.
    host.querySelectorAll(".point-list").forEach((el) => initDragToReorder(el));
    initRouteDrag(host);
    // Here rather than on its own: a route's picker lists the subgroups and the
    // editor renames them, so a rename that redrew only the editor would leave every
    // picker showing the old name.
    renderSubgroups();
    applyReadOnly();
  }

  /**
        * Turn the panel's controls off for a rider who may look but not write. Runs
        * after every render because the route list is rebuilt wholesale.
        *
        * It disables FIELDS, not buttons wholesale: the tab strip, the route rail and
        * the row menus are how a reader moves around, and a panel whose every button
        * is dead is not read-only, it is broken.
        */
  function applyReadOnly() {
    if (CAN_EDIT) return;
    document.body.classList.add("builder-readonly");
    document.querySelectorAll(".builder-panel input, .builder-panel textarea, .builder-panel select").forEach((el) => {
      el.disabled = true;
    });
  }

  // --- The panel's three tabs -----------------------------------------------
    //
    // Routes, Groups and Riders. Without them the rider and group layers pushed the
    // route being edited below the fold.
    //
    // THE BEHAVIOR IS public/js/tabs.js, shared with the ride lists. What is left
    // here is the one thing a generic strip does not do: fetch the roster when the
    // Riders tab opens.

  function initTabs() {
    const strip = document.querySelector(".panel-tabs");
    if (!strip || !window.TBTabs) return;
    window.TBTabs.init(strip, (tab) => {
      // The Riders tab is the only one whose contents come from the server, fetched on
      // open rather than on load: most sessions never open it, and the roster can
      // change while the builder sits there. loadRiders caches.
      if (tab.id === "tab-riders") loadRiders();
    });
  }

  // --- The Riders tab --------------------------------------------------------
    //
    // Who is coming, what they are bringing, and which approach they are on.
    //
    // NOT A SECOND ROSTER: RSVP, bike, invite and the vote are statements BY a rider
    // and stay on the roster page. What is here is the part about the plan.
    //
    // THE GROUP PICKER IS THE ONE PLACE ids AND uids MEET. Everything else holds a
    // subgroup by uid; `ride_members.subgroup_id` is a numeric id that does not
    // exist until the first save. So the options come from the SERVER's list, and a
    // group just added is missing until the autosave lands — which `unsavedGroups`
    // says out loud.

  // The last response, so flipping between tabs does not re-fetch. IT EXPIRES: the
  // roster is also editable from /m/:slug/riders in another window, and a cache
  // with no clock would show this session's opening snapshot an hour later.
  const RIDERS_TTL_MS = 15000;
  let ridersCache = null;
  let ridersAt = 0;
  let ridersLoading = false;

  const RSVP_LABELS = { going: "coming", maybe: "maybe", declined: "not coming" };

  /** The roster may have changed underneath us — drop the cache, and re-read now
   *  if the tab is on screen. */
  function ridersStale() {
    ridersCache = null;
    ridersAt = 0;
    if ($("panel-riders") && !$("panel-riders").hidden) loadRiders();
  }

  async function loadRiders() {
    const host = $("riders-body");
    if (!host) return;
    // NOTHING TO READ UNTIL THE FIRST SAVE: a ride with no row has no roster, and
    // seedOwner() puts the owner on it in the same transaction that inserts the
    // ride. The autosave makes that a few seconds, which is why this says "once it
    // saves" rather than asking the rider to do anything.
    if (!state.rideId) {
      host.innerHTML =
        '<p class="riders-empty">' +
        esc(Wsc("person")) +
        " appear here once the " +
        esc(W("journey")) +
        " saves. You are on it already—every " +
        esc(W("journey")) +
        " has its planner on the roster.</p>";
      return;
    }
    if (ridersCache && Date.now() - ridersAt < RIDERS_TTL_MS) return renderRiders(ridersCache);
    if (ridersLoading) return;
    ridersLoading = true;
    if (!host.innerHTML) host.innerHTML = '<p class="riders-empty">Loading…</p>';
    try {
      const res = await fetch("/api/rides/" + state.rideId + "/riders");
      if (!res.ok) throw new Error("could not load the roster");
      ridersCache = await res.json();
      ridersAt = Date.now();
      renderRiders(ridersCache);
    } catch (e) {
      host.innerHTML = '<p class="riders-empty is-error">' + esc(e.message) + "</p>";
    } finally {
      ridersLoading = false;
    }
  }

  // --- Comments -------------------------------------------------------------
    //
    // TWO ANCHORS, ONE LIST. A comment hangs off a POINT by uid, or off the RIDE
    // when it has none. Read in one place below the tabs, because a fourth tab would
    // undo the three-tab decision; WRITTEN from two.
    //
    // A COMMENT WHOSE POINT IS DELETED IS NOT DELETED WITH IT — the server clears
    // its anchor and it carries on at ride level, still labeled with the stop it was
    // about. Nothing here handles that specially.
  let commentsCache = null;
  let commentsLoading = false;
  // What the composer is anchored to: a point uid, or null for the ride.
  let commentAnchor = null;

  async function loadComments(force) {
    const host = $("comments-body");
    if (!host || !state.rideId) return;
    if (commentsCache && !force) return renderComments();
    if (commentsLoading) return;
    commentsLoading = true;
    if (!host.innerHTML) host.innerHTML = '<p class="comments-empty">Loading…</p>';
    try {
      const res = await fetch("/api/rides/" + state.rideId + "/comments");
      if (!res.ok) throw new Error("could not load the comments");
      commentsCache = await res.json();
      renderComments();
    } catch (e) {
      host.innerHTML = '<p class="comments-empty is-error">' + esc(e.message) + "</p>";
    } finally {
      commentsLoading = false;
    }
  }

  /** The name to file a new comment under, copied from what the commenter is
   *  LOOKING AT: the point may not be saved yet, and once deleted there is
   *  nothing left to read a name off. */
  function labelForUid(uid) {
    for (const route of state.routes) {
      for (const pt of route.points) if (pt.uid === uid) return pt.name || pt.label || "";
    }
    return "";
  }

  function commentRowHtml(c) {
    const mine = commentsCache && c.authorId === commentsCache.viewerId;
    const canManage = mine || window.TB.isOwner === true;
    const when = new Date(c.createdAt);
    return (
      '<li class="comment' +
      (c.resolvedAt ? " is-resolved" : "") +
      '" data-cid="' +
      c.id +
      '">' +
      '<div class="comment-meta">' +
      "<strong>" +
      esc(c.authorName) +
      "</strong>" +
      (c.pointLabel ? '<span class="comment-on">on ' + esc(c.pointLabel) + "</span>" : "") +
      '<time datetime="' +
      esc(c.createdAt) +
      '">' +
      esc(when.toLocaleDateString()) +
      "</time>" +
      "</div>" +
      '<p class="comment-body">' +
      esc(c.body) +
      "</p>" +
      (canManage
        ? '<div class="comment-acts">' +
          '<button type="button" class="linkbtn" data-cact="' +
          (c.resolvedAt ? "reopen" : "resolve") +
          '">' +
          (c.resolvedAt ? "Reopen" : "Mark done") +
          "</button>" +
          '<button type="button" class="linkbtn is-danger" data-cact="delete">Delete</button>' +
          "</div>"
        : "") +
      "</li>"
    );
  }

  function renderComments() {
    const host = $("comments-body");
    const count = $("comments-count");
    if (!host || !commentsCache) return;
    const all = commentsCache.comments;
    const open = all.filter((c) => !c.resolvedAt);
    if (count) {
      count.textContent = String(open.length);
      count.hidden = open.length === 0;
    }
    const list = all.length
      ? '<ul class="comment-list">' + all.map(commentRowHtml).join("") + "</ul>"
      : '<p class="comments-empty">Nothing said yet.</p>';
    // Only drawn for somebody who may actually post. A box that refuses on submit is
    // worse than no box; the server re-checks whatever this page decided.
    const composer = commentsCache.canPost
      ? '<form class="comment-new" id="comment-new">' +
        '<label class="visually-hidden" for="comment-body">Your comment</label>' +
        '<textarea id="comment-body" rows="2" maxlength="4000" placeholder="' +
        (commentAnchor ? "Comment on " + esc(labelForUid(commentAnchor)) : "Comment on this " + esc(W("journey"))) +
        '"></textarea>' +
        '<div class="comment-new-acts">' +
        (commentAnchor
          ? '<button type="button" class="linkbtn" id="comment-unanchor">On the whole ride instead</button>'
          : "") +
        '<button class="btn btn-sm" type="submit">Post</button>' +
        "</div>" +
        "</form>"
      : "";
    host.innerHTML = list + composer;
  }

  async function postComment(body) {
    const res = await fetch("/api/rides/" + state.rideId + "/comments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        body,
        pointUid: commentAnchor,
        pointLabel: commentAnchor ? labelForUid(commentAnchor) : null,
      }),
    });
    if (!res.ok) throw new Error("could not post that comment");
    commentAnchor = null;
    await loadComments(true);
  }

  async function commentVerb(cid, act) {
    const url = "/api/rides/" + state.rideId + "/comments/" + cid + "/" + (act === "delete" ? "delete" : "resolve");
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ open: act === "reopen" }),
    });
    if (!res.ok) throw new Error("that did not work");
    await loadComments(true);
  }

  /** Point the composer at one stop and scroll it into view. */
  function commentOnPoint(uid) {
    commentAnchor = uid;
    renderComments();
    const box = $("comment-body");
    if (box) {
      box.scrollIntoView({ block: "center", behavior: "smooth" });
      box.focus();
    }
  }

  // --- Suggestions ----------------------------------------------------------
    //
    // A SUGGESTION IS A WHOLE ROUTE, PROPOSED AGAINST THAT ROUTE AS IT WAS. A rider
    // below `edit` still edits the panel normally — markDirty keeps their work in
    // `state` and files nothing — and Suggest posts what they are looking at.
    //
    // STALENESS IS THE SERVER'S ANSWER AND IS NEVER COMPUTED HERE: it compares the
    // route's fingerprint now against the one taken when the proposal was made.
  let suggestionsCache = null;
  let suggestionsLoading = false;

  const SUGGESTION_LABELS = {
    pending: "Waiting on the owner",
    stale: "The route changed—needs redoing",
    accepted: "Accepted",
    discarded: "Not taken",
    withdrawn: "Withdrawn",
  };

  async function loadSuggestions(force) {
    const host = $("suggestions-body");
    if (!host || !state.rideId) return;
    if (suggestionsCache && !force) return renderSuggestions();
    if (suggestionsLoading) return;
    suggestionsLoading = true;
    try {
      const res = await fetch("/api/rides/" + state.rideId + "/suggestions");
      if (!res.ok) throw new Error("could not load the suggestions");
      suggestionsCache = await res.json();
      renderSuggestions();
    } catch (e) {
      host.innerHTML = '<p class="comments-empty is-error">' + esc(e.message) + "</p>";
    } finally {
      suggestionsLoading = false;
    }
  }

  function suggestionRowHtml(sg) {
    const mine = suggestionsCache && sg.authorId === suggestionsCache.viewerId;
    const owner = suggestionsCache && suggestionsCache.isOwner;
    const live = sg.state === "pending";
    // ACCEPT IS OWNER-ONLY AND ONLY WHILE PENDING. Discard stays available on a stale
    // one — clearing a proposal that can no longer be applied is what an owner wants.
    const acts = [];
    if (owner && live) acts.push('<button type="button" class="linkbtn" data-sact="accept">Accept</button>');
    if (owner && !sg.state.match(/^(accepted|discarded|withdrawn)$/)) {
      acts.push('<button type="button" class="linkbtn" data-sact="discard">Discard</button>');
    }
    if (mine && !sg.state.match(/^(accepted|discarded|withdrawn)$/)) {
      acts.push('<button type="button" class="linkbtn" data-sact="withdraw">Withdraw</button>');
    }
    const routeNo = state.routes.findIndex((d) => d.uid === sg.routeUid);
    return (
      '<li class="comment suggestion is-' +
      esc(sg.state) +
      '" data-sid="' +
      sg.id +
      '">' +
      '<div class="comment-meta">' +
      "<strong>" +
      esc(sg.authorName) +
      "</strong>" +
      '<span class="comment-on">on ' +
      (routeNo >= 0 ? "route " + (routeNo + 1) : "a route that is gone") +
      "</span>" +
      '<span class="suggestion-state">' +
      esc(SUGGESTION_LABELS[sg.state] || sg.state) +
      "</span>" +
      "</div>" +
      (sg.note ? '<p class="comment-body">' + esc(sg.note) + "</p>" : "") +
      (acts.length ? '<div class="comment-acts">' + acts.join("") + "</div>" : "") +
      "</li>"
    );
  }

  function renderSuggestions() {
    const host = $("suggestions-body");
    const count = $("suggestions-count");
    if (!host || !suggestionsCache) return;
    const all = suggestionsCache.suggestions;
    const live = all.filter((sg) => sg.state === "pending");
    if (count) {
      count.textContent = String(live.length);
      count.hidden = live.length === 0;
    }
    host.innerHTML = all.length
      ? '<ul class="comment-list">' + all.map(suggestionRowHtml).join("") + "</ul>"
      : '<p class="comments-empty">Nothing proposed yet.</p>';
    renderSuggestBar();
  }

  /** The propose control, for a rider who may suggest but not save. It names the
   *  route being edited, because picking the wrong one is the easy mistake. */
  function renderSuggestBar() {
    const host = $("suggestions-body");
    if (!host || CAN_EDIT || !CAN_SUGGEST || !state.rideId) return;
    if (host.querySelector("#suggest-bar")) return;
    const bar = document.createElement("form");
    bar.id = "suggest-bar";
    bar.className = "suggest-bar";
    bar.innerHTML =
      '<label class="visually-hidden" for="suggest-note">Why</label>' +
      '<textarea id="suggest-note" rows="2" maxlength="2000" placeholder="What you changed, and why (optional)"></textarea>' +
      '<button class="btn btn-sm" type="submit">Suggest this route</button>';
    host.appendChild(bar);
  }

  async function postSuggestion(note) {
    const route = editRoute();
    if (!route) throw new Error("open a route first");
    const body = payload();
    const proposed = body.routes.find((d) => d.uid === route.uid);
    if (!proposed) throw new Error("that route has nothing in it to suggest");
    const res = await fetch("/api/rides/" + state.rideId + "/suggestions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ routeUid: route.uid, route: proposed, note }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error === "too-many" ? "you have too many open suggestions" : "could not suggest that");
    }
    await loadSuggestions(true);
    toast("Suggested. The owner decides whether it lands.");
  }

  async function suggestionVerb(sid, act) {
    const res = await fetch("/api/rides/" + state.rideId + "/suggestions/" + sid + "/" + act, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    if (!res.ok) {
      // 409 is the stale case and is worth naming: the route moved under the proposal.
      throw new Error(
        res.status === 409 ? "that route has changed since—the suggestion needs redoing" : "that did not work",
      );
    }
    await loadSuggestions(true);
    if (act === "accept") location.reload();
  }

  function initSuggestions() {
    const host = $("builder-suggestions");
    if (!host) return;
    host.addEventListener("submit", (e) => {
      if (e.target.id !== "suggest-bar") return;
      e.preventDefault();
      const box = $("suggest-note");
      postSuggestion(box ? box.value.trim() : "").catch((err) => toast(err.message, true));
    });
    host.addEventListener("click", (e) => {
      const btn = e.target.closest("button");
      if (!btn || !btn.dataset.sact) return;
      const li = btn.closest(".suggestion");
      if (!li) return;
      suggestionVerb(Number(li.dataset.sid), btn.dataset.sact).catch((err) => toast(err.message, true));
    });
    loadSuggestions(false);
  }

  function initComments() {
    const host = $("builder-comments");
    if (!host) return;
    host.addEventListener("submit", (e) => {
      if (e.target.id !== "comment-new") return;
      e.preventDefault();
      const box = $("comment-body");
      const body = box ? box.value.trim() : "";
      if (!body) return;
      postComment(body).catch((err) => toast(err.message, true));
    });
    host.addEventListener("click", (e) => {
      const btn = e.target.closest("button");
      if (!btn) return;
      if (btn.id === "comment-unanchor") {
        commentAnchor = null;
        return renderComments();
      }
      const act = btn.dataset.cact;
      if (!act) return;
      const li = btn.closest(".comment");
      if (!li) return;
      commentVerb(Number(li.dataset.cid), act).catch((err) => toast(err.message, true));
    });
    loadComments(false);
  }

  function renderRiders(data) {
    const host = $("riders-body");
    if (!host) return;

    const count = $("riders-count");
    if (count) count.textContent = data.riders.length ? String(data.riders.length) : "";

    // Groups added since the last save have no id yet, so they cannot be assigned to
    // anybody — said out loud, because a picker quietly missing the group you just
    // made reads as a bug.
    const savedUids = new Set(data.groups.map((g) => g.uid));
    const unsaved = state.meta.subgroups.filter((g) => !savedUids.has(g.uid));

    // THE FRIEND SUGGESTIONS for the add field, refilled on every read so a friend
    // just added drops out of the list. The datalist lives outside this body.
    const list = $("riders-friends");
    if (list) {
      list.innerHTML = (data.friends || [])
        .map((f) => '<option value="@' + esc(f.username) + '">' + esc(f.displayName) + "</option>")
        .join("");
    }

    // MEMBERS ARE WHO HAS BEEN ASKED (#428). A draft has been told nothing, so the
    // "N of M coming" line counts members only and the drafts get their own line.
    const members = data.riders.filter((r) => r.state === "invited");
    host.innerHTML =
      '<p class="riders-summary">' +
      data.coming +
      " of " +
      members.length +
      (members.length === 1 ? " " + esc(W("person")) + " is" : " " + esc(Ws("person")) + " are") +
      " coming.</p>" +
      sendHtml(data.drafts || []) +
      // NOTHING TO PLAN AROUND ON A PEDAL RIDE (#446), the roster page's rule: the
      // fuel word is blank there, so the line read "Plan  around 120 miles".
      (fuelRole() ? fuelHtml(data.range) : "") +
      '<ul class="riders-list">' +
      data.riders.map((r) => riderRowHtml(r, data.groups)).join("") +
      "</ul>" +
      // A BUTTON, NOT JUST A SENTENCE: the line was accurate and left the rider with
      // nothing to do about it. It is a plain save — the same one the timer runs —
      // because a second write path is a second thing to keep in step with
      // conflicts, merges and the recovery draft.
      (unsaved.length
        ? '<p class="riders-note">' +
          esc(unsaved.map((g) => g.name).join(", ")) +
          (unsaved.length === 1 ? " is" : " are") +
          " not saved yet, so nobody can be put on " +
          (unsaved.length === 1 ? "it" : "them") +
          " yet. " +
          '<button type="button" class="note-action" id="riders-save">Save the ride</button>' +
          "</p>"
        : "") +
      '<div class="tab-actions">' +
      (state.slug
        ? '<a class="btn btn-sm btn-quiet" href="/m/' + encodeURIComponent(state.slug) + '/riders">Roster</a>'
        : "") +
      "</div>";
  }

  // SEND INVITATIONS (#428): the one press that tells anybody anything. Says what
  // it will do before it does it — the plan comes from the server, from the same
  // function the send acts on, so the line and the outcome cannot disagree.
  function sendHtml(drafts) {
    if (!drafts.length) return "";
    const ready = drafts.filter((d) => d.plan !== "needs-email" && d.plan !== "skip");
    const missing = drafts.filter((d) => d.plan === "needs-email");
    return (
      '<div class="riders-send">' +
      '<p class="riders-send-line">' +
      drafts.length +
      (drafts.length === 1 ? " draft" : " drafts") +
      ", not invited yet." +
      (missing.length
        ? ' <span class="riders-send-gap">' +
          esc(missing.map((d) => d.displayName).join(", ")) +
          (missing.length === 1 ? " needs" : " need") +
          " an email address first.</span>"
        : "") +
      "</p>" +
      (ready.length
        ? '<button type="button" class="btn btn-sm" id="riders-send">Send ' +
          ready.length +
          (ready.length === 1 ? " invitation" : " invitations") +
          "</button>"
        : "") +
      "</div>"
    );
  }

  /** The sentence the confirm reads, one line per kind of send. */
  function sendSummary(drafts) {
    const by = (plan) => drafts.filter((d) => d.plan === plan).map((d) => d.displayName);
    const lines = [];
    const inv = by("invite");
    const fr = by("friend-request");
    const em = by("email");
    if (inv.length) lines.push("Added and told: " + inv.join(", "));
    if (fr.length) lines.push("Sent a friend request first, and added when they accept: " + fr.join(", "));
    if (em.length) lines.push("Emailed their own link: " + em.join(", "));
    return lines.join("\n");
  }

  // The same claim the roster page makes. `null` miles means nobody coming has a
  // range on file — a real answer, and the reason this never invents a number: a
  // fuel plan built on a guess is worse than none because it looks like one.
  function fuelHtml(range) {
    if (!range || range.riders === 0) return "";
    if (range.miles === null) {
      return (
        '<p class="riders-fuel is-quiet">No ranges on file, so there is nothing to plan ' +
        esc(W("fuel")) +
        " stops around.</p>"
      );
    }
    return (
      '<p class="riders-fuel">Plan ' +
      esc(W("fuel")) +
      " around <strong>" +
      range.miles +
      " miles</strong>—" +
      esc(range.riderName || "") +
      "'s " +
      esc(range.bikeLabel || "") +
      "." +
      (range.unknown > 0
        ? '<span class="riders-fuel-gap"> ' +
          range.unknown +
          (range.unknown === 1 ? " " + esc(W("person")) + " has" : " " + esc(Ws("person")) + " have") +
          " no range on file, so this could still be optimistic.</span>"
        : "") +
      "</p>"
    );
  }

  function riderRowHtml(r, groups) {
    const member = r.state === "invited";
    return (
      '<li class="rider-row is-' +
      esc(r.state) +
      '" data-rider="' +
      r.riderId +
      '">' +
      '<span class="rider-name">' +
      esc(r.displayName) +
      (r.role === "owner" ? '<span class="rider-tag">owner</span>' : "") +
      (r.isPlaceholder ? '<span class="rider-tag">not on Routeloop</span>' : "") +
      "</span>" +
      // A MEMBER'S RSVP, OR WHERE THE INVITATION IS. A draft has not been asked,
      // so "not answered" would be a statement about a question nobody put.
      (member
        ? '<span class="rider-rsvp is-' + r.rsvp + '">' + (RSVP_LABELS[r.rsvp] || r.rsvp) + "</span>"
        : '<span class="rider-state is-' + esc(r.state) + '">' + esc(r.stateLabel) + "</span>") +
      // A placeholder's address, editable while it is a draft and a fact after.
      (r.isPlaceholder
        ? r.state === "draft"
          ? '<input class="rider-email" type="email" maxlength="255" autocomplete="off" placeholder="Email address" aria-label="Email address for ' +
            esc(r.displayName) +
            '" value="' +
            esc(r.email || "") +
            '">'
          : r.email
            ? '<span class="rider-email-sent">' + esc(r.email) + "</span>"
            : ""
        : "") +
      (r.bike ? '<span class="rider-bike">' + esc(r.bike) + "</span>" : "") +
      // NO PICKER WHEN THE RIDE HAS NO GROUPS: a select whose only option is
      // "Everyone" is a control that cannot do anything, on every row.
      (groups.length
        ? '<select class="rider-group" aria-label="Group for ' +
          esc(r.displayName) +
          '">' +
          '<option value=""' +
          (r.subgroupId === null ? " selected" : "") +
          ">Everyone</option>" +
          groups
            .map(
              (g) =>
                '<option value="' +
                g.id +
                '"' +
                (r.subgroupId === g.id ? " selected" : "") +
                ">" +
                esc(g.name) +
                "</option>",
            )
            .join("") +
          "</select>"
        : "") +
      (r.canRemove
        ? '<button type="button" class="rider-del" data-tip="rider-del" title="Take ' +
          esc(r.displayName) +
          ' off this ride" aria-label="Remove ' +
          esc(r.displayName) +
          '">×</button>'
        : "") +
      "</li>"
    );
  }

  function wireRiders() {
    const host = $("riders-body");
    if (!host) return;
    wireRidersAdd();

    // Delegated, because renderRiders replaces every row.
    host.addEventListener("change", async (e) => {
      if (!e.target.classList.contains("rider-group")) return;
      const row = e.target.closest(".rider-row");
      if (!row) return;
      const raw = e.target.value;
      const ok = await riderPost("group", {
        rider: Number(row.dataset.rider),
        // JSON null rather than "", so the server need not guess whether an empty
        // string meant "no group" or a missing field.
        group: raw === "" ? null : Number(raw),
      });
      // Re-read rather than patching the cache: a row left showing an assignment that
      // was refused is the worst outcome available here.
      ridersStale();
      if (!ok) toast("That group could not be set.", true);
    });

    // SAVE, THEN RE-READ. The picker is built from the SERVER's list, which carries
    // both the uid and the numeric id, so a group made since the last save is not in
    // it. ridersStale() runs from the save's COMPLETION: re-reading before the write
    // lands gets the same list back and the button looks broken.
    host.addEventListener("click", async (e) => {
      if (e.target.id !== "riders-save") return;
      e.target.disabled = true;
      e.target.textContent = "Saving…";
      try {
        // saveNow(), not save(): awaiting save() while the autosave is in flight returns
        // immediately having written nothing.
        await saveNow();
      } finally {
        ridersStale();
      }
    });

    // A PLACEHOLDER'S ADDRESS, saved on change and patched into the cache rather
    // than re-rendered: re-rendering would throw away the field the organizer
    // tabs into next (#188). Only a refusal re-reads.
    host.addEventListener("change", async (e) => {
      if (!e.target.classList.contains("rider-email")) return;
      const row = e.target.closest(".rider-row");
      if (!row) return;
      const ok = await riderPost("placeholder", { rider: Number(row.dataset.rider), email: e.target.value.trim() });
      if (!ok) {
        toast("That email address does not look right.", true);
        return ridersStale();
      }
      // The send line names who still needs an address, so it has to move.
      ridersCache = null;
      ridersAt = 0;
    });

    host.addEventListener("click", async (e) => {
      if (e.target.id !== "riders-send") return;
      const drafts = (ridersCache && ridersCache.drafts) || [];
      // A confirm, not an undo: this sends email and friend requests, and nothing
      // takes a message back.
      if (!window.confirm("Send the invitations now?\n\n" + sendSummary(drafts))) return;
      e.target.disabled = true;
      e.target.textContent = "Sending…";
      try {
        const res = await fetch("/api/rides/" + state.rideId + "/riders/send", { method: "POST" });
        const out = await res.json().catch(() => ({}));
        if (!res.ok) return toast("The invitations could not be sent.", true);
        const sent = out.invited + out.friendRequested + out.emailed;
        toast(
          sent +
            (sent === 1 ? " invitation sent." : " invitations sent.") +
            (out.needsEmail.length ? " " + out.needsEmail.join(", ") + " still need an email address." : ""),
        );
      } finally {
        ridersStale();
      }
    });

    host.addEventListener("click", async (e) => {
      if (!e.target.classList.contains("rider-del")) return;
      const row = e.target.closest(".rider-row");
      if (!row) return;
      const name = row.querySelector(".rider-name").textContent;
      // A confirm rather than an undo: this is a write to the roster that lands
      // immediately, and beginEdit() covers the ride payload only.
      if (!window.confirm("Take " + name + " off this " + W("journey") + "?")) return;
      const ok = await riderPost("remove", { rider: Number(row.dataset.rider) });
      ridersStale();
      if (!ok) toast("They could not be removed.", true);
    });
  }

  // THE ADD FORM (#428). Two kinds of person, one field each: a Routeloop handle,
  // or a name (and an address, by the time the organizer sends) for somebody who
  // is not on Routeloop. Either way the result is a draft and nobody is told.
  function wireRidersAdd() {
    const form = $("riders-add");
    if (!form) return;
    let mode = "handle";
    const handle = $("riders-add-handle");
    const name = $("riders-add-name");
    const email = $("riders-add-email");
    form.querySelectorAll(".riders-mode-btn").forEach((b) => {
      b.addEventListener("click", () => {
        mode = b.dataset.mode;
        form.querySelectorAll(".riders-mode-btn").forEach((o) => o.setAttribute("aria-pressed", String(o === b)));
        handle.hidden = mode !== "handle";
        name.hidden = mode !== "name";
        email.hidden = mode !== "name";
        (mode === "handle" ? handle : name).focus();
      });
    });
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!state.rideId) return toast("Save the " + W("journey") + " first.", true);
      const body =
        mode === "handle"
          ? { handle: handle.value.trim() }
          : { name: name.value.trim(), email: email.value.trim() || null };
      if (mode === "handle" ? !body.handle : !body.name) return;
      const btn = form.querySelector('button[type="submit"]');
      btn.disabled = true;
      try {
        const res = await fetch("/api/rides/" + state.rideId + "/riders/add", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const out = await res.json().catch(() => ({}));
        if (!res.ok) return toast(out.error || "They could not be added.", true);
        handle.value = "";
        name.value = "";
        email.value = "";
        ridersStale();
      } finally {
        btn.disabled = false;
      }
    });
  }

  async function riderPost(verb, body) {
    try {
      const res = await fetch("/api/rides/" + state.rideId + "/riders/" + verb, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  // --- Rider subgroups (#67) ------------------------------------------------
    //
    // A named set of riders sharing an approach. A ROUTE belongs to one, or to
    // nobody — which means everyone rides it. RENDERS NOTHING UNTIL A RIDER ADDS
    // ONE, a solo ride being the overwhelming majority.

  function subgroupByUid(u) {
    return state.meta.subgroups.find((g) => g.uid === u) || null;
  }

  /**
         * A route of its own for a group that has just been added, starting where the
         * rider said that group starts — it seeded at the RIDE'S start before, so every
         * group arrived with the one fact it owns filled in wrong.
         *
         * THE GROUP'S COLOR, not the next in the palette: a group's line has to read as
         * one thing wherever it appears. It departs when the ride does, as a
         * placeholder syncDeparturesToMeet rewrites, and is appended rather than
         * inserted, which would renumber everything already planned.
         */
  function seedGroupRoute(g, start) {
    if (state.routes.length >= MAX_ROUTES) return;
    const route = newRoute(g.color);
    route.subgroupUid = g.uid;
    route.points.push(newPoint(start.lngLat[0], start.lngLat[1], start.name, start.address));
    // The route's first point is a stop. Without it the seed is a POI, nothing ever
    // promotes it, and the ride cannot be saved at all — #233.
    ensureRouteHasStop(route);
    // Tagged `start` for the same reason the first point of any route is: the
    // roadbook and the hand-off both read it.
    if (!route.points[0].roles.length) route.points[0].roles = ["start"];
    const first = ALT.activeRoutes(state.routes)[0];
    route.startAt = (first && first.startAt) || null;
    state.routes.push(route);
  }

  // --- Who is on this stretch of road ------------------------------------
    //
    // #67's last mile, and the thing subgroups could not say: a route carried ONE
    // group and a rider belonged to ONE group, so "three riders join at Portland and
    // one peels off at Eugene" had nowhere to live. The rider is the primitive.
    //
    // HELD SEPARATELY FROM state.routes AND NOT IN THE PAYLOAD — reconciled by uid
    // like votes, and set by its own press. NULL UNTIL IT LOADS.
  function routeRidersOf(route) {
    const rr = state.routeRiders;
    if (!rr || !route || !route.uid) return null;
    return rr.byUid[route.uid] || null;
  }

  /** Load the resolved sets. Re-read after every write because one route's
   *  override changes every route after it that inherits. */
  async function loadRouteRiders() {
    if (!state.rideId) return;
    try {
      const res = await fetch("/api/rides/" + state.rideId + "/route-riders");
      if (!res.ok) return;
      applyRouteRiders(await res.json());
    } catch (err) {
      // Not a toast: the line is an annotation on a row, and a failure here must not
      // read as a save problem.
      console.warn("[builder] route riders:", err);
    }
  }

  function applyRouteRiders(data) {
    if (!data || !Array.isArray(data.routes)) return;
    const byUid = {};
    for (const r of data.routes) byUid[r.uid] = r;
    // BOTH DIRECTIONS OF THE GROUP MAP: this file holds a group by UID while
    // `route_riders.subgroup_id` and the resolved sets are numeric IDS. Built once
    // per load rather than looked up per row.
    const groups = data.groups || (state.routeRiders && state.routeRiders.groups) || [];
    const idOfGroup = {};
    const uidOfGroup = {};
    for (const g of groups) {
      idOfGroup[g.uid] = g.id;
      uidOfGroup[g.id] = g.uid;
    }
    state.routeRiders = {
      byUid: byUid,
      groups: groups,
      idOfGroup: idOfGroup,
      uidOfGroup: uidOfGroup,
      groupIds: idOfGroup,
      junctions: data.junctions || [],
      // Only present on the GET: a write answers with the resolution and not with the
      // roster, so the held one is kept.
      riders: data.riders || (state.routeRiders && state.routeRiders.riders) || [],
    };
    renderRoutes();
    // renderRoutes() draws every Starts and Ends field EMPTY and leaves
    // refreshDerived() to fill them, and this is the one caller running AFTER the
    // load's own refresh — so a stored start time rendered, went blank when this
    // answer landed, and stayed blank until the next edit.
    renderTimes();
  }

  const riderNameOf = (id) => {
    const list = (state.routeRiders && state.routeRiders.riders) || [];
    const hit = list.find((r) => r.riderId === id);
    return hit ? hit.displayName : "somebody";
  };

  /**
        * The line under a route head saying who rides it.
        *
        * IT NAMES THE CHANGE, NOT THE WHOLE SET, once a ride has junctions: "Dylan
        * joins here" is what a planner looks for. The full set is in the `title` and
        * the picker. EMPTY WHEN THE RIDE HAS ONE RIDER, which is nearly every ride.
        */
  function routeRidersHtml(route, r) {
    const rr = routeRidersOf(route);
    if (!rr) return "";
    const roster = (state.routeRiders && state.routeRiders.riders) || [];
    if (roster.length < 2) return "";
    const junction = (state.routeRiders.junctions || []).find((j) => j.position === rr.position);
    const names = rr.riderIds.map(riderNameOf);
    const full = names.length ? names.join(SEP) : "nobody yet";
    let label;
    if (junction && (junction.joined.length || junction.left.length)) {
      const bits = [];
      if (junction.joined.length) bits.push(junction.joined.map(riderNameOf).join(", ") + " joins here");
      if (junction.left.length) bits.push(junction.left.map(riderNameOf).join(", ") + " leaves here");
      label = bits.join(SEP);
    } else {
      label = names.length + " " + (names.length === 1 ? W("person") : Ws("person"));
    }
    return (
      '<button type="button" class="route-riders' +
      (junction ? " is-junction" : "") +
      '" data-route="' +
      r +
      '" title="' +
      esc(full) +
      '" aria-label="Riders on ' +
      esc(routeLabel(r)) +
      ": " +
      esc(full) +
      '">' +
      esc(label) +
      "</button>"
    );
  }

  /**
        * The picker: tick who is on this route.
        *
        * A DIALOG RATHER THAN A ROW CONTROL — the set can be the whole roster and the
        * list has to show who is NOT on the route, which a 380px drawer row cannot. It
        * also keeps a re-rendering control out of the route list (#188).
        *
        * "EVERYONE FROM HERE ON" IS THE CLEAR BUTTON, labeled for what it does:
        * clearing the override makes the route inherit from the one before it.
        */
  function openRouteRiders(r) {
    const route = state.routes[r];
    const rr = routeRidersOf(route);
    if (!route || !rr) return;
    const roster = (state.routeRiders && state.routeRiders.riders) || [];
    const on = new Set(rr.riderIds);
    const el = routeRidersDialog();
    el.dataset.uid = route.uid;
    el.querySelector("#tb-riders-title").textContent = "Who is " + W("travel") + " " + routeLabel(r) + "?";
    el.querySelector(".modal-lede").textContent =
      "Tick everyone " +
      W("travel") +
      " " +
      routeLabel(r) +
      ". They stay on every " +
      W("route") +
      " after this one until you say otherwise.";
    el.querySelector(".rider-picks").innerHTML = roster
      .map(
        (m) =>
          '<li><label><input type="checkbox" value="' +
          m.riderId +
          '"' +
          (on.has(m.riderId) ? " checked" : "") +
          "> " +
          esc(m.displayName) +
          "</label></li>",
      )
      .join("");
    if (typeof el.showModal === "function") {
      if (!el.open) el.showModal();
    } else {
      el.setAttribute("open", "");
    }
  }

  // Built once and reused, as errorDialog() is: appended to <body> because
  // showModal() needs the top layer, and both buttons carry `.btn` because the
  // panel's own button rules are nested inside `.builder-panel`.
  function routeRidersDialog() {
    let el = $("tb-riders");
    if (el) return el;
    el = document.createElement("dialog");
    el.id = "tb-riders";
    el.className = "modal";
    el.setAttribute("aria-labelledby", "tb-riders-title");
    el.innerHTML =
      '<h2 id="tb-riders-title"></h2>' +
      '<div class="modal-body">' +
      '<p class="modal-lede"></p>' +
      '<ul class="rider-picks"></ul>' +
      "</div>" +
      '<div class="modal-error-acts">' +
      // "Same as before" and NOT "Clear": it makes this route follow the one before
      // it, which on route 1 is the whole roster.
      '<button type="button" class="btn btn-quiet" data-riders-inherit>Same as before</button>' +
      '<button type="button" class="btn" data-riders-save>Save</button>' +
      "</div>";
    document.body.appendChild(el);
    const close = () => {
      if (typeof el.close === "function" && el.open) el.close();
      else el.removeAttribute("open");
    };
    el.querySelector("[data-riders-save]").addEventListener("click", () => {
      const ids = [...el.querySelectorAll(".rider-picks input:checked")].map((x) => Number(x.value));
      close();
      putRouteRiders(el.dataset.uid, ids);
    });
    el.querySelector("[data-riders-inherit]").addEventListener("click", () => {
      close();
      putRouteRiders(el.dataset.uid, []);
    });
    return el;
  }

  /**
        * Set who rides one route. `riders` is either bare ids or `{id, group}` and the
        * endpoint takes both; the object form says who they are RIDING AS on this
        * stretch. Returns whether it landed, because the split writes two routes.
        */
  async function putRouteRiders(uid, riders) {
    if (!state.rideId) return false;
    try {
      const res = await fetch("/api/rides/" + state.rideId + "/route-riders/" + encodeURIComponent(uid), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ riderIds: riders }),
      });
      if (!res.ok) {
        toast("Could not set who rides that route", true);
        return false;
      }
      applyRouteRiders(await res.json());
      return true;
    } catch (err) {
      toast("Could not set who rides that route", true);
      return false;
    }
  }

  // The picker that sits in a route header. Empty string when the ride has no
  // subgroups, so routeSectionHtml concatenates nothing.
  /**
         * Which groups ride this route, as a checkbox list.
         *
         * **A SINGLE SELECT COULD NOT TELL THE TRUTH**: with two of three groups
         * merged, one id cannot say so and the shared route read "Everyone".
         *
         * **THE TICKS ARE DERIVED FROM WHO IS ON THE ROUTE, BY THEIR HOME GROUP** —
         * once a group joins the main group their stored group is null, so reading
         * stored values would tick nothing. `groupsOnRoute()` derives it server-side.
         *
         * **Everyone is a shortcut, not a value.**
         */
  function routeSubgroupHtml(route, r) {
    const groups = state.meta.subgroups;
    if (groups.length === 0) return "";
    const rr = routeRidersOf(route);
    // Until the resolution lands there is nothing honest to tick, and guessing
    // "Everyone" is the claim this control exists to stop making.
    if (!rr) return "";
    const on = new Set((rr.groups || []).map((g) => (g == null ? "" : String(g))));
    const mainUid = groups[0] && groups[0].uid;
    const idOf = (g) => (state.routeRiders && state.routeRiders.groupIds && state.routeRiders.groupIds[g.uid]) || null;
    const ticked = (g) => {
      const id = idOf(g);
      if (id != null && on.has(String(id))) return true;
      // AND THE MAIN GROUP ALSO OWNS THE NULL ENTRY, which is not the same as being
      // it: a rider explicitly assigned carries its real id, one assigned to no group
      // carries null. Both tick the first box; reading only the null left the main
      // group unticked on every route of a properly filled-in roster.
      return g.uid === mainUid && on.has("");
    };
    const all = groups.every(ticked);
    const label = all
      ? "Everyone"
      : groups
          .filter(ticked)
          .map((g) => g.name)
          .join(", ") || "Nobody yet";
    return (
      '<details class="route-groups" data-route="' +
      r +
      '">' +
      '<summary data-tip="route-groups" title="Which groups ride this route">' +
      esc(label) +
      "</summary>" +
      '<div class="route-groups-list">' +
      '<label class="route-group-all"><input type="checkbox" data-group="*"' +
      (all ? " checked" : "") +
      "> Everyone</label>" +
      groups
        .map(
          (g) =>
            '<label><input type="checkbox" data-group="' +
            esc(g.uid) +
            '"' +
            (ticked(g) ? " checked" : "") +
            "> " +
            esc(g.name) +
            "</label>",
        )
        .join("") +
      "</div></details>"
    );
  }

  /**
        * Apply a tick: put every member of the chosen groups on this route.
        *
        * **MORE THAN ONE GROUP MEANS THEY ARE RIDING TOGETHER, SO THEY RIDE AS THE
        * MAIN GROUP.** Their own group does not disappear — it stays on the feeder
        * route they rode as it, which a later split reads back. One group is a feeder.
        */
  function applyRouteGroups(r, uids) {
    const route = state.routes[r];
    if (!route || !route.uid) return;
    const rr = state.routeRiders;
    if (!rr) return;
    const chosen = new Set(uids);
    const mainUid = state.meta.subgroups[0] && state.meta.subgroups[0].uid;
    const feeder = chosen.size === 1 ? [...chosen][0] : null;
    const riders = [];
    for (const m of rr.riders || []) {
      // Same rule the other way: no home group means riding with everybody.
      const homeUid = m.group == null ? mainUid : rr.uidOfGroup[m.group] || mainUid;
      if (!chosen.has(homeUid)) continue;
      // Riding as their own group only when theirs is the ONLY group here.
      const asGroup = feeder && feeder === homeUid && homeUid !== mainUid ? rr.idOfGroup[homeUid] : null;
      riders.push({ id: m.riderId, group: asGroup == null ? null : asGroup });
    }
    putRouteRiders(route.uid, riders);
  }

  function renderSubgroups() {
    const host = $("sg-body");
    if (!host) return;
    const groups = state.meta.subgroups;
    const count = $("sg-count");
    if (count) count.textContent = groups.length ? String(groups.length) : "";

    // UNREACHABLE BY DESIGN — a ride always has at least one group. Repaired rather
    // than rendered around: an empty panel here is a dead end the rider cannot get
    // out of, and the seed is one line.
    if (groups.length === 0) {
      state.meta.subgroups.push(seedGroup());
      state.meta.primarySubgroup = state.meta.subgroups[0].uid;
      return renderSubgroups();
    }

    // ORDER IS RANK, AND THE FIRST ROW IS THE MAIN GROUP: promotion is a DRAG, so
        // `subgroups[0]` IS the main group and `primarySubgroup` is kept equal to its
        // uid rather than being independently settable.
        //
        // ONE CONTAINER HOLDING NOTHING BUT `.sg-row`, which is not a style choice:
        // Sortable's raw indices count EVERY child, so a section header between rows
        // would make them read about double (#166). The "Main group" label is INSIDE
        // the first row for that reason.
    host.innerHTML =
      '<div class="sg-list" id="sg-list">' +
      groups
        .map(
          (g, i) =>
            '<div class="sg-row' +
            (i === 0 ? " is-main" : "") +
            '" data-sg="' +
            esc(g.uid) +
            '">' +
            // A real <button>, not a decorative grip: the keyboard path, and the path
            // that still works when the SortableJS CDN does not.
            '<button type="button" class="sg-drag" data-tip="sg-drag" title="Drag to reorder, or focus and use the arrow keys"' +
            ' aria-label="Reorder ' +
            esc(g.name) +
            '">⠿</button>' +
            '<input class="sg-color" type="color" value="' +
            esc(g.color) +
            '" aria-label="Color for ' +
            esc(g.name) +
            '">' +
            // autocomplete and data-1p-ignore for the reason on .route-title: "Name of
            // this group" reads to a password manager as a person's name.
            '<input class="sg-name" type="text" maxlength="80" autocomplete="off" data-1p-ignore value="' +
            esc(g.name) +
            '" aria-label="Name of this group">' +
            (i === 0
              ? '<span class="sg-main-tag">Main</span>'
              : // NO DELETE ON THE MAIN GROUP, which is what guarantees a ride always
                // has one. Demote it by dragging another group over it.
                '<button type="button" class="sg-del" data-tip="sg-del" title="Remove this group" aria-label="Remove ' +
                esc(g.name) +
                '">×</button>') +
            // WHERE THIS GROUP SETS OFF FROM, under its name: the one fact a group owns,
            // invisible once the form closed. INSIDE THE ROW, NOT A SIBLING — Sortable's
            // raw indices count every child of the LIST (#166).
            groupStartHtml(g.uid) +
            "</div>",
        )
        .join("") +
      "</div>" +
      // Only what is PINNED now: the group it applies to is the one at the top of the
            // list, so naming it again in a select was the redundancy.
            // WHAT IS PINNED IS ALWAYS THE MAIN GROUP'S DEPARTURE, so there is no control
            // for it — that is the one time a planner actually knows, and the meet and the
            // arrival are worked out from it. `rides.time_anchor` keeps its other members
            // and nothing sets them. What survives is the fairness note.
      (groups.length < 2 ? "" : '<div class="sg-anchor"><p class="sg-anchor-note" id="sg-anchor-note"></p></div>');
    initGroupDrag($("sg-list"));
    renderAnchorNote();
    // ONE BUTTON FOR THE RIDE, NOT ONE PER GROUP (#239): the question has one answer
        // for everybody. It lives in the page's own markup, so this only decides whether
        // it shows — and `.sg-meet` sets `display: flex`, which BEATS the `hidden`
        // attribute, so the stylesheet carries an explicit `[hidden]` rule.
        // THE ROW, NOT THE BUTTON: the divert field has to come and go with it.
    const meetRow = $("sg-meet-row");
    if (meetRow) meetRow.hidden = groups.length < 2;
    // A PROPOSAL ABOUT A GROUP THAT IS GONE HAS TO BE TAKEN DOWN HERE. The output is
    // static now, so deleting the second group would leave its candidate list on
    // screen and its dots on the map.
    if (groups.length < 2 && state.meet) clearMeet();
    // THE PROPOSAL IS STATE, SO IT SURVIVES A RE-RENDER OF THIS PANEL. Taking a
    // meeting point calls renderRoutes(), which cascades into here — so the sections
    // for the undecided groups were written into an element that had just been
    // replaced, and choosing group 2's point silently wiped group 3's.
    renderMeetOut();
  }

  /**
         * The line under a group row saying where it sets off from.
         *
         * THE GROUP'S OWN FIRST ROUTE, FALLING BACK TO ITS STRAND — the rule
         * `startRouteOf()` follows server-side, or the panel names a place the proposer
         * is not using. EMPTY RATHER THAN A PLACEHOLDER.
         *
         * IT REFRESHES WITH renderSubgroups() AND NOT WITH EVERY POINT EDIT, which
         * would cost a rider the group name they were typing (#188).
         */
  function groupStartHtml(groupUid) {
    const active = ALT.activeRoutes(state.routes);
    // THE MAIN GROUP TAKES THE FIRST ROUTE OF ITS STRAND AND SKIPS THE SEARCH,
    // mirroring `startRouteOf`'s `isMain`: splitting tags the main group's
    // continuation, so searching for their own tagged route finds the road AFTER a
    // split and this line would name the split stop as where the ride begins.
    const isMain = state.meta.subgroups[0] && state.meta.subgroups[0].uid === groupUid;
    const strand = active.filter((d) => !d.subgroupUid || d.subgroupUid === groupUid);
    const route = isMain ? strand[0] : active.find((d) => d.subgroupUid === groupUid) || strand[0];
    const pt = route && route.points && route.points[0];
    if (!pt) return "";
    const name = pt.name || pt.address || "";
    if (!name) return "";
    return '<p class="sg-start" title="' + esc(name) + '">from ' + esc(name) + "</p>";
  }

  /** Redraw the proposal and re-pair its rows with the dots on the map. It runs on
   *  every render because showMeetPreview() binds hover handlers to the ROWS, which
   *  are recreated whenever the proposal is redrawn. */
  function renderMeetOut() {
    const out = $("sg-meet-out");
    if (!out || !state.meet || !(state.meet.groups || []).length) return;
    out.innerHTML = (state.meetNote || "") + meetAllHtml(state.meet);
    showMeetPreview(out, state.meet);
  }

  /** Take a proposal down: the panel, the state it is drawn from, and the dots and
   *  approach lines it put on the map. */
  // Bumped by every press and every take-down, so an answer that lands after the
  // proposal was taken down (the ride switched to a bicycle mid-request) is dropped
  // rather than drawing gas stations back onto the map (#446).
  let meetSeq = 0;
  function clearMeet() {
    meetSeq++;
    state.meet = null;
    state.meetNote = "";
    const out = $("sg-meet-out");
    if (out) out.innerHTML = "";
    showMeetPreview(document.createElement("div"), null);
  }

  /**
         * The "add a group" form: a name and, required, where that group starts. The
         * button used to seed the group's route at the RIDE'S start — the one place a
         * satellite provably does not set off from.
         *
         * IT LIVES IN `.tab-actions` AND NOT IN `#sg-body`, which renderSubgroups()
         * rebuilds: a form inside would lose the half-typed search it holds (#188).
         *
         * NAME SEARCH ONLY: the question is which town a group sets off from. Numbered
         * rows with matching dots on the map, like every place search.
         */
  function openNewGroup() {
    const add = $("sg-add");
    if (!add || document.querySelector(".sg-new")) return;
    add.hidden = true;
    const box = document.createElement("div");
    box.className = "sg-new";
    // THE NAME COMES FIRST NOW, AND IT IS NO LONGER LABELED OPTIONAL: the field sat
    // under a search box whose pick is what CREATES the group, so the rider reached
    // the commit before the name. THE FALLBACK STAYS, which is why the label is not
    // a lie — createGroup() still names a group after the place it starts from.
    box.innerHTML =
      '<label class="sg-new-lab" for="sg-new-name">Group name</label>' +
      '<input class="sg-new-name" id="sg-new-name" type="text" maxlength="80" autocomplete="off"' +
      ' data-1p-ignore placeholder="Who is riding together" aria-label="Name for this group">' +
      '<label class="sg-new-lab" for="sg-new-start">Where does this group start?</label>' +
      '<input class="sg-new-start" id="sg-new-start" type="text" autocomplete="off" data-1p-ignore' +
      ' spellcheck="false" placeholder="Town, address or place">' +
      '<ul class="sg-new-hits" hidden></ul>' +
      '<button type="button" class="btn btn-sm btn-quiet sg-new-cancel">Cancel</button>';
    add.parentNode.appendChild(box);

    const startField = box.querySelector(".sg-new-start");
    const nameField = box.querySelector(".sg-new-name");
    const hitList = box.querySelector(".sg-new-hits");
    let hits = [];
    let timer = null;
    let seq = 0;
    // THE FIRST FIELD TAKES FOCUS, which is now the name rather than the search:
    // focus landing past it would say the opposite of what the order says.
    nameField.focus();

    box.querySelector(".sg-new-cancel").addEventListener("click", closeNewGroup);
    box.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closeNewGroup();
      }
    });

    startField.addEventListener("input", () => {
      clearTimeout(timer);
      const q = startField.value.trim();
      if (q.length < MIN_QUERY) {
        hitList.hidden = true;
        hitList.innerHTML = "";
        clearPickDots();
        return;
      }
      timer = setTimeout(async () => {
        // Predictions come back out of order often enough to matter; a slow early
        // keystroke must not overwrite a fast later one.
        const mine = ++seq;
        if (!state.map) return;
        let found = [];
        try {
          found = await nameSearch(q);
        } catch (err) {
          console.warn("[builder] group start search:", err.message);
        }
        if (mine !== seq || !box.isConnected) return;
        hits = found;
        clearPickDots();
        if (!hits.length) {
          // NAMES THE VIEWPORT, as the route's search does: the search is RESTRICTED
          // to what is on screen, so "no matches" is a fact about the map.
          hitList.innerHTML = '<li class="sg-new-empty">No matches on screen—zoom out to search wider.</li>';
          hitList.hidden = false;
          return;
        }
        hitList.innerHTML = hits
          .map(
            (h, i) =>
              '<li><button type="button" class="sg-new-hit" data-i="' +
              i +
              '">' +
              hitNumHtml(i + 1) +
              "<strong>" +
              esc(h.name) +
              "</strong>" +
              (h.address ? ' <span class="sg-new-ctx">' + esc(h.address) + "</span>" : "") +
              "</button></li>",
          )
          .join("");
        hitList.hidden = false;
        previewRows(
          Array.from(hitList.querySelectorAll(".sg-new-hit")),
          hits.map((h) => ({ lngLat: h.lngLat, name: h.name, label: "Start here: " + h.name })),
          "pick",
        );
      }, 300);
    });

    hitList.addEventListener("click", async (e) => {
      const btn = e.target.closest(".sg-new-hit");
      if (!btn) return;
      const h = hits[Number(btn.dataset.i)];
      if (!h) return;
      clearPickDots();
      createGroup(h, nameField.value.trim());
    });
  }

  function closeNewGroup() {
    clearPickDots();
    const box = document.querySelector(".sg-new");
    if (box) box.remove();
    const add = $("sg-add");
    if (add) {
      add.hidden = false;
      add.focus();
    }
  }

  /**
      * Make the group, with the starting point that is now known.
      *
      * NAMED AFTER THE PLACE unless the rider typed something: "Group 2" says nothing
      * about who it is, and "Santa Cruz" is what a planner calls them anyway.
      */
  function createGroup(place, typedName) {
    beginEdit("add a group");
    // Walks the route palette so two groups are never the same color. The group's
    // own color rather than a route's, because a group spans several routes and its
    // line has to read as one thing across all of them.
    const color = ROUTE_COLORS[state.meta.subgroups.length % ROUTE_COLORS.length];
    const g = {
      uid: uid(),
      name: typedName || place.name || "Group " + (state.meta.subgroups.length + 1),
      color: color,
    };
    state.meta.subgroups.push(g);
    // NOT PROMOTED. A ride always has a main group, so a group added now is a joining
        // one, and taking the main slot from underneath them would silently re-point
        // every meeting-point proposal at a road nobody has planned.
        //
        // The fairness half matters MORE than it did: the seed is the planner's own
        // group, so the default main group IS theirs — exactly the case #67 says the app
        // must not choose silently.
        //
        // Re-derived rather than conditionally set: the main group IS the first in the
        // list, so reading it back is the one spelling that cannot drift.
    state.meta.primarySubgroup = state.meta.subgroups[0].uid;
    // AND IT COMES WITH A ROUTE OF ITS OWN, starting where the rider just said. A
    // group used to be a TAG and nothing else: adding one changed nothing a rider
    // could see, and giving it a road meant two steps in a different tab that
    // nothing on screen asked for.
    seedGroupRoute(g, place);
    closeNewGroup();
    // The new group cannot be assigned to anybody until the ride saves, which the
    // Riders tab says itself.
    ridersStale();
    renderRoutes();
    rebuildLayers();
    renderMarkers();
    markDirty();
    panTo(state.map, place.lngLat, 10);
  }

  function wireSubgroups() {
    const add = $("sg-add");
    if (!add) return;

    // A GROUP CANNOT BE MADE WITHOUT A STARTING POINT, so the button opens a form
    // rather than creating anything.
    add.addEventListener("click", openNewGroup);

    // BOUND DIRECTLY, because this button is in the page's own markup rather than
    // inside #sg-body: a delegated handler on a static element can never fire.
    const meetBtn = $("sg-meet-all");
    if (meetBtn) meetBtn.addEventListener("click", findMeet);

    // SESSION STATE AND NOT A RIDE FIELD, like corridorOn and ringOn: how far a
        // detour is worth is a question about the press being made, and it does not
        // survive a reload on purpose — the rider's own default is what a planner should
        // get on a ride they have just opened.
        //
        // `change` and not `input`: a number box fires on every keystroke, so typing
        // "120" would put state through 1 and then 12.
    const divert = $("sg-divert");
    if (divert) {
      divert.addEventListener("change", () => {
        // AN EMPTY BOX MEANS THE DEFAULT, NOT ZERO. `Number("")` is 0, which the clamp
        // below would lift to the one-mile floor, refusing every candidate on the
        // ride for a rider whose only act was to clear the field.
        const raw = divert.value.trim();
        const n = raw === "" ? NaN : Number(raw);
        // OUT OF RANGE IS PUT BACK IN THE BOX, not silently corrected on the way to the
        // server: a rider who typed 900 and got answers within 200 deserves to see
        // the number that was actually used.
        state.maxDivertMi = Number.isFinite(n) ? Math.min(200, Math.max(1, n)) : window.TB.maxDivertMi || 10;
        divert.value = String(state.maxDivertMi);
      });
    }

    // Delegated on the body, because every row is rebuilt by renderSubgroups and a
    // handler bound to a row would be thrown away with it.
    const body = $("sg-body");
    body.addEventListener("input", (e) => {
      const row = e.target.closest(".sg-row");
      if (!row) return;
      const g = subgroupByUid(row.dataset.sg);
      if (!g) return;
      if (e.target.classList.contains("sg-name")) {
        beginEdit("rename a group");
        g.name = e.target.value;
        // NOT renderRoutes() — that would rebuild the field being typed in and lose the
        // caret on every keystroke. The route pickers go stale for the length of the
        // edit, which nobody can see.
        markDirty();
      } else if (e.target.classList.contains("sg-color")) {
        beginEdit("recolor a group");
        g.color = e.target.value;
        markDirty();
      }
    });

    // The keyboard half of the drag handle, and the path that still works when the
    // SortableJS CDN does not. preventDefault because an arrow key that both moves
    // the row and scrolls the panel loses the row off the screen.
    body.addEventListener("keydown", (e) => {
      const grip = e.target.closest(".sg-drag");
      if (!grip) return;
      const dir = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
      if (!dir) return;
      e.preventDefault();
      const row = grip.closest(".sg-row");
      if (!row) return;
      const uidOfRow = row.dataset.sg;
      const from = state.meta.subgroups.findIndex((g) => g.uid === uidOfRow);
      if (from < 0) return;
      moveGroup(from, from + dir);
      // renderSubgroups() has replaced the focused button, so focus goes back to the
      // same GROUP's grip by uid, not by index, which is what just changed.
      const moved = body.querySelector('.sg-row[data-sg="' + CSS.escape(uidOfRow) + '"] .sg-drag');
      if (moved) moved.focus();
    });

    // TAKING A CANDIDATE IS DELEGATED ON #sg-meet-out, NOT ON #sg-body: the output is
    // its own static element, so a handler on the body would never see the click —
    // and the failure is a Take button that silently does nothing.
    const meetOut = $("sg-meet-out");
    if (meetOut) {
      meetOut.addEventListener("click", (e) => {
        if (e.target.classList.contains("sg-take")) takeMeet(e.target.dataset);
      });
    }

    body.addEventListener("click", (e) => {
      const row = e.target.closest(".sg-row");
      if (!row) return;
      const g = subgroupByUid(row.dataset.sg);
      if (!g) return;
      if (e.target.classList.contains("sg-del")) return removeSubgroup(g);
    });
  }

  // DELETING A GROUP UN-TAGS ITS ROUTES RATHER THAN DESTROYING THEM — the same
  // thing `set null` does server-side. A rider tidying up a group name must not
  // lose the road they planned.
  function removeSubgroup(g) {
    // THE MAIN GROUP CANNOT BE DELETED, and that one rule is what guarantees a ride
    // always has a group. Demote it first by dragging another group over it. The ×
    // is not rendered on it, so this is the backstop for a stale DOM.
    if (state.meta.subgroups[0] && state.meta.subgroups[0].uid === g.uid) return;
    beginEdit("remove a group");
    state.meta.subgroups = state.meta.subgroups.filter((x) => x.uid !== g.uid);
    state.routes.forEach((d) => {
      if (d.subgroupUid === g.uid) d.subgroupUid = null;
    });
    // Re-derived rather than repaired: the main group is whatever is first, and
    // reading it from the list keeps the two from ever disagreeing.
    state.meta.primarySubgroup = state.meta.subgroups[0].uid;
    if (state.meta.trunkSubgroup === g.uid) state.meta.trunkSubgroup = null;
    // renderRoutes() cascades into renderSubgroups() — see moveGroup.
    renderRoutes();
    rebuildLayers();
    markDirty();
  }

  // Asks the server where everybody should meet. The computation is pure geometry
    // and calls no router, so it is cheap enough to press repeatedly.
    //
    // NO GROUP ARGUMENT, which is #239 in one line: one meeting point for the ride.
    //
    // IT NEEDS A SAVED RIDE, the proposal being made against the STORED routes.
  async function findMeet() {
    const out = $("sg-meet-out");
    if (!state.rideId) {
      out.innerHTML =
        '<p class="sg-note">Save the ride first—a meeting point is worked out from the roads you have already planned.</p>';
      return;
    }
    out.innerHTML = '<p class="sg-note">Looking…</p>';
    const seq = ++meetSeq;
    // SAVE FIRST (#446). The proposer reads the STORED ride, its power included, so a
    // press made before the autosave lands is answered for the ride as it was: switch
    // to a bicycle, press, and get gas stations. saveNow() and not save(), which
    // cannot be awaited.
    if ((state.dirty || state.saving) && !(await saveNow())) {
      if (seq !== meetSeq) return;
      out.innerHTML =
        '<p class="sg-note">Could not save the ride just now, so there is nothing current to work a meeting point out from.</p>';
      return;
    }
    try {
      const res = await fetch("/api/rides/" + state.rideId + "/rendezvous", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ maxDivertMi: state.maxDivertMi }),
      });
      const data = await res.json();
      if (seq !== meetSeq) return;
      // A REFUSAL IS NOT A FAILURE AND MUST NOT READ AS ONE. The catch below used to
      // swallow this: the server answered 400 "unknown group" and the panel said
      // "could not work one out just now", which is what it says when the network
      // is down.
      if (!res.ok) {
        out.innerHTML = '<p class="sg-note">Could not work one out just now.</p>';
        return;
      }
      // HELD, because taking one group's meeting point re-renders the panel for the
      // groups still undecided, and the other answers have to survive the first
      // decision.
      state.meet = data;
      state.meetNote = "";
      out.innerHTML = meetAllHtml(data);
      showMeetPreview(out, data);
    } catch (err) {
      if (seq !== meetSeq) return;
      state.meet = null;
      state.meetNote = "";
      out.innerHTML = '<p class="sg-note">Could not work one out just now.</p>';
      showMeetPreview(out, null);
    }
  }

  /** Every candidate in the press, flattened in the order the sections render
   *  them, each tagged with its group. One list is what the map wants, and the
   *  running index is what pairs a dot with its row. */
  function meetFlat(data) {
    const out = [];
    for (const g of (data && data.groups) || []) {
      for (const c of g.candidates || []) out.push({ c, group: g.group, name: g.name });
    }
    return out;
  }

  /**
        * The candidates on the map, one numbered dot each, matching the rows.
        *
        * THE SAME MECHANISM THE PLACE SEARCH USES — `setSearchPreview` — rather than a
        * second kind of temporary marker, so the dots are already pressable and hover
        * both ways (#232). `label` is passed because the search's default accessible
        * name is "Add …".
        */
  function showMeetPreview(host, data) {
    if (!state.map) return;
    const flat = meetFlat(data);
    if (!flat.length) {
      if (state.previewOwner === "meet") {
        setSearchPreview(state.map, []);
        state.previewOwner = null;
      }
      return setMeetApproaches(state.map, []);
    }
    state.previewOwner = "meet";
    const rows = Array.from(host.querySelectorAll(".sg-meets li"));
    // EVERY GROUP'S CANDIDATES AT ONCE, EACH IN ITS OWN GROUP'S COLOR. They shipped
    // in $brand — the color most main groups are painted in — which made the dots
    // blue on a blue line. The joining group is the right one to borrow from, and
    // with three satellites the color is the only thing saying whose a dot is.
    setSearchPreview(
      state.map,
      flat.map(({ c, group, name }, i) => ({
        lngLat: [c.lng, c.lat],
        name: "Meeting point " + (i + 1),
        color: (subgroupByUid(group) || {}).color || null,
        num: i + 1,
        // The row's own headline fact, led by whose decision it is. Built here and not
        // in map-common.js so that file stays out of miles-versus-kilometers.
        tip: (name ? name + SEP : "") + meetTip(c),
        label: "Use meeting point " + (i + 1) + " for " + (name || "this group") + ", " + meetTip(c),
      })),
      // HOVERING THE DOT LIFTS ITS ROAD TOO: #232's rule is that a dot and its row
      // hover BOTH ways, and a rider running the pointer over three dots is asking
      // which road each one means.
      (i) => {
        rows.forEach((li, j) => li.classList.toggle("is-lit", j === i));
        highlightMeetApproaches(state.map, i);
      },
      // PRESSING THE DOT PRESSES THE ROW'S BUTTON, rather than repeating what takeMeet
      // does with the row's dataset — a second copy would drift.
      (i) => {
        const btn = rows[i] && rows[i].querySelector(".sg-take");
        if (btn) btn.click();
      },
    );
    rows.forEach((li, j) => {
      li.addEventListener("pointerenter", () => {
        highlightSearchPreview(state.map, j);
        highlightMeetApproaches(state.map, j);
      });
      li.addEventListener("pointerleave", () => {
        highlightSearchPreview(state.map, null);
        highlightMeetApproaches(state.map, null);
      });
    });
    drawMeetApproaches(flat);
  }

  // THE ROADS THE JOINING GROUPS WOULD ACTUALLY RIDE, drawn from what the proposal
    // already returned. FETCHED BY THE SERVER, NOT HERE: it routes them anyway to
    // measure each approach against the group's fuel range, so asking again would pay
    // Google twice and let the drawing disagree with the number that filtered.
    //
    // ONE ROAD PER CANDIDATE, in the joining group's color; `group` is the flat index
    // the hover pairs on. THIS IS THE COMPARISON, not decoration.
  function drawMeetApproaches(flat) {
    if (!state.map) return;
    const paths = [];
    flat.forEach(({ c, group }, i) => {
      if (c.approach && c.approach.length > 1) {
        paths.push({ path: c.approach, group: i, color: (subgroupByUid(group) || {}).color || null });
      }
    });
    setMeetApproaches(state.map, paths);
  }

  /** One line of what a candidate costs, shared by the row and its dot. */
  function meetTip(c) {
    // `mi` IS THE EXTRA OVER A GROUP'S CHEAPEST WAY OF JOINING (#370), so a zero is a
    // group at its cheapest and not a group sent nowhere.
    const worst = (c.diverts || []).filter((d) => !d.onRoute && d.mi > 0).sort((a, b) => b.mi - a.mi)[0];
    return (
      (c.name ? c.name + SEP : "") +
      (worst ? "+" + worst.mi + " mi at worst" : "nobody goes out of their way") +
      SEP +
      c.sharedPct +
      "% ridden together"
    );
  }

  // EVERY ONE OF THESE NAMES THE THING THE PLANNER SHOULD DO NEXT. The set before
  // #239 named the app's internal state instead — "there are no shared routes yet"
  // is true, unhelpful, and describes what the planner pressed the button to get.
  const MEET_REASONS = {
    "one-group": "Add a second group—a meeting point needs at least two starting places.",
    // ONE ENTRY FOR no-routes. The route rename folded "no-days" into this key and
        // left both lines, and in an object literal the later one wins silently.
        // ITS OWN MESSAGE, because "nowhere works" sent the planner hunting for a
        // geometry problem in a ride whose real state was that nobody had drawn a road.
        // NAMES THE GROUP, the same reason firstIssue() renders `route 2`.
    "no-routes": "Plan the main group’s route to the destination first—that is the road a meeting point sits on.",
    // A REAL ANSWER, not a failure. Groups approaching a destination from opposite
    // sides have nowhere sensible to meet short of it.
    "none-viable":
      "No meeting point works without sending somebody a long way round. Check that every group’s route ends at the same place.",
  };

  /**
        * The whole answer: one section per joining group, in the order the server
        * proposed for them. A SECTION EACH RATHER THAN ONE LIST — one press answers the
        * whole question and the decisions are knocked down one at a time, and a blended
        * list could not say which group a row was for.
        *
        * A group already carrying a chosen point is still re-proposed for.
        */
  function meetAllHtml(data) {
    const groups = data.groups || [];
    // THE RIDE-WIDE REFUSALS ARE STILL RIDE-WIDE, and they are checked FIRST:
    // nothing is proposed for anybody when there is one group or no routes, so those
    // are said once at the top. This branch is the one that names the main group.
    if (data.reason) {
      let msg = MEET_REASONS[data.reason] || MEET_REASONS["none-viable"];
      // The server names the main group where it has one, so the line reads "Plan
      // Oakland's route…" rather than making the planner work out which it means.
      if (data.reason === "no-routes" && data.group) {
        msg = "Plan " + esc(data.group) + "'s route to the destination first—that is the road a meeting point sits on.";
      }
      return '<p class="sg-note">' + msg + "</p>";
    }
    if (!groups.length) return '<p class="sg-note">' + MEET_REASONS["none-viable"] + "</p>";
    let n = 0;
    return groups
      .map((g) => {
        const color = (subgroupByUid(g.group) || {}).color || "";
        const head =
          '<h4 class="sg-meet-head">' +
          '<span class="sg-meet-swatch" style="background:' +
          esc(color) +
          '"></span>' +
          esc(g.name || "Group") +
          " joins here</h4>";
        const body = meetResultHtml(g, n);
        // The running number pairs a row with its dot and runs across the WHOLE press
        // rather than per section: the dots share one map, so two groups numbering
        // from 1 would put two number 1s on the same road.
        n += (g.candidates || []).length;
        return '<section class="sg-meet-group" data-sg="' + esc(g.group) + '">' + head + body + "</section>";
      })
      .join("");
  }

  function meetResultHtml(data, base) {
    if (data.candidates.length && data.note === "out-of-range") {
      // NAMES THE COMPROMISE: these stations are real and on the road, and what they
      // are not is reachable on the tank somebody arrives with.
      return (
        '<p class="sg-note">No ' +
        stationWord() +
        " both groups can reach on one tank—these need a fuel stop first:</p>" +
        meetListHtml(data.candidates, data.group, base)
      );
    }
    if (data.candidates.length && data.note === "no-gas") {
      // SAYS WHICH KIND IT GAVE, which is why the fallback is allowed: a stretch with
      // no station is ordinary on a rural road, and a rider who asked for a
      // forecourt and got a mile marker has to be told.
      return (
        '<p class="sg-note">No ' +
        stationWord() +
        " on the stretch everyone can reach—these are the best spots on the road:</p>" +
        meetListHtml(data.candidates, data.group, base)
      );
    }
    if (!data.candidates.length) {
      // PER GROUP NOW, so it names the group rather than the ride: with three
      // satellites, two of which have somewhere to meet, "no meeting point works"
      // said once at the top would be false about the ride.
      return '<p class="sg-note">Nowhere works for this group without a long way round.</p>';
    }
    return meetListHtml(data.candidates, data.group, base);
  }

  function meetListHtml(candidates, groupUid, base) {
    // The badge takes the group's color because the badge IS the pairing: the dot on
    // the map carries the same number, and with three groups proposing at once the
    // number alone is ambiguous. Inline, there being no class for an arbitrary hex.
    const color = (subgroupByUid(groupUid) || {}).color || "";
    return (
      '<ul class="sg-meets">' +
      candidates
        .map(
          (c, i) =>
            '<li data-n="' +
            (base + i) +
            '">' +
            '<span class="sg-meet-num" style="background:' +
            esc(color) +
            '">' +
            (base + i + 1) +
            "</span>" +
            '<button type="button" class="sg-take" data-lat="' +
            c.lat +
            '" data-lng="' +
            c.lng +
            '" data-along="' +
            c.alongM +
            // WHICH GROUP IS JOINING, carried on the button: the row IS the decision,
            // and looking the group up again on press is a second chance to disagree.
            '" data-group="' +
            esc(groupUid || "") +
            '"' +
            // The name rides along for the same reason.
            (c.name ? ' data-name="' + esc(c.name) + '"' : "") +
            ">Use this</button>" +
            '<span class="sg-meet-fact">' +
            (c.name
              ? "<strong>" + esc(c.name) + "</strong>" + (c.address ? SEP + esc(shortAddress(c.address)) : "") + SEP
              : "") +
            // WHAT IT COSTS EACH GROUP BY NAME. One number for the worst-hit group
            // would be the honest headline and an unreadable one — the planner cannot
            // tell whose it is, which is what #67 asks them to see before choosing.
            costPerGroup(c) +
            SEP +
            c.sharedPct +
            "% of the way still to ride together" +
            "</span>" +
            "</li>",
        )
        .join("") +
      "</ul>"
    );
  }

  // Google returns a full postal address and the panel is 380px wide. The street
  // and the town tell two forecourts of the same brand apart; the state and the
  // postcode are the parts a rider already knows.
  function shortAddress(a) {
    return String(a).split(",").slice(0, 2).join(",").trim();
  }

  // "on their way" rather than "+0 mi" for a group whose road already passes
  // through the point: zero extra miles is the arithmetic, and what it MEANS is
  // that this is not a detour for them at all — the answer a planner most wants
  // and the one a column of zeroes would bury.
  function costPerGroup(c) {
    return (c.diverts || [])
      .map((d) => {
        const g = subgroupByUid(d.group);
        const name = g ? g.name : "a group";
        // A zero that is not on-route is this group's cheapest way of joining — still a
        // road to ride, so not "on their way", and not a detour either.
        return esc(name) + (d.onRoute ? " on their way" : d.mi > 0 ? " +" + d.mi + " mi" : " their shortest way in");
      })
      .join(SEP);
  }

  // ACCEPTING A PROPOSAL PUTS THE MEETING POINT ON EVERY GROUP'S ROUTE, THE MAIN
    // GROUP'S INCLUDED — theirs is the road it was found on.
    //
    // INSERTED BEFORE EACH GROUP'S LAST POINT, not appended: the last point is the
    // destination, so appending would route past the meeting point and back to it.
    //
    // THE MAIN GROUP IS PLACED BY DISTANCE AND EVERY OTHER GROUP BY POSITION.
    // Second-to-last was the rule for all of them, true of a joining group and false
    // of the main one, whose route has stops all along it — the meet landed after
    // every stop the rider had planned. `alongM` is threaded through the response
    // and placeMeetOnMain walks the strand back to a route and a slot.
    //
    // GOES THROUGH addPoint LIKE EVERY OTHER POINT. The prebuilt carries `meet`,
    // which is still only a LABEL — junctions() derives the boundary from the route
    // list and reads no role. Cutting the routes is cutSharedStretch.
  /**
         * Where the meeting point goes on the main group's own road.
         *
         * THE MAIN GROUP HAS A ROUTE THE POINT WAS MEASURED AGAINST, so the response
         * says how far along it the meet is — and a route with stops on it needs that
         * number, because "before the last point" put a meeting point 200 miles up the
         * road after every stop the rider had planned.
         *
         * THE STRAND, NOT THE GROUP'S OWN ROUTES: `alongM` is measured along the same
         * concatenation the server built. NULL WHEN THERE IS NO DISTANCE TO USE, and
         * the caller falls back to the position rule.
         */
  function placeMeetOnMain(alongM) {
    const uid = state.meta.subgroups[0] && state.meta.subgroups[0].uid;
    if (!uid || !Number.isFinite(alongM)) return null;
    // ACTIVE ROUTES ONLY, matching the server: a losing alternate is not a road
    // anybody is riding.
    const active = ALT.activeRoutes(state.routes);
    const strand = active.filter((d) => !d.subgroupUid || d.subgroupUid === uid);
    const place = DIST.placeAlongStrand(strand, alongM);
    if (!place) return null;
    const route = strand[place.index];
    const routeIndex = state.routes.indexOf(route);
    if (routeIndex < 0 || route.points.length === 0) return null;
    return { uid, routeIndex, at: place.at };
  }

  function takeMeet(d) {
    const lat = Number(d.lat);
    const lng = Number(d.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    const alongM = Number(d.along);

    // THE ONE GROUP THIS ROW IS ABOUT, and its LAST route by index. ONE GROUP, NOT
    // ALL OF THEM: taking group 2's meeting point must not drop a point on group 3's
    // road, which is still undecided. A group with no route of its own is skipped.
    const lastOf = new Map();
    state.routes.forEach((route, i) => {
      if (route.subgroupUid && route.subgroupUid === d.group) lastOf.set(route.subgroupUid, i);
    });

    // THE MAIN GROUP IS PLACED BY DISTANCE, EVERY OTHER GROUP BY POSITION, which is
    // the shape of what is known rather than an inconsistency: `alongM` is measured
    // along the MAIN group's strand and means nothing on anybody else's road.
    const mainPlace = placeMeetOnMain(alongM);
    if (mainPlace) lastOf.delete(mainPlace.uid);
    if (lastOf.size === 0 && !mainPlace) return;

    const names = [];
    const placed = [];
    // BACK TO FRONT, so an insert never moves an index still to be used. These routes
    // are distinct so either order would survive, but reverse is the habit that keeps
    // the multi-route paths in this file correct.
    const targets = [...lastOf.entries()];
    if (mainPlace) targets.push([mainPlace.uid, mainPlace.routeIndex]);
    targets.sort((a, b) => b[1] - a[1]);
    const routed = [];
    for (const [uidOfGroup, routeIndex] of targets) {
      const route = state.routes[routeIndex];
      if (!route || route.points.length === 0) continue;
      const g = subgroupByUid(uidOfGroup);
      // NAMED AFTER THE STATION where there is one, so the route list reads "Shell"
      // rather than a row every group has three of. The `meet` role says what it is
      // FOR; the name says where it is.
      const pt = newPoint(lng, lat, d.name || "Meeting point", d.address);
      // `gas` alongside `meet` when it is a forecourt: the fuel overlay reads that role
      // to decide where a tank refills.
      // A pedal ride is never offered a station, and has no role to add if it were.
      const role = fuelRole();
      pt.roles = d.name && role ? ["meet", role] : ["meet"];
      // NEVER BEFORE THE FIRST POINT. A joining group contributes a STARTING POINT and
      // nothing else, so its route is routinely one point long — and `points.length -
      // 1` is 0 there, which put the meeting point ahead of where the group sets off
      // and made elapsedToPointS() return 0.
      const at =
        mainPlace && uidOfGroup === mainPlace.uid ? Math.max(1, mainPlace.at) : Math.max(1, route.points.length - 1);
      routed.push(addPoint(lng, lat, pt.name, routeIndex, pt, at));
      // THE POINT'S OWN uid RIDES ALONG, and everything downstream resolves the index
      // from it rather than trusting `at`: addPoint clamps the slot to the route's
      // length, so `at` is where the point was ASKED to go. A uid is the identity
      // that survives every edit in this file.
      placed.push({ uid: uidOfGroup, routeIndex, at, puid: pt.uid });
      if (g) names.push(g.name);
    }

    // THIS GROUP'S CANDIDATES GO AND EVERYBODY ELSE'S STAY. The decision just made
    // is done, but the groups still undecided are the whole reason a press answers
    // everybody at once.
    const out = $("sg-meet-out");
    if (state.meet) {
      state.meet = { ...state.meet, groups: (state.meet.groups || []).filter((g) => g.group !== d.group) };
    }
    const rest = (state.meet && state.meet.groups) || [];
    // IN STATE, NOT ONLY IN THE DOM: this panel is rebuilt out from under us the
    // moment a departure moves.
    state.meetNote =
      '<p class="sg-note">Added to ' +
      esc(names.reverse().join(", ")) +
      "—they now ride through it. Working out departure times…</p>";
    out.innerHTML = state.meetNote + (rest.length ? meetAllHtml(state.meet) : "");
    showMeetPreview(out, state.meet);

    // WAITS FOR THE REAL ROADS. Every leg here is a straight placeholder until the
    // Routes responses land, and syncing to a straight-line duration would set every
    // time to a number that is about to change. The one caller that awaits addPoint.
    Promise.all(routed).then(() => {
      // The remaining groups' sections are re-rendered with the result rather than
      // replaced by it. `$("sg-meet-out")` IS RE-READ rather than closed over, which
      // is the form that survives it being replaced on every render again.
      const sync = syncDeparturesToMeet(placed);
      // THE SHARED STRETCH BECOMES ITS OWN ROUTE, after the sync rather than before it
      // because the sync addresses routes by index and this changes them. It also
      // needs the arrival the sync worked out.
      state.meetNote = '<p class="sg-note">' + sync.note + cutSharedStretch(placed, sync.arrival) + "</p>";
      const host = $("sg-meet-out");
      if (!host) return;
      host.innerHTML = state.meetNote + (rest.length ? meetAllHtml(state.meet) : "");
      showMeetPreview(host, state.meet);
    });
  }

  /**
        * Set every sub-group's departure so they reach the meeting point when the main
        * group does.
        *
        * THE MAIN GROUP'S CLOCK IS THE ONE THAT HOLDS, which is why `time_anchor` needs
        * no control, so this never moves the main group's route.
        *
        * ARITHMETIC ON THE STORED VALUE, WITH NO ZONE ANYWHERE. `startAt` is a wall
        * clock carried as UTC, so adding seconds stays in the same representation. Do
        * not reach for a local Date here.
        */
  function syncDeparturesToMeet(placed) {
    const mainUid = state.meta.subgroups[0] && state.meta.subgroups[0].uid;
    const main = placed.find((p) => p.uid === mainUid);
    if (!main) return { note: "They now ride through it.", arrival: null };

    const mainRoute = state.routes[main.routeIndex];
    const mainAt = meetIndex(mainRoute, main);
    const mainStart = mainRoute && routeStartS(mainRoute);
    // NOTHING TO SYNC TO, said rather than silently skipped: an undated main route is
    // the ordinary state of a ride nobody has dated, and a rider who watched three
    // departure times not change deserves to know it was this and not a failure.
    if (mainStart == null) {
      return {
        note:
          "They now ride through it. Give " +
          esc(subgroupName(mainUid)) +
          "’s route a date and time to line the other groups up with it.",
        arrival: null,
      };
    }
    const mainToMeet = mainAt == null ? null : elapsedToPointS(mainRoute, mainAt);
    if (mainToMeet == null) return { note: "They now ride through it.", arrival: null };
    const arrival = mainStart + mainToMeet;

    // ITS OWN UNDO STEP. This lands a second or two after the inserts, when the
    // Routes responses do, and folding it into the last one would make a single undo
    // take back a departure time the rider had already read.
    beginEdit("sync departures");
    const moved = [];
    for (const p of placed) {
      if (p.uid === mainUid) continue;
      const route = state.routes[p.routeIndex];
      const at = meetIndex(route, p);
      const toMeet = at == null ? null : elapsedToPointS(route, at);
      if (toMeet == null) continue;
      // Seconds are dropped so a rider is given a departure on the minute. Rounding
      // DOWN, because the alternative is telling somebody to leave after the moment
      // they had to.
      const departS = Math.floor((arrival - toMeet) / 60) * 60;
      const wasS = routeStartS(route);
      route.startAt = new Date(departS * 1000).toISOString();
      // THE GROUP'S EARLIER ROUTES COME WITH IT, by the SAME DELTA, which preserves
      // the gaps: solving each earlier route backwards would mean deciding how long a
      // night is, which is already in the rider's dates. An undated route is skipped.
      if (wasS != null) shiftEarlierRoutes(p.uid, p.routeIndex, departS - wasS);
      moved.push(subgroupName(p.uid) + " " + fmtMoment(departS));
    }
    // refreshDerived() syncs every route's end from its new start, so the ends follow
    // without this touching endAt.
    renderRoutes();
    refreshDerived();
    markDirty();
    if (!moved.length) return { note: "They now ride through it.", arrival: arrival };
    return {
      note: "Everyone arrives at " + fmtMoment(arrival) + ". Leaving: " + esc(moved.join(SEP)) + ".",
      arrival: arrival,
    };
  }

  /**
      * Where the meeting point actually landed in a route.
      *
      * BY uid, NEVER BY THE SLOT IT WAS ASKED FOR. `addPoint` clamps its `at` to the
      * route's length, so a request to insert at 3 into a two-point route lands at 2,
      * and both readers of this number are silently off by one when that happens.
      */
  function meetIndex(route, p) {
    if (!route) return null;
    const i = route.points.findIndex((pt) => pt.uid === p.puid);
    return i < 0 ? null : i;
  }

  /**
        * Move a group's routes BEFORE `routeIndex` by `deltaS` seconds. Its own routes
        * only — a shared route belongs to the main group's clock. `endAt` is left
        * alone: refreshDerived() re-derives it from the start a moment later.
        */
  function shiftEarlierRoutes(groupUid, routeIndex, deltaS) {
    if (!deltaS) return;
    for (let i = 0; i < routeIndex && i < state.routes.length; i++) {
      const d = state.routes[i];
      if (d.subgroupUid !== groupUid) continue;
      const s = routeStartS(d);
      if (s == null) continue;
      d.startAt = new Date((s + deltaS) * 1000).toISOString();
    }
  }

  /**
        * Cut the shared stretch out of the main group's route and make it a route of
        * its own, ridden by everybody.
        *
        * THE TAIL IS UNTAGGED, WHICH IS THE WHOLE POINT — an untagged route is ridden
        * by everyone, so this turns "the main group's road, which the others somehow
        * join" into #67's structure: one approach per group, then a shared route.
        * `junctions()` derives a MEET at that boundary with no column and no flag.
        *
        * IT GOES AFTER THE LAST APPROACH, NOT AFTER THE ROUTE IT WAS CUT FROM.
        * `strandOf` builds a strand in position order, so a shared route ahead of a
        * joining group's approach puts the ride home before the ride out — and the main
        * group's route is routinely first, so the naive splice is wrong in the ordinary
        * case.
        *
        * IT STARTS AT THE ARRIVAL, NOT THE NEXT MORNING, the opposite of
        * `splitRouteHere`: everybody meets and rides on.
        *
        * ITS OWN UNDO STEP. Returns the sentence for the note, or "" when there was
        * nothing to cut, which is ordinary rather than a failure.
        */
  function cutSharedStretch(placed, arrival) {
    const mainUid = state.meta.subgroups[0] && state.meta.subgroups[0].uid;
    const main = placed.find((p) => p.uid === mainUid);
    if (!main) return "";
    // OBJECTS, RESOLVED ONCE, BEFORE ANY SPLICE. Everything below inserts routes,
    // which moves every index after the insert, and `placed` holds the indices as
    // they were. Holding the route OBJECT is the only form that survives two cuts in
    // one press — the same reason meetIndex() resolves a point by uid.
    const held = placed.map((p) => ({ p: p, route: state.routes[p.routeIndex] || null })).filter((h) => h.route);

    const mainRoute = state.routes[main.routeIndex];
    const i = mainRoute ? meetIndex(mainRoute, main) : null;
    // NOTHING AFTER THE MEET IS NOT AN ERROR: canSplitAt refuses the last point, and
    // a main group whose route ends at the meeting point has no shared stretch. THE
    // JOINING TAILS ARE STILL CUT IN THAT CASE, which is why this is a branch rather
    // than an early return.
    if (i == null || !SPLIT.canSplitAt(mainRoute, i)) {
      // GUARD BEFORE beginEdit, like every other refusal in this file: with nothing to
      // cut — the ordinary shape — an unconditional beginEdit pushes an undo step for
      // nothing.
      if (!held.some((h) => h.p.uid !== mainUid && splittableAtMeet(h))) return "";
      beginEdit("split at the meeting point");
      return cutJoiningTails(held, mainUid);
    }
    if (state.routes.length >= MAX_ROUTES) {
      return (
        " The shared stretch is still part of " +
        esc(routeLabel(state.routes.indexOf(mainRoute))) +
        "—the ride is at its route limit."
      );
    }

    const r = state.routes.indexOf(mainRoute);
    const route = mainRoute;
    beginEdit("split at the meeting point");
    const cut = SPLIT.splitRouteAt(route, i, uid);

    // Everybody rides it. This is the one line that makes the cut worth making.
    cut.second.subgroupUid = null;
    cut.second.title = "Together from " + (route.points[i].name || "the meeting point");

    // A COLOR THAT IS NOT ITS NEIGHBOR'S, the same rule splitRouteHere follows.
    const used = new Set(state.routes.map((d) => d.color));
    cut.second.color =
      ROUTE_COLORS.find((c) => !used.has(c)) || ROUTE_COLORS[state.routes.length % ROUTE_COLORS.length];

    state.routes.splice(r, 1, cut.first);
    syncEnd(cut.first);
    if (arrival != null) cut.second.startAt = new Date(arrival * 1000).toISOString();

    // AFTER THE LAST APPROACH: every placed route is an approach to this meeting
    // point. The indices are re-read from the array rather than taken from `placed`,
    // the splice above having moved everything past `r`.
    let after = r;
    for (const h of held) {
      const at = state.routes.indexOf(h.route);
      if (at > after) after = at;
    }
    state.routes.splice(after + 1, 0, cut.second);
    // THE ACTIVE ROUTE IS AN INDEX, so inserting ahead of it moves what it points at.
    // `splitRouteHere` gets away with not doing this because it finishes with
    // goToRoute(); this deliberately does not move the rider's attention, so the
    // index has to be carried across by hand.
    if (state.active > after) state.active += 1;

    // AND EVERY JOINING GROUP THAT DREW PAST THE MEETING POINT: an approach has to
    // END there, or the group rides past the place they were told to wait.
    const tails = cutJoiningTails(held, mainUid);

    renderRoutes();
    rebuildLayers();
    renderMarkers();
    refreshDerived();
    markDirty();
    return " The road after it is now a shared route everybody rides." + tails;
  }

  /**
        * End every joining group's approach AT the meeting point, keeping whatever they
        * had drawn past it. Normally there is nothing to do; this exists for a planner
        * who drew their own destination.
        *
        * **NOTHING IS DELETED**: the road past the meet is usually redundant, but
        * "usually" is a judgment about somebody else's plan and a silent delete cannot
        * be undone by looking at the screen. It becomes a route of that group's own.
        *
        * **BACK TO FRONT**, so an insert never moves an index still to be used.
        */
  /** Whether this group drew road PAST the meeting point. The ordinary answer is
   *  no: by the time the meet is added their route is two points. */
  function splittableAtMeet(h) {
    const i = meetIndex(h.route, h.p);
    return i != null && SPLIT.canSplitAt(h.route, i);
  }

  function cutJoiningTails(held, mainUid) {
    const names = [];
    const targets = held
      .filter((h) => h.p.uid !== mainUid)
      .map((h) => ({ h: h, at: state.routes.indexOf(h.route) }))
      .filter((t) => t.at >= 0)
      .sort((a, b) => b.at - a.at);

    for (const t of targets) {
      if (state.routes.length >= MAX_ROUTES) break;
      const route = t.h.route;
      const i = meetIndex(route, t.h.p);
      // The ordinary outcome: their approach already ends at the meeting point.
      if (i == null || !SPLIT.canSplitAt(route, i)) continue;
      const cut = SPLIT.splitRouteAt(route, i, uid);
      // THEIR OWN, not shared: this is a road one group drew and nobody else agreed to
      // ride. Inheriting the approach's group keeps it out of everybody else's strand.
      cut.second.subgroupUid = route.subgroupUid;
      cut.second.color = route.color;
      cut.second.title = "";
      state.routes.splice(t.at, 1, cut.first, cut.second);
      syncEnd(cut.first);
      if (state.active > t.at) state.active += 1;
      const g = subgroupByUid(route.subgroupUid);
      if (g) names.push(g.name);
    }
    if (!names.length) return "";
    return (
      " " +
      esc(names.reverse().join(SEP)) +
      (names.length === 1 ? " had road" : " had roads") +
      " drawn past the meeting point, kept as a separate route—delete it if they are riding the shared one."
    );
  }

  const subgroupName = (uid) => {
    const g = subgroupByUid(uid);
    return g ? g.name : "that group";
  };

  /**
      * The dialog's own events, bound once when it is built.
      *
      * The destination search is `openNewGroup()`'s in shape: a 300ms debounce, the
      * MIN_QUERY floor, a `seq` counter so a slow response for an old query cannot
      * overwrite a fast one, and numbered rows with matching dots on the map.
      */
  function wireSplitDialog(el) {
    const close = () => {
      if (typeof el.close === "function" && el.open) el.close();
      else el.removeAttribute("open");
    };
    const destField = el.querySelector(".split-dest");
    const hitList = el.querySelector(".split-hits");
    // Escape closes a <dialog> without going through close(), so the dots are
    // cleared on the dialog's own event.
    el.addEventListener("close", clearPickDots);
    let hits = [];
    let seq = 0;
    let timer = null;

    el.querySelector(".split-group").addEventListener("change", () => renderSplitPicks(el));
    el.querySelector(".split-name").addEventListener("input", () => refreshSplitGo(el));
    el.querySelector(".rider-picks").addEventListener("change", () => refreshSplitGo(el));
    el.querySelector("[data-split-cancel]").addEventListener("click", close);

    destField.addEventListener("input", () => {
      // Typing invalidates a pick: the field no longer names the place whose
      // coordinates are held.
      el.dataset.dest = "";
      refreshSplitGo(el);
      clearTimeout(timer);
      const q = destField.value.trim();
      if (q.length < MIN_QUERY) {
        hitList.hidden = true;
        clearPickDots();
        return;
      }
      timer = setTimeout(async () => {
        const mine = ++seq;
        const found = await nameSearch(q).catch(() => []);
        if (mine !== seq) return;
        hits = found || [];
        clearPickDots();
        hitList.innerHTML = hits.length
          ? hits
              .map(
                (h, n) =>
                  '<li><button type="button" class="split-hit" data-i="' +
                  n +
                  '">' +
                  hitNumHtml(n + 1) +
                  esc(h.name) +
                  (h.address ? ' <span class="split-ctx">' + esc(h.address) + "</span>" : "") +
                  "</button></li>",
              )
              .join("")
          : '<li class="split-empty">No matches on screen—zoom out to search wider.</li>';
        hitList.hidden = false;
        previewRows(
          Array.from(hitList.querySelectorAll(".split-hit")),
          hits.map((h) => ({ lngLat: h.lngLat, name: h.name, label: "Go to " + h.name })),
          "pick",
        );
      }, 300);
    });

    hitList.addEventListener("click", async (e) => {
      const btn = e.target.closest(".split-hit");
      if (!btn) return;
      const h = hits[Number(btn.dataset.i)];
      if (!h) return;
      const picked = { lngLat: h.lngLat, name: h.name, address: h.address };
      destField.value = picked.name;
      el.dataset.dest = JSON.stringify(picked);
      hitList.hidden = true;
      clearPickDots();
      refreshSplitGo(el);
    });

    el.querySelector("[data-split-go]").addEventListener("click", async (e) => {
      const r = Number(el.dataset.route);
      const i = Number(el.dataset.i);
      const route = state.routes[r];
      const rr = routeRidersOf(route);
      if (!route || !rr) return close();
      const riderIds = [...el.querySelectorAll(".rider-picks input:checked")].map((x) => Number(x.value));
      let groupUid = el.querySelector(".split-group").value;
      // A NEW GROUP IS MINTED BEFORE THE SAVE, because the save is what creates it:
      // reconcileSubgroups matches on the uid this file holds. Never promoted —
      // taking subgroups[0] from underneath the ride would re-point every
      // meeting-point proposal at a road nobody planned.
      if (!groupUid) {
        const name = el.querySelector(".split-name").value.trim();
        const g = {
          uid: uid(),
          name: name || "Group " + (state.meta.subgroups.length + 1),
          color: ROUTE_COLORS[state.meta.subgroups.length % ROUTE_COLORS.length],
        };
        state.meta.subgroups.push(g);
        state.meta.primarySubgroup = state.meta.subgroups[0].uid;
        groupUid = g.uid;
        ridersStale();
      }
      const choice = {
        groupUid: groupUid,
        riderIds: riderIds,
        onRoute: rr.riderIds || [],
        destination: JSON.parse(el.dataset.dest),
      };
      const btn = e.target;
      btn.disabled = true;
      btn.textContent = "Splitting…";
      const result = splitGroupOffAt(r, i, choice);
      if (!result) {
        btn.textContent = "Split";
        refreshSplitGo(el);
        return;
      }
      close();
      btn.textContent = "Split";
      // The road is drawn and undoable either way; only the rider record can fail on
      // its own, and a rider told nothing would read the split as done.
      const ok = await writeSplitRiders(result, choice);
      if (!ok)
        toast("The split is drawn, but who rides it could not be saved—try the riders pill on those routes", true);
    });
  }

  /**
        * The split dialog, built once and appended to `<body>`.
        *
        * A DIALOG FOR THE SAME REASON THE RIDER PICKER IS ONE: three questions — who
        * leaves, which of them, where they are going — and a 380px drawer row has
        * nowhere to put that. Both buttons carry `.btn` because the panel's own rules
        * are nested inside `.builder-panel` and `showModal()` needs the top layer.
        *
        * THE GROUP LIST COMES FROM THE SERVER, NOT `state.meta.subgroups` — only the
        * server's carries the numeric id `route_riders.subgroup_id` needs.
        */
  function splitGroupDialog() {
    let el = $("tb-split");
    if (el) return el;
    el = document.createElement("dialog");
    el.id = "tb-split";
    el.className = "modal";
    el.setAttribute("aria-labelledby", "tb-split-title");
    el.innerHTML =
      '<h2 id="tb-split-title"></h2>' +
      '<div class="modal-body">' +
      '<p class="modal-lede"></p>' +
      '<label class="split-lab" for="tb-split-group">Who is leaving?</label>' +
      '<select id="tb-split-group" class="split-group"></select>' +
      '<input class="split-name" id="tb-split-name" type="text" maxlength="80" autocomplete="off"' +
      ' data-1p-ignore placeholder="Name for the new group" aria-label="Name for the new group" hidden>' +
      '<ul class="rider-picks"></ul>' +
      '<p class="split-warn" hidden></p>' +
      '<label class="split-lab" for="tb-split-dest">Where are they headed?</label>' +
      '<input class="split-dest" id="tb-split-dest" type="text" autocomplete="off" data-1p-ignore' +
      ' spellcheck="false" placeholder="Town, address or place">' +
      '<ul class="split-hits" hidden></ul>' +
      "</div>" +
      '<div class="modal-error-acts">' +
      '<button type="button" class="btn btn-quiet" data-split-cancel>Cancel</button>' +
      '<button type="button" class="btn" data-split-go disabled>Split</button>' +
      "</div>";
    document.body.appendChild(el);
    wireSplitDialog(el);
    return el;
  }

  /**
      * Open the split dialog on a stop. Only riders who are ON this stretch are
      * offered, and the group picker prefills from `lastRiders` — the people who last
      * rode as that group. Editable afterwards, which covers the one or two who carry
      * on rather than going home with their own lot.
      */
  function openSplitGroup(r, i) {
    const route = state.routes[r];
    const rr = routeRidersOf(route);
    const roster = (state.routeRiders && state.routeRiders.riders) || [];
    if (!route || !rr || roster.length < 2) return;
    const el = splitGroupDialog();
    el.dataset.route = r;
    el.dataset.i = i;
    const stop = route.points[i];
    el.querySelector("#tb-split-title").textContent = "Split a group off at " + (stop.name || "this stop");
    el.querySelector(".modal-lede").textContent =
      "They ride on from here to somewhere of their own. Everyone else carries on as planned.";
    const mainUid = state.meta.subgroups[0] && state.meta.subgroups[0].uid;
    el.querySelector(".split-group").innerHTML =
      state.meta.subgroups
        .filter((g) => g.uid !== mainUid)
        .map((g) => '<option value="' + esc(g.uid) + '">' + esc(g.name) + "</option>")
        .join("") + '<option value="">A new group…</option>';
    el.querySelector(".split-name").value = "";
    el.querySelector(".split-dest").value = "";
    el.querySelector(".split-hits").hidden = true;
    el.dataset.dest = "";
    renderSplitPicks(el);
    if (typeof el.showModal === "function") {
      if (!el.open) el.showModal();
    } else {
      el.setAttribute("open", "");
    }
    el.querySelector(".split-group").focus();
  }

  /** The rider list, re-drawn whenever the chosen group changes. Ticks come from
   *  `lastRiders`; the list is who is on the route. */
  function renderSplitPicks(el) {
    const route = state.routes[Number(el.dataset.route)];
    const rr = routeRidersOf(route);
    const roster = (state.routeRiders && state.routeRiders.riders) || [];
    const onRoute = new Set((rr && rr.riderIds) || []);
    const uid = el.querySelector(".split-group").value;
    const g = (state.routeRiders.groups || []).find((x) => x.uid === uid);
    const pre = new Set((g && g.lastRiders) || []);
    el.querySelector(".rider-picks").innerHTML = roster
      .filter((m) => onRoute.has(m.riderId))
      .map(
        (m) =>
          '<li><label><input type="checkbox" value="' +
          m.riderId +
          '"' +
          (pre.has(m.riderId) ? " checked" : "") +
          "> " +
          esc(m.displayName) +
          "</label></li>",
      )
      .join("");
    el.querySelector(".split-name").hidden = uid !== "";
    refreshSplitGo(el);
  }

  /** Everything the Split button waits for, in one place, so the reason a rider
   *  cannot press it is always the one shown beside the list. */
  function refreshSplitGo(el) {
    const route = state.routes[Number(el.dataset.route)];
    const rr = routeRidersOf(route);
    const onRoute = (rr && rr.riderIds) || [];
    const picked = [...el.querySelectorAll(".rider-picks input:checked")].map((x) => Number(x.value));
    const uid = el.querySelector(".split-group").value;
    const named = uid !== "" || el.querySelector(".split-name").value.trim() !== "";
    const dest = el.dataset.dest !== "";
    const okRiders = SPLIT.canSplitRiders(onRoute, picked);
    const warn = el.querySelector(".split-warn");
    // EVERY GROUP KEEPS A RIDER, THE ONE CARRYING ON INCLUDED, and the reason is
    // stated in place rather than as a toast after a press that does nothing.
    if (picked.length && !okRiders) {
      warn.textContent =
        picked.length >= onRoute.length
          ? "Somebody has to carry on—leave at least one " + W("person") + " on the road ahead."
          : "Nobody would be " + W("travel") + " this.";
      warn.hidden = false;
    } else {
      warn.hidden = true;
    }
    el.querySelector("[data-split-go]").disabled = !(okRiders && named && dest);
  }

  /**
        * Peel a group off the ride at a stop: the structural half, the mirror of
        * `cutSharedStretch`.
        *
        * **THE CONTINUATION IS TAGGED WITH WHOEVER KEEPS RIDING IT, WHICH TAGS THE MAIN
        * GROUP FOR THE FIRST TIME.** `null` means EVERYONE rides a route, so leaving the
        * continuation shared would hand the leavers the main group's entire onward road
        * through `strandOf`. It costs `startRouteOf` a parameter, and `groupStartHtml`
        * and `longestApproach` the same correction.
        *
        * **THE PEEL-OFF ROUTE GOES TO THE END OF THE LIST, NOT BESIDE THE CUT.**
        * `resolveRouteRiders` is a linear walk carrying a set forward, so a route
        * spliced in mid-list makes every route AFTER it inherit the leavers, silently.
        *
        * **NOTHING IS RE-ROUTED EXCEPT THE ONE NEW LEG.** `choice` is
        * `{ groupUid, riderIds, destination }`; returns both route uids.
        */
  function splitGroupOffAt(r, i, choice) {
    const route = state.routes[r];
    const g = subgroupByUid(choice.groupUid);
    if (!route || !g) return null;
    const cutting = SPLIT.canSplitAt(route, i);
    // GUARDS BEFORE beginEdit: a refused split must push no undo step. Two routes are
    // added when the stop is interior and one when the route already begins there.
    if (!SPLIT.canPeelOffAt(route, i)) return null;
    if (state.routes.length + (cutting ? 2 : 1) > MAX_ROUTES) {
      toast("Route limit reached (" + MAX_ROUTES + ")", true);
      return null;
    }

    const mainUid = state.meta.subgroups[0] && state.meta.subgroups[0].uid;
    const stop = route.points[i];
    // THE ARRIVAL, NOT THE NEXT MORNING, which is where this diverges from
    // splitRouteHere for the reason cutSharedStretch does: everybody arrives and one
    // lot turns off. Null on an undated ride, which is ordinary.
    const startS = routeStartS(route);
    const toStop = startS == null ? null : elapsedToPointS(route, i);
    const arrival = startS == null || toStop == null ? null : startS + toStop;
    const arriveIso = arrival == null ? null : new Date(Math.floor(arrival / 60) * 60 * 1000).toISOString();

    beginEdit("split a group off");

    let continuation = route;
    if (cutting) {
      const cut = SPLIT.splitRouteAt(route, i, uid);
      continuation = cut.second;
      continuation.subgroupUid = route.subgroupUid || mainUid;
      continuation.title = "";
      // A COLOR THAT IS NOT ITS NEIGHBOR'S, the same rule splitRouteHere follows.
      const used = new Set(state.routes.map((d) => d.color));
      continuation.color =
        ROUTE_COLORS.find((c) => !used.has(c)) || ROUTE_COLORS[state.routes.length % ROUTE_COLORS.length];
      state.routes.splice(r, 1, cut.first, continuation);
      // splitRouteHere omits this and gets away with it because computeLeg's identity
      // check discards a stale response; the sequence array still ends up one short,
      // so every index past `r` reads the wrong entry.
      state.legSeq.splice(r + 1, 0, []);
      syncEnd(cut.first);
      if (arriveIso) continuation.startAt = arriveIso;
      if (state.active > r) state.active += 1;
    } else if (route.subgroupUid == null && mainUid) {
      // No cut to make: the route already begins at this stop. It still has to stop
      // claiming everybody.
      continuation.subgroupUid = mainUid;
    }

    // The leavers' road. seedGroupRoute()'s recipe plus a destination, building its
    // own first point rather than reusing splitRouteAt's copy, which drops `address`.
    const peel = newRoute(g.color);
    peel.subgroupUid = g.uid;
    peel.title = "";
    peel.points.push(newPoint(stop.lng, stop.lat, stop.name, stop.address));
    ensureRouteHasStop(peel);
    if (!peel.points[0].roles.length) peel.points[0].roles = ["start"];
    const dest = choice.destination;
    peel.points.push(newPoint(dest.lngLat[0], dest.lngLat[1], dest.name, dest.address));
    peel.legs.push(straightLeg([stop.lng, stop.lat], dest.lngLat));
    peel.startAt = arriveIso || continuation.startAt || null;
    state.routes.push(peel);
    state.legSeq.push([]);

    // ONE ROUTES REQUEST AND ONE UNDO STEP: addPoint() would push a second,
    // uncoalesced `beginEdit`, and a single undo has to give back the ride the
    // planner was looking at.
    computeLeg(state.routes.length - 1, 0);

    renderRoutes();
    rebuildLayers();
    renderMarkers();
    refreshDerived();
    markDirty();
    // The continuation, not the new route: a second group peels off from the same
    // stop, which is now its first row.
    goToRoute(state.routes.indexOf(continuation));
    return { peelUid: peel.uid, continueUid: continuation.uid, arrival: arrival, cut: cutting };
  }

  /**
        * Peel a group off: the rider half, which is what makes the split a fact.
        *
        * **A BRAND-NEW GROUP HAS NO SERVER ID UNTIL A SAVE, AND WRITING WITHOUT ONE
        * FAILS SILENTLY.** `reconcileSubgroups` inside the ordinary save is the only
        * thing that creates a subgroup, and `setRouteRiders` coerces an unrecognized
        * group id to null rather than refusing — so an early write says the leavers ride
        * as the main group and looks like it worked. Mutate, save, re-read, then write.
        *
        * **AN ENDPOINT THAT CREATES ONE GROUP WAS REJECTED**: `reconcileSubgroups`
        * deletes stored subgroups whose uid is absent from the payload, so an autosave
        * serialized before the group existed would delete the row it had just inserted.
        *
        * **THE PEEL-OFF ROUTE IS WRITTEN FIRST.** If the second write fails the leavers
        * are named on both roads, which one press fixes; the other order makes them
        * vanish from everything after the boundary.
        */
  async function writeSplitRiders(result, choice) {
    // SAVE FIRST, ALWAYS, AND NOT ONLY FOR A NEW GROUP. The split MINTS TWO ROUTE
        // UIDS and `payloadFor` answers from the routes the DATABASE holds, so a PUT sent
        // first is answered with a list that does not contain them and `applyRouteRiders`
        // replaces the client's map with it: the rows land, and the panel draws no group
        // and no riders on either new route until something re-reads.
    const saved = await saveNow();
    if (!saved) return false;
    await loadRouteRiders();
    const groupId = state.routeRiders && state.routeRiders.idOfGroup[choice.groupUid];
    if (groupId == null) return false;
    const staying = SPLIT.remainingRiders(choice.onRoute, choice.riderIds);
    const leaving = choice.riderIds.map((id) => ({ id: id, group: groupId }));
    // Riding as the MAIN group is null, not the main group's own id — see the
    // route_riders column comment.
    const carrying = staying.map((id) => ({ id: id, group: null }));
    const ok = await putRouteRiders(result.peelUid, leaving);
    if (!ok) return false;
    return await putRouteRiders(result.continueUid, carrying);
  }

  // MOVING A GROUP IS THE ONLY WAY TO CHANGE WHICH IS MAIN. `subgroups[0]` is the
  // main group by definition, so promotion and reordering are one operation, and
  // `primarySubgroup` is re-derived here rather than set anywhere else.
  function moveGroup(from, to) {
    const a = state.meta.subgroups;
    if (from === to || from < 0 || to < 0 || from >= a.length || to >= a.length) return;
    beginEdit(to === 0 || from === 0 ? "change the main group" : "reorder groups");
    a.splice(to, 0, a.splice(from, 1)[0]);
    state.meta.primarySubgroup = a[0].uid;
    // renderRoutes() only — it cascades into renderSubgroups(), and calling both
    // would build the row list twice and re-init Sortable on a node it had just
    // bound.
    renderRoutes();
    markDirty();
  }

  // Rebound on every renderSubgroups() because that replaces the rows; the instance
  // is stashed on the element and destroyed first, as the route and point lists do.
  function initGroupDrag(host) {
    if (!host) return;
    if (!window.Sortable) {
      // Not a failure worth a toast: the grip is a real button with arrow keys, so the
      // only thing lost is the gesture.
      console.warn("[builder] Sortable did not load—reorder groups with the grip and arrow keys");
      return;
    }
    if (host._sortable) host._sortable.destroy();
    host._sortable = window.Sortable.create(host, {
      draggable: ".sg-row",
      handle: ".sg-drag",
      animation: 150,
      ghostClass: "is-dragging",
      // Same reasoning as the route list: one code path on desktop and touch, a drag
      // mirror that can be styled, and the only path a synthetic event can drive.
      forceFallback: true,
      fallbackClass: "route-drag-ghost",
      fallbackOnBody: true,
      onEnd: (evt) => {
        // THE DRAGGABLE PAIR, NOT THE RAW ONE. #sg-list holds nothing but .sg-row
        // today, so the two agree — and that is exactly the property #166 quietly
        // lost when insert slots landed in the point list.
        const from = evt.oldDraggableIndex;
        const to = evt.newDraggableIndex;
        if (from == null || to == null || from === to) return;
        moveGroup(from, to);
      },
    });
  }

  // #67 IS EXPLICIT THAT THE DEFAULT PRIMARY MUST NOT BE THE PLANNER'S OWN GROUP:
  // it is the one most likely to be nearest the meet, so that default reproduces
  // the unfair-6am case every time and the planner does not notice, being the one
  // who rode three miles. The suggestion is the group with the most riding to do.
  function renderAnchorNote() {
    const el = $("sg-anchor-note");
    if (!el) return;
    const longest = longestApproach();
    if (!longest || state.meta.primarySubgroup === longest.uid) {
      el.textContent = longest ? "" : "Give each group at least one route to see the effect.";
      return;
    }
    // NAMES THE GESTURE, there being no picker to point at: the main group is
    // whichever is at the top of the list, so the fix is to drag one there.
    el.textContent =
      esc(longest.name) +
      " has the farthest to ride. Pinning a closer group’s clock asks them to leave earlier—drag " +
      esc(longest.name) +
      " to the top to make it the main group.";
  }

  /**
        * Longest by planned riding time across the routes that group rides ALONE BEFORE
        * THE FIRST SHARED ONE — the shared routes cancel out.
        *
        * **AN APPROACH IS WHAT YOU RIDE TO GET THERE, AND THE RIDE HOME IS NOT ONE.**
        * Counting every route a group rode alone lets a tagged Main own the rest of the
        * ride, win every time, and silence `renderAnchorNote()`.
        */
  function longestApproach() {
    const active = ALT.activeRoutes(state.routes);
    const met = active.findIndex((d) => !d.subgroupUid);
    const approach = met < 0 ? active : active.slice(0, met);
    let best = null;
    let bestS = -1;
    for (const g of state.meta.subgroups) {
      const s = approach
        .filter((d) => d.subgroupUid === g.uid)
        .reduce((n, d) => n + d.legs.reduce((m, l) => m + (l.durationS || 0), 0), 0);
      if (s > bestS) {
        bestS = s;
        best = g;
      }
    }
    return best;
  }

  // Which sections are open, so a rebuild does not spring every twirl back to its
  // default. Keyed by route index, the best available: a route has no id until it
  // is saved, and a reorder should carry the open state with the position.
  function openSections() {
    const open = new Set();
    document.querySelectorAll(".route-section").forEach((el) => {
      if (!el.classList.contains("is-shut")) open.add(Number(el.dataset.route));
    });
    // First render: nothing is on the page yet and every route starts open.
    if (!document.querySelector(".route-section")) return null;
    return open;
  }

  function routeSectionHtml(route, r, open) {
    const shut = open && !open.has(r);
    const single = state.routes.length < 2;
    // ALTERNATES. `is-alt` is a losing one and `is-alt-active` the member that
    // counts; both carry `in-alt-group` so the stylesheet can bracket the pair. A
    // route with no group gets none of them.
    const grouped = route.altGroup != null;
    const ghost = grouped && !route.altActive;
    const altClass = !grouped ? "" : ghost ? " in-alt-group is-alt" : " in-alt-group is-alt-active";
    // The badge says which of the two a section is, in the viewer legend's words:
    // badging only the loser leaves "an alternative to what?" unanswered.
    const altBadge = !grouped
      ? ""
      : '<span class="route-alt' +
        (ghost ? "" : " is-on") +
        '" data-tip="route-alt" title="' +
        (ghost
          ? "Not counted in the ride total. Use the route menu to ride this one instead."
          : "This is the route counted in the ride total.") +
        '">' +
        (ghost ? "alternative" : "riding this") +
        "</span>";
    return (
      '<section class="route-section' +
      (shut ? " is-shut" : "") +
      altClass +
      // Somebody else is working on this route. A class rather than a disabled
      // control: a claim is advisory and the save path is what decides, so this says
      // "expect a clash", not "you may not".
      (LIVE.heldBy[route.uid] ? " is-held" : "") +
      '" data-route="' +
      r +
      '"' +
      (LIVE.heldBy[route.uid] ? ' title="' + esc(LIVE.heldBy[route.uid]) + ' is working on this route"' : "") +
      ' style="--route-color:' +
      esc(route.color) +
      '">' +
      '<div class="route-head">' +
      // AFTER the grip, never before it: .route-drag's negative margins depend on being
      // first in the header.
      (state.select?.scope === "route"
        ? '<input type="checkbox" class="route-pick" data-route="' +
          r +
          '"' +
          (state.select.routes.has(r) ? " checked" : "") +
          ' aria-label="Select ' +
          esc(routeLabel(r)) +
          '">'
        : "") +
      // The route's own drag handle rather than dragging by the header, which holds a
      // color input, a text field and buttons. A BUTTON, not a span: a drag handle
      // cannot be operated from a keyboard and does not exist at all if the
      // SortableJS CDN fails, and arrow keys on a grip cover both.
      '<button type="button" class="route-drag" data-tip="route-drag" title="Drag to reorder, or focus and use the arrow keys"' +
      ' aria-label="Reorder route ' +
      routeNumber(r) +
      ', use the up and down arrow keys"></button>' +
      '<button type="button" class="route-twirl" aria-expanded="' +
      (shut ? "false" : "true") +
      '" data-tip="route-twirl" title="Show or hide this route\'s stops"><span class="route-twirl-mark" aria-hidden="true"></span></button>' +
      // The ordinal, rendered rather than stored: reordering re-renders, so it is
      // always the route's real position.
      '<span class="route-num" aria-hidden="true">' +
      routeNumber(r) +
      "</span>" +
      '<input class="route-color" type="color" value="' +
      esc(route.color) +
      '" data-tip="route-color" title="Route color" aria-label="Color for ' +
      esc(routeLabel(r)) +
      '">' +
      // `data-1p-ignore` IS NOT A DUPLICATE OF `autocomplete="off"`. 1Password ignores
            // autocomplete and classifies a field by the words around it, so "Name…" reads
            // as a person's name and it offered a rider their own contact card on the route
            // title. `autocomplete="off"` still stops the BROWSER offering the last ride's
            // route names. Three fields carry it — this, .row-name and .sg-name — and any
            // new free-text field wants it.
      '<input class="route-title" type="text" maxlength="150" placeholder="Name this route (optional)"' +
      ' autocomplete="off" data-1p-ignore aria-label="Name for route ' +
      routeNumber(r) +
      '" value="' +
      esc(route.title) +
      '">' +
      altBadge +
      routeSubgroupHtml(route, r) +
      routeRidersHtml(route, r) +
      '<span class="route-actions">' +
      // Empty for the reason .route-del is: the icon comes in through a CSS mask on
      // ::before, so it takes the button's color and its disabled opacity. It was a
      // bare ⇄, which a screen reader announces as "rightwards arrow over leftwards
      // arrow" — hence the aria-label.
      '<button type="button" class="route-rev" data-tip="route-rev" title="Reverse this route—re-routes every leg" aria-label="Reverse ' +
      esc(routeLabel(r)) +
      '"></button>' +
      // DELETE MOVED INTO THE MENU, and ⇄ did not: reverse is the one a rider reaches
      // for mid-edit. U+22EE, the same glyph the row menu uses, so the two read as
      // the same control at two levels.
      '<button type="button" class="route-menu-btn" data-tip="route-menu" title="More" aria-label="More actions for ' +
      esc(routeLabel(r)) +
      '" aria-haspopup="menu" aria-expanded="false">⋮</button>' +
      "</span>" +
      "</div>" +
      '<div class="route-body">' +
      '<div class="route-times">' +
      '<label class="route-time"><span>Starts</span>' +
      '<input class="route-start" type="datetime-local"></label>' +
      '<label class="route-time"><span>Ends</span>' +
      '<input class="route-end" type="datetime-local"' +
      ' data-tip="route-end" title="Worked out from the start time and the route\'s riding and stops. Type your own to override, or clear it to go back to automatic."></label>' +
      '<span class="route-times-note"></span>' +
      "</div>" +
      prefsHtml(r, route) +
      // data-duration-format rides on each list, not only on #route-list: the rule in
      // _builder.scss that widens .row-dur for "1h 30m" keys off the list itself, so
      // putting it on the ancestor alone silently clipped the field.
      '<ol class="point-list" data-route="' +
      r +
      '" data-duration-format="' +
      esc(durFormat) +
      '"></ol>' +
      "</div>" +
      "</section>"
    );
  }

  // WHAT A ROUTE ASKS OF THE ROUTER (#29) — the three things Routes API v2 can
  // actually be told. There is no "prefer scenic" because the router has no such
  // notion: that is #28, which scores the alternates Routes returns.
  const AVOID_PREFS = [
    {
      key: "avoidHighways",
      label: Wsc("highway"),
      hint: "Route this one off the interstate where there is another way",
    },
    { key: "avoidTolls", label: "Tolls", hint: "Avoid toll roads and bridges on this route" },
    {
      key: "avoidFerries",
      label: "Ferries",
      hint: "Keep this " + W("route") + " on roads the " + W("vehicle") + " can go onto",
    },
  ];

  // #28. A SEPARATE GROUP BECAUSE IT IS A DIFFERENT VERB: four toggles under one
  // "Avoid" label would read as "avoid twisty roads". The avoids are Google's
  // routeModifiers; this is us scoring the alternates it returns.
  const PREFER_PREFS = [
    {
      key: "preferTwisty",
      label: Wc("curvy") + " roads",
      hint: "Compare the roads Google offers for this route and take the twistiest",
    },
  ];

  const ROUTE_PREFS = AVOID_PREFS.concat(PREFER_PREFS);

  /**
        * The set flags, or null when none are — the client half of normalizePrefs().
        * MIRRORED RATHER THAN SHARED, and deliberately not pinned by a test the way
        * filename.js is: the server re-normalizes on every save and is the authority,
        * so this only has to keep `{}` out of a request body and the dirty check.
        */
  function prefsBody(prefs) {
    if (!prefs) return null;
    const out = {};
    ROUTE_PREFS.forEach((p) => {
      if (prefs[p.key] === true) out[p.key] = true;
    });
    return Object.keys(out).length ? out : null;
  }

  function prefsGroup(r, on, lede, list, label) {
    return (
      '<div class="route-prefs" role="group" aria-label="' +
      esc(label) +
      '">' +
      '<span class="route-prefs-lede">' +
      esc(lede) +
      "</span>" +
      list
        .map(
          (p) =>
            '<button type="button" class="pref-btn' +
            (on[p.key] ? " is-on" : "") +
            '"' +
            ' data-route="' +
            r +
            '" data-pref="' +
            p.key +
            '"' +
            ' aria-pressed="' +
            (on[p.key] ? "true" : "false") +
            '"' +
            ' title="' +
            esc(p.hint) +
            '">' +
            esc(p.label) +
            "</button>",
        )
        .join("") +
      "</div>"
    );
  }

  function prefsHtml(r, route) {
    const on = route.routePrefs || {};
    return (
      prefsGroup(r, on, "Avoid", AVOID_PREFS, "What to avoid on " + routeLabel(r)) +
      prefsGroup(r, on, "Prefer", PREFER_PREFS, "What to prefer on " + routeLabel(r))
    );
  }

  /**
      * What to say when a category search found nothing, naming the stretch that was
      * actually searched. THREE CASES BECAUSE THERE ARE THREE SEARCHES, and naming the
      * wrong one is the complaint #232 was filed about. Each line names the way out,
      * and the way out is always a control already on screen.
      */
  function emptyText(spec, isSlot) {
    const what = spec.label.toLowerCase();
    const width = Math.round(window.TBUnits.distanceFromMiles(CORRIDOR_MI, UNITS)) + " " + distUnit;
    if (isSlot)
      return "No " + what + " within " + width + " of this leg. Add it from the bottom of the route to search wider.";
    if (state.corridorOn) return "No " + what + " within " + width + " of this route.";
    return "No " + what + " on screen. Pan or zoom out to look wider.";
  }

  const routeSection = (r) => document.querySelector('.route-section[data-route="' + r + '"]');

  // The active route's own section carries the class. Separate from renderRoutes()
  // because it runs on every click into a row and must not rebuild anything.
  function markActiveSection() {
    const a = activeIndex();
    document.querySelectorAll(".route-section").forEach((el) => {
      el.classList.toggle("is-active", Number(el.dataset.route) === a);
    });
  }

  // The rail's jump list: one dot per route, no "All" — there is no all-routes view
  // to return to now that every route is on screen. Buttons rather than a slider: a
  // 44px slider is not a usable slider, and these are what a screen reader gets.
  function renderRailRoutes() {
    const wrap = $("rail-routes");
    if (!wrap) return;
    const a = activeIndex();
    wrap.innerHTML = state.routes
      .map(
        (route, r) =>
          '<button type="button" class="rail-route" data-route="' +
          r +
          '"' +
          (r === a ? ' aria-current="true"' : "") +
          ' style="--rail-color:' +
          esc(route.color) +
          '"' +
          ' title="' +
          esc(routeLabel(r)) +
          '">' +
          String(r + 1) +
          "</button>",
      )
      .join("");
  }

  // --- Times ----------------------------------------------------------------

  // A ROUTE'S CLOCK IS A WALL CLOCK AT THE DEPARTURE POINT and nothing converts it
  // into the browser's zone — see public/js/route-clock.js. These three are that
  // file, kept here as thin names because the call sites read better for it.
  const isoToLocalInput = (iso) => window.TBRouteClock.isoToInput(iso);
  const localInputToIso = (value) => window.TBRouteClock.inputToIso(value);

  // The hour a fresh route is assumed to start. Only ever a seed.
  const ROUTE_START_HOUR = 8;

  // Where a new route's start comes from: the first ROUTE_START_HOUR o'clock
  // strictly after the previous route ends.
  const nextMorningAfter = (iso) => window.TBRouteClock.nextMorningAfter(iso, ROUTE_START_HOUR);

  const derivedEndIso = (route) =>
    route.startAt ? new Date(new Date(route.startAt).getTime() + routeElapsedS(route) * 1000).toISOString() : null;

  // Whether the rider typed this end themselves, held as session state. Inferred
  // once at load, then tracked directly — it has to be a flag rather than the
  // comparison re-run, because the moment a leg or stop changes, an end that WAS
  // automatic no longer matches the new derivation.
  function inferEndManual(route) {
    if (!route.startAt || !route.endAt) return false;
    const derived = derivedEndIso(route);
    if (!derived) return false;
    return Math.abs(new Date(route.endAt).getTime() - new Date(derived).getTime()) > 60000;
  }

  // Called wherever a route's shape changes. An end the rider typed is left alone.
  function syncEnd(route) {
    // With no start there is nothing to derive from. An end already on the route is
    // left as it is: the columns are independently nullable, and silently dropping a
    // stored time on load would lose it on the next save.
    if (!route.startAt || route.endManual) return;
    route.endAt = derivedEndIso(route);
  }

  // Every figure the panel shows is derived from the legs and stops, so one call
  // keeps them all honest. Ends sync across every route — a marker on a dimmed
  // route is still draggable, so any route's shape can change while another is lit.
  function refreshDerived() {
    state.routes.forEach(syncEnd);
    renderTotals();
    renderTimes();
    patchArrivals();
    renderTimeline();
    // Where the rider will be at bedtime moves with every schedule change, so it is
    // recomputed from the one pass every such change already goes through.
    stopByCache = null;
    paintStopBy();
    // Last, and not optional: the leg highlight is derived from the moment and the
    // legs, and the engine drops it on every track repath.
    applyFocus();
  }

  // --- Timeline -------------------------------------------------------------

  // What the timeline currently spans. Every caller goes through this rather than
  // choosing between routeSpan and rideSpan, so a third scope is one edit here.
  function timelineSpan() {
    if (state.timeScope === "ride") return rideSpan(state.routes);
    const route = state.routes[activeIndex()];
    return route ? routeSpan(route) : null;
  }

  /**
        * THE RIDE-SCOPE SLIDER TRAVELS RIDING HOURS, NOT WALL CLOCK, so the overnights
        * between routes consume none of it — on a nine-route ride more of the drag was
        * spent "between routes", with nothing on the map, than on the road.
        *
        * In ride scope the value is an OFFSET into the concatenated spans; in route
        * scope it stays the epoch second it always was. `state.moment` is an epoch
        * second in BOTH, so nothing downstream changes.
        */
  const rideSegs = () => rideSegments(state.routes);

  function momentFromSlider(v) {
    if (state.timeScope !== "ride") return v;
    return momentAtOffset(rideSegs(), v);
  }

  // Where the moment falls: which route, and which leg or point within it.
    //
    // IN ROUTE SCOPE THE ROUTE IS ALREADY KNOWN, so the moment resolves against it
    // directly. Not just cheaper — activeAtMoment SKIPS LOSING ALTERNATES, so a
    // rider who clicked into an alternate would get back null and watch the route
    // they are editing dim itself.
  const activeNow = () => (state.moment == null ? null : activeFor(state.moment));

  function activeFor(momentS) {
    if (state.timeScope === "ride") return activeAtMoment(state.routes, momentS);
    const r = activeIndex();
    const route = r == null ? null : state.routes[r];
    const span = route && routeSpan(route);
    if (!span) return null;
    const at = activeAt(route, Math.min(Math.max(momentS, span.from), span.to) - span.from);
    return { routeIndex: r, legIndex: at.legIndex, pointIndex: at.pointIndex, legFraction: at.legFraction };
  }

  // The elevation strip and the weather readout (#23, #24). Made on first use, once
  // the ride has an id: the endpoint reads what is STORED, which is also why every
  // clean save asks it again.
  let conditions = null;
  let stripKey = null;
  function conditionsStrip() {
    if (conditions || !window.TBConditionsStrip || !state.rideId) return conditions;
    conditions = window.TBConditionsStrip.create({
      url: (uid) => "/api/rides/" + state.rideId + "/conditions?route=" + encodeURIComponent(uid),
      units: UNITS,
      routes: () => state.routes,
      axis: () => {
        const span = timelineSpan();
        if (!span) return null;
        if (state.timeScope !== "ride") return { min: span.from, max: span.to, momentAt: (v) => v };
        const segs = rideSegs();
        return { min: 0, max: segmentsTotalS(segs), momentAt: (v) => momentAtOffset(segs, v) };
      },
      valueAt: (m) => (state.timeScope === "ride" ? offsetAtMoment(rideSegs(), m) : m),
      moment: () => state.moment,
      resolve: (m) => {
        const a = activeFor(m);
        return a && a.routeIndex != null ? { route: state.routes[a.routeIndex], a } : null;
      },
      onData: () => {
        stripKey = null;
        renderTimeline();
      },
    });
    conditions.load();
    return conditions;
  }

  // Road reports (#48, #53) along this ride. Read from what is stored, like the
  // conditions strip, so a clean save asks again; a ride never saved has none.
  let roadReports = null;
  function initRoadReports() {
    // Not before the map: loading a ride marks it saved before initMap() has run.
    if (roadReports || !window.TBRoadReports || !state.rideId || !state.map) return;
    roadReports = window.TBRoadReports.create({
      map: state.map,
      host: $("road-reports"),
      canReport: true,
      toast,
      url: () => "/api/rides/" + state.rideId + "/road-reports",
      routes: () => state.routes,
      tracks: () => state.routes.flatMap((r) => r.legs.map((l) => l.geometry)),
    });
    roadReports.load();
  }

  // Rebuilds the profile when what the slider spans changes, and otherwise only
  // moves the cursor, because this runs on every scrub.
  function paintStrip() {
    const c = conditionsStrip();
    if (!c) return;
    const slider = $("time-slider");
    const key = [state.timeScope, slider.min, slider.max, activeIndex(), state.routes.length].join("|");
    if (key !== stripKey) {
      stripKey = key;
      c.refresh();
    } else c.moment(state.moment);
  }

  function renderTimeline() {
    const wrap = $("ride-timeline");
    const slider = $("time-slider");
    const readout = $("time-readout");
    const span = timelineSpan();
    renderTimeScope();
    renderRingToggle();

    // The slider's value is epoch seconds, which is what a screen reader would
    // otherwise read out.
    const say = (text) => {
      readout.textContent = text;
      slider.setAttribute("aria-valuetext", text);
    };

    // IT HIDES NOW RATHER THAN GOING INERT, the opposite of what it did in the panel:
        // there, vanishing reflowed every control under it, and on the map's bottom edge
        // there is nothing to reflow and a dead slider lying across somebody's route is
        // worse than no slider. The hint moved to #route-times-note, beneath the Starts
        // field that fixes it.
        //
        // IN ROUTE SCOPE THAT MEANS THE ACTIVE ROUTE'S DATES, NOT THE RIDE'S, so the bar
        // comes and goes as a rider clicks between a dated route and an undated one. The
        // cost to state rather than treat as a bug: the scope button goes with the bar.
    wrap.hidden = !span;
    slider.disabled = !span;
    if (!span) {
      slider.min = "0";
      slider.max = "0";
      slider.value = "0";
      say("");
      return;
    }

    if (state.timeScope === "ride") {
      // Zero to total riding seconds. The overnights are not on the track at all, so
      // there is no position on it that means "between routes".
      const segs = rideSegs();
      slider.min = "0";
      slider.max = String(segmentsTotalS(segs));
      slider.value = String(state.moment == null ? 0 : offsetAtMoment(segs, state.moment));
    } else {
      slider.min = String(span.from);
      slider.max = String(span.to);
      slider.value = String(state.moment == null ? span.from : Math.min(Math.max(state.moment, span.from), span.to));
    }

    paintStrip();
    if (state.moment == null) {
      say(fmtMoment(span.from) + " – " + fmtMoment(span.to));
      return;
    }
    // activeNow(), not activeAtMoment(), because in route scope the moment resolves
    // against the active route. THIS CAPTIONS THE SLIDER, NOT THE MAP: in ride scope
    // the thumb is where the rider left it and the lit route is the one they are
    // editing, so a line saying Route 1 while Route 3 is lit is correct.
    const a = activeNow();
    if (!a) {
      say(fmtMoment(state.moment));
      return;
    }
    let what;
    if (a.routeIndex == null) {
      what = "between routes";
    } else if (a.legIndex != null) {
      what =
        routeLabel(a.routeIndex) + SEP + "leg " + (a.legIndex + 1) + " of " + state.routes[a.routeIndex].legs.length;
    } else {
      // ONE INDEX, into the route's own points array — no filtering, so no chance of
      // reading the wrong element. A point with no name falls back to its position
      // rather than a stop number, which counts stops only.
      const pt = a.pointIndex == null ? null : state.routes[a.routeIndex].points[a.pointIndex];
      const fallback = pt && pt.kind === "poi" ? "a point of interest" : "point " + ((a.pointIndex || 0) + 1);
      what = routeLabel(a.routeIndex) + SEP + "at " + ((pt && pt.name) || fallback);
    }
    const sky = conditions ? conditions.weatherText(state.moment) : "";
    say(fmtMoment(state.moment) + (sky ? SEP + sky : "") + SEP + what);
  }

  // Moving the timeline is the primary gesture; the route slider follows it so the
  // two controls can never show different routes.
  function setMoment(momentS) {
    state.moment = momentS;
    // Only in ride scope. In route scope the slider cannot leave the active route —
    // that IS its range — and asking activeAtMoment would reintroduce the
    // losing-alternate hole activeNow() closes.
    if (state.timeScope === "ride") {
      const a = activeAtMoment(state.routes, momentS);
      // A moment between routes leaves the active route where it was: there is none to
      // move it to, and snapping somewhere arbitrary would be a lie.
      if (a.routeIndex != null) setActive(a.routeIndex);
    }
    applyFocus();
    refreshDerived();
  }

  // Flips between scrubbing the active route and scrubbing the whole ride. The
    // moment is carried across rather than reset: route → ride it simply stops being
    // clamped, and ride → route it may be in an overnight gap or on another route,
    // where setActive's clamp cannot help because the active route is not changing.
  function setTimeScope(scope) {
    if (state.timeScope === scope) return;
    state.timeScope = scope;
    if (scope === "route" && state.moment != null) {
      const span = timelineSpan();
      if (!span) state.moment = null;
      else state.moment = Math.min(Math.max(state.moment, span.from), span.to);
    }
    renderTimeline();
    applyFocus();
    refreshDerived();
  }

  // The bar's own scope control: two segments of one pill, Route and Ride.
    //
    // BOTH LABELS ARE ON SCREEN, WHICH IS THE THIRD SHAPE THIS HAS TAKEN. One button
    // reading "Whole ride" — the ACTION — had riders believing that was their scope;
    // one reading its own STATE left the other half of the choice invisible.
  function renderTimeScope() {
    const set = $("time-scope");
    if (!set) return;
    const onRoute = state.timeScope === "route";
    set.querySelectorAll(".time-seg").forEach((seg) => {
      const on = (seg.dataset.scope === "route") === onRoute;
      // aria-pressed on each segment rather than aria-checked on a radiogroup: these
      // are two toggles, and a radiogroup promises arrow-key roving this bar does not
      // implement.
      seg.setAttribute("aria-pressed", String(on));
      seg.classList.toggle("is-on", on);
      seg.title =
        seg.dataset.scope === "route"
          ? "The slider covers the " + W("route") + " you are editing"
          : "The slider covers the whole " + W("journey");
    });
    // Nothing to widen to on a single-route ride. Hidden rather than disabled: in a
    // one-line bar a dead control is pure noise.
    set.hidden = state.routes.length < 2;
  }

  // #229's fuel ring toggle, mirrored by the same function in viewer.js. HIDDEN
  // WHEN THERE IS NO RING TO TALK ABOUT: a rider with no bike on file has no range.
  function renderRingToggle() {
    const btn = $("range-ring");
    if (!btn) return;
    btn.hidden = rangeM() == null;
    if (btn.hidden) return;
    btn.textContent = "Range";
    btn.title = state.ringOn ? "Hide the " + W("fuel") + " range" : "Show the " + W("fuel") + " range";
    btn.setAttribute("aria-label", btn.title);
    btn.setAttribute("aria-pressed", String(state.ringOn));
  }

  // Every route's times, because every route's fields are on screen.
  function renderTimes() {
    state.routes.forEach((_, r) => renderRouteTimes(r));
  }

  function renderRouteTimes(r) {
    const route = state.routes[r];
    const sec = routeSection(r);
    if (!route || !sec) return;
    const start = sec.querySelector(".route-start");
    const end = sec.querySelector(".route-end");
    const note = sec.querySelector(".route-times-note");
    if (!start || !end || !note) return;
    // Never fight the rider for a field they are in: refreshDerived() runs on every
    // keystroke elsewhere in the panel, and rewriting a datetime input mid-edit
    // resets the caret to the month segment.
    if (document.activeElement === start || document.activeElement === end) return;

    start.value = isoToLocalInput(route.startAt);
    end.value = isoToLocalInput(route.endAt);
    // Without a start there is nothing to derive an end from, and a lone end would be
    // a time the timeline cannot place.
    end.disabled = !route.startAt;

    if (!route.startAt) {
      // The bar hides itself now, so the hint has to be somewhere a rider will see it —
      // and beside the field that fixes it beats under a slider that has gone gray.
      note.textContent = route.endAt ? "add a start time to work the end out" : "add a start time to scrub the ride";
      return;
    }
    if (route.endManual) {
      note.textContent = "end set by hand";
    } else {
      note.textContent = routeTotals(route).estimated
        ? "end estimated from the " + W("route")
        : "end from the " + W("route");
    }
  }

  // --- Panel: list + totals -------------------------------------------------

  // ONE ICON'S FOOTPRINT, WHATEVER THE ROLE COUNT. It used to join one 16px chip
    // per role, about 316px of a 320px row at all seventeen, with the name field
    // paying for it. The shape is the first role's icon at full size plus a count;
    // roles are capped at 4, so the badge never exceeds "+3". Every role's name still
    // reaches the rider through the button's title.
  function roleIconsHtml(point) {
    const roles = (point.roles || []).filter((r) => window.TB.roles[r]);
    if (!roles.length) return "";
    const meta = window.TB.roles[roles[0]];
    const extra = roles.length - 1;
    return (
      '<span class="role-chip tb-inline-icon" data-icon="' +
      esc(meta.icon) +
      '"></span>' +
      (extra > 0 ? '<span class="role-more">+' + extra + "</span>" : "")
    );
  }

  // Every role a point carries, in words, for the icon button's tooltip.
  function roleTitle(point) {
    const names = (point.roles || []).map((r) => window.TB.roles[r] && window.TB.roles[r].title).filter(Boolean);
    return names.length ? names.join(", ") : "Categories";
  }

  // Mirrors faqLink() in src/views/layout.ts, for the panel markup this file builds
  // itself. Used once, on the twistiness label: .row-roles renders for every point
  // row, so one link there is two hundred identical links on a long ride.
  const faqLink = (anchor, what) =>
    '<a class="faq-link" href="/faq#' +
    anchor +
    '" target="_blank" rel="noopener"' +
    ' title="What is ' +
    esc(what) +
    '?" aria-label="What is ' +
    esc(what) +
    '? Opens the questions page in a new tab">?</a>';

  const rolesAreOpen = (r, i) => !!state.rolesOpen && state.rolesOpen.route === r && state.rolesOpen.i === i;

  function rolePickerHtml(point) {
    return Object.keys(window.TB.roles)
      .map((r) => {
        const meta = window.TB.roles[r];
        const on = (point.roles || []).includes(r);
        return (
          '<button type="button" class="role-opt' +
          (on ? " on" : "") +
          '" data-role="' +
          r +
          '" aria-pressed="' +
          on +
          '">' +
          '<span class="tb-inline-icon" data-icon="' +
          esc(meta.icon) +
          '"></span><span>' +
          esc(meta.title) +
          "</span></button>"
        );
      })
      .join("");
  }

  function hydrateIcons(scope) {
    scope.querySelectorAll(".tb-inline-icon[data-icon]").forEach((span) => {
      window.TBMap.iconSvg(span.getAttribute("data-icon")).then((svg) => {
        if (svg) span.innerHTML = svg;
      });
    });
  }

  // SIX BUTTONS BECAME TWO: the row carried up, down, notes and delete beside the
    // role button and now carries a grip and one menu. `.row-actions` was 80px of a
    // 320px row.
    //
    // BOTH KINDS DRAG, and they mean different things by it — a stop reorders the
    // route, a POI moves its pin onto the road between the rows it was dropped
    // between. data-route is what makes every handler below route-agnostic.
  /**
        * "End the route here?" on a mid-route point tagged as somewhere you sleep.
        *
        * #54 asks for the route to end there outright. It OFFERS instead, because the
        * tag cannot tell the two cases apart: a hotel you sleep at and one you ride past
        * are the same `hotel` role. The cost of offering is one dismissed prompt; the
        * cost of not offering is a ride reorganized behind somebody's back.
        *
        * NOT SHOWN ON THE LAST POINT OF A ROUTE, where lodging normally goes, which is
        * what stops this appearing on every route of a well-planned ride.
        */
  /**
        * The band that says the riding route should end about here.
        *
        * A BANNER ACROSS THE LIST, NOT A BUTTON ON A ROW: a small control tucked under
        * one row is a decoration, and this has to be an interruption. It carries the
        * hour, how far in that is, and what to do about it.
        *
        * INSIDE THE ROW ELEMENT rather than as a sibling `<li>`: the point list is a
        * Sortable container and every non-draggable child has to be accounted for
        * (#166). ON THE ROW BEFORE THE MOMENT, one per route.
        */
  function bedtimeOfferHtml(i, routeIndex) {
    const entry = stopByPoints().find((e) => e.routeIndex === routeIndex);
    if (!entry || entry.atPoint !== i) return "";
    const route = state.routes[routeIndex];
    const over = routeElapsedS(route) - entry.offsetS;
    return (
      '<div class="bedtime-band">' +
      '<span class="bedtime-band-fact">' +
      esc(fmtClockMin(state.meta.stopByMin)) +
      SEP +
      esc(fmtDist(entry.distM)) +
      " in" +
      // WHAT IS LEFT AFTER IT, the number that says whether this is a gentle nudge or a
      // route that badly overruns. Omitted when the route ends within the hour, where
      // "0h 12m still to ride" is noise.
      (over > 3600 ? SEP + esc(hm(over)) + " still to go" : "") +
      "</span>" +
      '<button type="button" class="row-bedtime-btn" data-route="' +
      routeIndex +
      '">Find somewhere to stay</button>' +
      "</div>"
    );
  }

  function lodgingOfferHtml(point, i, routeIndex) {
    const route = state.routes[routeIndex];
    if (!route || !SPLIT.canSplitAt(route, i)) return "";
    const roles = point.roles || [];
    if (!LODGING_ROLES.some((r) => roles.indexOf(r) >= 0)) return "";
    return (
      '<div class="row-lodging-offer">' +
      '<button type="button" class="row-split-offer" data-route="' +
      routeIndex +
      '" data-i="' +
      i +
      '">' +
      "Sleeping here? End the route" +
      "</button></div>"
    );
  }

  /**
        * How far into the route this point is, and how far it is on the current tank.
        * #220, in the planner's words: "to know when to add fuel stops I need to know
        * how many miles since the start, and how many since the last fuel stop."
        *
        * NOTHING ON THE FIRST POINT. THE SINCE-FUEL FIGURE IS SHOWN ONLY WHEN IT
        * DIFFERS from the distance into the route, or the same number is printed twice.
        * The dry marker is absent entirely when no range is on file — never a guess.
        */
  function distReadoutHtml(point, i, dist, route) {
    if (!dist || i <= 0) return "";
    const into = dist.cum[i];
    if (!(into > 0)) return "";
    const since = dist.since[i];
    const dry = dist.dryAt === i;
    const range = window.TB.range || {};
    // The arrival goes first and is ALWAYS rendered, empty on an undated route, so
    // patchArrivals() can fill it in place when a dwell or a leg changes.
    const parts = [
      '<span class="row-dist-eta">' + esc(arrivalLabel(route, i)) + "</span>",
      '<span class="row-dist-into">' + esc(fmtDist(into)) + " in</span>",
    ];
    // Rounded before comparing, or two figures a mile apart print identically. AND
    // NEVER ZERO: at a fuel stop `since` resets to 0 by design, so the pair differs
    // and would print "0 mi on this tank" under every fuel stop in the ride.
    if (since != null && Math.round(since) > 0 && Math.round(since) !== Math.round(into)) {
      parts.push('<span class="row-dist-fuel">' + esc(fmtDist(since)) + " on this " + esc(W("tank")) + "</span>");
    }
    if (dry) {
      // Names WHOSE tank: on a group ride the binding range belongs to somebody in
      // particular, and "you will run out" is the wrong sentence for the rider with
      // the big tank.
      const whose = range.riderName
        ? esc(range.riderName) + "\u2019s " + esc(range.bikeLabel || W("vehicle"))
        : "the smallest " + esc(W("tank"));
      parts.push(
        '<span class="row-dist-dry" data-tip="row-dist-dry" title="Past ' +
          whose +
          " (" +
          esc(String(range.miles)) +
          " mi). Add a " +
          esc(W("fuel")) +
          ' stop before here.">out of range</span>',
      );
    }
    return '<div class="row-dist"' + (dry ? ' data-dry="1"' : "") + ">" + parts.join("") + "</div>";
  }

  /**
        * "VMCSC split off here → Santa Cruz", on the row of the stop they left at.
        *
        * THE PEEL-OFF ROUTE IS AT THE BOTTOM OF THE LIST AND THIS IS WHAT MAKES THAT
        * READABLE. Its position is a correctness constraint — `resolveRouteRiders` is a
        * linear walk, so a route spliced in beside the cut poisons everything after it.
        *
        * **A SPLIT IS RIDERS LEAVING, AND GEOMETRY CANNOT TELL IT FROM A MEET.** Gating
        * on shape alone — a tagged non-main route whose first point is this one — is
        * ALSO what `cutJoiningTails()` leaves at a MEETING point, so a ride where three
        * groups converged read "VMCSC splits off here" at its two JOIN points. The gate
        * is `riderJunctions()`: who is on this road and not on the one that follows it.
        * Geometry still NAMES the group, matched on coordinates.
        *
        * **ON THE LAST POINT OF A ROUTE AND NOWHERE ELSE**, which keeps it to one line
        * per split: the stop exists on three routes afterwards.
        */
  function splitOffHtml(point, i, routeIndex) {
    const route = state.routes[routeIndex];
    if (!route || i !== route.points.length - 1) return "";
    const rr = state.routeRiders;
    const mine = rr && route.uid && rr.byUid[route.uid];
    // Null until the resolution loads, and null for a route the server has not seen —
    // a split's own two routes, until its save lands. Drawing nothing is honest:
    // whether anybody left is exactly what is not known.
    if (!mine) return "";
    // WHO IS ON THIS ROAD AND NOT ON THE ONE THAT FOLLOWS IT. The junction is
    // reported AT the following route, so it is read at this route's position plus
    // one — server positions, not indexes into state.routes, because an inactive
    // alternate sits in the array and not in the numbering.
    const junction = (rr.junctions || []).find((j) => j.position === mine.position + 1);
    const leavers = new Set((junction && junction.left) || []);
    if (!leavers.size) return "";
    const mainUid = state.meta.subgroups[0] && state.meta.subgroups[0].uid;
    const here = (d) => {
      const first = d.points[0];
      return first && first.lat === point.lat && first.lng === point.lng;
    };
    const left = ALT.activeRoutes(state.routes).filter((d) => {
      if (!d.subgroupUid || d.subgroupUid === mainUid || d === route || !here(d)) return false;
      // And it has to be a road one of the LEAVERS actually took, or a meet's leftover
      // tail is named as the group that left.
      const on = rr.byUid[d.uid];
      return !!on && on.riderIds.some((id) => leavers.has(id));
    });
    if (!left.length) return "";
    // A REAL BUTTON THAT GOES THERE, not a colored sentence: the peel-off route is at
    // the bottom of the list by construction, so the line has to be the way to it.
    // Keyed by uid because the index changes on every later split.
    return left
      .map((d) => {
        const g = subgroupByUid(d.subgroupUid);
        const dest = d.points[d.points.length - 1];
        const to = d.points.length > 1 && dest.name ? " → " + esc(dest.name) : "";
        const name = esc((g && g.name) || "A group");
        return (
          '<button type="button" class="row-splitoff" data-splitoff="' +
          esc(d.uid) +
          '" data-tip="row-splitoff" title="Go to their route">' +
          name +
          " splits off here" +
          to +
          "</button>"
        );
      })
      .join("");
  }

  // `n` is the row's stop number, or null for a POI — worked out by orderedRows()
  // because it counts stops only and `i` indexes the whole list.
  function pointRowHtml(kind, point, i, routeIndex, n, dist) {
    const isStop = kind === "stop";
    return (
      '<li class="point-row" data-kind="' +
      kind +
      '" data-i="' +
      i +
      '" data-route="' +
      routeIndex +
      '" data-uid="' +
      esc(point.uid || "") +
      '">' +
      '<div class="row-main">' +
      // Both kinds reorder: a POI has a place in the list of its own. A REAL <button>
      // WITH ARROW KEYS, which carries the two properties Move up / Move down used
      // to — a keyboard path, and reordering that still works when the SortableJS
      // CDN does not.
      '<button type="button" class="row-drag" data-tip="row-drag" title="Drag to reorder, or focus and use the arrow keys"' +
      ' aria-label="Reorder ' +
      esc(point.name || "this point") +
      '"></button>' +
      // THE CHECKBOX REPLACES THE NUMBER rather than joining it: a 380px row has no
      // spare width, and the stop number is redundant while you are ticking boxes.
      (state.select?.scope === "point"
        ? '<input type="checkbox" class="row-pick" data-route="' +
          routeIndex +
          '" data-kind="' +
          kind +
          '" data-i="' +
          i +
          '"' +
          (state.select.points.has(pointKey(routeIndex, kind, i)) ? " checked" : "") +
          ' aria-label="Select ' +
          (isStop ? "stop " + n : "POI") +
          '">'
        : isStop
          ? '<span class="row-num">' + n + "</span>"
          : '<span class="row-num poi-dot"></span>') +
      '<input class="row-name" data-tip="row-name" title="Type to rename, or search for a different place" name="' +
      kind +
      "-name-" +
      i +
      // data-1p-ignore for the reason on .route-title, and this is the strongest case
      // of the three: the field is called `stop-name-0`, so a password manager has
      // both a label and a name attribute telling it this is somebody's name.
      '" type="text" maxlength="255" autocomplete="off" data-1p-ignore placeholder="' +
      (isStop ? "Stop name" : "POI name") +
      '" value="' +
      esc(point.name) +
      '">' +
      // POIs get the same dwell field; blank means "rode past without stopping", which
      // is why it stays a placeholder rather than a zero. TYPE="TEXT", not "number",
      // which is the price of the format being a preference: "1h 30m" is not a
      // number. The stored value is still an integer of minutes.
      '<input class="row-dur" name="' +
      kind +
      "-duration-" +
      i +
      '" type="text" autocomplete="off" inputmode="' +
      DUR.inputMode(durFormat) +
      '" placeholder="' +
      esc(DUR.placeholder(durFormat)) +
      '" data-tip="row-dur" title="' +
      (isStop ? "Stop duration" : "How long you stop here, if you stop") +
      " (" +
      esc(DUR.unitName(durFormat)) +
      ')" value="' +
      esc(DUR.format(point.durationMin, durFormat)) +
      '">' +
      '<button type="button" class="row-roles-btn" data-tip="row-roles" title="' +
      esc(roleTitle(point)) +
      '" aria-label="Categories">' +
      // Empty rather than a "+" glyph: the dot IS the affordance and it is drawn in
      // CSS. aria-hidden because the button already carries its own label.
      (roleIconsHtml(point) || '<span class="role-add" aria-hidden="true"></span>') +
      "</button>" +
      '<span class="row-actions">' +
      // U+22EE, the VERTICAL ellipsis, not U+22EF: the same control at roughly a third
      // of the width.
      // Shown only when something is filled in, so a rider can see which stops carry
      // a reservation without opening every row. Not a button: a second affordance
      // for the same thing costs width the name field needs.
      (hasDetails(point.details)
        ? '<span class="row-detail-flag" data-tip="row-detail-flag" title="Has reservation details" aria-label="Has reservation details">\u2731</span>'
        : "") +
      '<button type="button" class="row-menu-btn" data-tip="row-menu" title="More" aria-label="More actions for this ' +
      (isStop ? "stop" : "POI") +
      '" aria-haspopup="menu" aria-expanded="false">⋮</button>' +
      "</span></div>" +
      distReadoutHtml(point, i, dist, state.routes[routeIndex]) +
      bedtimeOfferHtml(i, routeIndex) +
      lodgingOfferHtml(point, i, routeIndex) +
      '<div class="row-roles"' +
      (rolesAreOpen(routeIndex, i) ? "" : " hidden") +
      ">" +
      rolePickerHtml(point) +
      "</div>" +
      splitOffHtml(point, i, routeIndex) +
      // A note that has been written stays visible on the row. The textarea moved into
      // the details panel, so without this a rider's own note would be two clicks
      // away — and a note is the kind of thing you write in order to see it while
      // planning. Read-only, one line, ellipsised.
      (point.description
        ? '<p class="row-note" title="' + esc(point.description) + '">' + esc(point.description) + "</p>"
        : "") +
      // TWO NOTES BOXES, ONE PANEL, AND THE SPLIT INSIDE IT IS LOAD-BEARING.
            // `.row-desc` writes `point.description`, which is PUBLIC — payload, ride.json,
            // every export. `.detail-body` holds the owner-only box.
            //
            // The public one is OUTSIDE `.detail-body` because that body is re-rendered on
            // its own whenever a link is added or removed, and it used to be the WHOLE
            // panel — so a rider typing a note who pressed Add link lost it (#188).
      '<div class="row-details" hidden>' +
      '<label class="detail-field detail-desc"><span>Notes everyone on the ride can see</span>' +
      '<textarea class="row-desc" name="' +
      kind +
      "-notes-" +
      i +
      '" maxlength="2000" placeholder="Where to park, what the turn looks like, why we are stopping">' +
      esc(point.description) +
      "</textarea></label>" +
      '<div class="detail-body">' +
      detailsHtml(point, kind, i) +
      "</div>" +
      "</div>" +
      "</li>"
    );
  }

  // The private half of a stop: reservations, codes, check-in, links, notes.
    // Fields are chosen by role, so a gas stop does not present a check-out time,
    // and the block is `hidden` until opened from the row menu. Every input carries
    // `data-field` and one delegated handler writes whichever changed.
  const DETAIL_LABELS = {
    confirmation: "Confirmation number",
    checkInAt: "Check in",
    checkOutAt: "Check out",
    phone: "Phone",
    address: "Address",
  };

  // datetime-local wants "YYYY-MM-DDTHH:MM" and the value is stored as an ISO
    // string with an offset. Sliced rather than round-tripped through a Date, which
    // would re-interpret it in the browser's zone and shift it.
    // A check-in is a wall clock in a place, exactly like a route's start. This used
    // to slice while the WRITE path attached the browser's offset, so a 3pm check-in
    // typed in California was stored as 22:00. Both ends go through one module now.
  const toLocalInput = (iso) => window.TBRouteClock.isoToInput(iso);

  function detailsHtml(point, kind, i) {
    const d = point.details || blankDetails();
    const fields = detailFieldsFor(point.roles);
    let out = '<div class="detail-grid">';
    for (const f of fields) {
      if (f === "notes" || f === "links") continue;
      const isTime = f === "checkInAt" || f === "checkOutAt";
      out +=
        '<label class="detail-field"><span>' +
        esc(DETAIL_LABELS[f]) +
        "</span>" +
        '<input type="' +
        (isTime ? "datetime-local" : f === "phone" ? "tel" : "text") +
        '"' +
        ' data-field="' +
        f +
        '"' +
        ' name="' +
        kind +
        "-" +
        f +
        "-" +
        i +
        '"' +
        (isTime ? "" : ' maxlength="' + (f === "confirmation" ? 120 : f === "phone" ? 40 : 300) + '"') +
        ' autocomplete="off" value="' +
        esc(isTime ? toLocalInput(d[f]) : d[f] || "") +
        '"></label>';
    }
    out += "</div>";

    out += '<div class="detail-links">';
    (d.links || []).forEach((l, n) => {
      out +=
        '<div class="detail-link" data-link="' +
        n +
        '">' +
        '<input type="text" data-field="linkLabel" maxlength="60" placeholder="Label" value="' +
        esc(l.label || "") +
        '">' +
        '<input type="url" data-field="linkUrl" maxlength="500" placeholder="https://" value="' +
        esc(l.url || "") +
        '">' +
        '<button type="button" class="detail-link-del" aria-label="Remove link">\u00d7</button>' +
        "</div>";
    });
    out +=
      '<button type="button" class="detail-link-add"' +
      ((d.links || []).length >= MAX_LINKS ? " disabled" : "") +
      ">Add link</button></div>";

    out +=
      // "Only you" rather than "Private", because the box above it is also a notes box
      // and the whole difference is who reads it.
      '<label class="detail-field detail-notes"><span>Notes only you can see</span>' +
      '<textarea data-field="notes" maxlength="2000" placeholder="Gate code, confirmation number, who to ask for">' +
      esc(d.notes || "") +
      "</textarea></label>";

    // Stated on the surface rather than only in the code: a rider deciding whether to
    // type a door code into a web app is entitled to know where it goes.
    out +=
      '<p class="detail-privacy">Only you can see this. It stays out of shared links and every export except your own backup.</p>';
    return out;
  }

  // Reads the row's OWN route, not the active one. Those are the same by the time a
  // handler runs, but relying on that ordering would make this quietly wrong the
  // first time something read a row without having clicked it.
  function pointOf(row) {
    const i = Number(row.dataset.i);
    const route = state.routes[Number(row.dataset.route)];
    if (!route) return null;
    return route.points[i];
  }

  // Stops and POIs in the order you would meet them.
    //
    // ONE INDEX SPACE: a row's `data-i` indexes route.points whatever its kind, so
    // pointOf(), movePoint() and deletePoint() all take the same number. THE ARRAY IS
    // THE ORDER — this used to interleave two arrays by projecting the POIs onto the
    // track, which had no answer at all before a route existed.
    //
    // `n` is the stop number a row displays, or null for a POI.
  function orderedRows(route) {
    let stopN = 0;
    return route.points.map((point, i) => ({
      kind: point.kind,
      point,
      i,
      n: point.kind === "stop" ? ++stopN : null,
    }));
  }

  // WHICH CATEGORY PUTS FUEL BACK IN (#31): the ride's own power when the planner
  // set one, so the chip's word and its search agree, then the binding bike's,
  // then the rider's default. The arithmetic is TBRange.fuelRoleOf(), the pinned
  // twin of fuelRoleOf() in src/subgroups/rendezvous.ts.
  //
  // NULL ON A PEDAL RIDE (#446), AND NULL IS NOT GAS: no range, so no ring, no E
  // markers, no dry stretch, no Range button, no out-of-range flag and no fuel chip.
  function fuelRole() {
    const range = window.TB.range || {};
    const profile = (window.TBVocabData && window.TBVocabData.profile) || {};
    return RANGE.fuelRoleOf({
      ridePower: state.meta.power,
      rideVehicle: state.meta.vehicle,
      bikeFuel: range.fuelType,
      profilePower: profile.power,
      profileVehicle: profile.vehicle,
    });
  }

  // The group's binding range in meters, or null when nobody on the ride has one on
  // file. NULL MUST STAY NULL all the way to the renderer — a fuel warning built on
  // an invented number is worse than none because it looks like one.
  //
  // NULL ON A PEDAL RIDE TOO, whatever is on file (#446): a bicycle has no tank, and
  // every fuel surface in this file reads this before it draws anything.
  function rangeM() {
    if (!fuelRole()) return null;
    const mi = window.TB.range && window.TB.range.miles;
    // window.TB.range.miles is always MILES, whatever the rider's preference:
    // converting it with the display unit here would read a metric rider's 300 km
    // tank as 300 miles.
    return typeof mi === "number" && mi > 0 ? mi * window.TBUnits.METERS_PER_MILE : null;
  }

  // Everything the rows of one route need to say how far in they are. Computed once
  // per render: each of these walks the whole route, so doing it inside
  // pointRowHtml would make a 400-point route quadratic.
  function routeDistances(route, carryM) {
    const role = fuelRole();
    return {
      cum: DIST.cumulativeM(route),
      // Empty on a pedal ride: there is no tank for a row to count miles on.
      since: role ? DIST.sinceRefuelM(route, role, carryM) : [],
      dryAt: role ? DIST.firstDryPoint(route, role, rangeM(), carryM) : null,
    };
  }

  // How far into the tank each route starts (#451): the group carries what it had
  // left from the route before, so route 2 starts low when route 1 ended low. One
  // walk over the ride, done once per render or per frame by the caller.
  function routeCarries() {
    const active = (r) => !window.TBTime.isLosingAlt(r);
    return RANGE.carriesM(state.routes, fuelRole(), rangeM(), DIST.cumulativeM, active);
  }

  // One route's rows. Takes the route index rather than reading the active one,
  // because every route's list is on screen.
  function renderRouteList(r) {
    const list = document.querySelector('.point-list[data-route="' + r + '"]');
    if (!list) return;
    const route = state.routes[r];
    if (!route) return;
    const dist = routeDistances(route, routeCarries()[r] || 0);
    list.innerHTML =
      orderedRows(route)
        .map(
          (row) =>
            // The gap ABOVE each row, so slot `i` means "before points[i]" and the
            // indices read the same way addPoint's `at` does. The gap below the last
            // row is the bottom add-row, so no slot is rendered for it.
            slotHtml(r, route, row.i, null) +
            pointRowHtml(row.kind, row.point, row.i, r, row.n, dist) +
            viaRowsHtml(r, route, row.i),
        )
        .join("") + addRowHtml(r, route);
    hydrateIcons(list);
  }

  // THE LAST ROW OF EVERY ROUTE IS A SEARCH FIELD, replacing a single box above the
    // whole list that had to guess which route you meant — type an address on route 4
    // and it lands on route 2. Rendered on every route whether or not it has points,
    // so it is also the empty state.
    //
    // NOT a .point-row: it has no point behind it, and wireList()'s handlers all
    // resolve a row to `state.routes[route].points[i]`. SortableJS is told to leave
    // it alone.
    // A hairline with a + in it, between two rows. Rendered for every gap rather than
    // on hover, because a control that only exists under the pointer does not exist
    // on a touch screen.
    // `via` names WHICH slot this is when several share an `at`: every slot in a
    // leg's stack inserts at the same index, so without a second key one + opened a
    // field in every gap on the leg.
  function insertSlotHtml(r, at, via) {
    const viaAttr = via == null ? "" : '" data-via="' + via;
    return (
      '<li class="insert-slot" data-route="' +
      r +
      '" data-at="' +
      at +
      viaAttr +
      '">' +
      '<button type="button" class="insert-btn" data-route="' +
      r +
      '" data-at="' +
      at +
      viaAttr +
      '"' +
      ' data-tip="insert-slot" title="Add a point here" aria-label="Add a point above point ' +
      (at + 1) +
      '">+</button>' +
      "</li>"
    );
  }

  // One gap: the hairline, or the search field when this is the gap the rider
  // opened. Every gap goes through it so the two states cannot be rendered by two
  // different pieces of arithmetic.
  function slotHtml(r, route, at, via) {
    const open = state.insertAt;
    const isOpen = open && open.route === r && open.at === at && (open.via == null ? via == null : open.via === via);
    return isOpen ? addRowHtml(r, route, at) : insertSlotHtml(r, at, via);
  }

  /**
        * The shaping points on one leg, as their own rows under the point they follow.
        *
        * A SHAPING POINT IS NOT A POINT, and these rows exist because it is also not
        * invisible. A via stays out of `route.points`, out of the numbering and out of
        * every arithmetic that walks the route; what it gained is a row, because "I
        * dragged the route onto 25 and nothing appeared in the pane" is what a feature
        * whose only surface is a map dot costs.
        *
        * NOT A `.point-row`, AND THAT IS LOAD-BEARING IN THREE PLACES: wireList()'s
        * handlers resolve a row to `state.routes[route].points[i]`; SortableJS is told
        * to leave it alone; and #166 — the list's raw child indices already run at 2n+1.
        *
        * `legs[i]` joins `points[i]` to `points[i+1]`, so a leg's vias render below the
        * point they leave.
        */
  function viaRowsHtml(r, route, i) {
    const vias = (route.legs[i] && route.legs[i].viaPoints) || [];
    if (!vias.length) return "";
    return vias
      .map(
        (v, vi) =>
          // THE SAME GAP THE POINT ROWS GET, above each one: the stack reads as one
          // list or it reads as two. Every one of these inserts at `i + 1`, because a
          // stop dropped anywhere along that leg goes in at the same index; `vi` is
          // what tells the slots apart in state.insertAt.
          slotHtml(r, route, i + 1, vi) +
          '<li class="via-row" data-route="' +
          r +
          '" data-leg="' +
          i +
          '" data-via="' +
          vi +
          '">' +
          '<span class="via-mark" aria-hidden="true"></span>' +
          // NO NAME AND NO NUMBER, because it has neither. What it can honestly say is
          // which of a leg's shaping points it is, and only when there is more than
          // one to tell apart.
          '<span class="via-name">Shaping point' +
          (vias.length > 1 ? " " + (vi + 1) : "") +
          "</span>" +
          '<button type="button" class="via-del" data-route="' +
          r +
          '" data-leg="' +
          i +
          '" data-via="' +
          vi +
          '" data-tip="via-del" title="Remove this shaping point"' +
          ' aria-label="Remove shaping point' +
          (vias.length > 1 ? " " + (vi + 1) : "") +
          " after point " +
          (i + 1) +
          '">&times;</button>' +
          "</li>",
      )
      .join("");
  }

  // `at` is the slot this row inserts into, or undefined for the route's own bottom
  // row, which appends. It rides on the element as data-at so every handler below
  // reads it from one place rather than keeping its own copy.
  function addRowHtml(r, route, at) {
    const full = route.points.length >= MAX_POINTS;
    const slot = at == null ? "" : ' data-at="' + at + '"';
    return (
      '<li class="add-row' +
      (at == null ? "" : " is-insert") +
      '" data-route="' +
      r +
      '"' +
      slot +
      ">" +
      '<span class="add-row-mark" aria-hidden="true">+</span>' +
      '<input class="add-search" type="text" autocomplete="off" spellcheck="false"' +
      ' placeholder="' +
      (full ? "Point limit reached" : "Search, or click the map") +
      '"' +
      (full ? " disabled" : "") +
      ' aria-label="Add a place to ' +
      esc(routeLabel(r)) +
      '">' +
      // Arms the next map click for THIS route. The armed state is derived from
      // state.arm rather than left on the element, because this row is rebuilt on
      // every structural change.
      '<button type="button" class="add-place-btn' +
      (isArmed(r, at) ? " is-armed" : "") +
      '"' +
      ' data-route="' +
      r +
      '"' +
      slot +
      (full ? " disabled" : "") +
      ' aria-pressed="' +
      (isArmed(r, at) ? "true" : "false") +
      '"' +
      ' data-tip="map-add" title="' +
      (full ? "Point limit reached" : "Add a point to " + esc(routeLabel(r)) + " by clicking the map") +
      '">' +
      "+ Point</button>" +
      chipsHtml(r, full, at) +
      "</li>"
    );
  }

  // The categories worth one tap, and nothing more: fuel, a meal, a bed, coffee.
    // A row of seventeen chips would be a worse version of typing the word.
    //
    // Each chip carries the ROLE, so a picked result arrives already tagged.
  const stationWord = () => (fuelRole() === "charge" ? "charger" : "gas station");

  // The fuel chip follows fuelRole(), so an electric ride searches chargers, and a
  // pedal ride has no fuel chip at all (#446) — its fuel word is blank under pedal.
  function chips() {
    const role = fuelRole();
    const charge = role === "charge";
    const fuel = role ? [{ role, label: Wc("fuel"), query: charge ? "EV charging station" : "gas station" }] : [];
    return [
      ...fuel,
      { role: "food", label: "Food", query: "restaurant" },
      { role: "coffee", label: "Coffee", query: "coffee shop" },
      { role: "hotel", label: "Lodging", query: "hotel" },
    ];
  }

  // HOW FAR OFF THE ROUTE IS WORTH IT, in MILES — always miles, whatever unit the
    // rider reads, because the value is compared against meters through one
    // conversion.
    //
    // A CONSTANT AND NOT A CONTROL: the corridor width is a preference, not a
    // per-search decision, and asking every time put two controls in front of a
    // question the rider had answered by tapping a chip. If it ever moves it belongs
    // in ride preferences.
  const CORRIDOR_MI = 15;

  // Whether the last corridor search covered the whole route or left gaps between
  // its circles — see MAX_CORRIDOR_SAMPLES for why a long enough route still cannot
  // be covered in one press.
  let corridorPartial = false;

  // The ceiling on how many Places calls one chip tap may spend. Text Search is
    // billed per request, so this is a money number.
    //
    // TWELVE, NOT SIX, and the count is DERIVED from it rather than always spent — so
    // short routes got CHEAPER. Six was chosen when the radius was believed to grow
    // with the route; it does not, the proxy caps it at 50 km, so six left 37-mile
    // holes in a 593-mile route. Twelve covers about 745 miles; past that
    // samplesCoverAll() reports false and the panel says so.
  const MAX_CORRIDOR_SAMPLES = 12;

  /** What a chip promises. A slot chip searches its own leg whichever scope is
   *  selected, so it names that rather than the scope. */
  function chipTitle(c, isSlot) {
    const what = c.label.toLowerCase();
    if (isSlot) return "Find " + what + " along this leg";
    return "Find " + what + (state.corridorOn ? " anywhere along this route" : " on the part of the map you can see");
  }

  function chipsHtml(r, full, at) {
    if (full) return "";
    const slot = at == null ? "" : ' data-at="' + at + '"';
    return (
      '<div class="add-chips" role="group" aria-label="Find nearby">' +
      chips().map(
        (c) =>
          '<button type="button" class="chip" data-route="' +
          r +
          '" data-chip="' +
          c.role +
          '"' +
          slot +
          ' title="' +
          esc(chipTitle(c, at != null)) +
          '">' +
          esc(c.label) +
          "</button>",
      ).join("") +
      "</div>" +
      // ONCE PER ROUTE, ON THE ROUTE'S OWN BOTTOM ROW — never on an insert slot. The
      // scope is one session-wide flag, so a copy in every add-row meant a six-point
      // route drawing seven of them. One control cannot disagree with itself.
      (at == null ? corridorHtml(r) : "")
    );
  }

  /**
        * #50's search scope: near the last point, or along the whole route.
        *
        * TWO NAMED STATES, NOT A CHECKBOX AND A SLIDER — both are always on screen, so
        * the control says what it does rather than what it is not doing.
        *
        * NEAR HERE IS THE DEFAULT. The width it searches is CORRIDOR_MI and there is no
        * control for it.
        */
  function corridorHtml(r) {
    const on = state.corridorOn;
    const opt = (along, label, title) =>
      '<button type="button" class="scope-btn' +
      (on === along ? " is-on" : "") +
      '"' +
      ' data-route="' +
      r +
      '" data-along="' +
      (along ? "1" : "0") +
      '"' +
      ' aria-pressed="' +
      (on === along ? "true" : "false") +
      '" data-tip="scope-btn" title="' +
      esc(title) +
      '">' +
      esc(label) +
      "</button>";
    const width = Math.round(window.TBUnits.distanceFromMiles(CORRIDOR_MI, UNITS)) + " " + distUnit;
    return (
      '<div class="add-corridor" role="group" aria-label="Where to search">' +
      opt(false, "On screen", "Search the part of the map you can see") +
      opt(true, "Along the route", "Search the whole route, within " + width + " of the route") +
      "</div>"
    );
  }

  // Kept under its old name for the ~15 callers that mean "redraw what I just
  // changed". They all edit the active route, which is the route they are called
  // from — a row handler sets it before doing anything else.
  function renderList() {
    const r = activeIndex();
    if (r != null) renderRouteList(r);
  }

  // The route index is required now: every route's rows are on the page, so
  // [data-kind][data-i] alone matches one row per route.
  function focusRow(kind, i, routeIndex) {
    const r = routeIndex == null ? activeIndex() : routeIndex;
    const row = document.querySelector(
      '.point-row[data-route="' + r + '"][data-kind="' + kind + '"][data-i="' + i + '"]',
    );
    if (!row) return;
    // A row inside a shut route cannot be scrolled to, so open it first.
    const sec = row.closest(".route-section");
    if (sec && sec.classList.contains("is-shut")) {
      sec.classList.remove("is-shut");
      const twirl = sec.querySelector(".route-twirl");
      if (twirl) twirl.setAttribute("aria-expanded", "true");
    }
    row.scrollIntoView({ block: "nearest", behavior: "smooth" });
    row.classList.add("flash");
    setTimeout(() => row.classList.remove("flash"), 900);
  }

  const hm = (secs) => {
    const h = Math.floor(secs / 3600);
    const m = Math.round((secs % 3600) / 60);
    return (h ? h + "h " : "") + m + "m";
  };

  function routeTotals(route) {
    return {
      meters: route.legs.reduce((n, l) => n + l.distanceM, 0),
      riding: route.legs.reduce((n, l) => n + legDurationS(l), 0),
      // Still computed although it is no longer displayed: routeElapsedS is riding plus
      // stopped, and every derived end time and the timeline slider are built on it.
      stopped: routeStoppedS(route),
      estimated: routeIsEstimated(route),
      // Live rather than the value stored at last save, which would be stale the moment
      // a stop moves. window.TBTwist caches on the legs array.
      twist: routeTwistiness(route),
    };
  }

  function renderTotals() {
    const totalsEl = $("totals");
    // ANY POINT, not any stop: a route of POIs draws a road and has a mileage.
    const anyPoints = state.routes.some((r) => r.points.length > 0);
    if (!anyPoints) {
      totalsEl.textContent = "";
      return;
    }
    // "~" marks a riding figure that includes an estimated leg, so a number the
    // router never produced is never shown as though it had. Time stopped used to
    // sit at the end of this line: it is a number nobody plans around, where what
    // the road is actually like is.
    const line = (t, withLink) =>
      window.TBUnits.distanceFrom(t.meters, UNITS).toFixed(1) +
      " " +
      distUnit +
      SEP +
      (t.estimated ? "~" : "") +
      hm(t.riding) +
      " " +
      W("travel") +
      (t.twist
        ? SEP +
          twistScale(twistRank(t.twist.dpm), twistLabel(t.twist.dpm), twistTitle(t)) +
          (withLink ? faqLink("twistiness", "twistiness") : "")
        : "");

    // The band's line and word on the readout; the numbers behind them on hover.
    // "252°/mi" means nothing to a rider, but it is the thing to check when the
    // rating looks wrong. Hoisted: `line` above reads it.
    function twistTitle(t) {
      if (!t.twist) return "";
      // CONVERTED FOR DISPLAY, LABELED FROM THE MILE FIGURE: the band is a threshold
      // in degrees per MILE, so only the number moves.
      let s =
        Math.round(window.TBUnits.twistFrom(t.twist.dpm, UNITS)) +
        window.TBUnits.twistUnit(UNITS) +
        " of heading change";
      // Only worth saying when the best stretch is meaningfully better than the route
      // as a whole; on a uniformly twisty route it is the same number twice.
      if (t.twist.bestDpm && t.twist.bestDpm > t.twist.dpm * 1.25) {
        s +=
          ", best " +
          window.TBUnits.distanceFromMiles(t.twist.bestMiles, UNITS).toFixed(1) +
          " " +
          distUnit +
          " at " +
          Math.round(window.TBUnits.twistFrom(t.twist.bestDpm, UNITS));
      }
      return s;
    }

    // The routes that COUNT, everywhere below. A ride carrying two ways to do
    // Thursday is not twice as long, and this readout has to agree with what the
    // server stores on the next save.
    const counted = ALT.activeRoutes(state.routes);

    if (counted.length === 1) {
      const t = routeTotals(counted[0]);
      // innerHTML, not textContent: line() carries the twistiness "?" link. Nothing
      // user-supplied reaches it, so there is no injection surface.
      totalsEl.innerHTML = line(t, true);
      totalsEl.title = twistTitle(t);
      // The tip key rides on the element that carries the title. The tour's "that is a
      // route" step anchors on this key, so it has to exist on a one-route ride.
      totalsEl.setAttribute("data-tip", "totals-ride");
      return;
    }
    totalsEl.removeAttribute("data-tip");

    // With several routes the ride total is the number that matters. The fold lives
    // in TBAlt.rideRollup, beside the server's own rule and with tests — including
    // the one pinning the distance-weighted twistiness mean.
    const ride = ALT.rideRollup(counted.map(routeTotals));
    // The per-route figures only exist when a route is selected. On "All" the ride
    // figures stand alone, but the line that would hold them is still emitted, empty.
    const r = editIndex();
    const routeT = r == null ? null : routeTotals(state.routes[r]);
    totalsEl.title = "";
    totalsEl.innerHTML =
      '<span class="totals-ride" data-tip="totals-ride" title="' +
      esc(twistTitle(ride)) +
      '">' +
      // The count of routes that COUNT, not of sections on screen: saying "5 routes"
      // beside a mileage that only covers three would make both look wrong.
      counted.length +
      " " +
      (counted.length === 1 ? W("route") : Ws("route")) +
      SEP +
      line(ride, true) +
      "</span>" +
      // THE ROUTE LINE IS EMITTED EITHER WAY, empty on "All", so the block is the same
      // height whichever way the scrubber is set. Two spans rather than one string, so
      // the stylesheet can shrink the name and never the figures.
      '<span class="totals-route"' +
      (routeT ? ' title="' + esc(twistTitle(routeT)) + '"' : "") +
      ">" +
      (routeT
        ? '<span class="totals-route-name">' +
          esc(routeLabel(r)) +
          ":</span>" +
          '<span class="totals-route-figs">' +
          line(routeT, false) +
          "</span>"
        : "") +
      "</span>";
  }

  /**
        * Keep the row's read-only note line in step with the box being typed into.
        * Both render from `point.description` at different times, and a re-render would
        * reconcile them — which must not happen, the caret being in the textarea.
        *
        * Creates and removes the element rather than hiding it: an empty `<p>` would
        * put its margin under every row nobody has written on.
        */
  function syncRowNote(row, point) {
    const text = point.description || "";
    let el = row.querySelector(".row-note");
    if (!text) return el && el.remove();
    if (!el) {
      el = document.createElement("p");
      el.className = "row-note";
      row.insertBefore(el, row.querySelector(".row-details"));
    }
    el.textContent = text;
    el.title = text;
  }

  // The undo-coalesce key for one field on one row, shared with replacePoint(). It
  // read `row.dataset.index` — an attribute no row carries — so every row's name
  // field coalesced into one step and renaming two stops was one undo.
  const rowEditKey = (kind, i, field) => "row:" + (kind || "") + ":" + i + ":" + field;

  // Delegated events for both lists.
  function wireList(listEl) {
    listEl.addEventListener("input", (e) => {
      const row = e.target.closest(".point-row");
      if (!row) return;
      const point = pointOf(row);
      if (!point) return;
      // Keyed by the row and the field, so a run of keystrokes folds into one step.
      beginEdit("edit stop", rowEditKey(row.dataset.kind, row.dataset.i, e.target.className));
      if (e.target.classList.contains("row-name")) point.name = e.target.value;
      if (e.target.classList.contains("row-desc")) {
        point.description = e.target.value;
        // PATCHED IN PLACE, NEVER RE-RENDERED: the preview line on the row is built from
        // the same value, and this handler cannot call renderRouteList(), which would
        // destroy the textarea being typed in. #188.
        syncRowNote(row, point);
      }
      // The detail fields, all of them, through one branch; `data-field` is what makes
      // that possible. `details` is created lazily on the first keystroke, so a stop
      // nobody has typed into keeps `details: null`, which the server reconciles as
      // "no row".
      const field = e.target.dataset && e.target.dataset.field;
      if (field) {
        if (!point.details) point.details = blankDetails();
        if (field === "linkLabel" || field === "linkUrl") {
          const n = Number(e.target.closest(".detail-link").dataset.link);
          const link = point.details.links[n];
          if (link) link[field === "linkLabel" ? "label" : "url"] = e.target.value;
        } else if (field === "checkInAt" || field === "checkOutAt") {
          // The digits the rider typed, carried as UTC. Attaching the BROWSER's offset
          // here is what moved a 3pm check-in by seven hours.
          point.details[field] = window.TBRouteClock.inputToIso(e.target.value);
        } else {
          point.details[field] = e.target.value;
        }
        markDirty();
        return;
      }
      if (e.target.classList.contains("row-dur")) {
        // Parsed on every keystroke, reformatted on none of them: rewriting the field as
        // it is typed strands the caret ("1." becomes "1.0") and breaks "1h " before
        // the minutes are typed. An unparseable value stores null rather than the last
        // good number.
        point.durationMin = DUR.parse(e.target.value, durFormat);
        refreshDerived();
      }
      markDirty();
    });

    // Tidy the duration on the way out, so "90m" in hours mode settles to "1.5" and a
    // typo settles to blank rather than sitting there looking stored. focusout, not
    // blur, because blur does not bubble and this listener is delegated. It writes
    // the field only — the value was parsed into state on input.
    listEl.addEventListener("focusout", (e) => {
      if (!e.target.classList || !e.target.classList.contains("row-dur")) return;
      const row = e.target.closest(".point-row");
      const point = row && pointOf(row);
      if (!point) return;
      e.target.value = DUR.format(point.durationMin, durFormat);
    });

    // THE KEYBOARD HALF OF THE DRAG HANDLE, and the reason Move up / Move down could
    // come off the row menu at all. preventDefault because the drawer scrolls, and an
    // arrow key that both moves the point and scrolls the panel loses the row.
    listEl.addEventListener("keydown", (e) => {
      const grip = e.target.closest(".row-drag");
      if (!grip) return;
      const dir = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
      if (!dir) return;
      e.preventDefault();
      const row = grip.closest(".point-row");
      if (!row) return;
      // movePoint() works on the ACTIVE route and a row can belong to one that is not
      // it, the reason every handler here calls setActive first.
      setActive(Number(row.dataset.route));
      const uid = row.dataset.uid;
      movePoint(Number(row.dataset.i), dir);
      // renderList() has replaced the focused button, so focus goes back on the same
      // POINT's grip BY UID — the index is precisely what just changed.
      const moved = uid && listEl.querySelector('.point-row[data-uid="' + CSS.escape(uid) + '"] .row-drag');
      if (moved) moved.focus();
    });

    listEl.addEventListener("click", (e) => {
      // BEFORE THE .point-row LOOKUP, because a via row is not one: every handler below
      // resolves a row to state.routes[route].points[i].
      const viaDel = e.target.closest(".via-del");
      if (viaDel) {
        return removeVia(Number(viaDel.dataset.route), Number(viaDel.dataset.leg), Number(viaDel.dataset.via));
      }
      const row = e.target.closest(".point-row");
      if (!row) return;
      const i = Number(row.dataset.i);
      const isStop = row.dataset.kind === "stop";
      const point = pointOf(row);
      const btn = e.target.closest("button");
      if (!btn) return;
      if (btn.classList.contains("row-menu-btn")) return toggleRowMenu(row, btn);
      if (btn.classList.contains("row-menu-item")) {
        const act = btn.dataset.act;
        closeRowMenu();
        if (act === "details") {
          const box = row.querySelector(".row-details");
          // Re-rendered on open rather than at row build time, the rider may have
          // changed the stop's roles since. ONLY `.detail-body` is rewritten: the
          // rider-visible note sits outside it precisely so a role change cannot
          // destroy what is being typed into it.
          box.querySelector(".detail-body").innerHTML = detailsHtml(point, row.dataset.kind, i);
          box.hidden = false;
          const first = box.querySelector("textarea, input");
          if (first) first.focus();
          return;
        }
        if (act === "comment") return commentOnPoint(point.uid);
        if (act === "save-place") return savePointAsPlace(point);
        if (act === "duplicate") return duplicatePoint(row.dataset.kind, i);
        if (act === "delete") return deletePoint(i);
        if (act === "kind") return setPointKind(i, point.kind === "stop" ? "poi" : "stop");
        if (act === "select") return startSelect("point");
        if (act === "split") return splitRouteHere(Number(row.dataset.route), i);
        if (act === "split-group") return openSplitGroup(Number(row.dataset.route), i);
        return;
      }
      if (btn.classList.contains("detail-link-add")) {
        beginEdit("add link");
        if (!point.details) point.details = blankDetails();
        if (point.details.links.length >= MAX_LINKS) return toast("Up to " + MAX_LINKS + " links per stop", true);
        point.details.links.push({ label: "", url: "" });
        const box = row.querySelector(".detail-body");
        box.innerHTML = detailsHtml(point, row.dataset.kind, i);
        const inputs = box.querySelectorAll(".detail-link input");
        if (inputs.length) inputs[inputs.length - 2].focus();
        markDirty();
        return;
      }
      if (btn.classList.contains("detail-link-del")) {
        beginEdit("remove link");
        const n = Number(btn.closest(".detail-link").dataset.link);
        if (point.details) point.details.links.splice(n, 1);
        row.querySelector(".detail-body").innerHTML = detailsHtml(point, row.dataset.kind, i);
        markDirty();
        return;
      }
      if (btn.classList.contains("row-splitoff")) {
        // BY uid, never by the index this row was rendered with: a later split pushes
        // routes onto the end and every index after it moves.
        const to = state.routes.findIndex((d) => d.uid === btn.dataset.splitoff);
        if (to >= 0) goToRoute(to);
        return;
      }
      if (btn.classList.contains("row-split-offer")) {
        return splitRouteHere(Number(btn.dataset.route), Number(btn.dataset.i));
      }
      if (btn.classList.contains("row-roles-btn")) {
        closeRowMenu();
        const r = Number(row.dataset.route);
        const i = Number(row.dataset.i);
        // Toggled in state, not on the element. Only one picker is open at a time, which
        // is deliberate: two open grids in a 380px drawer is most of the panel.
        state.rolesOpen = rolesAreOpen(r, i) ? null : { route: r, i: i };
        renderRouteList(r);
        return;
      }
      // A CATEGORY IS A REASON TO STOP, so choosing one promotes the point and clearing
      // the last one demotes it — the old flow was two actions for one intention.
      // "Make this a stop" survives for the case categories cannot express: a stop
      // with no reason given, which imports and the first-point rule both produce.
      if (btn.classList.contains("role-opt")) {
        const role = btn.dataset.role;
        const r = Number(row.dataset.route);
        const route = state.routes[r];
        const i = Number(row.dataset.i);
        const had = point.roles.indexOf(role);
        const removing = had >= 0;
        const last = removing && point.roles.length === 1;

        // REFUSED BEFORE beginEdit, so a rejected untag pushes no undo step. The route
        // would otherwise be left with no stop at all, which the API refuses.
        if (last && point.kind === "stop" && stopsOf(route).length <= 1) {
          return toast("A route needs at least one stop—give this one a category or make another a stop", true);
        }
        if (!removing && point.roles.length >= 4) return toast("Up to 4 categories per point", true);

        beginEdit("change category");
        if (removing) point.roles.splice(had, 1);
        else point.roles.push(role);

        // The kind follows the categories. An INTERACTION rule, not a schema one:
        // points.kind stays its own column, an untagged stop being a real shape.
        point.kind = point.roles.length ? "stop" : "poi";

        // ONE PICK CLOSES IT. It used to stay open, on the reasoning that a point may
        // carry four categories — reported as #213: every rider read the grid staying
        // put as the click not registering. Cleared BEFORE the render.
        state.rolesOpen = null;
        renderRouteList(r);
        renderMarkers();
        refreshDerived();
        markDirty();
      }
    });
  }

  // --- Overflow menus -------------------------------------------------------
    //
    // ONE MENU, TWO OWNERS. Point rows and route headers share this; the differences
    // are entirely in the item list and the dispatch.
    //
    // BUILT ON OPEN, NEVER PER HOST, which is a constraint rather than a preference:
    // the role picker already renders 17 buttons per point.
    //
    // Absolutely positioned inside its host, so both hosts need `position: relative`.
    //
    // NEITHER MENU CARRIES MOVE UP / MOVE DOWN ANY MORE. They existed because
    // `.row-drag` was a `<span aria-hidden>`; the grip is a real <button> with arrow
    // keys now. Do not re-add the items without first making the grip a span again.
  const MENU_ITEMS = [
    // ONE DOOR TO BOTH NOTES. "Edit notes" opened `.row-desc` and this opened a panel
    // with a "Private notes" box in it, so a rider had two items leading to two boxes
    // with nothing saying which was which.
    { act: "details", label: "Notes, reservations & details" },
    { act: "save-place", label: "Save to my places" },
    { act: "duplicate", label: "Duplicate" },
    { act: "select", label: "Select points…" },
    // ONE ITEM, NOT TWO, AND IT IS ABSENT ON A TAGGED STOP: picking a category
    // promotes a point on its own. What a category cannot say is a stop with no
    // reason given, which imports and the first-point rule both produce. Kept
    // reversible, or a mis-promotion costs the point's notes and details.
    {
      act: "kind",
      label: (pt) => (pt.kind === "stop" ? "Make this a POI" : "Make this a stop"),
      when: (pt) => pt.kind !== "stop" || !(pt.roles || []).length,
    },
    // ANCHORED BY UID, which is the point's identity across a save — its id churns on
    // every PUT. The comment survives the point being deleted, demoting to ride level.
    { act: "comment", label: "Comment on this stop" },
    // #49. Shown on every interior point and DISABLED on the two ends rather than
    // hidden, because "why can I not split here" is worth answering in place:
    // splitting at an end leaves a route with one point and no legs.
    { act: "split", label: "End the route here" },
    // #67's diverge half. Shown and DISABLED rather than hidden, as the cut above is.
    // It has three refusals — a ride of one rider, a route that already ends at this
    // stop, and a ride with no groups — and toggleRowMenu picks the one that applies.
    { act: "split-group", label: "Split a group off here" },
    { act: "delete", label: "Delete", danger: true },
  ];

  // The route menu. `when` decides whether an item appears at all: the two alternate
  // actions are meaningless on a route that is not in a group, and they are not
  // optional extras — without them a rider can put routes into a group and has no
  // way back out.
  const ROUTE_MENU_ITEMS = [
    { act: "route-duplicate", label: "Duplicate route" },
    { act: "route-select", label: "Select routes…" },
    { act: "route-promote", label: "Ride this one instead", when: (d) => d.altGroup != null && !d.altActive },
    { act: "route-ungroup", label: "Ungroup alternatives", when: (d) => d.altGroup != null },
    { act: "route-delete", label: "Delete route", danger: true },
  ];

  // Which button opened the menu that is up, so Escape can put focus back on it. It
  // used to be found with `.closest('.point-row')`, which does not generalize to a
  // second host.
  let menuOpener = null;

  function closeMenu() {
    const open = document.querySelector(".row-menu");
    if (!open) return;
    if (menuOpener) menuOpener.setAttribute("aria-expanded", "false");
    menuOpener = null;
    open.remove();
  }

  // Kept under the old name for callers that mean "the row menu"; there is only one.
  const closeRowMenu = closeMenu;

  function openMenu(host, btn, items) {
    const wasOpen = host.contains(document.querySelector(".row-menu"));
    closeMenu();
    if (wasOpen) return;

    const menu = document.createElement("div");
    menu.className = "row-menu";
    menu.setAttribute("role", "menu");
    menu.innerHTML = items
      .map(
        (m) =>
          '<button type="button" role="menuitem" class="row-menu-item' +
          (m.danger ? " is-danger" : "") +
          '"' +
          ' data-act="' +
          m.act +
          '"' +
          // WHY it is disabled, on the item itself. A `title` is the only place a reason
          // fits inside a 380px menu.
          (m.title ? ' title="' + esc(m.title) + '"' : "") +
          (m.off ? " disabled" : "") +
          ">" +
          esc(m.label) +
          "</button>",
      )
      .join("");
    host.appendChild(menu);
    btn.setAttribute("aria-expanded", "true");
    menuOpener = btn;
    const first = menu.querySelector(".row-menu-item:not([disabled])");
    if (first) first.focus();
  }

  /**
      * Why a group cannot be peeled off here, or null when it can be. A SENTENCE
      * RATHER THAN A BOOLEAN, because the item is shown disabled. The order is the one
      * a planner meets them in: no groups to peel off, then nobody, then this stop.
      */
  function splitGroupRefusal(route, i) {
    const roster = (state.routeRiders && state.routeRiders.riders) || [];
    if (!state.rideId) return "Save the " + W("journey") + " first—a split is a change to who is on which road.";
    if (state.meta.subgroups.length < 2 && roster.length < 2) {
      return "There is nobody to split off—you are the only " + W("person") + " on this " + W("journey") + ".";
    }
    if (roster.length < 2)
      return "There is nobody to split off—add " + Ws("person") + " to the " + W("journey") + " first.";
    const rr = routeRidersOf(route);
    if (rr && (rr.riderIds || []).length < 2)
      return "Only one " + W("person") + " is on this stretch, so nobody can leave it.";
    if (!SPLIT.canPeelOffAt(route, i)) return "This route ends here—split from the route that carries on.";
    return null;
  }

  function toggleRowMenu(row, btn) {
    const i = Number(row.dataset.i);
    const route = editRoute();
    const point = route && route.points[i];
    if (!point) return;
    // The kind item is ABSENT rather than disabled on a tagged stop — unlike the split
    // below — because the categories are the control there. Demoting the route's last
    // stop IS shown and disabled: a real action unavailable for a reason worth
    // stating. `label` may be a function of the point, one item saying two things.
    const items = MENU_ITEMS.filter((m) => !m.when || m.when(point)).map((m) => ({
      ...m,
      label: typeof m.label === "function" ? m.label(point) : m.label,
      off:
        (m.act === "kind" && point.kind === "stop" && stopsOf(route).length <= 1) ||
        (m.act === "split" && !SPLIT.canSplitAt(route, i)) ||
        (m.act === "split-group" && splitGroupRefusal(route, i) !== null),
      title: m.act === "split-group" ? splitGroupRefusal(route, i) : null,
    }));
    openMenu(row, btn, items);
  }

  function toggleRouteMenu(head, btn, r) {
    const route = state.routes[r];
    if (!route) return;
    const items = ROUTE_MENU_ITEMS.filter((m) => !m.when || m.when(route)).map((m) => ({
      ...m,
      // A ride needs at least one route, and the reason has to be visible before the
      // click rather than as a toast after it.
      off: m.act === "route-delete" && state.routes.length <= 1,
    }));
    openMenu(head, btn, items);
  }

  // Anywhere else, or Escape. Registered once rather than per menu, so an open menu
  // never outlives the render that replaced its host.
  function wireMenuDismiss() {
    document.addEventListener("pointerdown", (e) => {
      // A press on a tour card is not "anywhere else": the tour opens a menu to show
      // it, and closing it under the card's own Next moved the card out from under
      // the pointer before the click could land.
      if (
        !e.target.closest(".row-menu") &&
        !e.target.closest(".row-menu-btn") &&
        !e.target.closest(".route-menu-btn") &&
        !e.target.closest(".shepherd-element")
      ) {
        closeMenu();
      }
    });
    // Escape is CHAINED: a menu first, then select mode — two things can be open at
    // once and the rider means the innermost. Select mode is deliberately NOT
    // dismissed by an outside click: a selection takes work to build and a stray
    // click on the map must not discard it.
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      if (document.querySelector(".row-menu")) {
        const btn = menuOpener;
        closeMenu();
        if (btn) btn.focus();
        return;
      }
      // Before select mode and after a menu: arming is the shallower of the two and
      // costs nothing to redo.
      if (disarmPlace()) return;
      if (state.select) endSelect();
    });
  }

  // --- Drag to reorder ------------------------------------------------------
    //
    // THE INDEX MAPPING IS THE WHOLE JOB, and it is not what it looks like.
    // orderedRows() interleaves stops and POIs, while each row's data-i indexes its
    // OWN array — so Sortable's oldIndex/newIndex, which count all children, mean
    // nothing here.
    //
    // Reading the resulting DOM order of the stop rows sidesteps that: their data-i
    // values in document order ARE the new ordering.
    //
    // Degrades to nothing if the CDN did not deliver; the grips carry arrow keys.
  function initDragToReorder(listEl) {
    if (!window.Sortable) {
      console.warn("[builder] Sortable did not load—reorder by the row menu");
      return;
    }
    // Guard against double-binding: renderRoutes() rebuilds every list and calls this
    // for each, and Sortable leaves its own instance on the element.
    if (listEl._sortable) listEl._sortable.destroy();
    listEl._sortable = window.Sortable.create(listEl, {
      // `draggable` already excludes the trailing .add-row, but `filter` is what stops a
      // drag STARTING on it — without it a drop can be placed after it, putting a real
      // row below the search field. .insert-slot is filtered for that and because
      // there is one between every pair of rows.
      draggable: ".point-row",
      filter: ".add-row, .insert-slot, .via-row",
      // WITHOUT THIS THE SEARCH FIELD CANNOT BE CLICKED INTO. `preventOnFilter`
            // defaults to TRUE, so Sortable calls preventDefault() on any pointerdown inside
            // a filtered element — and the default action being prevented is the one that
            // moves focus. Every route's add row was tabbable and typable, but a click left
            // focus on <body>. `filter` still stops a DRAG starting there either way.
      preventOnFilter: false,
      handle: ".row-drag",
      animation: 150,
      ghostClass: "is-dragging",
      // ONE GROUP ACROSS EVERY ROUTE, so a stop can be dragged out of one route and into
      // another. A new capability, not a side effect: before every route was on screen
      // there was only ever one list.
      group: "ride-points",
      // Sortable defaults to native HTML5 drag-and-drop on a desktop pointer and to its
      // own on touch — two code paths, two sets of quirks and a drag image we cannot
      // style. The fallback path is used for both, and it is also the only path a
      // synthetic event can drive, which is what makes this testable at all.
      forceFallback: true,
      fallbackClass: "row-drag-ghost",
      fallbackOnBody: true,
      // Touch needs a moment of hold to tell a drag from a scroll; a mouse does not.
      delay: 200,
      delayOnTouchOnly: true,
      // DRAGGING IS OFF WHILE SELECTING: a drag started with four rows ticked reads as
      // "move all four" and does not do that, and no reading of it is obviously right.
      disabled: !!state.select,
      onEnd: (evt) => {
        // CROSS-ROUTE FIRST, and it is a different operation rather than a special case
        // of reordering: the point leaves one route's array and joins another's, and
        // BOTH routes' legs are wrong afterwards.
        if (evt.from !== evt.to) return movePointAcrossRoutes(evt);

        const route = state.routes[Number(evt.from.dataset.route)];
        if (!route) return;

        // ONE OPERATION FOR BOTH KINDS, and Sortable's own indices finally mean
                // something: every row is a point in route.points.
                //
                // **`newDraggableIndex`, NEVER `newIndex`, AND THE DIFFERENCE IS NOT COSMETIC.**
                // `oldIndex`/`newIndex` count EVERY child; the draggable pair counts only
                // `.point-row`s. This list renders an `.insert-slot` ABOVE every row plus a
                // trailing `.add-row`, so it holds 2n+1 children and the raw index runs at
                // roughly double. Live for three days and failing two ways at once: a drag
                // whose doubled index clamped back onto itself did nothing and marked nothing
                // dirty, and every other drag overshot by about double and saved that (#166).
                //
                // The clamping and the did-it-move question are TBDragIndex.dropTarget, so
                // test/drag-index.test.ts can hold the arithmetic: nothing in this closure is
                // reachable from a test. A null answer means the drop was not an edit.
        const i = Number(evt.item.dataset.i);
        const to = DRAG.dropTarget(i, evt.newDraggableIndex, route.points.length);
        if (to == null) return;
        return reorderPoint(i, to);
      },
    });
  }

  // DRAG TO REORDER ROUTES. The use case is a base camp: rent a house, ride a loop
    // each day, and the routes are interchangeable in a way a linear tour's are not.
    //
    // Cheaper than reordering stops, because a route owns its own legs: moving route
    // 3 above route 1 changes no leg's endpoints and needs no routing call. Only the
    // position changes, plus the parallel legSeq array — leaving that behind would let
    // a stale response land on whichever route took the old index.
  function initRouteDrag(host) {
    if (!window.Sortable) return;
    if (host._sortable) host._sortable.destroy();
    host._sortable = window.Sortable.create(host, {
      draggable: ".route-section",
      handle: ".route-drag",
      animation: 150,
      ghostClass: "is-dragging",
      // Same reasoning as the stop list: one code path on desktop and touch, a drag
      // mirror we can style, and the only path a synthetic event can drive.
      forceFallback: true,
      fallbackClass: "route-drag-ghost",
      fallbackOnBody: true,
      delay: 200,
      delayOnTouchOnly: true,
      // DRAGGING IS OFF WHILE SELECTING: "move all four" is not what it does, and no
      // reading of it is obviously right.
      disabled: !!state.select,
      onEnd: (evt) => {
        // The RAW indices are safe here and only because #route-list holds nothing but
        // .route-section children. The point list does not have that property and #166
        // is what it cost: adding any sibling between the sections silently makes
        // these read about double.
        const from = evt.oldIndex;
        const to = evt.newIndex;
        if (from === to || from == null || to == null) return;
        beginEdit("reorder routes");
        const [route] = state.routes.splice(from, 1);
        state.routes.splice(to, 0, route);
        const [seq] = state.legSeq.splice(from, 1);
        state.legSeq.splice(to, 0, seq || []);
        // The route that moved is the one the rider is thinking about.
        state.active = to;
        renderRoutes();
        // Layers are keyed by route index, so every one from the lower of the two
        // positions onward is drawing the wrong route. Rebuilding costs no routing.
        rebuildLayers();
        renderMarkers();
        refreshDerived();
        markDirty();
      },
    });
  }

  // A POINT DRAGGED OUT OF ONE ROUTE AND INTO ANOTHER. A move between two arrays
    // rather than a reorder within one, and the consequence that matters is that BOTH
    // routes' legs are wrong afterwards.
    //
    // Legs are PATCHED on both sides rather than dropped wholesale: dropping them cost
    // the rider every hand-drawn shaping point on both routes plus a routing request
    // for each road that had not changed.
  function movePointAcrossRoutes(evt) {
    const fromRoute = Number(evt.from.dataset.route);
    const toRoute = Number(evt.to.dataset.route);
    const src = state.routes[fromRoute];
    const dst = state.routes[toRoute];
    if (!src || !dst || fromRoute === toRoute) return;

    const i = Number(evt.item.dataset.i);
    const moving = src.points[i];
    if (!moving) return;
    const kind = moving.kind;

    beginEdit("move " + (kind === "stop" ? "stop" : "POI") + " between routes");

    const srcLegs = src.legs;
    const srcPoints = src.points.length;
    const [pt] = src.points.splice(i, 1);
    // Where it landed in the DESTINATION's list, clamped because .add-row is a child
        // too and always last. `newDraggableIndex`, never `newIndex`: the destination list
        // interleaves an .insert-slot above every row, so the raw index runs at about
        // double and the drop landed as an append rather than where the rider aimed
        // (#166). insertTarget rather than dropTarget: the point is not in this array yet,
        // so one past the last element is an append and a legitimate answer.
    const at = DRAG.insertTarget(evt.newDraggableIndex, dst.points.length);
    // A POI's distance along the track belongs to the route it was measured on. Null
    // is honest — "on this route, position not measured" — and is what an import with
    // no track stores.
    pt.distFromStartMi = null;
    dst.points.splice(at, 0, pt);

    // A ROUTE MUST KEEP A STOP — see ensureRouteHasStop(). Dragging the last one out
    // would leave a route the save refuses and payload() drops whole.
    ensureRouteHasStop(src);

    const srcOut = rejoinRouteLegs(src, srcLegs, srcPoints, [i]);
    state.legSeq[fromRoute] = [];

    // The destination gains a point at `at`: splicing a placeholder in leaves the two
    // legs needing the router at `at - 1` and `at`.
    if (dst.points.length > 1) {
      dst.legs.splice(Math.min(at, dst.legs.length), 0, straightLeg([pt.lng, pt.lat], [pt.lng, pt.lat]));
    }
    fillMissingLegs(dst);
    state.legSeq[toRoute] = [];

    // The two route LISTS are rebuilt rather than patched: both have shifted indices,
    // and every row's data-i has to agree with the arrays again.
    renderRoutes();
    rebuildLayers();
    renderMarkers();
    // Only the legs that actually changed go to the router.
    if (srcOut.stale.length) computeLegsAround(fromRoute, srcOut.stale);
    computeLegsAround(toRoute, [at - 1, at]);
    if (srcOut.trimmed) toast("The joined leg kept only the first " + MAX_VIAS_PER_LEG + " shaping points", true);
    setActive(toRoute);
    refreshDerived();
    markDirty();
    toast("Moved to " + routeLabel(toRoute));
  }

  // --- Search (Google Places autocomplete) ----------------------------------

  // The whole reason the map moved to Google: place-search quality was the one
  // thing Mapbox Geocoding was measurably worse at, and Google's terms forbid
  // showing Places results on anyone else's basemap.

  let searchTimer = null;
  let searchSeq = 0;

  // #search-results is `position: fixed` so it can escape the panel's scroll box,
  // which makes its coordinates this function's job. Sized to the field, opening
  // downward unless the bottom of the viewport is closer than the list is tall.
  function placeResults(input, results) {
    const f = input.getBoundingClientRect();
    const GAP = 2;
    results.style.left = f.left + "px";
    results.style.width = f.width + "px";

    // Measure the list where it will sit, so a flip decision is made against its real
    // height rather than its max-height.
    results.style.top = f.bottom + GAP + "px";
    results.style.bottom = "auto";
    const h = results.getBoundingClientRect().height;

    if (f.bottom + GAP + h > window.innerHeight && f.top - GAP - h > 0) {
      results.style.top = "auto";
      results.style.bottom = window.innerHeight - f.top + GAP + "px";
    }
  }

  // ONE DROPDOWN FOR EVERY ROW. There can be 31 search fields on screen and only
  // one open list, so the results element is owned by the document and moved to
  // whichever field is asking. `results.dataset.route` remembers which route it is
  // for, so a pick lands correctly even if the rows have been re-rendered.
  let resultsEl = null;
  function searchResultsEl() {
    if (resultsEl) return resultsEl;
    resultsEl = document.createElement("ul");
    resultsEl.id = "search-results";
    resultsEl.hidden = true;
    document.body.appendChild(resultsEl);
    return resultsEl;
  }

  /** Text Search through the server proxy. `near` biases; `opts.within` restricts to
   *  a box; `opts.wide` asks for the corridor's twenty. One billed request each. */
  async function placesTextSearch(query, near, opts) {
    const body = near ? { query: query, near: near } : { query: query };
    if (opts && opts.wide) body.wide = true;
    if (opts && opts.radiusM) body.radiusM = opts.radiusM;
    if (opts && opts.within) body.within = opts.within;
    const res = await fetch("/api/places/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const err = new Error((data && data.error) || "search failed (" + res.status + ")");
      err.status = res.status;
      throw err;
    }
    return (data && data.places) || [];
  }

  /**
        * A search by NAME, restricted to the visible map. Text Search rather than
        * Autocomplete, so every result arrives with coordinates and can be drawn as a
        * numbered dot beside its numbered row. The price is one Text Search request per
        * pause in typing, where Autocomplete billed a whole lookup as one session.
        */
  async function nameSearch(q) {
    const b = state.map ? mapBounds(state.map) : null;
    const within = b ? { sw: [b.west, b.south], ne: [b.east, b.north] } : null;
    const places = await placesTextSearch(q, null, within ? { within: within } : null);
    return places.map((p) => ({ name: p.name, address: p.address, lngLat: p.lngLat, type: p.type }));
  }

  /** The number a result row carries, matching its dot on the map. */
  const hitNumHtml = (n) => '<span class="hit-num" aria-hidden="true">' + n + "</span>";

  /**
        * EVERY PLACE SEARCH NUMBERS ITS ROWS AND DRAWS THE SAME NUMBERS ON THE MAP.
        * `rows` and `items` are in display order, so row n is dot n. Hovering either
        * lights the other, and pressing a dot presses its row, so the row's own handler
        * stays the one place a pick is acted on.
        *
        * `owner` is "search" for the route dropdown, which hideSearchResults() clears,
        * and "pick" for the group and split forms, which clear their own.
        */
  function previewRows(rows, items, owner) {
    if (!state.map) return;
    state.previewOwner = owner || "search";
    setMeetApproaches(state.map, []);
    setSearchPreview(
      state.map,
      items,
      (i) => rows.forEach((li, j) => li.classList.toggle("is-lit", j === i)),
      (i) => rows[i] && rows[i].click(),
    );
    rows.forEach((li, j) => {
      li.addEventListener("pointerenter", () => highlightSearchPreview(state.map, j));
      li.addEventListener("pointerleave", () => highlightSearchPreview(state.map, null));
    });
  }

  function clearPickDots() {
    if (state.map && state.previewOwner === "pick") {
      setSearchPreview(state.map, []);
      state.previewOwner = null;
    }
  }

  function hideSearchResults() {
    if (resultsEl && !resultsEl.hidden) resultsEl.hidden = true;
    // THE DOTS LIVE EXACTLY AS LONG AS THE DROPDOWN, and every path that closes it
    // comes through here. ONLY WHEN THE SEARCH IS WHAT PUT THEM THERE:
    // `setSearchPreview` is one slot with two consumers, and without this, opening
    // and closing a search would wipe the candidates the rider is choosing between.
    if (state.map && state.previewOwner === "search") {
      setSearchPreview(state.map, []);
      state.previewOwner = null;
    }
  }

  function wireSearch() {
    const host = $("route-list");
    const results = searchResultsEl();

    // A fixed dropdown does not travel with the field, so anything that moves the
    // field dismisses it rather than leaving it stranded.
    const wrapper = document.querySelector(".panel-contents-wrapper");
    if (wrapper) wrapper.addEventListener("scroll", hideSearchResults, { passive: true });
    window.addEventListener("resize", hideSearchResults);

    // A saved place looks different from a Google prediction on purpose: it is the
        // rider's own, it costs nothing to pick, and it arrives with roles and contact
        // details attached.
        // The slot a row inserts into, or null for the route's bottom row. One reader, so
        // the search, the chips and the arm button cannot disagree about where the point
        // is going.
    const slotOf = (el) => {
      const row = el && el.closest ? el.closest(".add-row") : null;
      const raw = row && row.dataset.at;
      return raw == null || raw === "" ? null : Number(raw);
    };

    // --- Category search ----------------------------------------------------

    // Where a category search with no place in its text should look: the route's LAST
        // point, because that is where the rider has got to. Falls back to the map
        // viewport on a route with no points, and to nothing before the map has settled.
        //
        // A typed query naming a place does not come through here: Text Search reads the
        // place out of the text, so an anchor would fight it.
    /**
            * Where a "near" search looks: WHAT IS ON SCREEN.
            *
            * It anchored on the route's LAST POINT until 2026-08-31, so panning changed
            * nothing and a rider looking at Redding who tapped Coffee got results around a
            * hotel three hundred miles down the route. The viewport is the one anchor they
            * control. Null before the map has settled, and the proxy is happy with none.
            */
    function viewportAnchor() {
      return viewportCircle(state.map);
    }

    /**
            * The track of the leg an insert slot sits in, and where to anchor a search on
            * it. `at` is an INSERTION INDEX, so the leg being split is legs[at-1] and
            * inserting at 0 anchors on the first point itself.
            *
            * PREFERS THE ROUTED GEOMETRY AND FALLS BACK TO THE STRAIGHT PAIR: a leg that
            * has not come back from the router is still a stretch of map the rider is
            * pointing at.
            */
    function legAnchor(route, at) {
      const pts = route.points;
      if (!pts.length) return null;
      const j = Math.max(0, Math.min(at, pts.length - 1));
      const b = pts[j];
      if (j === 0) {
        const near = [b.lng, b.lat];
        return { track: [near], near: near, totalM: 0 };
      }
      const a = pts[j - 1];
      const leg = route.legs[j - 1];
      const track =
        leg && leg.geometry && leg.geometry.length >= 2
          ? leg.geometry
          : [
              [a.lng, a.lat],
              [b.lng, b.lat],
            ];
      const totalM = haversineTrack(track);
      const near = pointAtDistance(track, totalM / 2) || [b.lng, b.lat];
      return { track: track, near: near, totalM: totalM };
    }

    /**
            * The anchor for a search from the route's own bottom add-row.
            *
            * ON SCREEN FALLS BACK TO THE ROUTE WHEN THE SCREEN IS TOO BIG TO SEARCH:
            * viewportCircle() clamps its radius to the 50km the proxy accepts, so on a ride
            * fitted from Oakland to Vancouver the anchor was a 50km bubble near Roseburg
            * holding none of the road.
            */
    function screenAnchor(r) {
      const view = viewportAnchor();
      if (view && view.spanM <= view.radiusM) return view;
      const route = state.routes[r];
      const track = route ? fullTrack(r) : [];
      const totalM = route ? DIST.totalM(route) : 0;
      if (!track.length || !totalM) return view;
      const near = pointAtDistance(track, totalM / 2);
      if (!near) return view;
      return {
        near: near,
        radiusM: Math.max(500, Math.min(50000, Math.round(totalM / 2))),
        spanM: Math.round(totalM / 2),
        widened: true,
      };
    }

    /**
            * ONE TEXT SEARCH FOR THE WHOLE ROUTE, biased at its midpoint, then filtered to
            * the corridor here in the browser. A cost decision rather than a technical one:
            * searching every ten miles is the accurate version and costs about thirty
            * billed calls per slider move on a 300-mile route.
            *
            * WHAT THAT COSTS: Google biases the result set toward one point, so a long
            * route gets a set thinned toward its middle. `wide` asks for the API's twenty
            * rather than the dropdown's eight — same call, same money.
            *
            * A bias is not a filter, so the corridor test below is what decides.
            */
    function corridorSearchArgs(r) {
      const route = state.routes[r];
      // BOTH HALVES OF ONE WALK. fullTrack() is trackAndSpans().track, and #266 needs
      // the spans as well to put a hit back on a row.
      const built = route ? trackAndSpans(r) : { track: [], spans: [] };
      const track = built.track;
      const spans = built.spans;
      const totalM = route ? DIST.totalM(route) : 0;
      // The viewport only when the route has no line yet — this is the ALONG THE ROUTE
      // scope, so the route is the subject and the screen is the fallback.
      // withinCorridor() lets everything through on an empty track by design: a rider
      // who just dropped their first point should get Google's answer.
      const view = viewportAnchor();
      if (!track.length || !totalM) {
        return { track: track, spans: spans, totalM: 0, near: view && view.near };
      }

      // The sampling is corridorRun(), which the insert-slot path shares — the route
      // and one leg are the same question at two scales.
      return { track: track, spans: spans, totalM: totalM, near: pointAtDistance(track, totalM / 2) };
    }

    /**
            * Put each hit back on the row it belongs between (#266).
            *
            * A CORRIDOR HIT IS A DISTANCE ALONG A ROAD THAT ALREADY EXISTS. The projection
            * was already being run and its answer thrown away, so every Along the route hit
            * fell through to addPoint()'s append and a coffee stop found at mile 40 landed
            * after the hotel at mile 300.
            *
            * `legs[i]` JOINS `points[i]` TO `points[i + 1]`, so a place projecting onto leg
            * i belongs at row i + 1. No distance is compared against anything.
            *
            * `edgeForward` IS TRUE BECAUSE A BOUNDARY VERTEX IS THE START OF THE SEGMENT
            * THAT WON. A hit that cannot be placed is left alone rather than given a guess.
            */
    function placeAlongRoute(hits, spans) {
      if (!spans || !spans.length) return;
      hits.forEach((h) => {
        if (typeof h.atIndex !== "number") return;
        const leg = legAtVertex(spans, h.atIndex, true);
        if (leg != null) h.insertAt = leg + 1;
      });
    }

    /**
            * Every place any sample returned, each one once.
            *
            * PARTIAL RESULTS BEAT NO RESULTS, so failures are counted and only a total
            * wipeout is an error. DEDUPED ON POSITION AND NAME, because the samples overlap
            * by design: there is no place id in the proxy's shape to key on.
            */
    /**
          * A corridor search over one track: sample it, union the answers, keep what is
          * within CORRIDOR_MI of it.
          *
          * TAKES A TRACK RATHER THAN A ROUTE, which is what lets an insert slot reuse
          * every rule here for the single leg it sits in.
          */
    async function corridorRun(query, track, totalM, fallbackNear) {
      const corridorM = CORRIDOR_MI * window.TBUnits.METERS_PER_MILE;
      const samples = [];
      const spans = CORRIDOR.corridorSamples(totalM, corridorM, MAX_CORRIDOR_SAMPLES);
      // WHETHER THE ROUTE WAS FULLY SEARCHED, carried out with the results: a partly
      // searched route that finds nothing is indistinguishable from a road with no
      // fuel on it.
      corridorPartial = !CORRIDOR.samplesCoverAll(spans, totalM);
      spans.forEach((sp) => {
        const at = pointAtDistance(track, sp.atM);
        if (at) samples.push({ near: at, radiusM: sp.radiusM });
      });
      // A ZERO-LENGTH STRETCH IS STILL A PLACE. Inserting above the first point of a
      // route gives a track with no length for corridorSamples() to divide, and
      // answering nothing there is worse than answering about the one point we have.
      if (!samples.length && fallbackNear) {
        samples.push({ near: fallbackNear, radiusM: Math.max(500, Math.min(50000, Math.round(corridorM))) });
      }
      const raw = await corridorPlaces(query, samples);
      // `atIndex` IS A VERTEX OF THE TRACK THAT WAS PASSED IN, so it is carried rather
      // than resolved here: this function does not know whether the track is a whole
      // route, one leg, or an explicit stretch. Only the route case can turn it into
      // a row, and placeAlongRoute() is where the spans are.
      return CORRIDOR.withinCorridor(raw, track, corridorM).map((hit) =>
        Object.assign({}, hit.place, { offRouteM: hit.offRouteM, atIndex: hit.atIndex }),
      );
    }

    async function corridorPlaces(query, samples) {
      const settled = await Promise.allSettled(
        samples.map((s) => placesTextSearch(query, s.near, { wide: true, radiusM: s.radiusM })),
      );
      const failed = settled.filter((r) => r.status === "rejected");
      if (samples.length && failed.length === settled.length) throw failed[0].reason;
      if (failed.length)
        console.warn("[builder] corridor search:", failed.length, "of", settled.length, "samples failed");
      const seen = Object.create(null);
      const out = [];
      settled.forEach((r) => {
        if (r.status !== "fulfilled") return;
        r.value.forEach((p) => {
          const ll = CORRIDOR.placeLngLat(p);
          const key = (ll ? ll[0] + "," + ll[1] : "?") + "|" + (p.name || "");
          if (seen[key]) return;
          seen[key] = true;
          out.push(p);
        });
      });
      return out;
    }

    /**
          * The anchor arguments for a typed category query, spread into placesTextSearch.
          *
          * NO ANCHOR WHEN THE TEXT NAMES A PLACE: Text Search reads "gas station in
          * oakdale ca" itself, and biasing to the viewport would pull the answer back to
          * wherever the rider happens to be looking.
          */
    // "gas station in bakersfield" carries its own where, so ANY anchor we add drags
    // the answer back. Factored out because the corridor path makes the same
    // exception.
    const namesAPlace = (q) => /\b(in|near|around|close to|by)\b/.test(q);

    function namedOrViewport(q) {
      if (namesAPlace(q)) return [null];
      const view = viewportAnchor();
      return view ? [view.near, { radiusM: view.radiusM }] : [null];
    }

    /**
            * The category half of a TYPED query, over the same stretch a chip would search.
            *
            * #266's other half: the scope control governed the chips and nothing else, so
            * with Along the route selected, tapping Gas searched the route and typing "gas"
            * searched the screen.
            *
            * ONLY THE CATEGORY HALF. The name half is Autocomplete and stays restricted to
            * the visible map: a prediction carries no coordinates to filter on until it is
            * resolved, and Place Details bills per call.
            */
    async function typedCategoryHits(cat, q, r, at, rep) {
      if (namesAPlace(q)) return placesTextSearch(cat.text, null);
      // A REPLACE SEARCHES AROUND THE POINT BEING REPLACED: the one anchor the rider
      // has unambiguously pointed at, and it outranks the scope as a slot does.
      const old = rep == null ? null : state.routes[r] && state.routes[r].points[rep];
      if (old) return placesTextSearch(cat.text, [old.lng, old.lat]);
      const leg = at == null ? null : legAnchor(state.routes[r], at);
      if (leg) return corridorRun(cat.text, leg.track, leg.totalM, leg.near);
      if (state.corridorOn) {
        const args = corridorSearchArgs(r);
        const hits = await corridorRun(cat.text, args.track, args.totalM, args.near);
        placeAlongRoute(hits, args.spans);
        return hits;
      }
      return placesTextSearch(cat.text, ...namedOrViewport(q));
    }

    /**
            * What to say when a typed query found nothing, naming what was actually
            * covered. TWO HALVES SEARCHING TWO AREAS is what makes this its own function:
            * the category half follows the scope and the name half is always the viewport.
            */
    function typedEmptyText(q, cat, at, rep) {
      const named = "“" + q + "”";
      if (cat && rep != null)
        return "No matches for " + named + " near this point or on screen. Zoom out to search wider.";
      if (cat && at != null)
        return "No matches for " + named + " along this leg or on screen. Zoom out to search wider.";
      if (cat && state.corridorOn)
        return "No matches for " + named + " along this route or on screen. Zoom out to search wider.";
      return "No matches for " + named + " on screen. Zoom out to search wider.";
    }

    // A heading above the nearby block: two kinds of answer in one list with nothing
    // between them reads as one ranked list. Above are places matching what you
    // typed, below are places OF the kind you asked for.
    function nearbyResultsHtml(hits, from) {
      if (!hits.length && !corridorPartial) return "";
      const first = from || 1;
      return (
        '<li class="hit-head" aria-hidden="true">Nearby' +
        // SAYS THE ROUTE WAS ONLY PARTLY SEARCHED, because the alternative is a short
        // list that reads as a road with no fuel on it. Past about 745 miles the
        // samples stop touching even at the raised cap.
        (corridorPartial ? ' <span class="hit-partial">part of this route only—zoom in and use On screen</span>' : "") +
        "</li>" +
        hits
          .map(
            (h, i) =>
              '<li class="hit-nearby" data-nearby="' +
              i +
              '">' +
              hitNumHtml(first + i) +
              "<strong>" +
              esc(h.name) +
              "</strong> " +
              // THE NUMBER THE RIDER IS DECIDING ON, when there is one: a corridor
              // search annotates each hit with its detour, a near-a-point search has
              // nothing to say here.
              (typeof h.offRouteM === "number"
                ? '<span class="hit-off">' + esc(fmtDist(h.offRouteM)) + " off</span> "
                : "") +
              '<span class="hit-ctx">' +
              esc(h.address) +
              "</span></li>",
          )
          .join("")
      );
    }

    // `role` is the chip's role, or the one parse() read out of the query, and it
    // wins over the place's own type — the rider said "gas", so a convenience store
    // among the stations is still the answer. roleForType() fills in only when
    // nothing was asked for.
    // The dots for one block of results, in the shape previewRows() takes. THE SAME
    // TWO FACTS THE ROW SHOWS, in the same words.
    const nearbyItems = (hits) =>
      hits.map((h) => ({
        lngLat: h.lngLat,
        name: h.name,
        tip: typeof h.offRouteM === "number" ? h.name + " · " + fmtDist(h.offRouteM) + " off" : h.name,
      }));
    const savedItems = (list) => list.map((pl) => ({ lngLat: [pl.lng, pl.lat], name: pl.name }));
    const hitRows = (host) => Array.from(host.querySelectorAll("li.hit-saved, li.hit-google, li.hit-nearby"));

    function wireNearbyResults(host, hits, role) {
      host.querySelectorAll("li.hit-nearby").forEach((li) => {
        li.addEventListener("click", () => {
          const h = hits[Number(li.dataset.nearby)];
          if (!h) return;
          const r = Number(host.dataset.route);
          hideSearchResults();
          setActive(r);
          // Built here rather than letting addPoint mint a bare one, as a saved place
          // is: the role is the point of having searched by category, and addPoint's
          // auto-promotion leaves a supplied role alone.
          const pt = newPoint(h.lngLat[0], h.lngLat[1], h.name, h.address);
          const tag = role || QUERY.roleForType(h.type);
          if (tag) pt.roles = [tag];
          // AN OPEN `+` SLOT STILL WINS, which is #232's call intact: the rider pressed
          // the hairline and said which stretch they meant. Projection answers only
          // when nothing was pointed at.
          const slot = openSlot(host);
          const at = slot != null ? slot : typeof h.insertAt === "number" ? h.insertAt : null;
          landPick(host, h.lngLat[0], h.lngLat[1], h.name, pt, at);
          panTo(state.map, h.lngLat, 13);
        });
      });
    }

    // One line, shown IN the dropdown rather than as a toast. Both states this covers
    // used to be invisible: a search that threw was a console.warn, and one that
    // matched nothing set `hidden = true`, so "no results" and "the search is broken"
    // were the same empty box.
    function noticeHtml(text) {
      return '<li class="hit-note">' + esc(text) + "</li>";
    }

    function searchErrorText(e) {
      const st = e && e.status;
      if (st === 401) return "Signed out—reload the page to search";
      if (st === 403) return "Your account cannot search yet";
      if (st === 503) return (e && e.message) || "Search is not configured";
      return "Search is unavailable right now";
    }

    function savedResultsHtml(list) {
      return list
        .map(
          (pl, i) =>
            '<li class="hit-saved" data-saved="' +
            i +
            '">' +
            hitNumHtml(i + 1) +
            '<span class="hit-badge">Saved</span> <strong>' +
            esc(pl.name) +
            "</strong> " +
            '<span class="hit-ctx">' +
            esc(pl.groupName || pl.address || "") +
            "</span></li>",
        )
        .join("");
    }

    // Rewired on every render because the list is rebuilt wholesale.
    const openSlot = (host) => (host.dataset.at === "" || host.dataset.at == null ? null : Number(host.dataset.at));

    // Which field the open list is answering: a route's add-row (`at` is the insert
    // slot, or null for the bottom row) or an existing row's name field (`rep` is
    // that point's index). One writer, so the stamps cannot disagree.
    function aimResults(results, route, at, rep) {
      results.dataset.route = String(route);
      results.dataset.at = at == null ? "" : String(at);
      results.dataset.replace = rep == null ? "" : String(rep);
    }
    const replacing = (results) =>
      results.dataset.replace === "" || results.dataset.replace == null ? null : Number(results.dataset.replace);

    // Where a pick lands: a NEW point, or the place under an existing one. The
    // dropdown is one element serving every add-row and every row's name field, so
    // it carries which it was opened for. `at` overrides the open slot for the one
    // caller that projects a corridor hit onto the route.
    function landPick(results, lng, lat, name, pt, at) {
      const r = Number(results.dataset.route);
      const rep = replacing(results);
      if (rep != null) {
        const point = state.routes[r] && state.routes[r].points[rep];
        if (!point) return;
        replacePoint(r, rep, lng, lat, name, pt, rowEditKey(point.kind, rep, "row-name"));
        // The kind is read AFTER the replace: a POI that took a category is a stop now.
        focusRow(point.kind, rep, r);
        return;
      }
      addPoint(lng, lat, name, r, pt, at === undefined ? openSlot(results) : at);
      // The add re-rendered the list, so the row is a new element. Put the cursor in
      // its replacement: adding several stops in a row is the common case.
      const next = document.querySelector('.add-row[data-route="' + r + '"] .add-search');
      if (next) next.focus();
    }

    function wireSavedResults(host, list) {
      host.querySelectorAll("li.hit-saved").forEach((li) => {
        li.addEventListener("click", () => {
          const pl = list[Number(li.dataset.saved)];
          if (!pl) return;
          const r = Number(host.dataset.route);
          hideSearchResults();
          setActive(r);
          // Built here and handed in rather than letting addPoint mint a bare point:
          // the roles and the durable details are the reason a saved place is worth
          // having.
          const pt = stopFromPlace(pl);
          landPick(host, pl.lng, pl.lat, pl.name, pt);
          panTo(state.map, [pl.lng, pl.lat], 11);
        });
      });
    }

    // Delegated on #route-list, because renderRoutes() replaces every one of these
    // fields on any structural change.
    host.addEventListener("input", (e) => {
      // A ROW'S NAME FIELD IS THE SAME SEARCH. Typing renames — wireList()'s handler
      // already wrote the keystroke into point.name — and a pick REPLACES the place
      // through replacePoint(). The row knows its point, so `rep` is its index.
      const input = e.target.closest(".add-search, .row-name");
      if (!input) return;
      const isRow = input.classList.contains("row-name");
      const route = Number(input.closest(isRow ? ".point-row" : ".add-row").dataset.route);
      const rep = isRow ? Number(input.closest(".point-row").dataset.i) : null;
      const at = isRow ? null : slotOf(input);
      clearTimeout(searchTimer);
      const q = input.value.trim();

      // Saved places first, drawn IMMEDIATELY — no debounce, no network, no minimum
      // length beyond one character. Typing "bob" surfaces your own "Bob's Gas" before
      // Google has been asked anything. The predictions land 300ms later and are
      // appended rather than replacing these.
      const saved = matchSavedPlaces(q);
      if (saved.length) {
        aimResults(results, route, at, rep);
        results.innerHTML = savedResultsHtml(saved);
        results.hidden = false;
        placeResults(input, results);
        wireSavedResults(results, saved);
        previewRows(hitRows(results), savedItems(saved));
      } else if (q.length < MIN_QUERY) {
        hideSearchResults();
      }

      if (q.length < MIN_QUERY) return;
      searchTimer = setTimeout(async () => {
        // Predictions come back out of order often enough to matter.
        const mine = ++searchSeq;
        // ONE SEARCH OR THE OTHER. Both halves are Text Search now, so a category
        // query asking the name half as well would pay twice for nearly the same list;
        // the category half is the one that honors the scope. parse() returns null for
        // anything that reads as a name, which is the common case.
        const cat = QUERY.parse(q);
        // CLEARED BEFORE EVERY SEARCH, the reason categorySearch() clears it: a typed
        // query can run the corridor, so it can raise the partial-coverage note, and
        // leaving one standing would hang it above an answer that searched exactly
        // what it said.
        corridorPartial = false;
        try {
          // allSettled, NOT all. These are two independent services and either can fail
          // on its own — the category search fails wholesale when the server key has
          // no Places API on it — and with Promise.all one rejection took the other
          // answer down with it.
          const [nameRes, nearRes] = await Promise.allSettled([
            cat ? [] : nameSearch(q),
            // No anchor when the text names a place: Text Search reads it out of the
            // query, and biasing as well would pull the answer back home.
            cat ? typedCategoryHits(cat, q, route, at, rep) : [],
          ]);
          if (mine !== searchSeq) return;
          const hits = nameRes.status === "fulfilled" ? nameRes.value : [];
          const nearby = nearRes.status === "fulfilled" ? nearRes.value : [];
          // Whichever half failed, named. Both failing falls through to the catch.
          const failed = [nameRes, nearRes].filter((x) => x.status === "rejected");
          if (failed.length === 2) throw failed[0].reason;
          if (nearRes.status === "rejected") console.warn("[builder] category search:", nearRes.reason.message);
          if (nameRes.status === "rejected") console.warn("[builder] name search:", nameRes.reason.message);
          // The rows may have been rebuilt out from under this response.
          if (!input.isConnected) return;
          aimResults(results, route, at, rep);
          // Saved matches keep their place at the top. Re-derived rather than read off
          // the DOM, so a response arriving after the query changed cannot pair the
          // new predictions with the old library rows.
          const savedNow = matchSavedPlaces(input.value.trim());
          const nothing = hits.length === 0 && savedNow.length === 0 && nearby.length === 0;
          results.innerHTML =
            savedResultsHtml(savedNow) +
            hits
              .map(
                (h, i) =>
                  '<li class="hit-google" data-i="' +
                  i +
                  '">' +
                  hitNumHtml(savedNow.length + i + 1) +
                  "<strong>" +
                  esc(h.name) +
                  "</strong> " +
                  '<span class="hit-ctx">' +
                  esc(h.address) +
                  "</span></li>",
              )
              .join("") +
            nearbyResultsHtml(nearby, savedNow.length + hits.length + 1) +
            // SAID OUT LOUD, not left as an empty box: "nothing matched" and "the
            // search broke" were pixel-identical before this. NAMES THE VIEWPORT,
            // because the search is restricted to it and a rider told only "no
            // matches" has no reason to think zooming out would help.
            (nothing ? noticeHtml(typedEmptyText(q, cat, at, rep)) : "") +
            // One half down while the other answered: the results still show, with a
            // line saying what is missing.
            (nearRes.status === "rejected" ? noticeHtml(searchErrorText(nearRes.reason)) : "") +
            (nameRes.status === "rejected" && nearby.length ? noticeHtml("Name search is unavailable") : "");
          results.hidden = false;
          placeResults(input, results);
          wireSavedResults(results, savedNow);
          wireNearbyResults(results, nearby, cat && cat.role);
          results.querySelectorAll("li.hit-google").forEach((li) => {
            li.addEventListener("click", () => {
              const picked = hits[Number(li.dataset.i)];
              if (!picked) return;
              const [lng, lat] = picked.lngLat;
              // Read the route off the open list rather than the closure, so a stale
              // closure can never put a stop on the wrong route.
              const r = Number(results.dataset.route);
              hideSearchResults();
              // The route whose row was used becomes the active one, so a map click
              // afterwards continues where the rider is working.
              setActive(r);
              // A point rather than a bare add, only so the address travels: it is the
              // one thing addPoint() cannot re-derive from coordinates.
              landPick(results, lng, lat, picked.name, newPoint(lng, lat, picked.name, picked.address));
              panTo(state.map, picked.lngLat, 11);
            });
          });
          previewRows(hitRows(results), [
            ...savedItems(savedNow),
            ...hits.map((h) => ({ lngLat: h.lngLat, name: h.name })),
            ...nearbyItems(nearby),
          ]);
        } catch (e) {
          console.warn("[builder] search:", e.status || "", e.message);
          if (mine !== searchSeq || !input.isConnected) return;
          // The failure REACHES THE RIDER. This was a bare console.warn, so a
          // referrer-restricted key, a pending account or a Places API that was never
          // enabled all presented as an empty dropdown and no explanation.
          aimResults(results, route, at, rep);
          results.innerHTML = noticeHtml(searchErrorText(e));
          results.hidden = false;
          placeResults(input, results);
        }
      }, 300);
    });

    host.addEventListener("click", (e) => {
      const btn = e.target.closest(".add-place-btn");
      if (!btn || btn.disabled) return;
      armPlace(Number(btn.dataset.route), slotOf(btn));
    });

    // Opening a gap. Re-rendered rather than patched: the row that replaces the
    // hairline is a real .add-row whose handlers are delegated on #route-list, so
    // building it through the normal render is what makes an inserted point behave
    // identically to an appended one. NOT an edit — no beginEdit, no markDirty.
    host.addEventListener("click", (e) => {
      // The whole strip, not only the glyph — an 18px full-width row is something a
      // thumb can hit, an 18px square is not. .insert-btn is still inside it and
      // carries the accessible label.
      const btn = e.target.closest(".insert-slot");
      if (!btn) return;
      const r = Number(btn.dataset.route);
      const at = Number(btn.dataset.at);
      // undefined rather than null when the attribute is absent, so a point slot and a
      // shaping point's slot at the same index stay distinguishable.
      const via = btn.dataset.via == null ? null : Number(btn.dataset.via);
      // A second press on the same gap closes it, matching how the arm button toggles.
      const open = state.insertAt;
      const same = open && open.route === r && open.at === at && open.via === via;
      state.insertAt = same ? null : { route: r, at: at, via: via };
      // Arming belongs to the row that armed it, and that row may have just
      // stopped existing.
      disarmPlace();
      hideSearchResults();
      setActive(r);
      renderRouteList(r);
      const field = document.querySelector('.add-row.is-insert[data-route="' + r + '"] .add-search');
      if (field) field.focus();
    });

    // A CHIP IS A SEARCH, not a mode: one tap runs the category search and opens the
        // same dropdown a typed query would. The field is left empty on purpose — filling
        // it would look typed and be re-searched on the next keystroke.
        // The search scope. PATCHED IN PLACE, NEVER RE-RENDERED: rebuilding the route
        // list would destroy whatever is in the add-row's field (#188). It also does not
        // mark the ride dirty. The flag is session-wide, so every route's control is
        // repainted: a rider who switched at route 3 must not find Near here lit at 1.
    host.addEventListener("click", (e) => {
      const btn = e.target.closest(".scope-btn");
      if (!btn) return;
      state.corridorOn = btn.dataset.along === "1";
      document.querySelectorAll(".scope-btn").forEach((el) => {
        const on = (el.dataset.along === "1") === state.corridorOn;
        el.classList.toggle("is-on", on);
        el.setAttribute("aria-pressed", on ? "true" : "false");
      });
      // The chips' tooltips name the scope, so they go stale otherwise — but a SLOT
      // chip's does not, because a slot searches its own leg whichever scope is set.
      document.querySelectorAll(".add-chips .chip").forEach((el) => {
        const spec = chips().find((c) => c.role === el.dataset.chip);
        if (!spec || el.dataset.at != null) return;
        el.title = chipTitle(spec, false);
      });
    });

    host.addEventListener("click", async (e) => {
      // "Find somewhere to stay" runs the SAME search a Lodging chip does, over the
      // stretch of road around the rider's bedtime instead of the whole route. Routed
      // through categorySearch() rather than repeating the render, the preview, the
      // error text and the sequence guard.
      const bed = e.target.closest(".row-bedtime-btn");
      if (bed) {
        const r = Number(bed.dataset.route);
        const entry = stopByPoints().find((x) => x.routeIndex === r);
        if (!entry) return;
        const stretch = stopByStretch(entry);
        if (!stretch || stretch.length < 2) return;
        return categorySearch({
          r,
          at: null,
          spec: chips().find((c) => c.role === "hotel"),
          input: null,
          track: stretch,
          near: entry.at,
        });
      }
      const chip = e.target.closest(".chip");
      if (!chip || chip.disabled) return;
      const r = Number(chip.dataset.route);
      const spec = chips().find((c) => c.role === chip.dataset.chip);
      if (!spec || !state.routes[r]) return;
      const at = slotOf(chip);
      const row = chip.closest(".add-row");
      const input = row ? row.querySelector(".add-search") : null;
      return categorySearch({ r, at, spec, input });
    });

    /**
          * One category search, however it was asked for. `track` and `near` are the
          * bedtime button's: an explicit stretch of road to search instead of the route
          * or the screen.
          */
    async function categorySearch({ r, at, spec, input, track, near }) {
      if (!spec || !state.routes[r]) return;
      const results = searchResultsEl();
      aimResults(results, r, at, null);
      const mine = ++searchSeq;
      // Something in the box immediately: a billed round trip with no feedback reads as
      // a dead button, and this one is a button.
      results.innerHTML = noticeHtml("Finding " + spec.label.toLowerCase() + "…");
      results.hidden = false;
      if (input) placeResults(input, results);
      try {
        let nearby;
        // CLEARED BEFORE EVERY SEARCH, so the partial-coverage note belongs to THIS
        // answer rather than hanging above the next one.
        corridorPartial = false;
        // A SLOT OUTRANKS THE SCOPE, AND THAT IS THE WHOLE OF #232's SECOND HALF:
        // pressing the + between two points is the rider pointing at that stretch of
        // road, so a slot search is always the leg's corridor and the Route / On screen
        // control governs only the bottom add-row. AN EXPLICIT STRETCH OUTRANKS
        // EVERYTHING, for the same reason.
        if (track) {
          nearby = await corridorRun(spec.query, track, trackLengthM(track), near);
        } else {
          const leg = at == null ? null : legAnchor(state.routes[r], at);
          if (leg) {
            nearby = await corridorRun(spec.query, leg.track, leg.totalM, leg.near);
          } else if (state.corridorOn) {
            const args = corridorSearchArgs(r);
            nearby = await corridorRun(spec.query, args.track, args.totalM, args.near);
            // ONLY THIS BRANCH. The two above searched a stretch the rider pointed at, so
            // their atIndex indexes a track that is not the route.
            placeAlongRoute(nearby, args.spans);
          } else {
            const view = screenAnchor(r);
            nearby = await placesTextSearch(spec.query, view && view.near, view && { radiusM: view.radiusM });
          }
        }
        if (mine !== searchSeq) return;
        results.innerHTML =
          nearbyResultsHtml(nearby) ||
          noticeHtml(
            // "within 15 mi of this route" named a distance from a ROUTE, which is not a
            // thing a rider can picture (#232). Each line names the stretch it actually
            // searched, because the three cases are three different questions.
            emptyText(spec, at != null),
          );
        results.hidden = false;
        if (input) placeResults(input, results);
        wireNearbyResults(results, nearby, spec.role);
        previewRows(hitRows(results), nearbyItems(nearby));
      } catch (err) {
        console.warn("[builder] chip search:", err.status || "", err.message);
        if (mine !== searchSeq) return;
        results.innerHTML = noticeHtml(searchErrorText(err));
        results.hidden = false;
        if (input) placeResults(input, results);
      }
    }

    // Escape dismisses the suggestions without clearing the query.
    host.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !e.target.closest(".add-search, .row-name")) return;
      // The dropdown first, then the row: two presses to back all the way out of an
      // insert, the same shape as closing a menu inside a dialog.
      if (resultsEl && !resultsEl.hidden) {
        e.stopPropagation();
        hideSearchResults();
        return;
      }
      if (state.insertAt && e.target.closest(".add-row.is-insert")) {
        e.stopPropagation();
        const r = state.insertAt.route;
        state.insertAt = null;
        renderRouteList(r);
      }
    });

    document.addEventListener("click", (e) => {
      if (e.target.closest(".add-row") || e.target.closest(".row-name") || e.target.closest("#search-results")) return;
      hideSearchResults();

      // THE + THAT OPENS A SLOT IS AN OUTSIDE CLICK BY THIS TEST. Both handlers see the
      // same event — the delegated one on #route-list opens the row, then this one
      // bubbles and would close it again, so clicking + did nothing at all.
      if (e.target.closest(".insert-slot")) return;

      // AN UNUSED INSERT ROW CLOSES ITSELF: it is an affordance, not a form, and
            // leaving it open puts a stray search box mid-route that nothing will clear. The
            // bottom add-row is untouched.
            //
            // NOT WHEN SOMETHING IS ARMED, which is the case that makes the guard necessary:
            // arming "+ Point" and clicking the map is the whole point of the button, and
            // that map click is an outside click.
      if (state.insertAt && state.arm == null) {
        const r = state.insertAt.route;
        state.insertAt = null;
        renderRouteList(r);
      }
    });
  }

  // Ticking boxes and the bar's buttons. Delegated on the panel because
  // renderRoutes() replaces every checkbox on every structural change.
  function wireSelect() {
    const panel = document.querySelector(".builder-panel");
    if (!panel) return;

    panel.addEventListener("change", (e) => {
      const sel = state.select;
      if (!sel) return;
      const el = e.target;
      if (el.classList.contains("route-pick")) {
        const r = Number(el.dataset.route);
        if (el.checked) sel.routes.add(r);
        else sel.routes.delete(r);
        return renderSelectBar();
      }
      if (el.classList.contains("row-pick")) {
        const key = pointKey(Number(el.dataset.route), el.dataset.kind, Number(el.dataset.i));
        if (el.checked) sel.points.add(key);
        else sel.points.delete(key);
        return renderSelectBar();
      }
      // The move-to picker fires `change` rather than `click`.
      if (el.dataset.sel === "move-to" && el.value !== "") {
        const to = Number(el.value);
        el.value = "";
        moveSelectedPoints(to);
      }
    });

    panel.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-sel]");
      if (!btn || btn.tagName === "SELECT") return;
      const sel = state.select;
      if (!sel) return;
      const act = btn.dataset.sel;
      if (act === "done") return endSelect();
      if (act === "none") {
        sel.routes.clear();
        sel.points.clear();
        renderRoutes();
        return renderSelectBar();
      }
      if (act === "all") {
        if (sel.scope === "route") state.routes.forEach((_, r) => sel.routes.add(r));
        else {
          state.routes.forEach((route, r) => {
            route.points.forEach((pt, i) => sel.points.add(pointKey(r, pt.kind, i)));
          });
        }
        renderRoutes();
        return renderSelectBar();
      }
      if (act === "delete") return sel.scope === "route" ? deleteSelectedRoutes() : deleteSelectedPoints();
      if (act === "duplicate") return duplicateSelectedRoutes();
      if (act === "group") return groupSelectedAsAlts();
    });
  }

  // --- Save / load ----------------------------------------------------------

  function payload() {
    return {
      // The revision this edit is based on. Read at serialize time, like every other
      // field here — see the editSeq comment for why that instant matters.
      rev: state.rev,
      routeBase: state.routeBase,
      // FALLS BACK HERE TOO, not only in the field's blur handler: a draft restored
      // from before the default existed carries an empty title, and fields.title is
      // min(1) server-side, so an empty string 400s the whole save.
      title: state.meta.title.trim() || UNTITLED,
      description: state.meta.description,
      visibility: state.meta.visibility,
      external_url: state.meta.external_url,
      subgroups: state.meta.subgroups,
      primarySubgroup: state.meta.primarySubgroup,
      trunkSubgroup: state.meta.trunkSubgroup,
      timeAnchor: state.meta.timeAnchor,
      stopByMin: state.meta.stopByMin,
      vehicle: state.meta.vehicle,
      power: state.meta.power,
      // The API requires at least one stop per route, so a route added and never filled
      // in would fail validation for the whole ride. Dropping it is what the rider
      // means; save() warns when it happens.
      routes: state.routes
        .filter((r) => r.points.length > 0)
        .map((r) => ({
          uid: r.uid,
          subgroupUid: r.subgroupUid,
          title: r.title,
          color: r.color,
          startAt: r.startAt,
          endAt: r.endAt,
          // The server re-resolves these on every save — dissolving a group of one,
          // electing an active member, renumbering densely — so what comes back may not
          // be what went out. That is the contract, not a bug.
          altGroup: r.altGroup,
          altActive: r.altActive,
          routePrefs: r.routePrefs ?? null,
          points: r.points,
          legs: r.legs,
        })),
    };
  }

  // Warned once per episode rather than on every flush: autosave calls save()
  // several times a minute, and a rider who has added a route and not yet given it a
  // stop would be told continuously. Reset when nothing is being dropped.
  let warnedDropped = false;

  /**
        * Save and actually wait for it to have landed.
        *
        * **`save()` CANNOT BE AWAITED, AND THAT IS A LATENT BUG EVERYWHERE IT IS.** It
        * opens with `if (state.saving) return`, so awaiting it mid-flight returns having
        * written nothing. The split flow cannot get away with that, because it reads a
        * new group's server id back out of the write and `setRouteRiders` SILENTLY
        * coerces an unknown group to null.
        *
        * Polls rather than hooking the request, because what is being waited for is
        * "the tree is clean", which a re-queued save satisfies only on its second pass.
        * Bounded, so a ride that will not save reports false instead of hanging.
        */
  async function saveNow(tries) {
    const limit = tries || 12;
    for (let n = 0; n < limit; n++) {
      if (!state.saving) save();
      await new Promise((done) => setTimeout(done, 250));
      if (!state.dirty && !state.saving) return true;
    }
    return false;
  }

  async function save() {
    if (state.saving) return;
    // Unreachable while markDirty holds the line, and here because a save is the one
    // thing in this file that cannot be allowed to happen by a route nobody thought of.
    if (!CAN_EDIT) return;
    const body = payload();
    const dropped = state.routes.length - body.routes.length;
    if (dropped > 0 && !warnedDropped) {
      warnedDropped = true;
      toast(dropped + " empty route" + (dropped > 1 ? "s" : "") + " not saved—add a stop to it");
    } else if (dropped === 0) {
      warnedDropped = false;
    }

    // Captured BEFORE the fetch, beside the payload it belongs to.
    const sentSeq = editSeq;

    state.saving = true;
    setSaveStatus("saving");
    try {
      const res = await fetch(state.rideId ? "/api/rides/" + state.rideId : "/api/rides", {
        method: state.rideId ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      // A STALE SAVE IS NOT AN ERROR TO RETRY, WHICH IS WHY IT IS HANDLED SEPARATELY.
      // The catch below re-arms a timer, right for any other failure — but here the
      // request was REFUSED because somebody else wrote to this ride, so trying again
      // is a second attempt to overwrite them every fifteen seconds. Nothing local is
      // thrown away and the ride is left dirty on purpose.
      if (res.status === 409) {
        state.conflict = true;
        clearTimeout(retryTimer);
        retryTimer = null;
        setSaveStatus("conflict");
        return;
      }
      if (!res.ok) throw new Error(data.error || "save failed (" + res.status + ")");
      // Straight back out on the next save. Dropping this is how the SECOND save of a
      // session 409s against a ride nobody else has touched.
      if (typeof data.rev === "number") state.rev = data.rev;
      // REBASE ON WHAT WAS ACTUALLY STORED, BUT ONLY FOR ROUTES THIS BUILDER HOLDS.
            // Without the rebase, the second save of a session is based on hashes the first
            // invalidated and every route reads as contested. Without the FILTER it is
            // worse: the server's map includes routes another rider has just added, and a
            // uid in routeBase missing from the payload is exactly how the merge is told
            // "the rider deleted this".
      if (data.routeBase) {
        const held = new Set(state.routes.map((d) => d.uid));
        const next = {};
        for (const uid in data.routeBase) if (held.has(uid)) next[uid] = data.routeBase[uid];
        state.routeBase = next;
      }

      // THIS BUILDER IS NOW STALE, AND SAVING AGAIN WOULD UNDO SOMEBODY.
            //
            // `superseded` means a route this rider edited was kept from the database
            // instead, so state.routes still holds their rejected version and the rebase has
            // just made its base match — the very next autosave would win.
            //
            // `adopted` means another rider added routes this builder has never seen:
            // nothing is lost by saving, but the panel is missing routes.
            //
            // Two riders on DIFFERENT routes reach neither, which is the point of merging
            // per route.
      const clashed = (data.superseded || []).length + (data.adopted || []).length;
      if (clashed > 0) {
        state.conflict = true;
        clearTimeout(retryTimer);
        retryTimer = null;
        setSaveStatus("conflict");
        return;
      }
      if (!state.rideId) {
        state.rideId = data.id;
        history.replaceState(null, "", "/builder/" + data.id + location.search + location.hash);
        // The draft was filed under "new"; move it before it becomes an orphan.
        HIST.Draft.adopt(state.rideId);
        // THE FIRST SAVE IS WHEN A NEW RIDE GETS A ROSTER, and the prefetch in init() ran
        // before there was one to read. Without this the Riders tab's count stays blank
        // on every newly planned ride until the rider happens to open it.
        loadRiders();
        // AND WHO IS ON WHICH ROUTE, for the same reason.
        loadRouteRiders();
        // NOT initComments() here: its host element is server-rendered only for a ride
        // that already has an id, so on a brand-new ride there is nothing to bind to.
        // Comments appear on the next load, the same moment the Delete control does.
      }
      if (data.slug) showViewLink(data.slug);

      // Did this response cover everything, or did the rider keep working through it?
      if (editSeq !== sentSeq) {
        // It did not. Stay dirty, keep the draft, and go round again — the re-queue that
        // makes the mid-flight keystroke survive.
        setSaveStatus("dirty");
        queueAutosave();
        return;
      }
      state.dirty = false;
      // Clean, and the one moment the draft is provably redundant. AFTER the check
      // above on purpose: clearing it on a partial save would throw away the crash
      // copy of the very edits still outstanding.
      clearTimeout(draftTimer);
      HIST.Draft.clear(state.rideId);
      draftFailed = false;
      setSaveStatus("saved");
      // A SAVE IS WHAT GIVES A NEW SUBGROUP AN id, and an id is what the Riders tab's
      // picker assigns by. Compared against the cache rather than invalidated on every
      // save: autosave fires on idle throughout a session.
      if (ridersCache && !sameGroupUids(ridersCache.groups, state.meta.subgroups)) ridersStale();
    } catch (e) {
      // The message goes to the status line, not to a toast: an autosave that fails
      // once tends to fail again. The failure is not fatal — the draft still has the
      // work, and the retry usually clears it without the rider needing to act.
      setSaveStatus("error", e.message);
      clearTimeout(retryTimer);
      retryTimer = setTimeout(flushNow, AUTOSAVE_RETRY_MS);
    } finally {
      state.saving = false;
    }
  }

  function sameGroupUids(a, b) {
    if (a.length !== b.length) return false;
    const seen = new Set(a.map((g) => g.uid));
    return b.every((g) => seen.has(g.uid));
  }

  // The link to the public page, revealed once and never hidden again. Rendered
  // from the start and only made visible here — see src/routes/builder.ts for why
  // it is `visibility` and not `hidden`.
  function showViewLink(slug) {
    state.slug = slug;
    showExport(slug);
    const a = $("view-link");
    if (!a) return;
    a.href = "/m/" + encodeURIComponent(slug);
    a.classList.remove("is-empty");
  }

  // The export block's hrefs, filled the same moment the View link is.
    //
    // A NEW RIDE HAS NO SLUG, so the server renders this hidden with every href a
    // "#" — a live-looking link to a ride that does not exist is worse than no link.
    //
    // Rebuilt from `data-export`, which carries the path segment, rather than by
    // index: a positional loop would silently point the zips at the wrong format.
  function showExport(slug) {
    const box = $("builder-export");
    if (!box || !slug) return;
    box.hidden = false;
    box.querySelectorAll("[data-export]").forEach((a) => {
      const what = a.getAttribute("data-export");
      // Only the whole-ride formats take ?dl. A zip is already an attachment.
      const dl = what.indexOf("zip/") === 0 ? "" : "?dl";
      a.href = "/api/public/maps/" + encodeURIComponent(slug) + "/" + what + dl;
    });
  }

  async function loadExisting() {
    const res = await fetch("/api/rides/" + state.rideId);
    if (!res.ok) throw new Error("could not load ride");
    const ride = await res.json();
    state.meta = {
      title: ride.title,
      description: ride.description,
      visibility: ride.visibility,
      external_url: ride.external_url,
      // The other half of payload()'s round-trip. Omitting any of these is how a
            // rider's whole subgroup setup works until they reload — worse than the altGroup
            // case, because the routes keep their tags while the subgroups they name stop
            // existing.
            // SEEDED ON LOAD WHEN A STORED RIDE HAS NONE, which every ride planned before
            // 2026-09-03 does; the alternative was a backfill against live rider data. A
            // ride created outside the builder and never opened in it still has none.
      subgroups: (ride.subgroups || []).length ? ride.subgroups : [seedGroup()],
      primarySubgroup: ride.primarySubgroup ?? null,
      trunkSubgroup: ride.trunkSubgroup ?? null,
      timeAnchor: ride.timeAnchor || "departure",
      // `?? null` rather than `||`: midnight is 0 and a real answer, and `||` would
      // turn "start looking at 00:00" into "never said".
      stopByMin: ride.stopByMin ?? null,
      vehicle: ride.vehicle ?? null,
      power: ride.power ?? null,
    };
    // ORDER IS RANK, SO THE STORED MAIN GROUP IS MOVED TO THE FRONT rather than the
        // column being trusted where it sits. A ride saved before 2026-09-03 could name
        // any group as primary while `position` put it third, and the panel says the top
        // row is the main group — so one has to give, and it is the order, because that
        // is the thing the rider was never asked about. THE MAIN GROUP MAY NEVER BE NULL.
    const wasPrimary = state.meta.subgroups.findIndex((g) => g.uid === state.meta.primarySubgroup);
    if (wasPrimary > 0) {
      state.meta.subgroups.splice(0, 0, state.meta.subgroups.splice(wasPrimary, 1)[0]);
    }
    state.meta.primarySubgroup = state.meta.subgroups[0].uid;
    // `?? null` because rev 0 is a real, current revision — a ride nobody has saved
    // since the column landed — and `||` would turn the check off for exactly the
    // rides that have never been contested.
    state.rev = ride.rev ?? null;
    state.conflict = false;
    // Built from what the SERVER sent, never computed here: the hash is the server's
    // own record of what it stored, and a second implementation would drift.
    state.routeBase = {};
    for (const r of ride.routes || []) {
      if (r.uid && r.contentHash) state.routeBase[r.uid] = r.contentHash;
    }
    // Every route loads. This used to take routes[0] and warn that saving would drop
    // the rest, which made multi-route rides effectively read-only.
    state.routes = (ride.routes || []).map(routeFromPayload);
    state.routes.forEach(fillMissingLegs);
    // Nothing has changed the route yet, so a stored end that matches what the route
    // derives is one we wrote — anything else the rider chose themselves.
    state.routes.forEach((r) => {
      r.endManual = inferEndManual(r);
    });
    if (state.routes.length === 0) state.routes = [newRoute()];
    $("ride-title").value = state.meta.title;
    $("ride-description").value = state.meta.description;
    setFieldValue("ride-visibility", state.meta.visibility);
    renderVehicle();
    // MISSED ON THE LOAD PATH FIRST TIME ROUND: a stop-by time set, saved and
    // reloaded came back to an empty field, the value being in state and on the
    // server with the one control that shows it never hearing. Every ride-level field
    // has to be listed in BOTH places, which is why they sit together here.
    renderStopBy();
    fitTitle();
    // What was just loaded IS what the server holds, so the panel opens on "Saved".
    setSaveStatus("saved");
    if (ride.slug) showViewLink(ride.slug);
  }

  // --- Init -----------------------------------------------------------------

  // ALL DELEGATED ON #route-list, because there are N of every one of these now and
    // renderRoutes() replaces the lot on any change to the set of routes.
    //
    // Every handler starts by making the touched route active. That single line is
    // what let the ~15 shared edit functions below keep reading editIndex() when the
    // panel went from one visible route to all of them.
  function wireRoutes() {
    $("time-slider").addEventListener("input", (e) => setMoment(momentFromSlider(Number(e.target.value))));
    // Delegated on the pill, so renderTimeScope can rewrite the segments freely.
    $("time-scope")?.addEventListener("click", (e) => {
      const seg = e.target.closest(".time-seg");
      if (seg) setTimeScope(seg.dataset.scope === "ride" ? "ride" : "route");
    });
    // Repaints rather than re-rendering: the ring is a map overlay, so nothing in the
    // panel changes and rebuilding the route list would cost a rider the field they
    // are typing in — #188, reached from a map control.
    $("range-ring")?.addEventListener("click", () => {
      state.ringOn = !state.ringOn;
      renderRingToggle();
      applyFocus();
    });
    $("rail-routes").addEventListener("click", (e) => {
      const btn = e.target.closest(".rail-route");
      if (!btn) return;
      const r = Number(btn.dataset.route);
      goToRoute(r);
      // The rail is a jump list, so it scrolls as well as selects. Harmless while the
      // drawer is collapsed — it is the reopened drawer that lands in the right place.
      const sec = routeSection(r);
      if (sec) sec.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
    $("route-add").addEventListener("click", addRoute);
    wireSubgroups();

    // Only present on a saved ride — see the markup in src/routes/builder.ts.
    const del = $("ride-delete");
    if (del) del.addEventListener("click", deleteRide);

    const host = $("route-list");

    // Pointerdown rather than click: it fires before focus moves, so tabbing or
    // clicking into a field has already set the right active route.
    host.addEventListener("pointerdown", (e) => setActiveFromEl(e.target));
    host.addEventListener("focusin", (e) => setActiveFromEl(e.target));

    host.addEventListener("click", (e) => {
      const btn = e.target.closest("button");
      if (!btn) return;
      const sec = btn.closest(".route-section");
      if (!sec) return;
      const r = Number(sec.dataset.route);
      setActive(r);
      if (btn.classList.contains("route-twirl")) {
        const shut = sec.classList.toggle("is-shut");
        btn.setAttribute("aria-expanded", String(!shut));
        return;
      }
      if (btn.classList.contains("pref-btn")) return togglePref(r, btn);
      if (btn.classList.contains("route-riders")) return openRouteRiders(Number(btn.dataset.route));
      // The group checkboxes are inside a <details> in the route head, delegated like
      // everything else because renderRoutes() replaces the lot.
      if (btn.dataset && btn.dataset.group) return;
      if (btn.classList.contains("route-rev")) return reverseRoute();
      if (btn.classList.contains("route-menu-btn")) {
        return toggleRouteMenu(sec.querySelector(".route-head"), btn, r);
      }
      if (btn.classList.contains("row-menu-item") && btn.closest(".route-head")) {
        // Close first: every one of these re-renders, and a menu still attached to a
        // section about to be replaced would be orphaned mid-click.
        const act = btn.dataset.act;
        closeMenu();
        if (act === "route-delete") return deleteRoute();
        if (act === "route-duplicate") return duplicateRoute(r);
        if (act === "route-promote") return promoteAlt(r);
        if (act === "route-ungroup") return ungroupAlts(r);
        if (act === "route-select") return startSelect("route");
        return;
      }
      // Ticking a route. Not delegated through setActive above — a checkbox is about
      // the set, not about where the next map click lands.
      if (btn.classList.contains("route-pick")) return;
    });

    // The keyboard half of the drag handle. preventDefault because the drawer
    // scrolls, and an arrow key that both moves the route and scrolls the panel loses
    // the route off the screen.
    host.addEventListener("keydown", (e) => {
      const grip = e.target.closest(".route-drag");
      if (!grip) return;
      const dir = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
      if (!dir) return;
      e.preventDefault();
      const sec = grip.closest(".route-section");
      if (!sec) return;
      setActive(Number(sec.dataset.route));
      moveRoute(dir);
      // renderRoutes() has replaced the focused button, so focus has to go back on the
      // same route's grip at its NEW position or the next arrow key goes nowhere.
      const moved = routeSection(activeIndex());
      const next = moved && moved.querySelector(".route-drag");
      if (next) next.focus();
    });

    host.addEventListener("input", (e) => {
      const sec = e.target.closest(".route-section");
      if (!sec) return;
      const r = Number(sec.dataset.route);
      setActive(r);
      const route = state.routes[r];
      if (!route) return;
      // WHICH GROUPS RIDE THIS ROUTE. Delegated rather than bound per box, because
      // renderRoutes() replaces every head. Ticking Everyone ticks the lot — a
      // shortcut over the boxes below it, not a value of its own, so it is read back
      // out of them rather than stored.
      if (e.target.dataset && e.target.dataset.group) {
        const box = e.target.closest(".route-groups");
        const all = e.target.dataset.group === "*";
        if (all) {
          box.querySelectorAll('input[data-group]:not([data-group="*"])').forEach((i) => {
            i.checked = e.target.checked;
          });
        }
        const uids = [...box.querySelectorAll('input[data-group]:not([data-group="*"]):checked')].map(
          (i) => i.dataset.group,
        );
        // NOBODY IS NOT A STATE THIS CONTROL CAN SET: a route ridden by no group is a
        // route nobody rides, which payload() drops whole, so unticking the last box is
        // read as "go back to inheriting".
        applyRouteGroups(r, uids);
        return;
      }
      if (e.target.classList.contains("route-color")) {
        beginEdit("recolor route", "route-color:" + r);
        route.color = e.target.value;
        sec.style.setProperty("--route-color", route.color);
        renderRailRoutes();
        rebuildLayers();
        renderMarkers();
        markDirty();
        return;
      }
      if (e.target.classList.contains("route-title")) {
        beginEdit("rename route", "route-title:" + r);
        route.title = e.target.value;
        // Deliberately NOT renderRoutes(): rebuilding the section would take the caret
        // out of the field being typed in.
        renderRailRoutes();
        refreshDerived();
        markDirty();
      }
    });

    host.addEventListener("change", (e) => {
      const sec = e.target.closest(".route-section");
      if (!sec) return;
      const r = Number(sec.dataset.route);
      setActive(r);
      const route = state.routes[r];
      if (!route) return;
      if (e.target.classList.contains("route-subgroup")) {
        beginEdit("change which group rides a route");
        // "" is the Everyone option, and null is what the payload carries — an empty
        // string would reach the server as a uid matching nothing and be resolved to
        // null anyway, silently and one layer too late.
        route.subgroupUid = e.target.value || null;
        // A full render: the map has to redraw the strand and the anchor note depends on
        // which routes each group owns.
        renderRoutes();
        rebuildLayers();
        markDirty();
        return;
      }
      if (e.target.classList.contains("route-start")) {
        beginEdit("change start time");
        route.startAt = localInputToIso(e.target.value);
        refreshDerived();
        markDirty();
        return;
      }
      // Typing an end overrides the derivation; clearing it hands control back, and
      // refreshDerived() refills the field on the way out.
      if (e.target.classList.contains("route-end")) {
        beginEdit("change end time");
        route.endAt = localInputToIso(e.target.value);
        route.endManual = route.endAt !== null;
        refreshDerived();
        markDirty();
      }
    });
  }

  // Sharing a ride that begins at the rider's front door puts a pin on their house
    // — and moving the pin would not be enough, because the first leg is *drawn* from
    // there. So the swap happens here, while planning, and re-routes leg 0.
    //
    // Offered rather than applied: the rider may well have meant to share it, and
    // silently redrawing a route they already planned is worse than asking.
  function offerPublicStart() {
    // ANY LEVEL BUT PRIVATE, stated as the exclusion rather than a list of the open
    // ones — `friends` joined the enum later and a list would have silently kept the
    // prompt from firing for it. The one level that shows a ride to nobody is the
    // only one that is safe here.
    const shared = state.meta.visibility !== "private";
    const start = window.TB.publicStart;
    // points[0], not the first STOP. The first point of every route is promoted on
    // the spot, so they are the same element — reading the ordered list keeps it true
    // if that ever stops being the case.
    const route = state.routes[0];
    const first = route && route.points[0];
    if (!shared || !start || !first || !(first.roles || []).includes("home")) return;
    if (state.startSwapDeclined) return;

    const ok = window.confirm(
      "This " +
        W("journey") +
        " starts at your home address, and a shared map would show a pin on it.\n\n" +
        "Replace the start with your public starting point (" +
        start.label +
        ")?",
    );
    if (!ok) {
      // Asked once per session: nagging on every visibility change would train the
      // rider to dismiss it without reading.
      state.startSwapDeclined = true;
      return;
    }

    first.lat = +start.lat.toFixed(6);
    first.lng = +start.lng.toFixed(6);
    first.name = start.label;
    first.roles = (first.roles || []).filter((r) => r !== "home");
    // The leg out of the old start is meaningless now, shaping points included.
    if (route.legs[0]) route.legs[0].viaPoints = [];
    computeLegsAround(0, [0]);
    renderMarkers();
    renderList();
    refreshDerived();
    markDirty();
    toast("Start swapped to " + start.label);
  }

  function wireMeta() {
    // A new ride opens already named, so it can save from the first pin. An EXISTING
    // ride is left exactly as stored — including a rider who genuinely named theirs
    // "Untitled ride".
    if (!state.rideId && !state.meta.title) {
      state.meta.title = UNTITLED;
      $("ride-title").value = UNTITLED;
      fitTitle();
    }

    // Select the default so the first keystroke replaces it. Only the default:
    // selecting a name the rider chose would make an accidental keypress destroy it.
    $("ride-title").addEventListener("focus", (e) => {
      if (e.target.value === UNTITLED) e.target.select();
    });

    // Cleared back to empty falls back to the default rather than to "", because
    // fields.title is min(1) server-side. Done on blur, not on input, so the field
    // can be emptied and retyped.
    $("ride-title").addEventListener("blur", (e) => {
      if (e.target.value.trim()) return;
      e.target.value = UNTITLED;
      state.meta.title = UNTITLED;
      fitTitle();
      markDirty();
    });

    $("ride-title").addEventListener("input", (e) => {
      // A ride name is one line of text even though the control is a textarea, so
      // newlines are flattened rather than stored. They arrive by paste; the Enter key
      // is headed off separately below.
      const flat = e.target.value.replace(/\s*[\r\n]+\s*/g, " ");
      if (flat !== e.target.value) e.target.value = flat;
      beginEdit("rename ride", "ride-title");
      state.meta.title = e.target.value;
      fitTitle();
      markDirty();
    });
    $("ride-title").addEventListener("keydown", (e) => {
      // Enter in a heading means "done", not "new line".
      if (e.key === "Enter") {
        e.preventDefault();
        e.target.blur();
      }
    });
    $("ride-description").addEventListener("input", (e) => {
      beginEdit("edit description", "ride-description");
      state.meta.description = e.target.value;
      markDirty();
    });
    // Owner-only, and absent for everybody else — see setFieldValue.
    $("ride-visibility")?.addEventListener("change", (e) => {
      beginEdit("change visibility");
      state.meta.visibility = e.target.value;
      markDirty();
      offerPublicStart();
    });
    // The ride's own vehicle (#321). Picking Bicycle coerces the power to Pedal the
    // way the server will, so the select does not claim a pair the save will not
    // keep; the whole panel re-renders because the words in it just changed.
    const vehicleChanged = (label) => (e) => {
      beginEdit(label);
      const roleWas = fuelRole();
      state.meta.vehicle = $("ride-vehicle")?.value || null;
      state.meta.power = $("ride-power")?.value || null;
      if (state.meta.vehicle && window.TBVocab) {
        const p = window.TBVocab.toPower(state.meta.power || window.TBVocabData?.profile?.power, state.meta.vehicle);
        if (state.meta.power && p !== state.meta.power) state.meta.power = p;
      }
      // A PROPOSAL MADE UNDER THE OLD FUEL IS STALE (#446): its candidates are gas
      // stations, or chargers, or checked against a tank a bicycle does not have.
      // Taken down before the re-render, which would otherwise redraw it from state,
      // and a press still in flight is dropped when it lands.
      if (fuelRole() !== roleWas) clearMeet();
      renderVehicle();
      renderEverything();
      // The Riders tab's fuel line follows the role too, and renderEverything() does
      // not reach that tab; redrawn from the cached roster when it is open.
      if (ridersCache && $("panel-riders") && !$("panel-riders").hidden) renderRiders(ridersCache);
      markDirty();
    };
    $("ride-vehicle")?.addEventListener("change", vehicleChanged("change what the ride is for"));
    $("ride-power")?.addEventListener("change", vehicleChanged("change what it runs on"));
    // A <input type="time"> reports "" when cleared or half-typed, which is the same
    // thing as "they have not said", so it lands as null.
    $("ride-stop-by")?.addEventListener("change", (e) => {
      beginEdit("change when to look for a bed");
      state.meta.stopByMin = minutesFromTimeValue(e.target.value);
      stopByCache = null;
      renderStopBy();
      // THE MAP AND THE LIST BOTH MOVE. The marker is a repaint, but the row offer is
      // part of the route list. This control is a ride-level field the rider has just
      // committed to with a `change` event, so nothing in the list is mid-edit — the
      // same test #188's rule turns on.
      paintStopBy();
      renderRoutes();
      markDirty();
    });
    $("ride-stop-by-clear")?.addEventListener("click", () => {
      beginEdit("clear when to look for a bed");
      state.meta.stopByMin = null;
      stopByCache = null;
      renderStopBy();
      paintStopBy();
      renderRoutes();
      markDirty();
    });
    // Narrowed from "dirty" to "dirty and not yet flushed": with autosave most of a
    // session is clean within three seconds of the last keystroke, so the old guard
    // fired on almost every exit for work already on the server. What is left is an
    // edit inside the debounce, a flush in flight, or a ride that cannot be saved.
    window.addEventListener("beforeunload", (e) => {
      if (state.dirty || state.saving) e.preventDefault();
    });

    // The reliable half of the pair. beforeunload is increasingly restricted and
    // never fires when a phone backgrounds the tab and later kills it;
    // visibilitychange does. Flushing early is free — a clean state returns at once.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushNow();
    });
  }

  function allTrackPoints() {
    const pts = [];
    state.routes.forEach((route, r) => {
      // NOT a spread — see the same note in viewer.js. Spread passes every element as
      // its own ARGUMENT, so a long track exceeds the engine's argument limit and
      // throws `RangeError: Maximum call stack size exceeded`. Measured on a
      // 211,939-vertex import, where one leg alone held 161,831.
      for (const p of fullTrack(r)) pts.push(p);
      route.points.forEach((p) => pts.push([p.lng, p.lat]));
    });
    return pts;
  }

  // Undo/redo controls and the recovery prompt.
  /** Is the pointer of a keystroke inside something a rider is typing in? Shared by
   *  the shortcuts below, which want different answers about what to do next but the
   *  same answer about this. */
  function isTypingTarget(t) {
    if (!t || !t.tagName) return false;
    if (t.isContentEditable) return true;
    if (t.tagName === "TEXTAREA") return true;
    return t.tagName === "INPUT" && t.type !== "range" && t.type !== "color" && t.type !== "checkbox";
  }

  function wireHistory() {
    $("undo").addEventListener("click", () => applyUndo("undo"));
    $("redo").addEventListener("click", () => applyUndo("redo"));

    document.addEventListener("keydown", (e) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "z") return;
      // Text fields keep their own undo — except the row inputs, whose native stack
      // renderList() destroys on every redraw anyway.
      const t = e.target;
      const native =
        t &&
        (t.tagName === "TEXTAREA" || (t.tagName === "INPUT" && t.type !== "range" && t.type !== "color")) &&
        !t.classList.contains("row-name") &&
        !t.classList.contains("row-desc") &&
        !t.classList.contains("row-dur");
      if (native) return;
      e.preventDefault();
      applyUndo(e.shiftKey ? "redo" : "undo");
    });

    // CTRL+Y IS REDO TOO, and only on the ctrl side: the Windows and Linux convention
    // where shift+cmd+Z is the Mac one. Not bound to the meta key — cmd+Y is taken on
    // macOS and stealing it would be worse than not offering it.
    document.addEventListener("keydown", (e) => {
      if (!e.ctrlKey || e.metaKey || e.key.toLowerCase() !== "y") return;
      if (isTypingTarget(e.target)) return;
      e.preventDefault();
      applyUndo("redo");
    });

    // CMD/CTRL+S SAVES NOW instead of waiting for the autosave (#40).
        //
        // IT MUST preventDefault UNCONDITIONALLY, including when there is nothing to
        // save, or a rider who pressed it out of habit gets the browser's Save Page
        // dialog over their ride. That is the whole reason to bind it. Bound wherever
        // focus is, text fields included, because it is not an edit.
    document.addEventListener("keydown", (e) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "s") return;
      if (e.shiftKey || e.altKey) return;
      e.preventDefault();
      if (!CAN_EDIT) return;
      // Ends the run of keystrokes first, or the field being typed in is not yet part
      // of what gets written — `change` fires on blur and cmd+S does not blur.
      const el = document.activeElement;
      if (el && typeof el.blur === "function" && isTypingTarget(el)) el.blur();
      if (!state.dirty) return toast("Already saved");
      flushNow();
    });

    // Leaving a field ends the run of keystrokes, so the next edit is its own undo
    // step rather than folding into the last word typed.
    document.addEventListener("focusout", () => history_.breakCoalesce());

    // THE WAY BACK INTO A DISMISSED ERROR: the readout can only show the first few
    // words of one, so without this a rider who dismissed the dialog cannot read the
    // rest of the message their ride failed on.
    const detail = $("save-detail");
    if (detail) {
      detail.addEventListener("click", () => {
        const st = $("save-status");
        showErrorDialog(st.dataset.state || "error", st.querySelector(".save-text").textContent);
      });
    }

    renderHistoryButtons();
  }

  // A draft only means something if it is newer than what was just loaded, and
    // nothing is applied until the rider says so.
    // Tell the layout how tall the page-top banner is, so the map and the drawer move
    // down instead of being painted over.
    //
    // THE HELPER MOVED TO site.js, because the VIEWER is a map page that loads no copy
    // of this file and had nothing to push its map down. See TBBanner.refresh() for
    // why the measuring, the resize dispatch and the no-change guard are each
    // load-bearing. This shim is a courtesy for a load order that has never failed.
  function setBannerOffset() {
    if (window.TBBanner) window.TBBanner.refresh();
  }

  function offerRecovery() {
    const d = HIST.Draft.read(state.rideId);
    if (!d) return;
    const bar = $("recover-bar");
    const mins = Math.max(1, Math.round((Date.now() - (d.savedAt || 0)) / 60000));
    $("recover-text").textContent =
      "Unsaved changes from " + (mins < 60 ? mins + " minute" + (mins === 1 ? "" : "s") : "over an hour") + " ago. ";
    bar.hidden = false;
    setBannerOffset();
    $("recover-yes").addEventListener("click", () => {
      beginEdit("restore draft");
      state.meta = { ...d.meta };
      state.routes = d.routes.map((r) => ({ ...r, legs: (r.legs || []).map((l) => ({ ...l, geometry: [] })) }));
      state.legSeq = [];
      renderEverything();
      bar.hidden = true;
      setBannerOffset();
      // Geometry is not in the draft — the router rebuilds it. Stops are what could not
      // have been recovered from anywhere else.
      state.routes.forEach((_, r) =>
        computeLegsAround(
          r,
          Array.from({ length: Math.max(0, state.routes[r].points.length - 1) }, (_, i) => i),
        ),
      );
      markDirty();
      toast("Unsaved changes restored");
    });
    $("recover-no").addEventListener("click", () => {
      HIST.Draft.clear(state.rideId);
      bar.hidden = true;
      // Put the map and the drawer back, or they stay pushed down by a banner that is
      // no longer there.
      setBannerOffset();
    });
  }

  async function init() {
    if (!window.TB.gmapsKey || !window.TB.mapId) {
      document.body.insertAdjacentHTML(
        "afterbegin",
        '<div class="tb-banner">Maps are not configured—set GMAPS_KEY and GMAPS_MAP_ID and restart.</div>',
      );
      setBannerOffset();
      return;
    }
    wireMeta();
    initTabs();
    wireRiders();
    // `?tab=groups` or `?tab=riders` opens on that tab, and switching tabs writes it
    // (tabs.js), so the address is always a link to the tab on screen. `#riders` is
    // the older form, where the roster page sends an organizer to add and invite
    // people (#428), and still works.
    const wantTab = new URLSearchParams(location.search).get("tab") || (location.hash === "#riders" ? "riders" : "");
    const openTab = /^(groups|riders)$/.test(wantTab) ? $("tab-" + wantTab) : null;
    if (openTab) openTab.click();
    wireRoutes();
    // Delegated on the container rather than on each list, so the handlers survive
    // renderRoutes() replacing every list. Sortable cannot work that way — it binds
    // to the list element — so initDragToReorder is called per list instead.
    wireList($("route-list"));
    wireMenuDismiss();
    wireSearch();
    wireSelect();
    wireHistory();
    // Undo and redo are the only icons in static markup: every other one is in a row
    // this file renders, and renderList() hydrates those as it goes.
    hydrateIcons($("undo").parentElement);

    if (state.rideId) {
      try {
        await loadExisting();
      } catch (e) {
        return toast(e.message, true);
      }
    }

    // AFTER loadExisting, so the first presence event lands on a state that already
    // knows its routes — heldBy is keyed by uid and would otherwise mark nothing.
    LIVE.start();

    // Unlike Mapbox, the map is usable as soon as the constructor resolves — there is
    // no style to wait on.
    state.map = await initMap("map");

    // The server only sends TB.home on the new-ride route, so this cannot fire while
    // editing. Guarding on stops.length as well means a reload of a half-built ride
    // does not stack a second home stop on the first.
    if (window.TB.home && !state.rideId && state.routes[0].points.length === 0) {
      // Seeded with its roles already set, so addPoint's auto-promotion leaves them
            // alone — it only supplies `start` when the caller named nothing.
            // The rider's own name for the place, with "Home" as the server's fallback —
            // see homeSeed() in routes/builder.ts. Hardcoded here until 2026-09-07, which
            // named the shop and the storage unit wrong.
      const seed = newPoint(window.TB.home.lng, window.TB.home.lat, window.TB.home.label || "Home");
      seed.roles = ["start", "home"];
      addPoint(window.TB.home.lng, window.TB.home.lat, "Home", 0, seed);
    }

    rebuildLayers();
    renderMarkers();
    renderRoutes();
    refreshDerived();
    const all = allTrackPoints();
    if (all.length) fitTo(state.map, all);
    // Deliberately NOT awaited: the library is an accelerant on the search box, not
    // something the map or the panel needs in order to render.
    loadSavedPlaces();
    // Also not awaited. It fills the count in the Riders tab's label, which is the
    // whole affordance for opening a tab whose contents nothing else hints at — a
    // strip that says "Riders 5" is a reason to look and one that says "Riders" is
    // not. It also warms the cache. On a ride with no id it returns immediately.
    loadRiders();
    // Not awaited either. Every route row asks who is on it, so this is what turns
    // those lines on — and until it lands they render nothing rather than guessing.
    loadRouteRiders();
    // Same reasoning as loadRiders above: the count beside the heading is the only
    // hint that anybody has said anything.
    initComments();
    initSuggestions();
    offerRecovery();
    onRouteShapeDrag(state.map, shapeAt);
    initRoadReports();
    onMapClick(state.map, ([lng, lat]) => {
      // A press made to place a road report is not a new stop.
      if (roadReports && roadReports.tookClick()) return;
      // A drop at the end of a shape drag also produces a click. Without this the rider
      // bends the line and gets a stop they never asked for.
      if (consumeShapeClick(state.map)) return;
      // ADDING IS SUPPRESSED WHILE POINTS ARE SELECTED, a correctness guard rather than
      // a nicety: the selection keys points by index, and splicing a new stop in
      // renumbers every point after it, so the rider would delete a different set from
      // the one they ticked.
      if (state.select?.scope === "point") return toast("Finish selecting first", true);
      // NEVER A CHOICE HERE. addPoint() decides the kind and is the only place that
            // does: a POI, unless this is the route's first point. The panel-wide + Stop /
            // + POI pair read as buttons that add something and was really a mode switch
            // that added nothing. Promotion is a row-menu item now, and free.
            //
            // Read and cleared BEFORE the add, so a failed add cannot leave the builder
            // armed with the button still lit.
      const armed = state.arm;
      const armedAt = state.armAt;
      disarmPlace();
      addPoint(lng, lat, "", armed, null, armedAt);
    });
  }

  // ——— The tour's one door ———
    //
    // tour.js DEMONSTRATES the builder rather than asking a rider to drive it: it
    // types into the real fields and picks from the real search list, all DOM it can
    // reach on its own. The one thing it cannot reach is the map, so the two places it
    // types have to be on screen before it starts. One function and not `state`: the
    // tour reads what is on screen, never builder state.
    //
    // `apply(frame)` is the load-bearing one — each beat REPLACES the ride with a
    // pre-routed keyframe through the LOAD path rather than the edit path, because
    // five things fight a naive state swap: an in-flight save rebasing routeBase, the
    // recovery draft offering the previous frame back, endManual read off a stored
    // end, a stale legSeq dropping a response that is not coming, and a meet proposal
    // drawn against a road that just changed.
  async function tourApply(frame) {
    if (!CAN_EDIT || !frame || !frame.ride) return false;
    const ride = frame.ride;
    // Let whatever is in flight land first, so the rebase below is against the ride
    // the server actually holds.
    await saveNow();
    beginEdit("tour step");
    state.meta = {
      title: ride.title || "",
      description: ride.description || "",
      visibility: ride.visibility || "private",
      external_url: ride.external_url || "",
      subgroups: (ride.subgroups || []).length ? ride.subgroups.map((g) => ({ ...g })) : [seedGroup()],
      primarySubgroup: ride.primarySubgroup ?? null,
      trunkSubgroup: null,
      timeAnchor: ride.timeAnchor || "departure",
      stopByMin: ride.stopByMin ?? null,
    };
    const wasPrimary = state.meta.subgroups.findIndex((g) => g.uid === state.meta.primarySubgroup);
    if (wasPrimary > 0) state.meta.subgroups.splice(0, 0, state.meta.subgroups.splice(wasPrimary, 1)[0]);
    state.meta.primarySubgroup = state.meta.subgroups[0].uid;
    state.routes = (ride.routes || []).map(routeFromPayload);
    state.routes.forEach(fillMissingLegs);
    state.routes.forEach((r) => {
      r.endManual = inferEndManual(r);
    });
    if (state.routes.length === 0) state.routes = [newRoute()];
    state.legSeq = [];
    state.active = 0;
    state.select = null;
    state.rolesOpen = null;
    state.insertAt = null;
    state.moment = null;
    clearMeet();
    // The draft is the previous frame now, and offering it back would undo
    // the demonstration.
    clearTimeout(draftTimer);
    HIST.Draft.clear(state.rideId);
    const bar = $("recover-bar");
    if (bar) bar.hidden = true;
    renderEverything();
    renderSelectBar();
    // The tour owns the camera when it says so: a demonstration that has already
    // framed the story's box passes `fit: false`, or the map zooms to the ride after
    // every frame and back out before the next one.
    const all = allTrackPoints();
    if (all.length && frame.fit !== false) fitTo(state.map, all);
    markDirty();
    const ok = await saveNow();
    // A save is what gives a new route its stored uid and a new group its id, and
    // both readers below answer from what the server holds.
    loadRouteRiders();
    ridersStale();
    return ok;
  }

  // THE ASSISTANT'S PROPOSAL, APPLIED AS ONE UNDO STEP when the rider presses Apply
    // (agent-chat.js). The server edits a copy of what payload() sent and hands it
    // back; this swaps the routes in through the LOAD path, the way tourApply() does,
    // and leaves the save to the ordinary autosave, so the edit goes through the PUT
    // with the rev check and the merge.
    //
    // ROUTES ONLY: the agent edits nothing ride-level, so state.meta stays exactly as
    // the rider has it. And REFUSED IF ANYTHING CHANGED SINCE THE SNAPSHOT, this
    // rider's edit or another rider's save taken by onRemoteSave(), because the copy
    // was taken before it and applying it would silently undo it.
  function agentApply(ride, sent) {
    if (!CAN_EDIT || !ride || !Array.isArray(ride.routes) || ride.routes.length === 0) return false;
    if (!sent || sent.seq !== editSeq || sent.remote !== remoteSeq) return false;
    beginEdit("Roadbot’s changes");
    const activeUid = state.routes[state.active] && state.routes[state.active].uid;
    state.routes = ride.routes.map(routeFromPayload);
    state.routes.forEach(fillMissingLegs);
    state.routes.forEach((r) => {
      r.endManual = inferEndManual(r);
    });
    state.legSeq = [];
    const keep = state.routes.findIndex((r) => r.uid === activeUid);
    state.active = keep >= 0 ? keep : 0;
    state.select = null;
    state.rolesOpen = null;
    state.insertAt = null;
    renderEverything();
    renderSelectBar();
    markDirty();
    return true;
  }

  // Resolved once init() has loaded the ride and made the map. THE TOUR AWAITS IT
    // BEFORE ITS FIRST FRAME: this object exists from the moment the file runs while
    // the ride arrives by fetch inside init(), so a tour resuming on a page whose
    // Shepherd was cached applied a frame — and saveNow() PUT the seed's empty route —
    // before loadExisting() had answered. The PUT was refused and the dialog stayed up
    // for the rest of the tour.
  let markReady;
  const READY = new Promise((r) => {
    markReady = r;
  });

  window.TBBuilder = {
    ready: READY,
    // `padding` is optional; the tour passes one to keep a card off the road.
    fitTo: (lngLats, padding) => fitTo(state.map, lngLats, padding),
    apply: tourApply,
    // The assistant's three doors (agent-chat.js): what to send, saving first so a
    // brand-new ride has an id to post to, and applying what comes back.
    agentSnapshot: () => ({ seq: editSeq, remote: remoteSeq, ride: payload(), rideId: state.rideId }),
    // Whether a proposal built from `snap` could still be applied, so the chat can
    // say so before the rider presses Apply rather than after.
    agentStillCurrent: (snap) => !!snap && snap.seq === editSeq && snap.remote === remoteSeq,
    agentEnsureSaved: async () => {
      if (!state.rideId) await saveNow();
      return state.rideId;
    },
    applyAgent: agentApply,
    // The assistant's launcher joins the map's control column, above zoom and locate.
    // False before the map exists, which TBBuilder.ready rules out for a caller that
    // waits on it.
    addMapButton: (el) => {
      if (!state.map) return false;
      window.TBMap.addMapButton(state.map, el);
      return true;
    },
    // Awaited before the tour leaves the page, so the beforeunload guard has nothing
    // to hold the rider for.
    settled: () => saveNow(),
    // The opposite, for a tour STARTING from a blank builder: the seeded home base has
    // made the ride dirty and armed the autosave, and saving it would create a ride
    // nobody planned. Drop the work instead — there is none the rider typed.
    discard: () => {
      if (state.rideId) return;
      clearTimeout(idleTimer);
      clearTimeout(ceilingTimer);
      clearTimeout(retryTimer);
      clearTimeout(draftTimer);
      idleTimer = ceilingTimer = retryTimer = draftTimer = null;
      state.dirty = false;
      HIST.Draft.clear(state.rideId);
    },
    // The recorded proposal, drawn exactly as a live one is. The tour never presses a
    // candidate's own button: that calls takeMeet, which routes.
    showMeet: (data) => {
      const out = $("sg-meet-out");
      if (!out) return;
      state.meet = data;
      state.meetNote = "";
      out.innerHTML = meetAllHtml(data);
      showMeetPreview(out, data);
    },
    clearMeet: clearMeet,
    // The split dialog, opened for show and closed without submitting.
    openSplit: (r, i) => openSplitGroup(r, i),
    closeSplit: () => {
      const el = $("tb-split");
      if (el && el.open) el.close();
    },
    setMoment: (s) => setMoment(s),
    reloadRiders: () => {
      ridersStale();
      return loadRouteRiders();
    },
    routeIndexOf: (uid) => state.routes.findIndex((d) => d.uid === uid),
    // A coordinate as a pixel on the map element, for the cursor that slides a
    // shaping point onto another road.
    project: (lngLat) => (state.map ? containerPixel(state.map, lngLat) : null),
  };

  init().finally(markReady);
})();
