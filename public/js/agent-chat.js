// The builder's assistant: a short conversation in a window floating over the map.
//
// The server runs the turn and streams it back (src/routes/agent.ts); this file
// sends the ride the builder is holding, shows the progress lines as they arrive,
// and shows any edit as a PROPOSAL: the list of changes with Apply and Discard.
// Nothing touches the ride until Apply, which hands it to TBBuilder.applyAgent()
// as one step on Undo and leaves the save to the builder's own autosave. That gate
// is what keeps text planted in a ride or a place result from reaching a write the
// rider never looked at.
//
// THE WINDOW MINIMIZES TO A BUTTON IN THE MAP'S CONTROL COLUMN, bottom right above
// zoom and locate, and whether it is open is remembered per browser. Minimizing
// hides it and keeps everything in it, a turn in flight included.
//
// THE TRANSCRIPT LIVES IN THIS WINDOW AND NOWHERE ELSE. It is never stored, so there
// is nothing to export, purge or leak; a reload starts a fresh conversation, and
// the ride, which is what actually carries the work, is re-read on every turn.
//
// A POST, SO NOT AN EventSource: that API can only GET. The stream is read off a
// fetch body and split into SSE frames by hand, which is a few lines.
(function () {
  "use strict";

  const form = document.getElementById("ask-form");
  if (!form) return;
  const input = document.getElementById("ask-input");
  const send = document.getElementById("ask-send");
  const log = document.getElementById("ask-log");
  const status = document.getElementById("ask-status");
  const win = document.getElementById("ask-window");
  const body = document.getElementById("ask-body");
  const minimize = document.getElementById("ask-min");
  const switcher = document.getElementById("ask-switch");
  const OPEN_KEY = "routeloop.askOpen";
  const history = [];
  let busy = false;
  // The proposal still waiting for an answer, if any. A new message supersedes it:
  // the next turn is sent the ride as it stands, without it.
  let pending = null;
  // THE SWITCH between a rider's two keys, drawn only when they hold both. It
  // starts on their default and is never stored: it is a choice about this
  // conversation, and Robots is where the lasting one lives. Switching mid-way
  // costs nothing, because every turn sends the conversation as plain text.
  let chosen = null;
  let lines = {};

  function paintSwitch() {
    for (const b of switcher.querySelectorAll("button"))
      b.setAttribute("aria-pressed", String(b.dataset.provider === chosen));
    if (chosen && lines[chosen]) status.textContent = lines[chosen];
  }

  function buildSwitch(keys) {
    if (switcher.childElementCount) return;
    for (const k of keys) {
      const b = document.createElement("button");
      b.type = "button";
      b.dataset.provider = k.provider;
      b.textContent = k.short;
      b.addEventListener("click", () => {
        chosen = k.provider;
        paintSwitch();
      });
      switcher.appendChild(b);
    }
    switcher.hidden = false;
  }

  async function refreshStatus() {
    try {
      const res = await fetch("/api/agent/status", { credentials: "same-origin" });
      if (!res.ok) return;
      const s = await res.json();
      status.textContent = s.line || "";
      input.disabled = !s.available;
      send.disabled = !s.available || busy;
      if (s.keys && s.keys.length > 1) {
        lines = s.lines || {};
        if (!chosen || !s.keys.some((k) => k.provider === chosen)) chosen = s.provider;
        buildSwitch(s.keys);
        paintSwitch();
      }
    } catch {
      /* The window still works; the line is a courtesy. */
    }
  }

  function line(role, text) {
    const li = document.createElement("li");
    li.className = "ask-line ask-" + role;
    const body = document.createElement("p");
    body.className = "ask-text";
    body.textContent = text;
    li.appendChild(body);
    log.appendChild(li);
    toBottom();
    return li;
  }

  // scrollIntoView would scroll the page and the map's container along with the
  // log; only the window's own body should move.
  function toBottom() {
    body.scrollTop = body.scrollHeight;
  }

  function setBusy(on) {
    busy = on;
    send.disabled = on;
    input.disabled = on;
    // Map and list edits are held while a turn runs: the copy the assistant is
    // editing was taken when it started, so an edit made now would be lost.
    document.documentElement.classList.toggle("ask-busy", on);
  }

  // Yields [event, data] pairs from a text/event-stream body.
  async function* frames(res) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let cut;
      while ((cut = buf.indexOf("\n\n")) >= 0) {
        const raw = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        let event = "message";
        let data = "";
        for (const l of raw.split("\n")) {
          if (l.startsWith("event:")) event = l.slice(6).trim();
          else if (l.startsWith("data:")) data += l.slice(5).trim();
        }
        try {
          yield [event, data ? JSON.parse(data) : null];
        } catch {
          /* A frame that is not JSON is a keep-alive. */
        }
      }
    }
  }

  function settle(card, note) {
    card.querySelectorAll("button").forEach((b) => (b.disabled = true));
    const p = card.querySelector(".ask-proposal-note");
    if (p) p.textContent = note;
    card.classList.add("is-settled");
    if (pending && pending.card === card) pending = null;
  }

  function propose(li, proposal, snap) {
    const card = document.createElement("div");
    card.className = "ask-proposal";
    const head = document.createElement("p");
    head.className = "ask-proposal-head";
    head.textContent = "Proposed changes";
    const list = document.createElement("ul");
    for (const c of proposal.changes || []) {
      const item = document.createElement("li");
      item.textContent = c;
      list.appendChild(item);
    }
    const row = document.createElement("p");
    row.className = "ask-proposal-acts";
    const apply = document.createElement("button");
    apply.type = "button";
    apply.className = "btn";
    apply.textContent = "Apply";
    const discard = document.createElement("button");
    discard.type = "button";
    discard.className = "btn-quiet";
    discard.textContent = "Discard";
    row.append(apply, " ", discard);
    const note = document.createElement("p");
    note.className = "ask-proposal-note";
    note.setAttribute("aria-live", "polite");
    card.append(head, list, row, note);
    li.appendChild(card);
    toBottom();
    pending = { card };

    apply.addEventListener("click", () => {
      const B = window.TBBuilder;
      if (B && B.applyAgent(proposal.payload, snap)) settle(card, "Applied. Undo takes it back.");
      else settle(card, "The ride changed since I made this, so it can’t be applied. Ask again.");
    });
    discard.addEventListener("click", () => settle(card, "Discarded."));
  }

  async function ask(message) {
    const B = window.TBBuilder;
    if (!B || !B.agentSnapshot) return;
    if (pending) settle(pending.card, "Left out: you asked something else.");
    line("rider", message);
    const reply = line("assistant", "Thinking…");
    reply.classList.add("is-working");
    const text = reply.querySelector(".ask-text");
    setBusy(true);
    let answer = "";
    try {
      const rideId = await B.agentEnsureSaved();
      if (!rideId) {
        text.textContent = "Add a starting point first, then ask.";
        return;
      }
      const snap = B.agentSnapshot();
      const res = await fetch("/api/rides/" + rideId + "/agent", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message,
          history: history.slice(-12),
          payload: snap.ride,
          ...(chosen ? { provider: chosen } : {}),
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        text.textContent = err.error || "The assistant could not answer just now.";
        return;
      }
      for await (const [event, data] of frames(res)) {
        if (event === "progress" && data) text.textContent = data.text + "…";
        else if (event === "text" && data) text.textContent = answer = data.text;
        else if (event === "error" && data) text.textContent = answer = data.text;
        else if (event === "done" && data) {
          answer = data.reply;
          text.textContent = answer;
          if (data.proposal) {
            if (B.agentStillCurrent && !B.agentStillCurrent(snap)) {
              text.textContent = answer +=
                " (The ride changed while I was working, so I left my changes out. Ask again.)";
            } else {
              propose(reply, data.proposal, snap);
            }
          }
        }
      }
    } catch {
      text.textContent = answer || "The connection dropped before the assistant finished.";
    } finally {
      reply.classList.remove("is-working");
      history.push({ role: "rider", text: message });
      if (answer) history.push({ role: "assistant", text: answer });
      setBusy(false);
      refreshStatus();
      input.focus();
    }
  }

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const message = input.value.trim();
    if (!message || busy) return;
    input.value = "";
    ask(message);
  });

  // Enter sends, Shift+Enter is a new line: the chat convention, and the box is
  // small enough that a rider rarely wants a second line at all.
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    }
  });

  // Status on the first look at the window, not on page load: a rider who never
  // opens it costs the server nothing.
  let looked = false;
  const launcher = document.createElement("button");
  launcher.type = "button";
  launcher.className = "map-ask";
  launcher.title = "Ask the assistant";
  launcher.setAttribute("aria-label", "Ask the assistant");
  launcher.setAttribute("aria-controls", "ask-window");
  launcher.setAttribute("aria-expanded", "false");
  // The roadbot (_assets/roadbot.svg), inlined so its body takes currentColor and
  // its visor and grill take --bot-face, the disc it sits on.
  launcher.innerHTML =
    '<svg viewBox="0 0 1000 1000" fill="none" aria-hidden="true"><path d="M608.732 265.582C708.503 294.945 782.163 367.894 819.451 461.772L819.755 461.569C870.962 590.702 841.701 733.958 794.355 860.552C789.885 872.337 783.281 882.193 773.731 890.524C743.962 916.533 712.059 938.581 676.601 956.97C570.937 1011.94 444.648 1014.58 336.241 962.965C299.36 945.489 267.763 924.255 237.079 899.16C226.208 890.321 214.931 880.973 209.546 867.664C190.953 821.944 176.932 775.919 166.874 727.557C144.522 620.166 148.281 510.845 203.856 414.325C238.4 354.381 291.74 305.308 356.764 278.181C396.693 261.518 438.959 252.273 481.631 250.241H516.784C547.772 251.663 578.659 256.743 608.732 265.582Z" fill="currentColor"/><path d="M780.233 682.346C655.468 744.525 490.571 752.653 355.037 727.151C307.691 718.21 263.902 703.986 220.315 682.752C206.803 617.423 202.231 552.094 214.829 485.851L230.171 480.06H768.244C773.731 480.162 779.522 483.006 784.907 484.632C798.419 549.148 793.441 616.915 780.233 682.447V682.346Z" fill="var(--bot-face, white)"/><path d="M620.213 558.597C643.682 558.597 662.783 577.698 662.783 601.167C662.783 624.637 643.682 643.738 620.213 643.738C596.743 643.738 577.642 624.637 577.642 601.167C577.642 577.698 596.743 558.597 620.213 558.597ZM620.213 533.806C583.129 533.806 552.954 563.88 552.954 601.066C552.954 638.251 583.027 668.325 620.213 668.325C657.398 668.325 687.472 638.251 687.472 601.066C687.472 563.88 657.398 533.806 620.213 533.806Z" fill="currentColor"/><path d="M380.132 558.597C403.602 558.597 422.703 577.698 422.703 601.167C422.703 624.637 403.602 643.738 380.132 643.738C356.663 643.738 337.562 624.637 337.562 601.167C337.562 577.698 356.663 558.597 380.132 558.597ZM380.132 533.806C343.048 533.806 312.873 563.88 312.873 601.066C312.873 638.251 342.947 668.325 380.132 668.325C417.318 668.325 447.391 638.251 447.391 601.066C447.391 563.88 417.318 533.806 380.132 533.806Z" fill="currentColor"/><path d="M592.071 904.037C597.76 902.717 603.449 906.171 604.872 911.86C606.294 917.55 602.738 923.24 597.048 924.662C565.857 932.18 533.854 935.838 501.85 935.838H501.646C469.642 935.838 437.536 932.079 406.447 924.662C400.757 923.341 397.303 917.55 398.624 911.86C399.944 906.171 405.736 902.716 411.425 904.037C470.556 918.261 532.94 918.261 592.071 904.037ZM629.154 852.221C634.843 850.9 640.533 854.354 641.956 860.044C643.378 865.733 639.822 871.423 634.132 872.846C590.851 883.209 546.248 888.492 501.748 888.492H501.646C457.145 888.492 412.543 883.31 369.261 872.846C363.572 871.525 360.117 865.734 361.438 860.044C362.759 854.354 368.55 850.9 374.24 852.221C457.653 872.236 545.74 872.236 629.154 852.221ZM592.071 811.987C597.76 810.667 603.449 814.121 604.872 819.811C606.192 825.5 602.738 831.19 597.048 832.612C565.857 840.131 533.854 843.788 501.85 843.788H501.646C469.642 843.788 437.536 840.029 406.447 832.612C400.757 831.291 397.303 825.5 398.624 819.811C399.944 814.121 405.736 810.667 411.425 811.987C470.556 826.211 532.94 826.211 592.071 811.987Z" fill="var(--bot-face, white)"/><path d="M500 250V169" stroke-width="40" stroke-linecap="round" stroke="currentColor"/><circle cx="500" cy="115" r="53" stroke-width="40" stroke="currentColor"/></svg>';

  function remember(open) {
    try {
      localStorage.setItem(OPEN_KEY, open ? "1" : "0");
    } catch {
      /* Private window: it just opens minimized next time. */
    }
  }

  function setOpen(open, focus) {
    win.hidden = !open;
    launcher.setAttribute("aria-expanded", String(open));
    launcher.classList.toggle("is-open", open);
    remember(open);
    if (!open) {
      if (focus) launcher.focus();
      return;
    }
    if (!looked) {
      looked = true;
      refreshStatus();
    }
    toBottom();
    if (focus && !input.disabled) input.focus();
  }

  launcher.addEventListener("click", () => setOpen(win.hidden, true));
  minimize.addEventListener("click", () => setOpen(false, true));
  win.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !e.isComposing) {
      // Or the builder's own Escape chain closes a row menu behind the window too.
      e.preventDefault();
      e.stopPropagation();
      setOpen(false, true);
    }
  });

  // The launcher goes in once the map exists. Without one the window has no way
  // to be reopened, so it stays shut.
  const B = window.TBBuilder;
  if (B && B.ready) {
    B.ready.then(() => {
      if (!B.addMapButton || !B.addMapButton(launcher)) return;
      let open = false;
      try {
        open = localStorage.getItem(OPEN_KEY) === "1";
      } catch {
        /* Minimized, then. */
      }
      if (open) setOpen(true, false);
    });
  }
})();
