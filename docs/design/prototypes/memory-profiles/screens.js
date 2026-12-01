/* One renderer per screen and state of docs/design/memory-profiles.md §10, plus
   the confirmations §5.6, §5.8 and §7.2 describe and the replace review of
   §5.7. A state returns what the memory window shows:

     row     the profile row in the header (which words, which dot)
     level   the level selected on the left, or null while a screen is open
     list    true when a phone shows the level list instead of the right pane
     pane    the right pane's content
     foot    the pinned bar: a note and the screen's actions
     back    where the pane's back link leads
     dialog  a confirmation over the window
     popover the id of a status dot whose popover is open

   A section marked `data-reveal` is brought into view when its state opens.

   `data-defining` marks the words that tell the state apart; the capture case
   checks they are on the first screen. */
(function () {
  const D = window.DATA;

  const SCREEN_TITLES = {
    profile: ["Profile panel", "Панель профілю"],
    transfer: ["Export and import", "Експорт та імпорт"],
    merge: ["Merge review and rollback", "Злиття та відкат"],
    publish: ["Cleaner and publication", "Очищення та публікація"],
  };

  /* ── Shared pieces ─────────────────────────────────────────────────── */

  const defining = (html, tag = "span") => `<${tag} data-defining>${html}</${tag}>`;

  function heading(html, { sub = "", isDefining = false } = {}) {
    return `<header class="pane-head"><h3 ${isDefining ? "data-defining" : ""}>${html}</h3>${sub ? `<p class="hint">${sub}</p>` : ""}</header>`;
  }

  function banner({ tone = "plain", dot = "off", title, hint = "", extra = "", isDefining = true }) {
    return `<div class="banner tone-${tone}" role="status"><span class="dot ${dot}" aria-hidden="true"></span><div class="banner-body">
      <p class="banner-title" ${isDefining ? "data-defining" : ""}>${title}</p>${hint ? `<p class="banner-hint">${hint}</p>` : ""}${extra}</div></div>`;
  }

  const section = (title, body, attrs = "") => `<section class="sec" ${attrs}>${title ? `<h4>${title}</h4>` : ""}${body}</section>`;

  const row = (main, aside = "", attrs = "") => `<div class="row" ${attrs}><div class="row-main">${main}</div>${aside ? `<div class="row-aside">${aside}</div>` : ""}</div>`;

  const progress = () => `<div class="progress" aria-hidden="true"><span></span></div>`;

  /* An address or a path wraps only after a "/". One part breaks inside only
     when that part alone is wider than the line. */
  const url = (value) => value ? `<span class="url">${value.match(/[^/]*\/+|[^/]+$/g).map((part) => `<span>${part}</span>`).join("")}</span>` : "";

  /* A repository address wraps inside its field, so it always reads whole. */
  const address = (id, label, value, { placeholder = "", disabled = false, attrs = "" } = {}) => `<p class="label" id="${id}-label">${label}</p><div id="${id}" class="field mono address" role="textbox" aria-labelledby="${id}-label" contenteditable="${disabled ? "false" : "plaintext-only"}" ${disabled ? 'aria-disabled="true"' : ""} data-placeholder="${placeholder}" spellcheck="false" ${attrs}>${url(value)}</div>`;

  /* ── The memory window's levels and rules ──────────────────────────── */

  function levelRules(ui, level, { openRule = 0 } = {}) {
    const kind = level.kind;
    const rules = level.rules.map((rule, index) => {
      const open = index === openRule;
      const onlyHere = level.id === "machine" && (index === 1 || index === 3);
      return `<li class="rule ${open ? "open" : ""}">
        <span class="rule-dot kind-${kind}" aria-hidden="true"></span>
        <div class="rule-body">
          <p class="rule-text">${ui.x(rule.text)}</p>
          ${open ? `<p class="rule-why">${rule.why ? `<b>${ui.t("rules.why")}</b> ${ui.x(rule.why)} · ` : ""}<span class="muted">${ui.t("rules.kept")}</span></p>` : ""}
          ${open && !onlyHere ? `<div class="rule-actions"><button type="button" class="btn link" data-go="profile:only-here-confirm">${ui.t("rules.onlyHere")}</button></div>` : ""}
          ${onlyHere ? `<p class="rule-mark">${ui.t("rules.onlyHereOn")}</p>` : ""}
        </div>
        <button type="button" class="rule-remove" aria-label="${ui.t("rules.remove")}" data-noop>×</button>
      </li>`;
    }).join("");
    return `<header class="pane-head"><h3>${ui.levelLabel(level)} <span class="count">${level.rules.length}</span></h3><p class="hint">${ui.x(level.headline)}</p></header><ol class="rules">${rules}</ol>`;
  }

  /* The window as it opens: the profile row over a level's rules. */
  function landing(ui, row) {
    const level = D.levels.find((candidate) => candidate.id === ui.levelId()) || D.levels[0];
    return { row, level: level.id, list: !ui.levelId(), foot: null, pane: levelRules(ui, level), definingRow: true };
  }

  /* ── 10.1 Profile panel ────────────────────────────────────────────── */

  function panelFoot(ui, primaryLabel, primaryGo, { secondSync = false, syncDisabled = false, note = "" } = {}) {
    const actions = [];
    if (secondSync) actions.push(ui.button(ui.t("sync"), { go: "profile:syncing", disabled: syncDisabled }));
    actions.push(ui.button(primaryLabel, { kind: "primary", go: primaryGo, disabled: syncDisabled && !secondSync }));
    return { note, actions: actions.join("") };
  }

  function storageSection(ui, state) {
    if (state === "local") {
      return section(ui.t("sec.storage"), row(`<p class="hint">${ui.t("storage.localHint")}</p>`, ui.button(ui.t("storage.add"), { go: "profile:choose-storage-remote" })));
    }
    const fact = state === "public-stopped" ? ui.t("storage.reported") : state === "unreachable" ? ui.t("storage.stale") : ui.t("storage.confirmed");
    return section(ui.t("sec.storage"), row(`<p class="row-title">${ui.t("storage.remote")}</p><p class="mono">${url(D.privateUrl)}</p><p class="hint">${fact}</p>`));
  }

  /* A sync that could not finish leaves this machine at its morning sync. */
  const stalled = (state) => state === "public-stopped" || state === "unreachable";

  /* A synced banner already gives this machine's time, so its row leaves it out. */
  function machinesSection(ui, state) {
    const stated = state === "synced" || state === "published";
    return section(ui.t("sec.machines"),
      row(`<p class="row-title">${ui.t("machine.this", { machine: D.thisMachine })}</p>${stated ? "" : `<p class="hint">${ui.t(stalled(state) ? "machine.syncedMorning" : "machine.syncedNow")}</p>`}`)
      + row(`<p class="row-title">${D.otherMachine}</p><p class="hint">${ui.t("machine.syncedMorning")}</p>`));
  }

  function historySection(ui, entries, { readonly = false } = {}) {
    const rows = entries.map((entry, index) => {
      const [a, c, r] = entry.counts;
      const main = `<p class="row-title">${ui.t(entry.time)} · ${entry.machine}${entry.mark ? ` · ${ui.t(entry.mark)}` : ""}</p>
        <p class="hint">${ui.t("history.counts", { a, c, r })}</p>
        ${entry.auto && !readonly ? `<button type="button" class="btn link flush" data-go="merge:sync-record">${ui.t("history.auto")}</button>` : ""}`;
      const aside = index > 0 && !readonly ? ui.button(ui.t("history.restore"), { go: "profile:restore-confirm" }) : "";
      return row(main, aside);
    }).join("");
    return section(ui.t("sec.history"), rows);
  }

  function onlyHereSection(ui) {
    return section(ui.t("sec.onlyHere", { n: D.onlyHere.length }),
      D.onlyHere.map((text) => row(`<p class="rule-text">${ui.x(text)}</p>`, ui.button(ui.t("onlyHere.share"), { noop: true }))).join(""));
  }

  function heldSection(ui) {
    return section(ui.t("sec.held", { n: D.held.length }),
      `<p class="hint">${ui.t("held.hint")}</p>` + D.held.map((text, index) => `<div class="held"><p class="rule-text">${ui.x(text)}</p>
        <label class="check"><input type="checkbox" data-check="held${index}" ${ui.checked(`held${index}`) ? "checked" : ""}><span>${ui.t("held.tick")}</span></label></div>`).join(""));
  }

  function autoSection(ui, { locked = false } = {}) {
    const on = !locked && ui.checked("auto", true);
    return section("", `<div class="row switch-row"><div class="row-main"><p class="row-title">${ui.t("sec.auto")}</p><p class="hint">${ui.t(locked ? "auto.locked" : "auto.hint")}</p></div>
      <div class="row-aside"><button type="button" class="switch" role="switch" aria-checked="${on}" aria-label="${ui.t("sec.auto")}" data-switch="auto" ${locked ? "disabled" : ""}><span class="track"><span class="knob"></span></span></button></div></div>`);
  }

  function publicSection(ui, published) {
    if (!published) {
      return section(ui.t("sec.public"), row(`<p class="row-title">${ui.t("publicCopy.none")}</p>`, ui.button(ui.t("publicCopy.clean"), { go: "publish:setup" })));
    }
    return section(ui.t("sec.public"), row(`<a class="mono link" href="#" data-noop data-defining>${url(D.publicTarget)}</a><p class="hint" data-defining>${ui.t("publicCopy.updated")}</p>`,
      `${ui.button(defining(ui.t("publicCopy.update")), { go: "publish:update" })}${ui.button(defining(ui.t("publicCopy.stop")), { kind: "caution", go: "profile:stop-confirm" })}`), "data-reveal");
  }

  const transferRow = (ui) => section("", `<button type="button" class="nav-row" data-go="transfer:source"><span>${ui.t("sec.transfer")}</span>${ui.icon.chevron}</button>`);

  function panel(ui, state) {
    const title = heading(ui.t("panel.title", { name: ui.t("profile.name") }));
    const back = "profile:entry";
    const local = state === "local";
    const owner = state === "owner";
    const incoming = state === "incoming";
    const published = state === "published";

    const banners = {
      local: banner({ title: `${ui.t("state.local")} · ${ui.t("state.localCount")}` }),
      synced: banner({ dot: "ok", title: ui.t("state.synced") }),
      published: banner({ dot: "ok", title: ui.t("state.synced"), isDefining: false }),
      syncing: banner({ dot: "run", title: ui.t("state.syncing"), extra: progress() }),
      incoming: banner({ tone: "warn", dot: "warn", title: ui.t("state.incoming"), hint: ui.t("state.incomingHint") }),
      conflicts: banner({ tone: "warn", dot: "warn", title: ui.t("state.conflicts"), hint: ui.t("state.conflictsHint") }),
      "public-stopped": banner({ tone: "danger", dot: "danger", title: ui.t("state.public"), hint: ui.t("state.publicHint") }),
      unreachable: banner({ tone: "danger", dot: "danger", title: ui.t("state.unreachable"), hint: ui.t("state.unreachableHint"), extra: `<p class="mono" data-defining>${ui.t("state.unreachableError")}</p>` }),
      engines: banner({ tone: "warn", dot: "warn", title: ui.t("state.engines"), hint: ui.t("state.enginesHint"), extra: `<button type="button" class="btn link flush" data-noop>${ui.t("state.settings")}</button>` }),
      killed: banner({ tone: "warn", dot: "warn", title: ui.t("state.killed"), hint: ui.t("state.killedHint") }),
      owner: banner({ dot: "ok", title: ui.t("state.owner"), hint: ui.t("state.ownerHint") }),
    };

    let body = title + banners[state] + storageSection(ui, state);
    if (!local) body += machinesSection(ui, state);
    const history = local ? D.localHistory : incoming ? D.firstIncomingHistory : D.history.slice(stalled(state) ? 1 : 0);
    body += historySection(ui, history, { readonly: owner });
    if (!owner) {
      if (!local) body += onlyHereSection(ui);
      body += heldSection(ui);
      if (!local) body += autoSection(ui, { locked: incoming });
      body += publicSection(ui, published) + transferRow(ui);
    }

    const foot = owner ? null
      : local ? panelFoot(ui, ui.t("sync.local"), "profile:local", { note: ui.t("sync.hintLocal") })
      : incoming ? panelFoot(ui, ui.t("state.review"), "merge:review", { secondSync: true })
      : state === "conflicts" ? panelFoot(ui, ui.t("state.resolve"), "merge:review", { secondSync: true })
      : state === "public-stopped" ? panelFoot(ui, ui.t("state.recheck"), "profile:synced")
      : state === "unreachable" ? panelFoot(ui, ui.t("state.retry"), "profile:syncing")
      : state === "syncing" ? panelFoot(ui, ui.t("sync"), "profile:synced", { syncDisabled: true, note: ui.t("sync.hint") })
      : panelFoot(ui, ui.t("sync"), "profile:syncing", { note: ui.t("sync.hint") });

    const rows = {
      local: ["private", "off", "pop.local"], synced: ["private", "ok", "pop.synced"], published: ["private", "ok", "pop.synced"],
      syncing: ["private", "run", "pop.syncing"], incoming: ["private", "warn", "pop.incoming"], conflicts: ["private", "warn", "pop.conflicts"],
      "public-stopped": ["public", "danger", "pop.public"], unreachable: ["private", "danger", "pop.unreachable"],
      engines: ["private", "warn", "pop.delivery"], killed: ["private", "warn", "pop.delivery"], owner: ["private", "ok", "pop.owner"],
    };
    const [visibility, dot, note] = rows[state];
    return { row: { visibility, dot, note }, pane: body, foot, back };
  }

  const NO_PROFILE = { visibility: null, dot: "off", note: "pop.none" };

  function noProfile(ui) {
    return { row: NO_PROFILE, back: "profile:entry", foot: null, pane: `<div class="empty">
      <h3 data-defining>${ui.t("none.title")}</h3><p class="hint">${ui.t("none.text")}</p>
      <div class="stack">${ui.button(defining(ui.t("none.create")), { kind: "primary", go: "profile:choose-storage" })}
      ${ui.button(defining(ui.t("none.join")), { go: "transfer:source-url" })}
      ${ui.button(defining(ui.t("none.import")), { go: "transfer:source" })}</div></div>` };
  }

  function chooseStorage(ui, preset) {
    const storage = ui.choice("storage", preset);
    const remote = storage === "remote";
    const option = (value, title, hint) => `<button type="button" class="radio-row" role="radio" aria-checked="${storage === value}" data-choice="storage" data-value="${value}">
      <span class="radio" aria-hidden="true"></span><span class="radio-text"><span class="row-title" data-defining>${title}</span><span class="hint">${hint}</span></span></button>`;
    return { row: NO_PROFILE, back: "profile:none", pane:
      heading(ui.t("choose.title"), { isDefining: true })
      + `<div class="sec flat"><label class="label" for="profile-name">${ui.t("choose.name")}</label><input id="profile-name" class="field" value="${ui.t("profile.name")}"></div>
      <div class="sec flat" role="radiogroup" aria-label="${ui.t("choose.title")}">${option("local", ui.t("choose.local"), ui.t("choose.localHint"))}${option("remote", ui.t("choose.remote"), ui.t("choose.remoteHint"))}
      <div class="indent">${address("profile-url", ui.t("choose.address"), remote ? D.otherHostUrl : "", { placeholder: ui.t("choose.placeholder"), disabled: !remote })}</div></div>`,
      foot: { note: "", actions: ui.button(ui.t("cancel"), { go: "profile:none" }) + ui.button(ui.t(remote ? "choose.check" : "choose.create"), { kind: "primary", go: remote ? "profile:checking" : "profile:creating" }) } };
  }

  function stepRow(ui, { id, dot, name, word, note }) {
    return `<li class="step" data-pop-row="${id}"><button type="button" class="dot-button" data-pop="${id}" data-note="${note}" aria-label="${name}: ${word}"><span class="dot ${dot}" aria-hidden="true"></span></button>
      <span class="step-text"><span class="row-title">${name}</span> <span class="hint">· ${word}</span></span></li>`;
  }

  /* ── 10.2 Export and import ────────────────────────────────────────── */

  function transferSource(ui, preset) {
    const source = ui.choice("source", preset);
    const radio = (value, label) => `<button type="button" class="opt" role="radio" aria-checked="${source === value}" data-choice="source" data-value="${value}">${defining(label)}</button>`;
    const input = source === "url"
      ? address("source-url", ui.t("tr.url"), D.privateUrl)
      : row(`<p class="mono">${ui.t("tr.chosen")}</p>`, ui.button(ui.t("tr.choose"), { noop: true }));
    return { row: { visibility: "private", dot: "ok", note: "pop.synced" }, back: "profile:synced", pane:
      heading(ui.t("tr.title"))
      + section(ui.t("tr.export"), `${ui.button(ui.t("tr.save"), { go: "transfer:exported" })}<p class="hint">${ui.t("tr.saveNote")}</p><button type="button" class="btn link flush" data-go="publish:setup">${ui.t("tr.forOthers")}</button>`)
      + section(ui.t("tr.import"), `<div class="seg" role="radiogroup" aria-label="${ui.t("tr.import")}">${radio("file", ui.t("tr.file"))}${radio("url", ui.t("tr.url"))}</div><div class="source-input">${input}</div>`),
      foot: { note: "", actions: ui.button(ui.t("tr.read"), { kind: "primary", go: "transfer:reading" }) } };
  }

  function transferResult(ui, opts) {
    return Object.assign({ row: { visibility: "private", dot: "ok", note: "pop.synced" }, back: "transfer:source" }, opts);
  }

  function countsTable(ui) {
    const columns = ["dry.new", "dry.same", "dry.dup", "dry.conflicts", "dry.folder", "dry.held"];
    const totals = columns.map((_, index) => D.dryRun.reduce((sum, line) => sum + line.counts[index], 0));
    const line = (name, counts, attrs = "") => `<tr ${attrs}><th scope="row">${name}</th>${counts.map((count, index) => `<td data-label="${ui.t(columns[index])}" ${count ? "" : 'data-zero=""'}>${count}</td>`).join("")}</tr>`;
    return `<table class="counts"><thead><tr><th scope="col">${ui.t("dry.level")}</th>${columns.map((key) => `<th scope="col">${ui.t(key)}</th>`).join("")}</tr></thead>
      <tbody>${D.dryRun.map((entry, index) => line(ui.t(entry.level[0], { project: entry.level[1] }), entry.counts, index === 0 ? "data-defining" : "")).join("")}</tbody>
      <tfoot>${line(ui.t("dry.total"), totals)}</tfoot></table>`;
  }

  function folderRows(ui) {
    return D.folders.map((folder, index) => {
      const selected = ui.value(`folder${index}`, folder.chosen);
      return `<div class="folder"><p class="row-title">${ui.t("level.projectIn", { project: folder.name })} · ${folder.rules}\u00a0${ui.plural("rules", folder.rules)}</p>
        <label class="label" for="folder-${index}">${ui.t("folder.pick")}</label><select id="folder-${index}" class="field" data-select="folder${index}">
        <option value="">${ui.t("folder.skip")}</option>${folder.options.map((option) => `<option value="${option}" ${selected === option ? "selected" : ""}>${option}</option>`).join("")}</select></div>`;
    }).join("");
  }

  /* ── 10.3 Merge review ─────────────────────────────────────────────── */

  const MERGE_ROW = { visibility: "private", dot: "warn", note: "pop.conflicts" };
  const DONE_ROW = { visibility: "private", dot: "ok", note: "pop.synced" };

  const option = (ui, group, value, label, selected, extra = "") => `<button type="button" class="opt ${extra}" role="radio" aria-checked="${selected === value}" data-choice="${group}" data-value="${value}">${label}</button>`;

  function side(ui, label, text) {
    return `<div class="side"><p class="side-label">${label}</p><p class="rule-text">${ui.x(text)}</p></div>`;
  }

  const levelChoice = (ui, label, readers, where) => `<span class="radio" aria-hidden="true"></span><span class="opt-title">${ui.t(label)}</span><span class="opt-hint">${ui.t(readers)}</span><span class="opt-where">${where}</span>`;

  function conflicts(ui, preset) {
    const other = D.otherMachine;
    const text = ui.choice("c1", preset.c1);
    const level = ui.choice("c2", preset.c2);
    const removed = ui.choice("c3", preset.c3);
    const c = D.conflicts;
    const group = (label, body) => `<div class="choices" role="radiogroup" aria-label="${label}">${body}</div>`;
    const only = (id) => `<button type="button" class="btn link flush only" aria-pressed="${ui.checked(`only-${id}`)}" data-press="only-${id}">${ui.t("rules.onlyHere")}</button>`;
    const head = (kind, where) => `<p class="conflict-head"><span class="row-title">${kind}</span>${where ? ` <span class="hint">· ${where}</span>` : ""}</p>`;
    return `<article class="conflict">${head(ui.t("mg.textConflict"), ui.t(c.text.level[0], { project: c.text.level[1] }))}
        <div class="sides">${side(ui, ui.t("mg.here", { machine: D.thisMachine }), c.text.here)}${side(ui, ui.t("mg.there", { machine: other }), c.text.there)}</div>
        ${group(ui.t("mg.textConflict"), option(ui, "c1", "here", ui.t("mg.keepThis"), text) + option(ui, "c1", "there", ui.t("mg.take", { machine: other }), text) + option(ui, "c1", "both", ui.t("mg.both"), text))}${only("c1")}</article>
      <article class="conflict">${head(ui.t("mg.levelConflict"))}<p class="rule-text">${ui.x(c.level.text)}</p>
        ${group(ui.t("mg.levelConflict"),
          option(ui, "c2", "builder", levelChoice(ui, "level.builderAll", "mg.readerBuilder", ui.t("mg.here", { machine: D.thisMachine })), level, "tall")
          + option(ui, "c2", "machine", levelChoice(ui, "level.machine", "mg.readerMachine", ui.t("mg.there", { machine: other })), level, "tall"))}${only("c2")}</article>
      <article class="conflict">${head(ui.t("mg.removedConflict", { machine: other }), ui.t(c.removed.level[0], { project: c.removed.level[1] }))}<div class="sides one">${side(ui, ui.t("mg.there", { machine: other }), c.removed.there)}</div>
        <p class="hint">${ui.t("mg.removedHint")}</p>
        ${group(ui.t("mg.removedConflict", { machine: other }), option(ui, "c3", "keep", ui.t("mg.keep"), removed) + option(ui, "c3", "delete", ui.t("mg.delete"), removed))}</article>`;
  }

  const need = (ui, ids, preset) => ids.filter((id) => !ui.choice(id, preset[id]) && !ui.checked(`only-${id}`)).length;

  /* The other machine's rules this one takes: every added rule not left there. */
  const addedHere = (ui, preset = {}) => D.added.flatMap((group) => group.rules).filter((_, index) => !ui.checked(`add${index}`, !!preset[`add${index}`])).length;

  function addedSection(ui, { withButtons = true, preset = {} } = {}) {
    let index = 0;
    const groups = D.added.map((group) => {
      const rows = group.rules.map((text) => {
        const id = `add${index++}`;
        const away = ui.checked(id, !!preset[id]);
        const button = withButtons ? `<button type="button" class="btn ${away ? "" : "outline"}" aria-pressed="${away}" data-press="${id}">${ui.t(away ? "mg.addHere" : "mg.onlyThere")}</button>` : "";
        return row(`<p class="rule-text ${away ? "off" : ""}">${ui.x(text)}</p>${away ? `<p class="rule-mark">${ui.t("mg.notAdded")}</p>` : ""}`, button);
      }).join("");
      return `<h5>${ui.t(group.level)}</h5>${rows}`;
    }).join("");
    return section(ui.t("mg.added", { machine: D.otherMachine, n: addedHere(ui, preset) }), groups, 'data-added=""');
  }

  const duplicatesSection = (ui) => section("", `<details><summary>${ui.t("mg.dups", { n: D.duplicates.length })}</summary><p class="hint">${ui.t("mg.dupsHint")}</p>${D.duplicates.map((text) => row(`<p class="rule-text">${ui.x(text)}</p>`)).join("")}</details>`);
  const foldersSection = (ui) => section(ui.t("mg.folders", { n: 4 }), folderRows(ui));

  function modeSwitch(ui, mode) {
    const item = (value, label, go) => `<button type="button" class="opt" role="radio" aria-checked="${mode === value}" data-go="${go}">${label}</button>`;
    return `<div class="sec flat"><div class="seg" role="radiogroup" aria-label="${ui.t("mg.mode")}">${item("merge", ui.t("mg.merge"), "merge:review")}${item("replace", ui.t("mg.replace"), "merge:replace")}</div></div>`;
  }

  function review(ui, ready) {
    const preset = ready ? { c1: "there", c2: "machine", c3: "delete", add3: true } : {};
    const missing = need(ui, ["c1", "c2", "c3"], preset);
    const counts = ui.t("mg.counts", { a: addedHere(ui, preset) });
    const body = `<header class="pane-head"><h3 data-defining>${ui.t("mg.title", { machine: D.otherMachine })}</h3><p class="hint" data-defining>${counts}</p></header>`
      + modeSwitch(ui, "merge")
      + section(ready ? ui.t("mg.conflicts", { n: 3 }) : defining(ui.t("mg.conflicts", { n: 3 })), conflicts(ui, preset), 'data-bleed=""')
      + addedSection(ui, { preset }) + duplicatesSection(ui) + foldersSection(ui);
    const note = missing ? ui.t("mg.need", { n: missing }) : ui.t("mg.ready");
    return { row: MERGE_ROW, back: "profile:conflicts", pane: body,
      foot: { note: ready ? defining(note) : note, actions: ui.button(ready ? defining(ui.t("mg.apply")) : ui.t("mg.apply"), { kind: "primary", go: "merge:applying", disabled: missing > 0 }) } };
  }

  function replaceReview(ui) {
    const c = D.conflicts;
    const taken = [[ui.t(c.text.level[0], { project: c.text.level[1] }), c.text.there], [ui.t("level.machine"), c.level.text], [ui.t(c.removed.level[0], { project: c.removed.level[1] }), c.removed.there]]
      .map(([level, text]) => row(`<p class="hint">${level}</p><p class="rule-text">${ui.x(text)}</p>`)).join("");
    const body = `<header class="pane-head"><h3 data-defining>${ui.t("rp.title")}</h3><p class="hint">${ui.t("rp.text")}</p><p class="hint strong">${ui.t("rp.counts")}</p></header>`
      + modeSwitch(ui, "replace")
      + section(ui.t("rp.leaving", { n: D.leaving.length }), D.leaving.map((text) => row(`<p class="rule-text">${ui.x(text)}</p>`)).join(""))
      + section(ui.t("rp.taken", { n: 3 }), taken)
      + addedSection(ui, { withButtons: false }) + foldersSection(ui);
    return { row: MERGE_ROW, back: "profile:conflicts", pane: body,
      foot: { note: "", actions: ui.button(ui.t("rp.apply"), { kind: "primary", go: "merge:applying-replace" }) } };
  }

  function outcome(ui, { title, hint, tone = "plain", dot = "ok", extra = "", body = "", foot, back = "profile:synced", row: head = DONE_ROW, headline }) {
    return { row: head, back, pane: heading(headline || ui.t("mg.title", { machine: D.otherMachine })) + banner({ tone, dot, title, hint, extra }) + body, foot };
  }

  const doneFoot = (ui, extra = "") => ({ note: "", actions: extra + ui.button(ui.t("done"), { kind: "primary", go: "profile:synced" }) });

  /* The join's record undoes the join; a later sync's record undoes that sync. */
  function appliedView(ui, kind) {
    const later = kind === "later", replaced = kind === "replace";
    return outcome(ui, { headline: replaced ? ui.t("rp.title") : undefined, title: ui.t(later ? "mg.appliedLater" : replaced ? "mg.replaced" : "mg.applied"), hint: ui.t(replaced ? "mg.replacedHint" : "mg.appliedHint"),
      foot: doneFoot(ui, ui.button(defining(ui.t(later ? "mg.undo" : "mg.unjoin")), { go: later ? "merge:undo-confirm" : "merge:unjoin-confirm" })) });
  }

  function incoming(ui, ready) {
    const preset = ready ? { own0: "keep", own1: "remove" } : {};
    const missing = need(ui, ["own0", "own1"], preset);
    const own = D.incomingOwn.map((entry, index) => {
      const chosen = ui.choice(`own${index}`, preset[`own${index}`]);
      return `<article class="conflict"><p class="conflict-head"><span class="hint">${ui.t(entry.level)}</span></p><p class="rule-text">${ui.x(entry.text)}</p>
        <div class="choices" role="radiogroup" aria-label="${ui.x(entry.text)}">${option(ui, `own${index}`, "remove", ui.t("inc.remove"), chosen)}${option(ui, `own${index}`, "keep", ui.t("inc.keep"), chosen)}</div></article>`;
    }).join("");
    const other = D.incomingOther.map((entry) => row(`<p class="hint">${ui.t(entry.level)}</p><p class="rule-text">${ui.x(entry.text)}</p><p class="rule-mark">${ui.t(entry.note, { machine: D.otherMachine })}</p>`)).join("");
    const body = `<header class="pane-head"><h3 data-defining>${ui.t("inc.title", { machine: D.otherMachine })}</h3><p class="hint">${ui.t("inc.counts")}</p></header>`
      + section(defining(ui.t("inc.own", { n: 2 })), `<p class="hint">${ui.t("inc.ownHint")} ${ui.t("inc.keepHint")}</p>${own}`, 'data-bleed=""')
      + section(ui.t("inc.other", { n: D.incomingOther.length }), other);
    return { row: { visibility: "private", dot: "warn", note: "pop.incoming" }, back: "profile:incoming", pane: body,
      foot: { note: missing ? ui.t("inc.need", { n: missing }) : "", actions: ui.button(ui.t("inc.apply"), { kind: "primary", go: "merge:applying-incoming", disabled: missing > 0 }) } };
  }

  function syncRecord(ui) {
    const rows = D.autoResolved.map((entry, index) => {
      const restored = ui.checked(`auto${index}`);
      const main = `<p class="hint">${ui.t(entry.level)}</p>
        <p class="side-label">${ui.t("rec.now")}</p><p class="rule-text">${ui.x(restored ? entry.yours : entry.now)}</p>
        ${restored ? `<p class="rule-mark">${ui.t("rec.restored")}</p>` : `<p class="side-label">${ui.t("rec.yours")}</p><p class="rule-text muted">${ui.x(entry.yours)}</p>`}`;
      return row(main, restored ? "" : `<button type="button" class="btn" data-press="auto${index}">${defining(ui.t("rec.restore"))}</button>`);
    }).join("");
    const body = `<header class="pane-head"><h3>${ui.t("rec.title", { machine: D.otherMachine })}</h3><p class="hint">${ui.t("rec.counts")}</p></header>`
      + section(defining(ui.t("rec.auto")), `<p class="hint">${ui.t("rec.autoHint")}</p>${rows}`);
    return { row: DONE_ROW, back: "profile:synced", pane: body, foot: doneFoot(ui, ui.button(ui.t("mg.undo"), { go: "merge:undo-confirm" })) };
  }

  /* ── 10.4 Cleaner ──────────────────────────────────────────────────── */

  function steps(ui, current) {
    return `<ol class="stepper" aria-label="${ui.t("pb.steps")}">${[1, 2, 3, 4].map((number) => `<li ${number === current ? 'aria-current="step"' : ""} class="${number < current ? "past" : ""}"><span class="step-number">${number < current ? "✓" : number}</span> ${ui.t(`pb.step${number}`)}</li>`).join("")}</ol>`;
  }

  const cleanHead = (ui, current) => heading(ui.t("pb.title")) + steps(ui, current);
  const PUB_BACK = "profile:synced";

  function setup(ui, { addressValue = D.publicUrl, error = "" } = {}) {
    const target = ui.choice("target", ui.value("target", "repo"));
    const levels = D.publishLevels.map((level, index) => `<label class="check"><input type="checkbox" data-check="level${index}" ${ui.checked(`level${index}`, level.on) ? "checked" : ""}><span><span class="row-title" data-defining>${ui.t(level.label)}</span> <span class="hint">· ${level.count}\u00a0${ui.plural("rules", level.count)}${level.on ? "" : ` · ${ui.t("pb.aboutRepo")}`}</span></span></label>`).join("");
    const radio = (value, label) => `<button type="button" class="radio-row" role="radio" aria-checked="${target === value}" data-choice="target" data-value="${value}"><span class="radio" aria-hidden="true"></span><span class="radio-text"><span class="row-title" ${value === "repo" ? "data-defining" : ""}>${label}</span></span></button>`;
    const repoFields = target === "repo" ? `<div class="indent">${address("public-url", ui.t("pb.address"), addressValue, { attrs: error ? 'aria-invalid="true" aria-describedby="target-error"' : "" })}${error ? `<p class="field-error" id="target-error" data-defining>${error}</p>` : ""}</div>` : "";
    const license = `<div class="indent"><label class="label" for="license">${ui.t("pb.license")}</label><select id="license" class="field" data-select="license">${["CC BY 4.0", "CC0 1.0", "MIT"].map((name) => `<option ${ui.value("license", "CC BY 4.0") === name ? "selected" : ""}>${name}</option>`).join("")}</select></div>`;
    return section(ui.t("pb.levels"), levels)
      + section(ui.t("pb.target"), `<div role="radiogroup" aria-label="${ui.t("pb.target")}">${radio("repo", ui.t("pb.targetRepo"))}${repoFields}${radio("file", ui.t("pb.targetFile"))}</div>${license}<p class="hint">${ui.t("pb.private")}</p>`);
  }

  const toFile = (ui) => ui.value("target", "repo") === "file";
  const repositoryName = (target) => target.split("/").pop();
  const publishLabel = (ui, count) => `<span>${ui.t(toFile(ui) ? "pb.saveFile" : "pb.publish", { n: count, rules: ui.plural("rules", count), target: `<span class="nowrap">${repositoryName(D.publicTarget)}</span>` })}</span>`;
  /* The approval screens give the whole address beside the button that sends there. */
  const publishNote = (ui) => toFile(ui) ? "" : `<span class="mono">${url(D.publicTarget)}</span>`;

  function diffRow(ui, entry, index) {
    const dropped = entry.kind === "dropProject" || entry.kind === "dropDup";
    const mine = ui.checked(`drop${index}`);
    const levels = entry.to && entry.to !== entry.from ? `${ui.t(entry.from)} → ${ui.t(entry.to)}` : ui.t(entry.from);
    const publicText = dropped || mine ? `<p class="rule-text muted">${ui.t("pb.notIncluded")}</p>`
      : entry.public ? `<p class="rule-text">${ui.x(entry.public)}</p>` : `<p class="rule-text muted">${ui.t("pb.sameText")}</p>`;
    const action = dropped ? "" : `<button type="button" class="btn link flush" data-press="drop${index}">${ui.t(mine ? "pb.putBack" : "pb.drop")}</button>`;
    return `<article class="diff ${dropped || mine ? "dropped" : ""}">
      <p class="diff-head"><span class="row-title">${mine ? ui.t("pb.youDropped") : ui.t(`pb.${entry.kind}`)}</span> <span class="hint">· ${levels}</span></p>
      <div class="sides"><div class="side"><p class="side-label">${ui.t("pb.privateText")}</p><p class="rule-text">${ui.x(entry.private)}</p></div>
      <div class="side public"><p class="side-label">${ui.t("pb.publicText")}</p>${publicText}</div></div>
      <p class="hint"><b>${ui.t("pb.reason")}</b> ${ui.x(entry.reason)}</p>${action}</article>`;
  }

  const reasonRows = (ui, entries) => entries.map((entry) => row(`<p class="rule-text">${ui.x(entry.text)}</p><p class="rule-mark">${ui.x(entry.reason)}</p>`)).join("");
  const heldByChecks = (ui) => section(ui.t("pb.held", { n: D.heldByChecks.length }), reasonRows(ui, D.heldByChecks));

  /* One count per disposition, over the rows the screen shows. */
  function diffCounts(ui, shown, refused) {
    const mine = shown.filter(({ index }) => ui.checked(`drop${index}`));
    const of = (...kinds) => shown.filter(({ entry, index }) => kinds.includes(entry.kind) && !ui.checked(`drop${index}`)).length;
    return [["pb.keep", of("keep")], ["pb.rewrite", of("rewrite")], ["pb.move", of("move")], ["pb.countRemoved", of("dropProject", "dropDup")], ["pb.youDropped", mine.length], ["pb.countRefused", refused]]
      .filter(([, count]) => count).map(([key, count]) => `${ui.t(key)}\u00a0${count}`).join(" · ");
  }

  function diffView(ui, { refused = false } = {}) {
    const turnedDown = refused ? D.refused.map((entry) => entry.index) : [];
    const shown = D.diff.map((entry, index) => ({ entry, index })).filter(({ index }) => !turnedDown.includes(index));
    const count = shown.filter(({ entry, index }) => !entry.kind.startsWith("drop") && !ui.checked(`drop${index}`)).length;
    const counts = diffCounts(ui, shown, turnedDown.length);
    const head = refused
      ? banner({ tone: "warn", dot: "warn", title: ui.t("pb.refused"), hint: ui.t("pb.refusedHint") })
        + section("", D.refused.map((entry) => row(`<p class="hint">${ui.t(D.diff[entry.index].from)}</p><p class="rule-text">${ui.x(D.diff[entry.index].public)}</p><p class="rule-mark">${ui.x(entry.reason)}</p>`)).join(""))
        + `<p class="pane-counts">${counts}</p>`
      : `<p class="pane-counts" data-defining>${counts}</p>`;
    const body = cleanHead(ui, 3) + head + `<div class="diffs">${shown.map(({ entry, index }) => diffRow(ui, entry, index)).join("")}</div>` + heldByChecks(ui);
    return { row: DONE_ROW, back: "publish:setup", pane: body,
      foot: { note: publishNote(ui), actions: ui.button(publishLabel(ui, count), { kind: "primary", go: "publish:published", disabled: count < 1 }) } };
  }

  function updateView(ui) {
    const rows = D.update.map((entry) => {
      const before = entry.before ? `<div class="side"><p class="side-label">${ui.t("pb.publishedNow")}</p><p class="rule-text">${ui.x(entry.before)}</p></div>` : "";
      const after = entry.after ? `<div class="side public"><p class="side-label">${ui.t("pb.newText")}</p><p class="rule-text">${ui.x(entry.after)}</p></div>` : "";
      return `<article class="diff"><p class="diff-head"><span class="row-title">${ui.t(`pb.${entry.kind}`)}</span> <span class="hint">· ${ui.t(entry.to)}</span></p><div class="sides ${before && after ? "" : "one"}">${before}${after}</div></article>`;
    }).join("");
    const body = cleanHead(ui, 3) + `<header class="pane-sub"><p class="row-title" data-defining>${ui.t("pb.update")}</p><p class="hint">${ui.t("pb.updateCounts")}</p></header><div class="diffs">${rows}</div>`;
    return { row: DONE_ROW, back: "profile:published", pane: body,
      foot: { note: publishNote(ui), actions: ui.button(publishLabel(ui, 7), { kind: "primary", go: "publish:published" }) } };
  }

  function publishResult(ui, step, { tone = "plain", dot = "ok", title, hint = "", extra = "", body = "", actions }) {
    return { row: DONE_ROW, back: PUB_BACK, pane: cleanHead(ui, step) + banner({ tone, dot, title, hint, extra }) + body, foot: { note: "", actions } };
  }

  /* ── Every state ───────────────────────────────────────────────────── */

  const STATES = {
    profile: {
      entry: (ui) => landing(ui, DONE_ROW),
      "entry-conflicts": (ui) => landing(ui, { visibility: "private", dot: "warn", note: "pop.conflicts", count: 2 }),
      "entry-popover": (ui) => Object.assign(landing(ui, DONE_ROW), { popover: "profile-row", definingRow: false }),
      none: noProfile,
      "choose-storage": (ui) => chooseStorage(ui, "local"),
      "choose-storage-remote": (ui) => chooseStorage(ui, "remote"),
      checking: (ui) => ({ row: NO_PROFILE, back: "profile:choose-storage-remote", pane:
        heading(ui.t("checking.title"), { isDefining: true }) + `<div class="sec flat"><p class="mono">${url(D.otherHostUrl)}</p>${progress()}<ul class="steps">`
        + stepRow(ui, { id: "check-anonymous", dot: "ok", name: ui.t("checking.anonymous"), word: ui.t("checking.anonymousDone"), note: ui.t("checking.anonymousDone") })
        + stepRow(ui, { id: "check-server", dot: "run", name: ui.t("checking.server"), word: ui.t("checking.serverNow"), note: ui.t("checking.serverNow") })
        + "</ul></div>",
        foot: { note: "", actions: ui.button(ui.t("cancel"), { go: "profile:choose-storage-remote" }) } }),
      "other-host": (ui) => ({ row: NO_PROFILE, back: "profile:choose-storage-remote", pane:
        heading(ui.t("host.title"), { isDefining: true }) + `<div class="sec flat"><p class="mono">${url(D.otherHostUrl)}</p><p class="body-text">${ui.t("host.text")}</p></div>`,
        foot: { note: "", actions: ui.button(ui.t("cancel"), { go: "profile:choose-storage-remote" }) + ui.button(defining(ui.t("host.confirm")), { kind: "primary", go: "profile:syncing" }) } }),
      creating: (ui) => ({ row: { visibility: "creating", dot: "run", note: "pop.creating" }, back: "profile:none", foot: null, pane:
        heading(ui.t("creating.title"), { isDefining: true }) + `<div class="sec flat"><p class="body-text" data-defining>${ui.t("creating.count")}</p>${progress()}</div>` }),
      local: (ui) => panel(ui, "local"),
      synced: (ui) => panel(ui, "synced"),
      published: (ui) => panel(ui, "published"),
      syncing: (ui) => panel(ui, "syncing"),
      incoming: (ui) => panel(ui, "incoming"),
      conflicts: (ui) => panel(ui, "conflicts"),
      "public-stopped": (ui) => panel(ui, "public-stopped"),
      unreachable: (ui) => panel(ui, "unreachable"),
      "not-delivered": (ui) => panel(ui, "engines"),
      "not-delivered-switch": (ui) => panel(ui, "killed"),
      "not-owner": (ui) => panel(ui, "owner"),
      "restore-confirm": (ui) => Object.assign(panel(ui, "synced"), { dialog: { title: ui.t("restore.title"), text: ui.t("restore.text"), cancel: "profile:synced",
        actions: ui.button(ui.t("cancel"), { go: "profile:synced" }) + ui.button(ui.t("restore.go"), { kind: "primary", go: "merge:review" }) } }),
      "only-here-confirm": (ui) => ({ row: DONE_ROW, level: "machine", foot: null, back: "profile:entry", pane: levelRules(ui, D.levels[4]),
        dialog: { title: ui.t("only.title"), text: ui.t("only.text"), cancel: "profile:entry",
          body: `<label class="check"><input type="checkbox" data-check="also" ${ui.checked("also", true) ? "checked" : ""}><span><span class="row-title" data-defining>${ui.t("only.also")}</span><span class="hint block">${ui.t("only.alsoHint")}</span></span></label>`,
          actions: ui.button(ui.t("cancel"), { go: "profile:entry" }) + ui.button(ui.t("only.go"), { kind: "primary", go: "profile:synced" }) } }),
      "stop-confirm": (ui) => Object.assign(panel(ui, "published"), { dialog: { title: ui.t("stop.title"), text: ui.t("stop.text"), cancel: "profile:published",
        actions: ui.button(ui.t("cancel"), { go: "profile:published" }) + ui.button(ui.t("stop.go"), { kind: "caution", go: "profile:synced" }) } }),
    },

    transfer: {
      source: (ui) => transferSource(ui, "file"),
      "source-url": (ui) => transferSource(ui, "url"),
      reading: (ui) => transferResult(ui, { pane: heading(ui.t("tr.title")) + banner({ dot: "run", title: ui.t("tr.reading"), hint: ui.t("tr.chosen"), extra: progress() }),
        foot: { note: "", actions: ui.button(ui.t("cancel"), { go: "transfer:source" }) } }),
      invalid: (ui) => transferResult(ui, { pane: heading(ui.t("tr.title")) + banner({ tone: "danger", dot: "danger", title: ui.t("tr.invalid"), hint: ui.t("tr.invalidHint") }),
        foot: { note: "", actions: ui.button(ui.t("tr.other"), { kind: "primary", go: "transfer:source" }) } }),
      "invalid-file": (ui) => transferResult(ui, { pane: heading(ui.t("tr.title")) + banner({ tone: "danger", dot: "danger", title: ui.t("tr.invalidFile"), extra: `<p class="mono" data-defining>${url(D.brokenFile)}</p><p class="banner-hint">${ui.t("tr.invalidFileHint")}</p>` }),
        foot: { note: "", actions: ui.button(ui.t("tr.other"), { kind: "primary", go: "transfer:source" }) } }),
      "newer-format": (ui) => transferResult(ui, { pane: heading(ui.t("tr.title")) + banner({ tone: "warn", dot: "warn", title: ui.t("tr.newer"), hint: ui.t("tr.newerHint") }),
        foot: { note: "", actions: ui.button(ui.t("tr.other"), { go: "transfer:source" }) + ui.button(ui.t("tr.updates"), { kind: "primary", noop: true }) } }),
      "dry-run": (ui) => transferResult(ui, { pane: heading(ui.t("dry.title"), { sub: ui.t("tr.chosen"), isDefining: true }) + `<div class="sec flat">${countsTable(ui)}</div>`,
        foot: { note: "", actions: ui.button(ui.t("dry.next"), { kind: "primary", go: "transfer:folder-mapping" }) } }),
      "folder-mapping": (ui) => transferResult(ui, { back: "transfer:dry-run", pane: heading(ui.t("folder.title"), { sub: ui.t("folder.hint"), isDefining: true }) + `<div class="sec flat">${folderRows(ui)}</div>`,
        foot: { note: "", actions: ui.button(ui.t("dry.next"), { kind: "primary", go: "merge:computing" }) } }),
      exported: (ui) => transferResult(ui, { pane: heading(ui.t("tr.title")) + banner({ dot: "ok", title: ui.t("tr.saved"), extra: `<p class="mono" data-defining>${ui.t("tr.savedMeta")}</p><p class="banner-hint">${ui.t("tr.saveNote")}</p>` }),
        foot: doneFoot(ui) }),
    },

    merge: {
      computing: (ui) => outcome(ui, { dot: "run", title: ui.t("mg.computing"), extra: progress(), back: "transfer:folder-mapping", row: MERGE_ROW, foot: { note: "", actions: ui.button(ui.t("cancel"), { go: "profile:synced" }) } }),
      identical: (ui) => outcome(ui, { title: ui.t("mg.identical"), hint: ui.t("mg.identicalHint"), foot: doneFoot(ui) }),
      review: (ui) => review(ui, false),
      "review-ready": (ui) => review(ui, true),
      replace: replaceReview,
      applying: (ui) => outcome(ui, { dot: "run", title: ui.t("mg.applying"), hint: ui.t("mg.applyingHint"), extra: progress(), row: MERGE_ROW, foot: null }),
      "applied-join": (ui) => appliedView(ui, "join"),
      applied: (ui) => appliedView(ui, "later"),
      "applying-replace": (ui) => outcome(ui, { headline: ui.t("rp.title"), dot: "run", title: ui.t("mg.applying"), hint: ui.t("mg.applyingHint"), extra: progress(), row: MERGE_ROW, foot: null }),
      "applied-replace": (ui) => appliedView(ui, "replace"),
      "unjoin-confirm": (ui) => Object.assign(appliedView(ui, "join"), { dialog: { title: ui.t("unjoin.title"), text: ui.t("unjoin.text"), cancel: "merge:applied-join",
        actions: ui.button(ui.t("unjoin.no"), { go: "merge:applied-join" }) + ui.button(defining(ui.t("mg.unjoin")), { kind: "primary", go: "merge:join-undone" }) } }),
      "undo-confirm": (ui) => Object.assign(syncRecord(ui), { dialog: { title: ui.t("undo.title"), text: ui.t("undo.text"), cancel: "merge:sync-record",
        actions: ui.button(ui.t("undo.no"), { go: "merge:sync-record" }) + ui.button(defining(ui.t("mg.undo")), { kind: "primary", go: "merge:undone" }) } }),
      undone: (ui) => outcome(ui, { title: ui.t("undone.title"), hint: ui.t("undone.hint"), foot: doneFoot(ui) }),
      "join-undone": (ui) => outcome(ui, { title: ui.t("unjoined.title"), hint: ui.t("unjoined.hint"), row: NO_PROFILE, back: "profile:none",
        foot: { note: "", actions: ui.button(ui.t("done"), { kind: "primary", go: "profile:none" }) } }),
      incoming: (ui) => incoming(ui, false),
      "incoming-ready": (ui) => incoming(ui, true),
      "applying-incoming": (ui) => outcome(ui, { headline: ui.t("inc.title", { machine: D.otherMachine }), dot: "run", title: ui.t("mg.applying"), hint: ui.t("mg.applyingHint"), extra: progress(), row: MERGE_ROW, foot: null }),
      "undo-partial": (ui) => outcome(ui, { tone: "warn", dot: "warn", title: ui.t("partial.title"), hint: ui.t("partial.hint"),
        body: section("", D.partial.map((entry) => row(`<p class="rule-text">${ui.x(entry.text)}</p><p class="rule-mark">${ui.t(entry.by)}</p>`)).join("")), foot: doneFoot(ui) }),
      stale: (ui) => outcome(ui, { tone: "warn", dot: "warn", title: ui.t("stale.title"), hint: ui.t("stale.hint"), row: MERGE_ROW, back: "profile:conflicts",
        foot: { note: "", actions: ui.button(ui.t("stale.again"), { kind: "primary", go: "merge:computing" }) } }),
      "sync-record": syncRecord,
    },

    publish: {
      setup: (ui) => ({ row: DONE_ROW, back: PUB_BACK, pane: cleanHead(ui, 1) + setup(ui),
        foot: { note: "", actions: ui.button(ui.t("pb.start"), { kind: "primary", go: "publish:cleaning" }) } }),
      cleaning: (ui) => ({ row: DONE_ROW, back: "publish:setup", pane: cleanHead(ui, 2)
        + `<div class="sec flat"><p class="row-title" data-defining>${ui.t("pb.cleaning")}</p>${progress()}<ul class="steps">`
        + stepRow(ui, { id: "clean-checks", dot: "ok", name: ui.t("pb.checks"), word: ui.t("pb.checksDone"), note: ui.t("pb.checksNote") })
        + stepRow(ui, { id: "clean-agent", dot: "run", name: ui.t("pb.agent"), word: ui.t("pb.agentNow"), note: ui.t("pb.agentNote") })
        + stepRow(ui, { id: "clean-gate", dot: "off", name: ui.t("pb.gate"), word: ui.t("pb.gateWait"), note: ui.t("pb.gateNote") })
        + "</ul></div>",
        foot: { note: "", actions: ui.button(ui.t("cancel"), { go: "publish:setup" }) } }),
      diff: (ui) => diffView(ui),
      nothing: (ui) => publishResult(ui, 3, { tone: "warn", dot: "warn", title: ui.t("pb.nothing"), hint: ui.t("pb.nothingHint"), body: heldByChecks(ui),
        actions: ui.button(ui.t("pb.change"), { kind: "primary", go: "publish:setup" }) }),
      "gate-refused": (ui) => diffView(ui, { refused: true }),
      "target-private": (ui) => ({ row: DONE_ROW, back: PUB_BACK,
        pane: cleanHead(ui, 1) + setup(ui, { addressValue: D.privateUrl, error: `${ui.t("pb.privateTarget")}. ${ui.t("pb.privateTargetHint")}` }),
        foot: { note: "", actions: ui.button(ui.t("pb.changeAddress"), { kind: "primary", go: "publish:setup" }) } }),
      "target-not-public": (ui) => publishResult(ui, 1, { tone: "danger", dot: "danger", title: ui.t("pb.notPublic"), hint: ui.t("pb.notPublicHint"), extra: `<p class="mono">${url(D.publicUrl)}</p>`,
        actions: ui.button(ui.t("pb.changeAddress"), { go: "publish:setup" }) + ui.button(ui.t("state.recheck"), { kind: "primary", go: "publish:setup" }) }),
      stale: (ui) => publishResult(ui, 3, { tone: "warn", dot: "warn", title: ui.t("pb.stale"), hint: ui.t("pb.staleHint"),
        actions: ui.button(ui.t("pb.again"), { kind: "primary", go: "publish:cleaning" }) }),
      published: (ui) => publishResult(ui, 4, toFile(ui)
        ? { title: ui.t("pb.fileSaved"), extra: `<p class="mono" data-defining>${ui.t("pb.fileMeta")}</p>`, actions: ui.button(ui.t("done"), { kind: "primary", go: "profile:synced" }) }
        : { title: ui.t("pb.published"), extra: `<a class="mono link" href="#" data-noop data-defining>${url(D.publicTarget)}</a><p class="banner-hint">${ui.t("pb.publishedMeta")}</p><p class="banner-hint">${ui.t("pb.publishedHint")}</p>`,
          actions: ui.button(ui.t("done"), { kind: "primary", go: "profile:published" }) }),
      "push-failed": (ui) => publishResult(ui, 4, { tone: "danger", dot: "danger", title: ui.t("pb.failed"), hint: ui.t("pb.failedHint"), extra: `<p class="mono" data-defining>${ui.t("pb.failedError")}</p>`,
        actions: ui.button(ui.t("state.retry"), { kind: "primary", go: "publish:published" }) }),
      update: updateView,
    },
  };

  /* A state in progress moves on by itself in the clickable prototype; a frame
     (`?frame=1`) stays still. */
  const AUTO_ADVANCE = {
    "profile:checking": "profile:other-host",
    "profile:creating": "profile:local",
    "profile:syncing": "profile:synced",
    "transfer:reading": "transfer:dry-run",
    "merge:computing": "merge:review",
    "merge:applying": "merge:applied-join",
    "merge:applying-incoming": "profile:synced",
    "merge:applying-replace": "merge:applied-replace",
    "publish:cleaning": "publish:diff",
  };

  window.SCREENS = { titles: SCREEN_TITLES, states: STATES, autoAdvance: AUTO_ADVANCE };
})();
