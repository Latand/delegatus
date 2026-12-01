/* The prototype's shell: reads `?screen=&state=&lang=&theme=&frame=`, draws the
   memory window around the state's content and wires the clicks. No network and
   no storage; every choice lives until the next state. */
(function () {
  const { STRINGS, WORDS, DATA: D, SCREENS, ROLE_ART } = window;
  const params = new URLSearchParams(location.search);
  const view = {
    screen: SCREENS.states[params.get("screen")] ? params.get("screen") : "profile",
    state: params.get("state") || "entry",
    lang: params.get("lang") === "en" ? "en" : "uk",
    theme: ["light", "dark"].includes(params.get("theme")) ? params.get("theme") : "auto",
    frame: params.get("frame") === "1",
    /* The level opened from the list; null shows the window's landing. */
    level: null,
  };
  if (!SCREENS.states[view.screen][view.state]) view.state = Object.keys(SCREENS.states[view.screen])[0];

  let store = freshStore();
  let openPopover = null;
  let advance = null;

  function freshStore() { return { choices: {}, checks: {}, values: {} }; }
  const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
  const dark = () => view.theme === "dark" || (view.theme === "auto" && darkQuery.matches);
  const esc = (value) => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  const ICON = {
    spark: '<svg aria-hidden="true" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 1.5v3M8 11.5v3M1.5 8h3M11.5 8h3M3.4 3.4l1.8 1.8M10.8 10.8l1.8 1.8M3.4 12.6l1.8-1.8M10.8 5.2l1.8-1.8"/></svg>',
    chevron: '<svg aria-hidden="true" class="chevron" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>',
  };

  function t(key, vars = {}) {
    const pair = STRINGS[key];
    if (!pair) throw new Error(`missing string ${key}`);
    return pair[view.lang === "uk" ? 1 : 0].replace(/\{(\w+)\}/g, (_, name) => name in vars ? vars[name] : `{${name}}`);
  }

  const ui = {
    t,
    x: (pair) => pair[view.lang === "uk" ? 1 : 0],
    icon: ICON,
    plural(word, count) {
      const [en, uk] = WORDS[word];
      const rule = new Intl.PluralRules(view.lang).select(count);
      return view.lang === "uk" ? uk[rule === "one" ? 0 : rule === "few" ? 1 : 2] : en[rule === "one" ? 0 : 1];
    },
    role(role) {
      if (!role) return "";
      const svg = ROLE_ART[role][dark() ? "dark" : "light"];
      return `<img class="role" alt="" aria-hidden="true" width="14" height="14" src="data:image/svg+xml;utf8,${encodeURIComponent(svg)}">`;
    },
    levelLabel(level) { return `${ui.role(level.role)}${t(level.label)}`; },
    button(label, { kind = "", go, disabled = false, noop = false } = {}) {
      return `<button type="button" class="btn ${kind}" ${go ? `data-go="${go}"` : ""} ${noop ? "data-noop" : ""} ${disabled ? "disabled" : ""}>${label}</button>`;
    },
    levelId: () => view.level,
    choice: (group, preset) => group in store.choices ? store.choices[group] : preset || null,
    checked: (id, preset = false) => id in store.checks ? store.checks[id] : preset,
    value: (id, preset) => id in store.values ? store.values[id] : preset,
  };

  /* ── The memory window ─────────────────────────────────────────────── */

  /* `current` marks the row while the pane shows a profile screen. */
  function profileRow(row, isDefining, current) {
    if (!row) return "";
    const words = row.visibility === null ? t("row.none") : row.visibility === "creating" ? t("row.creating")
      : t("row.named", { name: t("profile.name"), visibility: t(row.visibility === "public" ? "row.public" : "row.private") });
    return `<div class="profile-row" data-pop-row="profile-row">
      <button type="button" class="dot-button" data-pop="profile-row" data-note="${esc(t(row.note))}" aria-label="${esc(t("row.dot"))}: ${esc(t(row.note))}"><span class="dot ${row.dot}" aria-hidden="true"></span></button>
      <button type="button" class="profile-open" data-go="${row.count ? "profile:conflicts" : row.visibility === null ? "profile:none" : "profile:synced"}" ${current ? 'aria-current="true"' : ""}><span ${isDefining ? "data-defining" : ""}>${words}</span>${row.count ? `<span class="row-count" ${isDefining ? "data-defining" : ""}>${t("state.conflicts")}</span>` : ""}${ICON.chevron}</button>
    </div>`;
  }

  function levelList(selected) {
    const total = D.levels.map((level) => `<li><button type="button" class="level" data-level="${level.id}" ${selected === level.id ? 'aria-current="true"' : ""}>
      <span class="level-main"><span class="level-name">${ui.levelLabel(level)}</span><span class="level-line">${ui.x(level.headline)}</span></span>
      <span class="level-count">${level.rules.length}</span>${ICON.chevron}</button></li>`).join("");
    const topic = (name, text, count) => `<li><button type="button" class="level" data-noop><span class="level-main"><span class="level-name">${t(name)}</span><span class="level-line">${t(text)}</span></span><span class="level-count">${count}</span>${ICON.chevron}</button></li>`;
    return `<nav class="list" data-scroller>
      <section><div class="summary-head"><h3>${t("summary.headline")}</h3>${ui.button(t("summary.refresh"), { kind: "outline", noop: true })}</div>
        <p class="summary-text">${t("summary.text")}</p><p class="summary-meta">${t("summary.meta")}</p></section>
      <section><h3 class="list-title">${t("levels.title")}</h3><ul>${total}</ul></section>
      <section><h3 class="list-title">${t("topics.title")}</h3><ul>${topic("topics.tests", "topics.testsText", 2)}${topic("topics.review", "topics.reviewText", 3)}</ul></section>
    </nav>`;
  }

  function dialogHtml(dialog) {
    return `<div class="scrim" data-cancel="${dialog.cancel}"><div class="dialog" role="dialog" aria-modal="true" aria-labelledby="dialog-title">
      <h3 id="dialog-title" data-defining>${dialog.title}</h3><p class="body-text">${dialog.text}</p>${dialog.body || ""}
      <div class="dialog-actions">${dialog.actions}</div></div></div>`;
  }

  function toolbar(inert) {
    const options = Object.entries(SCREENS.states).map(([screen, states]) => `<optgroup label="${esc(ui.x(SCREENS.titles[screen]))}">${Object.keys(states).map((state) => `<option value="${screen}:${state}" ${screen === view.screen && state === view.state ? "selected" : ""}>${screen} · ${state}</option>`).join("")}</optgroup>`).join("");
    return `<div class="toolbar" ${inert ? "inert" : ""}><strong>${t("proto.label")}</strong>
      <label>${t("proto.screen")} <select data-proto="state">${options}</select></label>
      <label>${t("proto.lang")} <select data-proto="lang"><option value="uk" ${view.lang === "uk" ? "selected" : ""}>Українська</option><option value="en" ${view.lang === "en" ? "selected" : ""}>English</option></select></label>
      <label>${t("proto.theme")} <select data-proto="theme">${["auto", "light", "dark"].map((value) => `<option value="${value}" ${view.theme === value ? "selected" : ""}>${t(`proto.${value}`)}</option>`).join("")}</select></label></div>`;
  }

  function render({ keepScroll = false } = {}) {
    const scrolls = keepScroll ? [...document.querySelectorAll("[data-scroller]")].map((element) => element.scrollTop) : [];
    const focusKey = keepScroll ? focusSelector(document.activeElement) : null;
    document.documentElement.lang = view.lang;
    if (view.theme === "auto") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", view.theme);
    document.title = `${t("app.title", { project: D.project })} · ${t("proto.label")}`;
    const state = SCREENS.states[view.screen][view.state](ui);
    /* Wide windows keep the levels in view, so the way back to them is the phone's. */
    const toLevels = state.back === "profile:entry";
    const back = state.back ? `<div class="back-line ${toLevels ? "phone-only" : ""}"><button type="button" class="btn link back" data-go="${state.back}">${t(toLevels ? "back.profile" : "back")}</button></div>` : "";
    const foot = state.foot ? `<footer class="pane-foot">${state.foot.note ? `<p class="foot-note">${state.foot.note}</p>` : ""}<div class="foot-actions">${state.foot.actions}</div></footer>` : "";
    const phoneList = state.list ? "list" : "pane";
    document.getElementById("app").innerHTML = `${view.frame ? "" : toolbar(!!state.dialog)}
      <div class="overlay">
        <section class="window" role="dialog" aria-modal="true" aria-labelledby="window-title" data-view="${phoneList}" ${state.dialog ? "inert" : ""}>
          <header class="win-head">
            <span class="spark">${ICON.spark}</span>
            <div class="titles"><h2 id="window-title">${t("app.title", { project: D.project })}</h2><p>${t("app.subtitle")}</p></div>
            ${profileRow(state.row, state.definingRow, !state.level)}
            <button type="button" class="close" aria-label="${t("app.close")}" data-go="profile:entry">×</button>
          </header>
          <p class="curator">${ui.role("curator")}${t("curator.line")}</p>
          <div class="body">
            ${levelList(state.level)}
            <main class="pane"><div class="pane-scroll" data-scroller>${state.level ? `<div class="back-line phone-only"><button type="button" class="btn link back" data-list>${t("back.profile")}</button></div>` : back}${state.pane}</div>${foot}</main>
          </div>
        </section>
      </div>
      ${state.dialog ? dialogHtml(state.dialog) : ""}`;
    openPopover = state.popover || (keepScroll ? openPopover : null);
    [...document.querySelectorAll("[data-scroller]")].forEach((element, index) => { element.scrollTop = scrolls[index] || 0; });
    if (!keepScroll) reveal();
    if (focusKey) document.querySelector(focusKey)?.focus({ preventScroll: true });
    else if (state.dialog) document.querySelector(".dialog .btn")?.focus({ preventScroll: true });
    drawPopover();
    clearTimeout(advance);
    const next = SCREENS.autoAdvance[`${view.screen}:${view.state}`];
    if (next && !view.frame) advance = setTimeout(() => go(next), 1800);
  }

  /* Brings a marked section above the pane's lower fade, and stops where the
     pane's upper edge cuts no line. */
  function reveal() {
    const target = document.querySelector("[data-reveal]");
    const scroller = target?.closest("[data-scroller]");
    if (!scroller) return;
    const origin = scroller.getBoundingClientRect().top - scroller.scrollTop;
    let top = target.getBoundingClientRect().bottom - origin - scroller.clientHeight + 28;
    if (top <= 0) return;
    const boxes = [...scroller.querySelectorAll("p, h3, h4, h5, a, button, label")].map((element) => element.getBoundingClientRect());
    for (let moved = true; moved;) {
      moved = false;
      for (const box of boxes) if (box.top - origin < top - 0.5 && box.bottom - origin > top + 0.5) { top = box.bottom - origin; moved = true; }
    }
    /* The pane may end a few pixels before that edge: its foot takes them. */
    const short = Math.ceil(top) - (scroller.scrollHeight - scroller.clientHeight);
    if (short > 0) scroller.style.paddingBottom = `${28 + short}px`;
    scroller.scrollTop = Math.ceil(top);
  }

  function focusSelector(element) {
    if (!element || element === document.body) return null;
    for (const name of ["data-choice", "data-press", "data-check", "data-switch", "data-select", "data-pop"]) {
      const value = element.getAttribute(name);
      if (value === null) continue;
      const extra = element.hasAttribute("data-value") ? `[data-value="${element.getAttribute("data-value")}"]` : "";
      return `[${name}="${value}"]${extra}`;
    }
    return null;
  }

  /* ── Status popover ────────────────────────────────────────────────── */

  /* The product's rule for a status popover: it covers no words of another row,
     and of its own row it covers a line whole or not at all. Here it takes its
     own row from the dot on. */
  function drawPopover() {
    document.querySelector(".popover")?.remove();
    document.querySelectorAll("[data-pop]").forEach((button) => button.setAttribute("aria-expanded", String(button.dataset.pop === openPopover)));
    if (!openPopover) return;
    const row = document.querySelector(`[data-pop-row="${openPopover}"]`);
    const button = row?.querySelector("[data-pop]");
    if (!row || !button || !row.getClientRects().length) return;
    const box = row.getBoundingClientRect();
    const dot = button.getBoundingClientRect();
    const popover = document.createElement("div");
    popover.className = "popover";
    popover.setAttribute("role", "tooltip");
    popover.dataset.defining = "";
    popover.textContent = button.dataset.note;
    document.body.appendChild(popover);
    const left = Math.floor(dot.right) - 1;
    Object.assign(popover.style, { left: `${left}px`, width: `${Math.ceil(box.right) - left}px`, minHeight: `${Math.ceil(box.height)}px` });
    const height = popover.getBoundingClientRect().height;
    popover.style.top = `${Math.round(box.top + box.height / 2 - height / 2)}px`;
  }

  /* ── Events ────────────────────────────────────────────────────────── */

  function go(target, level = null) {
    const [screen, state] = target.split(":");
    view.level = level;
    view.screen = screen;
    view.state = state;
    openPopover = null;
    const keep = store.values;
    store = freshStore();
    store.values = keep;
    syncUrl();
    render();
  }

  function syncUrl() {
    const next = new URLSearchParams({ screen: view.screen, state: view.state, lang: view.lang, theme: view.theme });
    if (view.frame) next.set("frame", "1");
    history.replaceState(null, "", `?${next}`);
  }

  document.addEventListener("click", (event) => {
    const target = event.target.closest("[data-pop], [data-go], [data-choice], [data-press], [data-switch], [data-level], [data-list], [data-noop], .scrim, .popover");
    if (!target) { if (openPopover) { openPopover = null; drawPopover(); } return; }
    if (target.hasAttribute("data-noop")) { event.preventDefault(); return; }
    if (target.classList.contains("popover")) return;
    if (target.classList.contains("scrim")) { if (event.target === target) go(target.dataset.cancel); return; }
    if (target.dataset.pop) { openPopover = openPopover === target.dataset.pop ? null : target.dataset.pop; drawPopover(); return; }
    openPopover = null;
    if (target.dataset.go) return go(target.dataset.go);
    if (target.dataset.choice) {
      store.choices[target.dataset.choice] = target.dataset.value;
      /* Where the copy goes outlives the step that asked for it. */
      if (target.dataset.choice === "target") store.values.target = target.dataset.value;
    }
    else if (target.dataset.press) store.checks[target.dataset.press] = !(target.getAttribute("aria-pressed") === "true" || store.checks[target.dataset.press]);
    else if (target.dataset.switch) store.checks[target.dataset.switch] = target.getAttribute("aria-checked") !== "true";
    else if (target.dataset.level) return go("profile:entry", target.dataset.level);
    else if (target.hasAttribute("data-list")) return go("profile:entry");
    render({ keepScroll: true });
  });

  document.addEventListener("change", (event) => {
    const target = event.target;
    if (target.dataset.proto === "state") return go(target.value);
    if (target.dataset.proto === "lang" || target.dataset.proto === "theme") { view[target.dataset.proto] = target.value; syncUrl(); render(); return; }
    if (target.dataset.check) { store.checks[target.dataset.check] = target.checked; render({ keepScroll: true }); }
    if (target.dataset.select) store.values[target.dataset.select] = target.value;
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (openPopover) { openPopover = null; drawPopover(); return; }
    const scrim = document.querySelector(".scrim");
    if (scrim) go(scrim.dataset.cancel);
  });
  window.addEventListener("resize", drawPopover);
  document.addEventListener("scroll", drawPopover, true);
  darkQuery.addEventListener("change", () => render({ keepScroll: true }));

  /* Every state, for the capture case and the README's table. */
  window.PROTOTYPE = {
    states: Object.entries(SCREENS.states).flatMap(([screen, states]) => Object.keys(states).map((state) => ({ screen, state }))),
    strings: STRINGS,
  };
  render();
})();
