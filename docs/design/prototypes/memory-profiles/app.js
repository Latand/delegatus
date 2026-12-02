/* The prototype's shell: reads `?screen=&state=&lang=&theme=&frame=`, draws the
   memory window around the state and wires the clicks. No network and no
   storage; every choice lives until the next state. */
(function () {
  const { STRINGS, WORDS, DATA: D, SCREENS, ROLE_ART } = window;
  const { esc } = SCREENS;
  const params = new URLSearchParams(location.search);
  const view = {
    screen: SCREENS.states[params.get("screen")] ? params.get("screen") : "profile",
    state: params.get("state") || "entry",
    lang: params.get("lang") === "en" ? "en" : "uk",
    theme: ["light", "dark"].includes(params.get("theme")) ? params.get("theme") : "auto",
    frame: params.get("frame") === "1",
    /* The level opened from the list; null shows the window's landing. */
    level: null,
    /* The page's ⋯ menu, opened by a press. */
    menu: false,
  };
  if (!SCREENS.states[view.screen][view.state]) view.state = Object.keys(SCREENS.states[view.screen])[0];

  let store = freshStore();
  let openPopover = null;
  let advance = null;
  let current = null;

  function freshStore() { return { choices: {}, checks: {}, values: {}, open: {} }; }
  const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
  const dark = () => view.theme === "dark" || (view.theme === "auto" && darkQuery.matches);

  const svg = (path, size = 16, cls = "") => `<svg aria-hidden="true" class="icon ${cls}" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
  const ICON = {
    spark: '<svg aria-hidden="true" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 1.5v3M8 11.5v3M1.5 8h3M11.5 8h3M3.4 3.4l1.8 1.8M10.8 10.8l1.8 1.8M3.4 12.6l1.8-1.8M10.8 5.2l1.8-1.8"/></svg>',
    chevron: svg("m9 18 6-6-6-6", 16, "chevron"),
    back: svg("m15 18-6-6 6-6", 16, "chevron-back"),
    down: svg("m6 9 6 6 6-6", 16, "chevron"),
    up: svg("m18 15-6-6-6 6", 16, "chevron"),
    more: '<svg aria-hidden="true" class="icon" viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>',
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
      const art = ROLE_ART[role][dark() ? "dark" : "light"];
      return `<img class="role" alt="" aria-hidden="true" width="14" height="14" src="data:image/svg+xml;utf8,${encodeURIComponent(art)}">`;
    },
    levelId: () => view.level,
    choice: (group, preset) => group in store.choices ? store.choices[group] : preset || null,
    checked: (id, preset = false) => id in store.checks ? store.checks[id] : preset,
    value: (id, preset) => id in store.values ? store.values[id] : preset,
    open: (id, preset = false) => id in store.open ? store.open[id] : preset,
    preset(id, on) { if (!(id in store.checks)) store.checks[id] = on; },
    presetValue(id, value) { if (!(id in store.values)) store.values[id] = value; },
  };

  /* ── The window's rules view ───────────────────────────────────────── */

  function profileRow(row, isDefining) {
    const words = row.none ? t("row.none") : t("row.named", { name: t("profile.name"), state: t(row.state) });
    const go = row.none ? "profile:none" : row.dot === "warn" ? "profile:conflicts" : "profile:synced";
    return `<div class="profile-row" data-pop-row="profile-row">
      <button type="button" class="profile-open" data-go="${go}"><span class="dot-slot" aria-hidden="true"></span><span class="profile-words"${isDefining ? " data-defining" : ""}>${words}</span>${ICON.chevron}</button>
      <button type="button" class="dot-hit" data-pop="profile-row" data-note="${esc(t(row.note))}" aria-label="${esc(t("row.dot"))}: ${esc(t(row.note))}"><span class="dot ${row.dot}" aria-hidden="true"></span></button>
    </div>`;
  }

  function levelList(selected) {
    const levels = D.levels.map((level) => `<li><button type="button" class="level" data-level="${level.id}" ${selected === level.id ? 'aria-current="true"' : ""}>
      <span class="level-main"><span class="level-name">${ui.role(level.role)}${t(level.label)}</span><span class="level-line">${ui.x(level.headline)}</span></span>
      <span class="level-count">${level.rules.length}</span>${ICON.chevron}</button></li>`).join("");
    const topic = (name, text, count) => `<li><button type="button" class="level" data-noop><span class="level-main"><span class="level-name">${t(name)}</span><span class="level-line">${t(text)}</span></span><span class="level-count">${count}</span>${ICON.chevron}</button></li>`;
    return `<nav class="list" data-scroller aria-label="${esc(t("levels.title"))}">
      <section><div class="summary-head"><h3>${t("summary.headline")}</h3><button type="button" class="btn secondary" data-noop>${t("summary.refresh")}</button></div>
        <p class="summary-text">${t("summary.text")}</p><p class="summary-meta">${t("summary.meta")}</p></section>
      <section><h4 class="list-title">${t("levels.title")}</h4><ul>${levels}</ul></section>
      <section><h4 class="list-title">${t("topics.title")}</h4><ul>${topic("topics.tests", "topics.testsText", 2)}${topic("topics.review", "topics.reviewText", 3)}</ul></section>
    </nav>`;
  }

  function levelRules(levelId, openRule, definingRule) {
    const level = D.levels.find((candidate) => candidate.id === levelId) || D.levels[0];
    const rules = level.rules.map((rule, index) => {
      const open = index === openRule;
      const metaParts = [];
      if (rule.notSynced) metaParts.push(`<span${definingRule ? " data-defining" : ""}>${t("rules.notSynced")}</span>`);
      return `<li class="rule-row${open ? " open" : ""}">
        <span class="rule-dot kind-${level.kind}" aria-hidden="true"></span>
        <div class="rule-body">
          <p class="rule-text">${ui.x(rule.text).replace(/`([^`]+)`/g, '<code class="mono">$1</code>')}</p>
          ${open ? `<p class="rule-why"><b>${t("rules.why")}</b> ${ui.x(rule.why)} · <span class="muted">${t("rules.kept")}</span></p>` : ""}
          ${metaParts.length ? `<p class="rule-meta">${metaParts.join(" · ")}</p>` : ""}
          ${open && !rule.notSynced ? `<button type="button" class="text-action flush" data-go="profile:only-here-confirm"><span${definingRule ? " data-defining" : ""}>${t("rules.stopSync")}</span></button>` : ""}
        </div>
        <button type="button" class="rule-remove" aria-label="${esc(t("rules.remove"))}" data-noop>×</button>
      </li>`;
    }).join("");
    return `<div class="back-bar phone-only"><button type="button" class="back" data-list>${ICON.back}<span>${t("back.levels")}</span></button></div>
      <div class="pane-scroll" data-scroller><header class="pane-head"><h3>${ui.role(level.role)}${t(level.label)} <span class="count">${level.rules.length}</span></h3><p class="pane-line">${ui.x(level.headline)}</p></header><ol class="rules">${rules}</ol></div>`;
  }

  /* ── A profile page ────────────────────────────────────────────────── */

  function button(spec, kind) {
    if (!spec) return "";
    const label = `<span${spec.defining ? " data-defining" : ""}>${spec.label}</span>`;
    return `<button type="button" class="btn ${kind}" ${spec.go ? `data-go="${spec.go}"` : ""} ${spec.noop ? "data-noop" : ""} ${spec.disabled ? "disabled" : ""}>${label}</button>`;
  }

  function pageHtml(page) {
    const back = page.back ? `<button type="button" class="back" data-go="${page.back.go}">${ICON.back}<span>${page.back.label}</span></button>` : "";
    const menu = page.menu ? `<button type="button" class="more-button" aria-label="${esc(t("more"))}" aria-haspopup="menu" aria-expanded="${!!current.menuOpen}" data-menu>${ICON.more}</button>` : "";
    const foot = page.foot && (page.foot.primary || page.foot.secondary) ? `<footer class="page-foot"><div class="col foot-inner">
        ${page.foot.note ? `<p class="foot-note">${page.foot.note}</p>` : '<span class="foot-spacer"></span>'}
        <div class="foot-actions">${button(page.foot.secondary, "secondary")}${button(page.foot.primary, "primary")}</div></div></footer>` : "";
    return `<main class="page${page.wide ? " wide" : ""}" data-page>
      <div class="back-bar phone-only">${back}</div>
      <div class="page-scroll" data-scroller><div class="col">
        <div class="desk-back desk-only">${back}</div>
        ${page.step ? `<p class="step pad">${page.step}</p>` : ""}
        <div class="title-line pad"><h3 class="page-title"${page.defTitle === false ? "" : " data-defining"}>${page.title}</h3>${menu}</div>
        <div class="page-explain pad">${page.explain || ""}</div>
        <div class="content">${page.body || ""}</div>
      </div></div>
      ${foot}
    </main>`;
  }

  function dialogHtml(dialog) {
    return `<div class="scrim" data-cancel="${dialog.cancel}"><div class="dialog" role="dialog" aria-modal="true" aria-labelledby="dialog-title">
      <h3 id="dialog-title" data-defining>${dialog.title}</h3><p class="dialog-text">${dialog.text}</p>${dialog.body ? `<div class="dialog-body">${dialog.body}</div>` : ""}
      <div class="dialog-actions">${button(dialog.no, "secondary")}${button(dialog.yes, "primary")}</div></div></div>`;
  }

  function menuHtml(items) {
    return `<div class="scrim menu-scrim" data-menu-close><div class="menu" role="menu" aria-label="${esc(t("more"))}">${items.map((entry) => `<button type="button" class="menu-row" role="menuitem" data-go="${entry.go}"><span data-defining>${entry.label}</span></button>`).join("")}</div></div>`;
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
    current = state;
    current.menuOpen = !!(state.menu || view.menu) && !!state.menuItems;
    const covered = !!state.dialog || current.menuOpen;
    const rules = state.rules;
    let body;
    if (rules) {
      const phoneView = rules.list ? "list" : "pane";
      body = `<div class="body rules-body" data-view="${phoneView}">${levelList(rules.level)}<section class="pane">${levelRules(rules.level, rules.openRule, rules.definingRule)}</section></div>`;
    } else {
      body = `<div class="body">${pageHtml(state.page)}</div>`;
    }
    document.getElementById("app").innerHTML = `${view.frame ? "" : toolbar(covered)}
      <div class="overlay">
        <section class="window${rules ? " has-rules" : " has-page"}" role="dialog" aria-modal="true" aria-labelledby="window-title" ${covered ? "inert" : ""}>
          <header class="win-head">
            <span class="spark">${ICON.spark}</span>
            <div class="titles"><h2 id="window-title">${t("app.title", { project: D.project })}</h2>${rules ? `<p>${t("app.subtitle")}</p>` : ""}</div>
            ${rules ? profileRow(rules.row, rules.definingRow) : ""}
            <button type="button" class="close" aria-label="${esc(t("app.close"))}" data-go="profile:entry">×</button>
          </header>
          ${rules ? `<p class="curator">${ui.role("curator")}${t("curator.line")}</p>` : ""}
          ${body}
        </section>
      </div>
      ${state.dialog ? dialogHtml(state.dialog) : ""}
      ${current.menuOpen ? menuHtml(state.menuItems) : ""}`;
    openPopover = state.popover || (keepScroll ? openPopover : null);
    [...document.querySelectorAll("[data-scroller]")].forEach((element, index) => { element.scrollTop = scrolls[index] || 0; });
    if (!keepScroll && state.reveal) reveal(state.reveal);
    placeMenu();
    if (focusKey) document.querySelector(focusKey)?.focus({ preventScroll: true });
    else if (state.dialog) document.querySelector(".dialog .btn")?.focus({ preventScroll: true });
    else if (current.menuOpen) document.querySelector(".menu-row")?.focus({ preventScroll: true });
    drawPopover();
    clearTimeout(advance);
    const next = SCREENS.autoAdvance[`${view.screen}:${view.state}`];
    if (next && !view.frame) advance = setTimeout(() => go(next), 1800);
  }

  /* Brings an opened group into view: its head at the top of the page, with no
     line cut by the scroller's upper edge. */
  function reveal(id) {
    const target = document.querySelector(`[data-group="${id}"]`);
    const scroller = target?.closest("[data-scroller]");
    if (!scroller) return;
    const origin = scroller.getBoundingClientRect().top - scroller.scrollTop;
    let top = Math.max(0, Math.min(target.getBoundingClientRect().top - origin - 8, scroller.scrollHeight - scroller.clientHeight));
    const boxes = [];
    const walker = document.createTreeWalker(scroller, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const box of range.getClientRects()) boxes.push({ top: box.top - origin, bottom: box.bottom - origin });
    }
    for (let moved = true; moved;) {
      moved = false;
      for (const box of boxes) if (box.top < top - 0.5 && box.bottom > top + 0.5) { top = Math.floor(box.top) - 2; moved = true; }
    }
    scroller.scrollTop = Math.max(0, top);
  }

  function placeMenu() {
    const menu = document.querySelector(".menu");
    const anchor = document.querySelector("[data-menu]");
    if (!menu || !anchor || matchMedia("(max-width: 639px), (max-height: 599px)").matches) return;
    const box = anchor.getBoundingClientRect();
    Object.assign(menu.style, { position: "fixed", top: `${Math.round(box.bottom + 4)}px`, left: "auto", right: `${Math.round(innerWidth - box.right)}px` });
  }

  function focusSelector(element) {
    if (!element || element === document.body) return null;
    for (const name of ["data-choice", "data-press", "data-check", "data-switch", "data-select", "data-toggle", "data-pop", "data-menu"]) {
      const value = element.getAttribute(name);
      if (value === null) continue;
      const extra = element.hasAttribute("data-value") ? `[data-value="${element.getAttribute("data-value")}"]` : "";
      return `[${name}="${value}"]${extra}`;
    }
    return null;
  }

  /* ── Status popover ────────────────────────────────────────────────── */

  /* The product's rule for a status popover (src/components/settings/StatusDot.tsx): it covers no words of
     another row, and of its own row it covers a line whole or not at all; the dot and the label stay visible.
     It opens between the label's words and the row's value or chevron, over the row's muted line, under or
     above the row, or over the row from the dot on, in that order. Each place is tried by its real size
     against the words around it; two lines at most. */
  const POPOVER_WIDTH = 240, EDGE = 8, AFTER_LABEL = 12, MIN_WIDTH = 96;

  function textBoxes(root, keep) {
    const boxes = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const element = node.parentElement;
      if (!node.textContent.trim() || !keep(node) || element.closest("option, select, .popover, [inert], [hidden]")) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      /* Only what is on screen: a scroller's hidden lines cannot be covered. */
      const clip = element.closest("[data-scroller]")?.getBoundingClientRect();
      for (const box of range.getClientRects()) {
        if (box.width <= 0 || box.height <= 0 || box.bottom < 0 || box.top > innerHeight) continue;
        if (clip && (box.bottom <= clip.top || box.top >= clip.bottom)) continue;
        boxes.push(box);
      }
    }
    return boxes;
  }

  function wordsEnd(label) {
    const boxes = textBoxes(label, () => true);
    const box = label.getBoundingClientRect();
    return boxes.length ? Math.min(box.right, Math.max(...boxes.map((entry) => entry.right))) : box.left;
  }

  function drawPopover() {
    document.querySelector(".popover")?.remove();
    document.querySelectorAll("[data-pop]").forEach((button) => button.setAttribute("aria-expanded", String(button.dataset.pop === openPopover)));
    if (!openPopover) return;
    const rowElement = document.querySelector(`[data-pop-row="${openPopover}"]`);
    const button = rowElement?.querySelector("[data-pop]");
    if (!rowElement || !button || !rowElement.getClientRects().length) return;
    const popover = document.createElement("div");
    popover.className = "popover";
    popover.setAttribute("role", "tooltip");
    popover.dataset.defining = "";
    popover.textContent = button.dataset.note;
    document.body.appendChild(popover);
    const row = rowElement.getBoundingClientRect();
    const glyph = button.querySelector(".dot").getBoundingClientRect();
    const place = (left, top, width, cover) => {
      Object.assign(popover.style, { left: `${left}px`, top: `${top}px`, maxWidth: `${width}px`, minWidth: cover ? `${cover.width}px` : "", minHeight: cover ? `${cover.height}px` : "" });
      return popover.getBoundingClientRect();
    };
    const lines = () => {
      const range = document.createRange();
      range.selectNodeContents(popover);
      return new Set([...range.getClientRects()].filter((box) => box.width > 0).map((box) => Math.round(box.top))).size;
    };
    const foreign = textBoxes(document.body, (node) => !rowElement.contains(node));
    const own = textBoxes(rowElement, () => true);
    const label = rowElement.querySelector(".profile-words, .row-label");
    const value = rowElement.querySelector(".row-value");
    const chevron = rowElement.querySelector(".chevron");
    const right = Math.min(row.right - EDGE, innerWidth - EDGE);
    const labelBox = label?.getBoundingClientRect();
    const muted = labelBox ? own.filter((box) => box.top >= labelBox.bottom - 1) : [];
    const candidates = [];
    if (label && labelBox) {
      const left = Math.ceil(wordsEnd(label) + AFTER_LABEL);
      const stop = Math.min(right, value ? value.getBoundingClientRect().left - 6 : Infinity, chevron ? chevron.getBoundingClientRect().left - 6 : Infinity);
      const firstOfMuted = muted.length ? Math.min(...muted.map((box) => box.top)) : Infinity;
      candidates.push({ left, width: Math.min(POPOVER_WIDTH, Math.floor(stop - left)), topOf: (height) => Math.round(Math.min(labelBox.top + labelBox.height / 2 - height / 2, firstOfMuted - height)) });
    }
    if (labelBox && muted.length) {
      const left = Math.max(EDGE, Math.floor(Math.min(...muted.map((box) => box.left)) - 4));
      const top = Math.round(labelBox.bottom);
      candidates.push({ left, top, width: Math.floor(right - left),
        cover: { width: Math.ceil(Math.max(...muted.map((box) => box.right)) - left + 4), height: Math.ceil(Math.max(...muted.map((box) => box.bottom)) - top + 1) } });
    }
    const edge = Math.max(EDGE, Math.min(glyph.left, innerWidth - EDGE - POPOVER_WIDTH));
    candidates.push({ left: edge, width: POPOVER_WIDTH, top: Math.round(row.bottom + 4) });
    candidates.push({ left: edge, width: POPOVER_WIDTH, topOf: (height) => Math.round(row.top - height - 4) });
    const over = Math.ceil(glyph.right + 6);
    candidates.push({ left: over, width: Math.floor(right - over), top: Math.round(row.top + 2),
      cover: own.length ? { width: Math.ceil(Math.max(...own.map((box) => box.right)) - over + 4), height: Math.ceil(Math.max(...own.map((box) => box.bottom)) - row.top - 2 + 1) } : undefined });
    const touches = (ink, box) => ink.left < box.right - 0.5 && ink.right > box.left + 0.5 && ink.top < box.bottom - 0.5 && ink.bottom > box.top + 0.5;
    const whole = (ink, box) => ink.left >= box.left - 0.5 && ink.right <= box.right + 0.5 && ink.top >= box.top - 0.5 && ink.bottom <= box.bottom + 0.5;
    const clear = (box) => box.top >= EDGE && box.bottom <= innerHeight - EDGE && box.right <= innerWidth - EDGE + 0.5
      && !foreign.some((ink) => touches(ink, box)) && !own.some((ink) => touches(ink, box) && !whole(ink, box));
    /* Placed under the row when nothing fits, as the product's fallback does. */
    const size = place(0, 0, POPOVER_WIDTH);
    const below = row.bottom + 4;
    let chosen = { left: Math.max(EDGE, Math.min(glyph.left, innerWidth - EDGE - size.width)), width: POPOVER_WIDTH,
      top: below + size.height > innerHeight - EDGE ? Math.max(EDGE, row.top - size.height - 4) : below };
    for (const candidate of candidates) {
      if (candidate.width < MIN_WIDTH || (candidate.cover && candidate.cover.width > candidate.width)) continue;
      const top = candidate.topOf ? candidate.topOf(place(0, 0, candidate.width, candidate.cover).height) : candidate.top;
      if (clear(place(candidate.left, top, candidate.width, candidate.cover)) && lines() <= 2) { chosen = { ...candidate, top }; break; }
    }
    place(chosen.left, chosen.top, chosen.width, chosen.cover);
  }

  /* ── Events ────────────────────────────────────────────────────────── */

  function go(target, level = null) {
    const [screen, state] = target.split(":");
    view.level = level;
    view.screen = screen;
    view.state = state;
    view.menu = false;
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

  function closeMenu() {
    if (view.state === "review-menu") return go("merge:review");
    view.menu = false;
    render({ keepScroll: true });
    document.querySelector("[data-menu]")?.focus({ preventScroll: true });
  }

  document.addEventListener("click", (event) => {
    const target = event.target.closest("[data-pop], [data-go], [data-choice], [data-press], [data-switch], [data-toggle], [data-menu], [data-menu-close], [data-level], [data-list], [data-noop], .scrim, .popover");
    if (!target) { if (openPopover) { openPopover = null; drawPopover(); } return; }
    if (target.hasAttribute("data-noop")) { event.preventDefault(); return; }
    if (target.classList.contains("popover")) return;
    if (target.hasAttribute("data-menu-close")) { if (event.target === target) closeMenu(); return; }
    if (target.classList.contains("scrim")) { if (event.target === target) go(target.dataset.cancel); return; }
    if (target.dataset.pop) { openPopover = openPopover === target.dataset.pop ? null : target.dataset.pop; drawPopover(); return; }
    openPopover = null;
    if (target.hasAttribute("data-menu")) { view.menu = true; render({ keepScroll: true }); return; }
    if (target.dataset.go) {
      const set = target.getAttribute("data-value-set");
      if (set) { const [key, value] = set.split("="); store.values[key] = value; }
      return go(target.dataset.go);
    }
    if (target.dataset.choice) {
      store.choices[target.dataset.choice] = target.dataset.value;
      /* Where the copy goes outlives the step that asked for it. */
      if (target.dataset.choice === "target") store.values.target = target.dataset.value;
    }
    else if (target.dataset.press) store.checks[target.dataset.press] = !ui.checked(target.dataset.press);
    else if (target.dataset.switch) store.checks[target.dataset.switch] = target.getAttribute("aria-checked") !== "true";
    else if (target.dataset.toggle) store.open[target.dataset.toggle] = target.getAttribute("aria-expanded") !== "true";
    else if (target.dataset.level) return go("profile:entry-rule", target.dataset.level);
    else if (target.hasAttribute("data-list")) return go("profile:entry");
    render({ keepScroll: true });
  });

  document.addEventListener("change", (event) => {
    const target = event.target;
    if (target.dataset.proto === "state") return go(target.value);
    if (target.dataset.proto === "lang" || target.dataset.proto === "theme") { view[target.dataset.proto] = target.value; syncUrl(); render(); return; }
    if (target.dataset.check) { store.checks[target.dataset.check] = target.checked; render({ keepScroll: true }); }
    if (target.dataset.select) { store.values[target.dataset.select] = target.value; render({ keepScroll: true }); }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (openPopover) { openPopover = null; drawPopover(); return; }
    if (document.querySelector(".menu")) return closeMenu();
    const scrim = document.querySelector(".scrim[data-cancel]");
    if (scrim) go(scrim.dataset.cancel);
  });
  window.addEventListener("resize", () => { drawPopover(); placeMenu(); });
  document.addEventListener("scroll", drawPopover, true);
  darkQuery.addEventListener("change", () => render({ keepScroll: true }));

  /* Every state, for the capture case and the README's table. */
  window.PROTOTYPE = {
    states: Object.entries(SCREENS.states).flatMap(([screen, states]) => Object.keys(states).map((state) => ({ screen, state }))),
    strings: STRINGS,
  };
  render();
})();
