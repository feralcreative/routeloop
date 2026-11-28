// Rider-reported road conditions (#48) and seasonal closures (#53) on a map page,
// shared by the builder and the viewer. The rules are src/road-reports/policy.ts;
// the season arithmetic is road-season.js. map-common.js stays the only file that
// speaks google.maps: this draws through TBMap and nothing else.
//
// The host page hands over what it owns as functions, the conditions-strip
// arrangement: `routes()` is [{uid, title, startAt, endAt}], read fresh each render
// so a changed date re-judges a seasonal closure with no refetch.
(function (window) {
  "use strict";
  const KINDS = [
    { id: "surface", label: "Rough or unpaved", glyph: "!" },
    { id: "hazard", label: "Hazard", glyph: "!" },
    { id: "closure", label: "Closed", glyph: "×" },
  ];
  const LABEL = Object.fromEntries(KINDS.map((k) => [k.id, k.label]));
  const GLYPH = Object.fromEntries(KINDS.map((k) => [k.id, k.glyph]));
  const DAY_MS = 86400000;

  // The builder's #tb-toast, made here for a page that has no toast of its own.
  let toastTimer = null;
  function ownToast(msg, isError) {
    let el = document.getElementById("tb-toast");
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

  function create(opts) {
    const M = window.TBMap;
    const S = window.TBRoadSeason;
    const esc = M.esc;
    const host = opts.host || null;
    const toast = opts.toast || ownToast;
    let reports = [];
    let markers = [];
    let armed = false;
    let tookAt = 0;
    let button = null;

    function ago(iso) {
      const days = Math.floor((Date.now() - new Date(iso).getTime()) / DAY_MS);
      return days <= 0 ? "today" : days === 1 ? "yesterday" : days + " days ago";
    }

    function routeOf(uid) {
      return opts.routes().find((r) => r.uid === uid) || null;
    }

    // What one report says about the routes it sits on. A seasonal closure is judged
    // against each route's own date; anything else simply applies.
    function verdict(r) {
      if (!r.season) return { tone: r.kind === "closure" ? "closed" : "warn", text: "" };
      const hits = r.routes
        .map(routeOf)
        .filter(Boolean)
        .map((rt) => S.seasonVerdict(r.season, rt.startAt ? new Date(rt.startAt) : null, rt.endAt ? new Date(rt.endAt) : null));
      const span = S.fmtMmdd(r.season.start) + " – " + S.fmtMmdd(r.season.end);
      if (hits.includes("closed")) return { tone: "closed", text: "Closed " + span + ", which includes your date" };
      if (hits.includes("seasonal")) return { tone: "warn", text: "Closed every year " + span };
      return { tone: "quiet", text: "Closed " + span + ", not on your dates" };
    }

    function titles(r) {
      return r.routes
        .map(routeOf)
        .filter(Boolean)
        .map((rt) => rt.title || "Untitled")
        .join(", ");
    }

    function popup(r) {
      const v = verdict(r);
      return (
        '<div class="rr-pop"><strong>' +
        esc(LABEL[r.kind] || r.kind) +
        "</strong>" +
        (v.text ? '<span class="rr-season rr-' + v.tone + '">' + esc(v.text) + "</span>" : "") +
        (r.note ? "<p>" + esc(r.note) + "</p>" : "") +
        '<span class="rr-meta">Reported ' +
        esc(ago(r.createdAt)) +
        (r.expiresAt ? ", counts until " + esc(new Date(r.expiresAt).toLocaleDateString()) : "") +
        "</span>" +
        (r.mine ? '<button type="button" class="rr-withdraw" data-rr-withdraw="' + r.id + '">Withdraw</button>' : "") +
        "</div>"
      );
    }

    function pin(r) {
      const el = document.createElement("div");
      el.className = "tb-marker rr-pin rr-" + r.kind + (verdict(r).tone === "quiet" ? " is-quiet" : "");
      el.innerHTML = '<span class="rr-diamond" aria-hidden="true"><b>' + GLYPH[r.kind] + "</b></span>";
      el.setAttribute("aria-label", (LABEL[r.kind] || "Road report") + (r.note ? ": " + r.note : ""));
      return el;
    }

    function render() {
      markers.forEach((m) => M.removeMarker(m));
      markers = reports.map((r) => {
        const m = M.addMarker(opts.map, r.at, pin(r), { title: LABEL[r.kind], zIndex: 5 });
        M.attachPopup(opts.map, m, popup(r));
        return m;
      });
      if (!host) return;
      if (!reports.length) {
        host.hidden = true;
        host.innerHTML = "";
        return;
      }
      host.hidden = false;
      host.innerHTML =
        '<h3 class="rr-head">Road reports</h3><ul class="rr-list">' +
        reports
          .map((r) => {
            const v = verdict(r);
            return (
              '<li class="rr-item rr-' +
              v.tone +
              '"><button type="button" class="rr-go" data-rr-go="' +
              r.id +
              '"><span class="rr-dot rr-' +
              r.kind +
              '" aria-hidden="true">' +
              GLYPH[r.kind] +
              "</span><span><strong>" +
              esc(LABEL[r.kind]) +
              "</strong> on " +
              esc(titles(r) || "this ride") +
              (v.text ? "<br><small>" + esc(v.text) + "</small>" : r.note ? "<br><small>" + esc(r.note) + "</small>" : "") +
              "</span></button></li>"
            );
          })
          .join("") +
        "</ul>";
    }

    async function load() {
      try {
        const res = await fetch(opts.url(), { credentials: "same-origin" });
        if (!res.ok) return;
        reports = (await res.json()).reports || [];
        render();
      } catch (e) {
        /* a picture beside the plan; an outage costs the pins and nothing else */
      }
    }

    // --- Reporting -------------------------------------------------------------

    function arm(on) {
      armed = on;
      if (button) button.setAttribute("aria-pressed", on ? "true" : "false");
      M.setMapCursor(opts.map, on ? "crosshair" : null);
      if (on) toast("Press the road where it is");
    }

    // A report has to land ON a road this page draws, or it attaches to no route and
    // nobody planning one is ever warned. A press is projected onto the nearest drawn
    // line and accepted within a fingertip of it at the current zoom, so a press made
    // zoomed out to a state cannot place a report kilometers off the road.
    const PRESS_PX = 24;
    function snapPress(lngLat) {
      let best = null;
      let bestM = Infinity;
      for (const track of opts.tracks()) {
        const s = window.TBShape.snapToTrack(track, lngLat);
        if (!s) continue;
        const m = window.TBShape.haversineM(s.lngLat, lngLat);
        if (m < bestM) {
          bestM = m;
          best = s.lngLat;
        }
      }
      return best && bestM <= M.metersPerPixel(opts.map, lngLat[1]) * PRESS_PX ? best : null;
    }

    function dialog(at) {
      const d = document.createElement("dialog");
      d.className = "modal rr-dialog";
      d.innerHTML =
        '<form method="dialog" class="rr-form"><h2>Report the road here</h2>' +
        '<fieldset class="rr-kinds"><legend>What is it?</legend>' +
        KINDS.map(
          (k, i) =>
            '<label><input type="radio" name="kind" value="' + k.id + '"' + (i === 0 ? " checked" : "") + "> " + esc(k.label) + "</label>",
        ).join("") +
        "</fieldset>" +
        '<label class="rr-note">What should other riders know? <textarea name="note" maxlength="400" rows="3"></textarea></label>' +
        '<fieldset class="rr-season-fields" hidden><legend>Seasonal</legend>' +
        '<label><input type="checkbox" name="seasonal"> Closed every year</label>' +
        '<div class="rr-dates" hidden><label>From <input type="date" name="from"></label><label>To <input type="date" name="to"></label>' +
        "<small>Only the month and day are kept.</small></div></fieldset>" +
        '<p class="rr-public">Any rider who opens a ride passing here sees this report, but not who made it.</p>' +
        '<p class="rr-error" role="alert"></p>' +
        '<div class="rr-actions"><button type="button" class="btn-quiet" value="cancel">Cancel</button><button type="submit" class="btn">Report</button></div></form>';
      document.body.appendChild(d);
      const f = d.querySelector("form");
      const seasonBox = f.querySelector(".rr-season-fields");
      const dates = f.querySelector(".rr-dates");
      const err = f.querySelector(".rr-error");
      const sync = () => {
        seasonBox.hidden = f.kind.value !== "closure";
        dates.hidden = seasonBox.hidden || !f.seasonal.checked;
      };
      f.addEventListener("change", sync);
      f.querySelector('[value="cancel"]').addEventListener("click", () => d.close());
      d.addEventListener("close", () => d.remove());
      f.addEventListener("submit", async (e) => {
        e.preventDefault();
        const body = { kind: f.kind.value, note: f.note.value, at };
        if (!seasonBox.hidden && f.seasonal.checked) {
          const start = S.mmddFromInput(f.from.value);
          const end = S.mmddFromInput(f.to.value);
          if (start == null || end == null) {
            err.textContent = "Pick both dates for the season.";
            return;
          }
          body.season = { start, end };
        }
        const res = await fetch("/api/road-reports", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }).catch(() => null);
        if (!res || !res.ok) {
          const data = res ? await res.json().catch(() => ({})) : {};
          err.textContent = data.error || "That did not save. Try again in a moment.";
          return;
        }
        d.close();
        toast("Reported. Thanks.");
        load();
      });
      d.showModal();
    }

    if (opts.canReport) {
      button = document.createElement("button");
      button.type = "button";
      button.className = "map-report";
      button.title = "Report a road condition";
      button.setAttribute("aria-label", "Report a road condition");
      button.setAttribute("aria-pressed", "false");
      // The warning sign itself is the button (_assets/road-report.svg, inlined so
      // the page needs no second request and its field takes currentColor).
      button.innerHTML =
        '<svg viewBox="0 0 1000 1000" fill="none" aria-hidden="true"><path d="M423.885 968.463L31.5704 576.135C-10.5235 534.086 -10.5235 465.917 31.5704 423.868L423.885 31.5251C465.932 -10.5084 534.099 -10.5084 576.146 31.5251L968.476 423.868C1010.51 465.917 1010.51 534.086 968.476 576.135L576.146 968.463C534.099 1010.51 465.932 1010.51 423.885 968.463Z" fill="currentColor"/><path d="M423.941 920.785L79.2039 576.053C37.1586 534.039 37.1586 465.927 79.2039 423.913L423.941 79.1799C465.956 37.1661 534.069 37.1661 576.083 79.1799L920.82 423.913C962.835 465.927 962.835 534.039 920.82 576.053L576.083 920.785C534.069 962.846 465.956 962.846 423.941 920.785Z" stroke-width="20" stroke-miterlimit="10" stroke="black"/><path d="M506.955 671.156C513.829 671.156 520.473 672.576 526.871 675.417C533.285 678.227 538.824 682.026 543.534 686.719C548.199 691.475 551.973 696.956 554.766 703.24C557.589 709.54 559.001 716.133 559.001 723.05C559.001 730.292 557.589 737.039 554.766 743.37C551.973 749.654 548.199 755.151 543.534 759.845C538.824 764.6 533.361 768.352 527.117 771.193C520.872 774.003 514.151 775.424 506.955 775.424C499.774 775.424 493.054 774.003 486.778 771.193C480.533 768.352 475.071 764.6 470.391 759.845C465.681 755.151 461.952 749.654 459.114 743.37C456.336 737.039 454.91 730.292 454.91 723.05C454.91 715.824 456.336 709.061 459.114 702.777C461.952 696.493 465.681 690.996 470.391 686.256C475.071 681.547 480.533 677.872 486.778 675.185C493.054 672.499 499.774 671.156 506.955 671.156ZM507.431 638.391C494.465 638.391 483.709 628.232 482.881 615.215L457.242 327.424C455.385 311.057 454.449 298.643 454.449 290.151C454.449 280.393 455.861 271.453 458.653 263.27C461.477 255.086 465.282 248.169 470.161 242.487C474.994 236.82 480.61 232.435 487.008 229.286C493.407 226.151 500.403 224.576 507.906 224.576C522.866 224.576 535.402 230.536 545.375 242.487C555.395 254.453 560.381 272.21 560.381 295.802C560.381 299.601 560.228 304.063 559.906 309.235C559.599 314.454 559.123 320.507 558.54 327.424L532.026 615.262C531.152 628.262 520.396 638.391 507.431 638.391Z" fill="black"/></svg>';
      button.addEventListener("click", () => arm(!armed));
      M.addMapButton(opts.map, button);
      M.onMapClick(opts.map, (lngLat) => {
        if (!armed) return;
        tookAt = Date.now();
        const on = snapPress(lngLat);
        if (!on) return toast("Zoom in and press right on the road", true);
        arm(false);
        dialog(on);
      });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && armed) arm(false);
      });
    }

    document.addEventListener("click", async (e) => {
      const w = e.target.closest && e.target.closest("[data-rr-withdraw]");
      if (w) {
        const res = await fetch("/api/road-reports/" + w.dataset.rrWithdraw + "/withdraw", {
          method: "POST",
          credentials: "same-origin",
        }).catch(() => null);
        if (res && res.ok) {
          toast("Report withdrawn");
          load();
        } else toast("That did not go through", true);
        return;
      }
      const go = e.target.closest && e.target.closest("[data-rr-go]");
      if (go) {
        const r = reports.find((x) => String(x.id) === go.dataset.rrGo);
        if (r) M.panTo(opts.map, r.at, 13);
      }
    });

    // A host page with its own map-click behavior asks this first. Both listeners
    // fire on one press and either may run first, so "was armed a moment ago"
    // covers the order in which this one has already disarmed.
    const tookClick = () => armed || Date.now() - tookAt < 400;

    return { load, render, tookClick };
  }

  window.TBRoadReports = { create };
})(window);
