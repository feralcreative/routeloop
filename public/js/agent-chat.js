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
  // NO KEY, SO GRAYED. The server stamps `data-ready="no"` when nothing could
  // answer this rider; the launcher loses its color and says why, and the window
  // still opens, because its status line is where the link to Robots is.
  const NEEDS_KEY = "Roadbot needs your own key. Add one under Robots.";
  let ready = win.dataset.ready !== "no";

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
      // BOTH WAYS, because a key can be added or removed in another tab while this
      // page is open: no key grays the window and puts the link to Robots in the
      // line; anything else, a spent allowance included, is the plain line.
      setReady(!s.needsKey);
      if (s.needsKey) needsKeyLine();
      else status.textContent = s.line || "";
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
        text.textContent = err.error || "Roadbot could not answer just now.";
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
      text.textContent = answer || "The connection dropped before Roadbot finished.";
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

  // Status on each look at the window, not on page load: a rider who never opens
  // it costs the server nothing, and one who went to Robots and came back sees
  // the key they just stored.
  const launcher = document.createElement("button");
  launcher.type = "button";
  launcher.className = "map-ask";
  launcher.title = "Ask Roadbot";
  launcher.setAttribute("aria-label", "Ask Roadbot");
  launcher.setAttribute("aria-controls", "ask-window");
  launcher.setAttribute("aria-expanded", "false");
  // The roadbot (_assets/roadbot.svg), inlined so it takes currentColor: the legend
  // on the launcher's yellow disc.
  launcher.innerHTML =
    '<svg viewBox="0 0 1000 1000" fill="none" aria-hidden="true"><path d="M906.213 393.068V160.163C936.742 147.853 958.333 118.007 958.333 82.9832C958.333 36.871 921.013 -0.400146 874.95 -0.400146C828.935 -0.400146 791.567 36.871 791.567 82.9344C791.567 117.958 813.158 147.755 843.688 160.114V315.301C754.052 223.223 633.153 166.317 499.8 166.317C366.447 166.317 245.598 223.224 155.913 315.351V160.164C186.442 147.806 207.985 118.008 207.985 82.9844C207.985 36.8722 170.714 -0.398894 124.65 -0.398894C78.6354 -0.398894 41.3155 36.8723 41.3155 82.9357C41.3155 117.96 62.9067 147.757 93.3876 160.115V393.071C34.5753 481.925 -0.399902 590.562 -0.399902 708.184C-0.399902 869.436 223.565 1000 499.8 1000C776.136 1000 1000 869.436 1000 708.184C1000 590.51 964.976 481.916 906.213 393.068ZM499.8 791.565C327.081 791.565 187.175 754.245 187.175 708.231C187.175 610.535 211.012 522.119 249.7 458.131C416.617 515.771 595.538 511.618 749.9 458.131C788.588 522.121 812.425 610.542 812.425 708.231C812.425 754.245 672.432 791.565 499.8 791.565Z" fill="currentColor"/><path d="M708.233 656.111C708.233 684.931 684.933 708.183 656.113 708.183C627.292 708.183 603.992 684.931 603.992 656.111C603.992 627.291 627.292 603.99 656.113 603.99C684.933 603.99 708.233 627.291 708.233 656.111Z" fill="currentColor"/><path d="M395.558 656.111C395.558 684.931 372.258 708.183 343.486 708.183C314.666 708.183 291.414 684.931 291.414 656.111C291.414 627.291 314.715 603.99 343.486 603.99C372.306 603.99 395.558 627.291 395.558 656.111Z" fill="currentColor"/></svg>';

  // The same sentence the server renders for a rider with no key, built as nodes.
  function needsKeyLine() {
    const a = document.createElement("a");
    a.href = "/robots#ai";
    a.textContent = "Add one under Robots";
    status.replaceChildren("Roadbot runs on your own Anthropic or OpenAI key. ", a, " to use\u00a0it.");
  }

  function setReady(on) {
    ready = on;
    win.dataset.ready = on ? "yes" : "no";
    launcher.classList.toggle("is-off", !on);
    launcher.title = on ? "Ask Roadbot" : NEEDS_KEY;
    launcher.setAttribute("aria-label", on ? "Ask Roadbot" : NEEDS_KEY);
  }
  setReady(ready);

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
    refreshStatus();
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
      // `?ask=1` IS THE DESCRIBE A RIDE SIGN (views/roadbot.tsx): the rider asked for
      // the window, so it opens whatever was remembered, with the caret in it. The
      // parameter is dropped so a reload does not ask again.
      const here = new URL(location.href);
      if (here.searchParams.get("ask") === "1") {
        here.searchParams.delete("ask");
        // `window.`, because this file has a `history` of its own: the transcript.
        window.history.replaceState(window.history.state, "", here);
        setOpen(true, true);
        return;
      }
      // A grayed window is not reopened unasked: it has nothing in it but the reason.
      if (open && ready) setOpen(true, false);
    });
  }
})();
