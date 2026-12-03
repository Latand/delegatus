/* One renderer per screen and state of docs/design/memory-profiles.md §10, drawn
   as VISUAL.md describes: every profile screen is one page over the memory
   window's body, with one title, one explanation, rows, and one primary action
   pinned at the foot. A state returns either

     rules   the window's rules view: { level, list, row, definingRow, openRule }
     page    a profile page: { back, step, title, menu, explain, body, foot, wide }

   plus, optionally, `dialog` (a confirmation), `popover` (the id of a status
   dot whose popover is open), `menu` (the page's ⋯ menu, open) and `reveal`
   (the id of a group to bring into view).

   `data-defining` marks the words that tell a state apart; the capture checks
   they are whole on the first screen. */
(function () {
  const D = window.DATA;

  const SCREEN_TITLES = {
    profile: ["Profile panel", "Панель профілю"],
    transfer: ["Export and import", "Експорт та імпорт"],
    merge: ["Merge review and rollback", "Злиття та відкат"],
    publish: ["Cleaner and publication", "Очищення та публікація"],
  };

  const esc = (value) => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const def = (on) => on ? " data-defining" : "";

  /* ── Parts ─────────────────────────────────────────────────────────── */

  /* An address or a path wraps only after a "/". */
  const url = (value) => `<span class="url">${value.match(/[^/]*\/+|[^/]+$/g).map((part) => `<span>${esc(part)}</span>`).join("<wbr>")}</span>`;

  /* Prose with `literal` parts in the mono face. */
  const prose = (text) => esc(text).replace(/`([^`]+)`/g, '<code class="mono">$1</code>');

  function dotButton(ui, { id, tone, note, label }) {
    return `<button type="button" class="dot-hit" data-pop="${id}" data-note="${esc(note)}" aria-label="${esc(label)}: ${esc(note)}"><span class="dot ${tone}" aria-hidden="true"></span></button>`;
  }

  /* A row: a label, a short muted value and a chevron when it opens a page. */
  function row(ui, { label, value, hint, go, dot, defining = false, valueDefining = false, attrs = "" }) {
    const tag = go ? "button" : "div";
    const open = go ? ` type="button" data-go="${go}"` : "";
    const hasValue = value !== undefined && value !== null;
    const line = `<span class="row-line">${dot ? '<span class="dot-slot" aria-hidden="true"></span>' : ""}<span class="row-label"${def(defining)}>${label}</span>`
      + `${hasValue ? `<span class="row-value"${def(valueDefining)}>${value}</span>` : ""}${go ? ui.icon.chevron : hasValue ? '<span class="chevron-slot" aria-hidden="true"></span>' : ""}</span>`;
    return `<div class="unit"${dot ? ` data-pop-row="${dot.id}"` : ""}><${tag} class="row${go ? " link" : ""}"${open} ${attrs}>${line}${hint ? `<span class="row-hint">${hint}</span>` : ""}</${tag}>${dot ? dotButton(ui, { ...dot, label: typeof label === "string" ? label.replace(/<[^>]+>/g, "") : "" }) : ""}</div>`;
  }

  /* A value that takes its own line under its label: an address, a path. */
  const valueRow = (label, value, { defining = false } = {}) => `<div class="unit"><div class="row value-row"><span class="row-line"><span class="row-label">${label}</span></span><span class="row-literal"${def(defining)}>${value}</span></div></div>`;

  const sectionHead = (title, count) => `<h4 class="sec-head pad">${title}${count !== undefined ? ` <span class="count">${count}</span>` : ""}</h4>`;
  const section = (head, body, attrs = "") => `<section class="sec" ${attrs}>${head}${body}</section>`;

  /* The explanation of a status page: the dot and the state words, then at most one short sentence. */
  function status(ui, { tone, words, more = "", note, id = "status", defining = true }) {
    return `<div class="status" data-pop-row="${id}"><p class="explain"><span class="dot-slot" aria-hidden="true"></span><span${def(defining)}>${words}</span>${more}</p>${dotButton(ui, { id, tone, note: note || words.replace(/<[^>]+>/g, ""), label: ui.t("row.dot") })}</div>`;
  }

  const explain = (html, defining = false) => `<p class="explain"${def(defining)}>${html}</p>`;

  function choice(ui, group, value, { label, text = "", selected, defining = false }) {
    return `<button type="button" class="choice" role="radio" aria-checked="${selected === value}" data-choice="${group}" data-value="${value}">`
      + `<span class="mark" aria-hidden="true"></span><span class="choice-body"><span class="choice-label"${def(defining)}>${label}</span>${text ? `<span class="choice-text">${text}</span>` : ""}</span></button>`;
  }
  const radios = (label, body, cls = "") => `<div class="choices ${cls}" role="radiogroup" aria-label="${esc(label)}">${body}</div>`;

  function check(ui, id, { label, hint = "", value = "", checked, defining = false, muted = false }) {
    return `<label class="check${muted ? " off" : ""}"><input type="checkbox" data-check="${id}" ${checked ? "checked" : ""}><span class="check-body"><span class="check-label"${def(defining)}>${label}</span>${hint ? `<span class="check-hint">${hint}</span>` : ""}</span>${value !== "" ? `<span class="row-value">${value}</span>` : ""}</label>`;
  }

  function switchRow(ui, id, { label, hint, on, disabled = false }) {
    return `<div class="unit"><div class="row switch-row"><span class="row-body"><span class="row-label">${label}</span><span class="row-hint">${hint}</span></span>`
      + `<button type="button" class="switch" role="switch" aria-checked="${on}" aria-label="${esc(label)}" data-switch="${id}" ${disabled ? "disabled" : ""}><span class="track"><span class="knob"></span></span></button></div></div>`;
  }

  /* A collapsed group: its label, its count, a value and ⌄; it opens in place and keeps its count. */
  function group(ui, id, { label, count, value = "", open, body, defining = false, valueDefining = false }) {
    return `<section class="group${open ? " open" : ""}" data-group="${id}"><button type="button" class="row link group-row" aria-expanded="${open}" data-toggle="${id}">`
      + `<span class="row-line"><span class="row-label"${def(defining)}>${label}${count !== undefined ? ` <span class="count">${count}</span>` : ""}</span>${value ? `<span class="row-value"${def(valueDefining)}>${value}</span>` : ""}${open ? ui.icon.up : ui.icon.down}</span></button>`
      + `${open ? `<div class="group-body">${body}</div>` : ""}</section>`;
  }

  function details(ui, lines, id = "details") {
    const open = ui.open(id);
    return `<div class="details"><button type="button" class="row link" aria-expanded="${open}" data-toggle="${id}"><span class="row-line"><span class="row-label">${ui.t("details")}</span>${open ? ui.icon.up : ui.icon.down}</span></button>`
      + `${open ? `<dl class="details-list pad">${lines.map(([label, value]) => `<div><dt>${label}</dt><dd>${value}</dd></div>`).join("")}</dl>` : ""}</div>`;
  }

  const textAction = (label, attrs, defining = false) => `<button type="button" class="text-action" ${attrs}><span${def(defining)}>${label}</span></button>`;
  const actionLine = (html) => `<div class="action-line pad">${html}</div>`;
  const ruleText = (text, cls = "") => `<p class="rule pad ${cls}">${prose(text)}</p>`;
  const meta = (html, cls = "") => `<p class="meta pad ${cls}">${html}</p>`;
  const item = (body, attrs = "") => `<article class="item" ${attrs}>${body}</article>`;

  const btn = (label, { go, disabled = false, noop = false, defining = false } = {}) => ({ label, go, disabled, noop, defining });

  function levelName(ui, key, project) { return ui.t(key, { project }); }

  /* ── The memory window's rules view (the way in) ───────────────────── */

  const ROW_OK = { state: "row.private", dot: "ok", note: "pop.synced" };
  const ROW_CONFLICTS = { state: "state.conflicts", dot: "warn", note: "pop.conflicts" };
  const ROW_NONE = { none: true, dot: "off", note: "pop.none" };

  function rulesView(ui, { row = ROW_OK, levelId, phonePane = false, definingRow = true, openRule = 0, popover = null, definingRule = false }) {
    const level = levelId || ui.levelId() || "machine";
    return { rules: { level, list: !phonePane && !ui.levelId(), row, definingRow, openRule, definingRule }, popover };
  }

  /* ── 10.1 Profile panel ────────────────────────────────────────────── */

  const PANEL = {
    synced: { tone: "ok", words: "state.synced", note: "pop.synced" },
    published: { tone: "ok", words: "state.synced", note: "pop.synced", defining: false },
    local: { tone: "off", words: "state.local" },
    syncing: { tone: "off", words: "state.syncing" },
    incoming: { tone: "warn", words: "state.incoming" },
    conflicts: { tone: "warn", words: "state.conflicts", more: "state.conflictsMore", sep: ". " },
    "public-stopped": { tone: "warn", words: "state.public" },
    unreachable: { tone: "warn", words: "state.unreachable", more: "state.unreachableError", moreDefining: true, sep: " — " },
    "not-delivered": { tone: "warn", words: "state.engines" },
    "not-delivered-switch": { tone: "warn", words: "state.killed" },
    "not-owner": { tone: "off", words: "state.owner" },
  };

  function panel(ui, state) {
    const spec = PANEL[state];
    const local = state === "local", owner = state === "not-owner", incoming = state === "incoming", published = state === "published";
    const more = spec.more ? `${spec.sep}<span${def(spec.moreDefining)}>${ui.t(spec.more)}</span>` : "";
    const head = status(ui, { tone: spec.tone, words: ui.t(spec.words), more, note: spec.note ? ui.t(spec.note) : undefined, defining: spec.defining !== false });
    const history = local ? D.localHistory : D.history;
    const publicRepo = state === "public-stopped";
    /* A local profile's status line already says where it is kept. */
    let rows = row(ui, { label: ui.t("p.storage"), value: local ? null : ui.t(publicRepo ? "p.storagePublic" : "p.storageRemote"), go: local ? "profile:storage-local" : "profile:storage" });
    if (!local) rows += row(ui, { label: ui.t("p.machines"), value: "2", go: "profile:machines" });
    rows += row(ui, { label: ui.t("p.history"), value: String(history.length), go: "profile:history" });
    if (!local && !owner) rows += row(ui, { label: ui.t("p.notSynced"), value: String(D.notSynced.length), go: "profile:not-synced" });
    if (!owner) rows += row(ui, { label: ui.t("p.held"), value: String(D.held.length), go: "profile:held", dot: { id: "held-dot", tone: "warn", note: ui.t("p.heldDot") } });
    rows += row(ui, { label: ui.t("p.public"), value: ui.t(published ? "p.published" : "p.notPublished"), go: owner ? null : published ? "profile:public-copy-published" : "profile:public-copy", valueDefining: published });
    if (!owner) rows += row(ui, { label: ui.t("p.transfer"), go: "transfer:chooser" });
    let body = `<div class="rows">${rows}</div>`;
    /* With sync stopped there is nothing to apply, so the switch is not offered. */
    if (!local && !owner && !publicRepo) body += `<div class="rows gap">${switchRow(ui, "auto", { label: ui.t("p.auto"), hint: ui.t(incoming ? "p.autoLocked" : "p.autoHint"), on: !incoming && ui.checked("auto", true), disabled: incoming })}</div>`;
    const lines = [[ui.t("d.format"), ui.t("d.formatValue")], [ui.t("d.machine"), `<code class="mono">${D.thisMachine}</code>`], [ui.t("d.base"), `<code class="mono">${history[0].id}</code>`]];
    if (state === "unreachable") lines.push([ui.t("d.exit"), "128"]);
    if (state === "public-stopped") lines.push([ui.t("d.answer"), ui.t("d.answerPublic")]);
    if (state === "not-delivered") lines.push([ui.t("d.engines"), ui.t("d.enginesValue")]);
    if (state === "not-delivered-switch") lines.push([ui.t("d.setting"), '<code class="mono">LLV_ROLE_MEMORY=off</code>']);
    body += details(ui, lines);

    const FOOT = {
      local: { note: "sync.localNote", primary: btn(ui.t("sync.local"), { go: "profile:local" }) },
      synced: { note: "sync.note", primary: btn(ui.t("sync"), { go: "profile:syncing" }) },
      published: { note: "sync.note", primary: btn(ui.t("sync"), { go: "profile:syncing" }) },
      syncing: { note: "sync.note", primary: btn(ui.t("sync"), { disabled: true }) },
      incoming: { note: "review.note", primary: btn(ui.t("review"), { go: "merge:review" }) },
      conflicts: { note: "resolve.note", primary: btn(ui.t("resolve"), { go: "merge:review" }) },
      "public-stopped": { note: "recheck.note", primary: btn(ui.t("recheck"), { go: "profile:synced" }) },
      unreachable: { note: "retry.note", primary: btn(ui.t("retry"), { go: "profile:syncing" }) },
      "not-delivered": { note: "settings.enginesNote", primary: btn(ui.t("settings"), { noop: true }) },
      "not-delivered-switch": { note: "settings.killedNote", primary: btn(ui.t("settings"), { noop: true }) },
    };
    const foot = FOOT[state] ? { note: ui.t(FOOT[state].note), primary: FOOT[state].primary } : null;
    return { page: { back: { label: ui.t("back.rules"), go: "profile:entry" }, title: ui.t("profile.name"), defTitle: false, explain: head, body, foot } };
  }

  /* Pages that a panel row opens. Each has one task. */
  const toPanel = (ui, go = "profile:synced") => ({ label: ui.t("profile.name"), go });

  function storagePage(ui, local) {
    if (local) {
      const body = `<div class="rows">${row(ui, { label: ui.t("storage.where"), value: ui.t("p.storageLocal"), valueDefining: true })}</div>`
        + `<div class="block pad">${'<button type="button" class="btn secondary" data-go="profile:choose-storage-remote">' + ui.t("storage.add") + "</button>"}</div>`;
      return { page: { back: toPanel(ui, "profile:local"), title: ui.t("storage.title"), explain: explain(`${ui.t("storage.localText")} ${ui.t("storage.history")}`), body, foot: null } };
    }
    const body = `<div class="rows">${row(ui, { label: ui.t("storage.where"), value: ui.t("storage.repo") })}`
      + `${valueRow(ui.t("storage.address"), url(D.privateUrl), { defining: true })}`
      + `${row(ui, { label: ui.t("storage.visibility"), value: ui.t("storage.private"), hint: ui.t("storage.confirmed"), dot: { id: "visibility-dot", tone: "ok", note: ui.t("storage.confirmed") } })}</div>`;
    return { page: { back: toPanel(ui), title: ui.t("storage.title"), explain: explain(ui.t("storage.text")), body, foot: null } };
  }

  function machinesPage(ui) {
    const body = `<div class="rows">${row(ui, { label: ui.t("machine.this", { machine: D.thisMachine }), hint: ui.t("machine.synced", { time: ui.t("time.t1420") }), defining: true })}`
      + `${row(ui, { label: D.otherMachine, hint: ui.t("machine.synced", { time: ui.t("time.t0905") }) })}</div>`;
    return { page: { back: toPanel(ui), title: ui.t("machines.title"), explain: explain(ui.t("machines.text")), body, foot: null } };
  }

  const countsLine = (ui, [a, c, r]) => [a && ui.t("history.added", { n: a }), c && ui.t("history.changed", { n: c }), r && ui.t("history.removed", { n: r })].filter(Boolean).join(" · ");

  function historyPage(ui, { local = false, readonly = false } = {}) {
    const entries = local ? D.localHistory : D.history;
    const rows = entries.map((entry, index) => row(ui, { label: `${ui.t(entry.time)} · ${entry.machine}`, hint: `${ui.t(entry.about)} · ${countsLine(ui, entry.counts)}`,
      go: readonly ? null : `profile:commit`, attrs: `data-value-set="commit=${index}"`, defining: index === 0 })).join("");
    return { page: { back: toPanel(ui, local ? "profile:local" : "profile:synced"), title: ui.t("history.title"), explain: explain(ui.t(local ? "history.localText" : "history.text")), body: `<div class="rows">${rows}</div>`, foot: null } };
  }

  const COMMIT_TEXT = { "commit.sync": "commit.textSync", "commit.syncFrom": "commit.textSync", "commit.record": "commit.textRecord", "commit.undo": "commit.textUndo", "commit.join": "commit.textJoin", "commit.created": "commit.textCreated" };

  function commitPage(ui, preset) {
    const index = Number(ui.value("commit", preset));
    const entry = D.history[index] || D.history[3];
    const [a, c, r] = entry.counts;
    let rows = "";
    if (a) rows += row(ui, { label: ui.t("commit.added"), value: String(a) });
    if (c) rows += row(ui, { label: ui.t("commit.changed"), value: String(c) });
    if (r) rows += row(ui, { label: ui.t("commit.removed"), value: String(r) });
    if (entry.auto) rows += row(ui, { label: ui.t("commit.auto"), value: String(entry.auto), go: "merge:sync-record", defining: true });
    const latest = index === 0;
    const undo = entry.about === "commit.join" ? { label: ui.t("mg.unjoin"), go: "merge:unjoin-confirm" }
      : entry.about === "commit.sync" || entry.about === "commit.syncFrom" ? { label: ui.t("mg.undo"), go: "merge:undo-confirm" } : null;
    const body = `<div class="rows">${rows}</div>` + details(ui, [[ui.t("d.commit"), `<code class="mono">${entry.id}</code>`]]);
    return { page: { back: { label: ui.t("back.history"), go: "profile:history" }, title: `${ui.t(entry.time)} · ${entry.machine}`,
      explain: explain(ui.t(COMMIT_TEXT[entry.about], { machine: entry.machine })), body,
      foot: latest && !undo ? null : { note: undo && !latest ? ui.t(entry.about === "commit.join" ? "commit.unjoinNote" : "commit.undoNote", { machine: entry.machine }) : "",
        primary: latest ? null : btn(ui.t("commit.restore"), { go: "profile:restore-confirm", defining: true }), secondary: undo } } };
  }

  function notSyncedPage(ui) {
    const rows = D.notSynced.map((text, index) => {
      const back = ui.checked(`again${index}`);
      return item(ruleText(ui.x(text), back ? "" : "") + (back ? meta(ui.t("notSynced.back")) : actionLine(textAction(ui.t("notSynced.again"), `data-press="again${index}"`, index === 0))));
    }).join("");
    return { page: { back: toPanel(ui), title: ui.t("notSynced.title"), explain: explain(ui.t("notSynced.text")), body: `<div class="items plain">${rows}</div>`, foot: null } };
  }

  function heldPage(ui) {
    const entry = D.held[0];
    const body = `<div class="items">${item(meta(ui.t(entry.level)) + ruleText(ui.x(entry.text)) + meta(`<span data-defining>${ui.x(entry.mark)}</span>`))}</div>`;
    return { page: { back: toPanel(ui), title: ui.t("held.title"), explain: explain(ui.t("held.text")), body, foot: { primary: btn(ui.t("held.add"), { go: "profile:synced" }) } } };
  }

  function publicPage(ui, published) {
    if (!published) {
      return { page: { back: toPanel(ui), title: ui.t("public.title"), explain: explain(ui.t("public.none")), body: "",
        foot: { primary: btn(ui.t("public.clean"), { go: "publish:setup", defining: true }) } } };
    }
    const body = `<div class="rows">${valueRow(ui.t("public.link"), url(D.publicTarget), { defining: true })}</div>`
      + `<div class="block pad">${textAction(ui.t("public.stop"), 'data-go="profile:stop-confirm"', true)}</div>`;
    return { page: { back: toPanel(ui, "profile:published"), title: ui.t("public.title"), explain: explain(ui.t("public.updated"), true), body,
      foot: { primary: btn(ui.t("public.update"), { go: "publish:update" }) } } };
  }

  function noProfile(ui) {
    const body = `<div class="rows">${row(ui, { label: ui.t("none.join"), hint: ui.t("none.joinHint"), go: "transfer:source-url", defining: true })}`
      + `${row(ui, { label: ui.t("none.import"), hint: ui.t("none.importHint"), go: "transfer:source", defining: true })}</div>`;
    return { page: { back: { label: ui.t("back.rules"), go: "profile:entry-none" }, title: ui.t("none.title"), explain: explain(ui.t("none.text")), body,
      foot: { primary: btn(ui.t("none.create"), { go: "profile:choose-storage", defining: true }) } } };
  }

  function address(ui, id, label, value, { placeholder = "", invalid = "" } = {}) {
    return `<div class="field-block pad"><label class="field-label" for="${id}">${label}</label><div id="${id}" class="field mono address" role="textbox" aria-label="${esc(label)}" contenteditable="plaintext-only" spellcheck="false" data-placeholder="${esc(placeholder)}" ${invalid ? 'aria-invalid="true" aria-describedby="' + id + '-error"' : ""}>${value ? url(value) : ""}</div>`
      + `${invalid ? `<p class="refusal" id="${id}-error" role="alert" data-defining>${invalid}</p>` : ""}</div>`;
  }

  function chooseStorage(ui, preset) {
    const storage = ui.choice("storage", preset);
    const remote = storage === "remote";
    const body = `<div class="field-block pad"><label class="field-label" for="profile-name">${ui.t("choose.name")}</label><input id="profile-name" class="field" value="${esc(ui.t("profile.name"))}"></div>`
      + radios(ui.t("choose.title"), choice(ui, "storage", "local", { label: ui.t("choose.local"), text: ui.t("choose.localHint"), selected: storage, defining: true })
        + choice(ui, "storage", "remote", { label: ui.t("choose.remote"), text: ui.t("choose.remoteHint"), selected: storage, defining: true })
        + (remote ? `<div class="indent">${address(ui, "profile-url", ui.t("choose.address"), D.otherHostUrl, { placeholder: ui.t("choose.placeholder") })}</div>` : ""), "gap");
    return { page: { back: { label: ui.t("back.newProfile"), go: "profile:none" }, title: ui.t("choose.title"), explain: explain(ui.t("choose.text")), body,
      foot: { note: remote ? ui.t("choose.note") : "", primary: btn(ui.t(remote ? "choose.check" : "choose.create"), { go: remote ? "profile:checking" : "profile:creating" }) } } };
  }

  function stepRow(ui, { id, tone, name, word, note }) {
    return row(ui, { label: name, value: word, dot: { id, tone, note } });
  }

  /* ── 10.2 Export and import ────────────────────────────────────────── */

  const toTransfer = (ui) => ({ label: ui.t("back.transfer"), go: "transfer:chooser" });

  function chooser(ui) {
    const body = `<div class="rows">${row(ui, { label: ui.t("tr.save"), hint: ui.t("tr.saveHint"), go: "transfer:save", defining: true })}`
      + `${row(ui, { label: ui.t("tr.importRow"), hint: ui.t("tr.importHint"), go: "transfer:source", defining: true })}</div>`
      + `<div class="block pad">${textAction(ui.t("tr.forOthers"), 'data-go="publish:setup"')}</div>`;
    return { page: { back: toPanel(ui), title: ui.t("tr.title"), explain: explain(ui.t("tr.text")), body, foot: null } };
  }

  function savePage(ui) {
    const body = `<div class="rows">${row(ui, { label: ui.t("tr.fileRow"), value: `<code class="mono">${D.exportFile}</code>` })}</div>`
      + `<div class="block pad">${textAction(ui.t("tr.forOthers"), 'data-go="publish:setup"', true)}</div>`;
    return { page: { back: toTransfer(ui), title: ui.t("tr.save"), explain: explain(ui.t("tr.saveNote")), body,
      foot: { primary: btn(ui.t("tr.saveFile"), { go: "transfer:exported" }) } } };
  }

  function source(ui, preset) {
    const chosen = ui.choice("source", preset);
    const fileBody = chosen === "file" ? `<div class="indent"><div class="file-line pad"><button type="button" class="btn secondary" data-noop>${ui.t("tr.choose")}</button><span class="file-name"><code class="mono">${D.importFile}</code> · ${ui.t("tr.size")}</span></div></div>` : "";
    const urlBody = chosen === "url" ? `<div class="indent">${address(ui, "source-url", ui.t("tr.url"), D.privateUrl)}</div>` : "";
    const body = radios(ui.t("tr.import"), choice(ui, "source", "file", { label: ui.t("tr.file"), selected: chosen, defining: true }) + fileBody
      + choice(ui, "source", "url", { label: ui.t("tr.repo"), selected: chosen, defining: true }) + urlBody, "gap");
    return { page: { back: toTransfer(ui), title: ui.t("tr.import"), explain: explain(ui.t("tr.importText")), body,
      foot: { primary: btn(ui.t("tr.read"), { go: "transfer:reading" }) } } };
  }

  const toImport = (ui) => ({ label: ui.t("back.import"), go: "transfer:source" });
  const result = (ui, title, text, { back, body = "", foot = null, tone, defText = false } = {}) => ({ page: { back: back || toImport(ui), title, explain: tone ? status(ui, { tone, words: text }) : explain(text, defText), body, foot } });

  const DRY = ["dry.new", "dry.same", "dry.dup", "dry.conflicts", "dry.folder", "dry.held"];

  function dryRun(ui) {
    const totals = DRY.map((_, index) => D.dryRun.reduce((sum, level) => sum + level.counts[index], 0));
    const rows = DRY.map((key, index) => totals[index] ? row(ui, { label: ui.t(key), value: String(totals[index]), defining: index === 0 }) : "").join("");
    const body = `<div class="rows">${rows}</div><div class="rows gap">${row(ui, { label: ui.t("dry.byLevel"), go: "transfer:dry-run-levels" })}</div>`;
    return { page: { back: toImport(ui), title: ui.t("dry.title"), explain: explain(`<code class="mono">${D.importFile}</code> · ${ui.t("tr.size")}`), body,
      foot: { primary: btn(ui.t("dry.next"), { go: "transfer:folder-mapping" }) } } };
  }

  /* One row per level: its name, then its counts other than 0 as one muted line. */
  function dryRunLevels(ui) {
    const rows = D.dryRun.map((level, index) => row(ui, { label: levelName(ui, level.level[0], level.level[1]), defining: index === 0,
      hint: DRY.map((key, at) => level.counts[at] ? `<span class="nowrap">${ui.t("dry.count", { label: ui.t(key), n: level.counts[at] })}</span>` : "").filter(Boolean).join(" · ") })).join("");
    return { page: { back: { label: ui.t("back.dryRun"), go: "transfer:dry-run" }, title: ui.t("dry.byLevel"), explain: explain(ui.t("dry.levelsText")), body: `<div class="rows">${rows}</div>`,
      foot: { primary: btn(ui.t("dry.next"), { go: "transfer:folder-mapping" }) } } };
  }

  function folderSelect(ui, folder, index) {
    const selected = ui.value(`folder${index}`, folder.chosen);
    const label = ui.t("folder.pick", { project: folder.name });
    return `<div class="unit"><div class="row choice-row"><span class="row-body"><span class="row-label">${folder.name}</span><span class="row-hint">${folder.rules} ${ui.plural("rules", folder.rules)}</span></span>`
      + `<select class="select" aria-label="${esc(label)}" data-select="folder${index}"><option value="">${ui.t("folder.skip")}</option>${folder.options.map((option) => `<option value="${option}" ${selected === option ? "selected" : ""}>${option}</option>`).join("")}</select></div></div>`;
  }

  function folderMapping(ui) {
    return { page: { back: { label: ui.t("back.dryRun"), go: "transfer:dry-run" }, title: ui.t("folder.title"), explain: explain(ui.t("folder.text")),
      body: `<div class="rows">${D.folders.map((folder, index) => folderSelect(ui, folder, index)).join("")}</div>`,
      foot: { primary: btn(ui.t("dry.next"), { go: "merge:computing" }) } } };
  }

  /* ── 10.3 Merge review ─────────────────────────────────────────────── */

  const toProfile = (ui, go = "profile:conflicts") => ({ label: ui.t("profile.name"), go });
  const here = D.thisMachine, there = D.otherMachine;

  /* The other machine's rules this one takes: every added rule still ticked. */
  const addedRules = () => D.added.flatMap((level) => level.rules.map((text) => ({ level: level.level, text })));
  const taken = (ui, preset) => addedRules().filter((_, index) => ui.checked(`add${index}`, !(preset.untick || []).includes(index))).length;

  function conflictItems(ui, preset) {
    const c = D.conflicts;
    const c1 = ui.choice("c1", preset.c1), c2 = ui.choice("c2", preset.c2), c3 = ui.choice("c3", preset.c3);
    const more = (id) => {
      const open = ui.open(`more-${id}`, (preset.more || []).includes(id));
      const chosen = id === "c1" ? c1 : c2;
      return open ? choice(ui, id, "unsynced", { label: ui.t("mg.keepUnsynced", { machine: here }), text: id === "c1" ? ui.t("mg.keepUnsyncedHint") : "", selected: chosen, defining: true })
        : `<div class="action-line pad end">${textAction(`${ui.t("mg.more")}`, `data-toggle="more-${id}" aria-expanded="false"`)}</div>`;
    };
    const first = item(meta(ui.t("mg.textConflict", { level: ui.t(c.text.level) }))
      + radios(ui.t("mg.textConflict", { level: ui.t(c.text.level) }), `<div class="sides">${choice(ui, "c1", "here", { label: ui.t("mg.keepHere", { machine: here }), text: prose(ui.x(c.text.here)), selected: c1 })}`
        + `${choice(ui, "c1", "there", { label: ui.t("mg.take", { machine: there }), text: prose(ui.x(c.text.there)), selected: c1 })}</div>`
        + choice(ui, "c1", "both", { label: ui.t("mg.both"), text: ui.t("mg.bothHint"), selected: c1 }) + more("c1")), 'data-conflict="c1"');
    const second = item(meta(ui.t("mg.levelConflict")) + ruleText(ui.x(c.level.text))
      + radios(ui.t("mg.levelConflict"), `<div class="sides">${choice(ui, "c2", "builder", { label: ui.t("level.builderAll"), text: `${ui.t("mg.readerBuilder")} ${ui.t("mg.asOn", { machine: here })}`, selected: c2 })}`
        + `${choice(ui, "c2", "machine", { label: ui.t("level.machine"), text: `${ui.t("mg.readerMachine")} ${ui.t("mg.asOn", { machine: there })}`, selected: c2 })}</div>` + more("c2")), 'data-conflict="c2"');
    const third = item(meta(ui.t("mg.removedConflict", { here, there })) + ruleText(ui.x(c.removed.there))
      + radios(ui.t("mg.removedConflict", { here, there }), `<div class="sides">${choice(ui, "c3", "keep", { label: ui.t("mg.keepBoth"), selected: c3 })}${choice(ui, "c3", "delete", { label: ui.t("mg.deleteBoth"), selected: c3 })}</div>`), 'data-conflict="c3"');
    return { html: first + second + third, left: [c1, c2, c3].filter((value) => !value).length };
  }

  function addedGroup(ui, preset, { ticks = true } = {}) {
    let index = 0;
    const body = (ticks ? meta(ui.t("mg.untickHint"), "hint") : "") + D.added.map((level) => `<div class="sub">${meta(ui.t(level.level))}${level.rules.map((text) => {
      const id = `add${index}`;
      const on = ui.checked(id, !(preset.untick || []).includes(index));
      index++;
      if (!ticks) return ruleText(ui.x(text));
      return check(ui, id, { label: prose(ui.x(text)), hint: on ? "" : `<span data-defining>${ui.t("mg.notTaken")}</span>`, checked: on, muted: !on });
    }).join("")}</div>`).join("");
    const count = addedRules().length;
    return group(ui, "added", { label: ui.t(ticks ? "mg.added" : "rp.added", { machine: there }), count, value: ticks ? ui.t("mg.taken", { n: taken(ui, preset) }) : "", open: ui.open("added", preset.openAdded), body, valueDefining: !!preset.openAdded });
  }

  function foldersGroup(ui) {
    const skipped = D.folders.filter((folder, index) => !ui.value(`folder${index}`, folder.chosen)).reduce((sum, folder) => sum + folder.rules, 0);
    const body = D.folders.map((folder, index) => {
      const chosen = ui.value(`folder${index}`, folder.chosen);
      return row(ui, { label: folder.name, hint: ui.t("mg.folderRule", { n: folder.rules, rules: ui.plural("rules", folder.rules), folder: chosen ? `<code class="mono">${chosen}</code>` : ui.t("folder.skip") }) });
    }).join("");
    return group(ui, "folders", { label: ui.t("mg.folders"), count: 4, value: skipped ? ui.t("mg.skipped", { n: skipped }) : ui.t("mg.mapped"), open: ui.open("folders"), body });
  }

  const dupsGroup = (ui) => group(ui, "dups", { label: ui.t("mg.dups"), count: D.duplicates.length, open: ui.open("dups"), body: meta(ui.t("mg.dupsHint"), "hint") + D.duplicates.map((text) => ruleText(ui.x(text))).join("") });

  function review(ui, preset = {}) {
    const { html, left } = conflictItems(ui, preset);
    const body = section(sectionHead(ui.t("mg.conflicts"), 3), `<div class="items">${html}</div>`, "data-defining-section")
      + `<div class="rows gap">${addedGroup(ui, preset)}${dupsGroup(ui)}${foldersGroup(ui)}</div>`;
    const ready = left === 0;
    return { page: { wide: true, back: toProfile(ui), title: ui.t("mg.title", { machine: there }), defTitle: !preset.openAdded, menu: true, explain: explain(ui.t("mg.text")), body,
      foot: { note: ready ? `<span${def(!!preset.c1)}>${ui.t("mg.ready")}</span>` : ui.t("mg.left", { n: left }), primary: btn(ui.t("mg.apply"), { go: "merge:applying", disabled: !ready, defining: !!preset.c1 }) } },
      menuItems: [{ label: ui.t("mg.replaceInstead"), go: "merge:replace" }], menu: !!preset.menu, reveal: preset.openAdded ? "added" : null };
  }

  function replaceReview(ui) {
    const c = D.conflicts;
    const takenBody = [[ui.t(c.text.level), c.text.there], [ui.t("level.machine"), c.level.text], [ui.t(c.removed.level), c.removed.there]]
      .map(([level, text]) => `<div class="sub">${meta(level)}${ruleText(ui.x(text))}</div>`).join("");
    const body = `<div class="rows">${group(ui, "taken", { label: ui.t("rp.taken"), count: 3, open: ui.open("taken"), body: takenBody })}${addedGroup(ui, {}, { ticks: false })}`
      + `${group(ui, "leaving", { label: ui.t("rp.leaving"), count: D.leaving.length, open: ui.open("leaving", true), body: D.leaving.map((text) => ruleText(ui.x(text))).join(""), defining: true })}</div>`;
    return { page: { wide: true, back: { label: ui.t("back.merge", { machine: there }), go: "merge:review" }, title: ui.t("rp.title"), explain: explain(ui.t("rp.text")), body,
      foot: { note: ui.t("rp.note"), primary: btn(ui.t("rp.apply"), { go: "merge:applying-replace" }) } } };
  }

  const progress = (ui, title, text, back) => ({ page: { back, title, explain: explain(text), body: '<div class="progress pad" aria-hidden="true"><span></span></div>', foot: null } });

  function applied(ui, kind) {
    const later = kind === "later", replaced = kind === "replace";
    return { page: { back: toProfile(ui, "profile:synced"), title: ui.t(later ? "mg.appliedLater" : replaced ? "mg.replaced" : "mg.applied"), explain: explain(ui.t(replaced ? "mg.replacedText" : "mg.appliedText")), body: "",
      foot: { primary: btn(ui.t("done"), { go: "profile:synced" }), secondary: { label: ui.t(later ? "mg.undo" : "mg.unjoin"), go: later ? "merge:undo-confirm" : "merge:unjoin-confirm", defining: true } } } };
  }

  function incoming(ui, preset = {}) {
    const chosen = D.incomingOwn.map((_, index) => ui.choice(`own${index}`, preset[`own${index}`]));
    const own = D.incomingOwn.map((entry, index) => item(meta(ui.t(entry.level)) + ruleText(ui.x(entry.text))
      + radios(ui.x(entry.text), `<div class="sides pair">${choice(ui, `own${index}`, "keep", { label: ui.t("inc.keep"), selected: chosen[index] })}${choice(ui, `own${index}`, "remove", { label: ui.t("inc.remove"), selected: chosen[index] })}</div>`))).join("");
    const others = D.incomingOther.map((entry) => `<div class="sub">${meta(ui.t(entry.level))}${ruleText(ui.x(entry.text))}${meta(ui.t(entry.note, { machine: there }), "hint")}</div>`).join("");
    const left = chosen.filter((value) => !value).length;
    const body = section(sectionHead(`<span data-defining>${ui.t("inc.own")}</span>`, D.incomingOwn.length), `<div class="items">${own}</div>`)
      + `<div class="rows gap">${group(ui, "others", { label: ui.t("inc.other"), count: D.incomingOther.length, open: ui.open("others"), body: others })}</div>`;
    return { page: { back: toProfile(ui, "profile:synced"), title: ui.t("inc.title", { machine: there }), explain: explain(ui.t("inc.text"), true), body,
      foot: { note: left ? ui.t("mg.left", { n: left }) : ui.t("inc.ready"), primary: btn(ui.t("inc.apply"), { go: "merge:applying-incoming", disabled: left > 0 }) } } };
  }

  function syncRecord(ui) {
    const rows = D.autoResolved.map((entry, index) => {
      const back = ui.checked(`auto${index}`);
      return item(meta(ui.t(entry.level)) + ruleText(ui.x(back ? entry.earlier : entry.now))
        + (back ? meta(ui.t("rec.returned"), "hint") : `<p class="earlier pad"><span class="earlier-label">${ui.t("rec.earlier")}</span> ${prose(ui.x(entry.earlier))}</p>${actionLine(textAction(ui.t("rec.useAgain"), `data-press="auto${index}"`, index === 0))}`));
    }).join("");
    const body = section(sectionHead(`<span data-defining>${ui.t("rec.auto")}</span>`, D.autoResolved.length), `<div class="items">${rows}</div>`);
    return { page: { back: { label: ui.t("back.history"), go: "profile:history" }, title: ui.t("rec.title", { machine: there }), explain: explain(ui.t("rec.text")), body,
      foot: { primary: btn(ui.t("done"), { go: "profile:synced" }), secondary: { label: ui.t("mg.undo"), go: "merge:undo-confirm" } } } };
  }

  /* ── 10.4 Cleaner ──────────────────────────────────────────────────── */

  const toSetup = (ui) => ({ label: ui.t("back.setup"), go: "publish:setup" });
  const step = (ui, n) => ui.t("pb.step", { n });

  function setup(ui, { addressValue = D.publicUrl, refusal = "" } = {}) {
    const target = ui.choice("target", ui.value("target", "repo"));
    const levels = D.publishLevels.map((level, index) => check(ui, `level${index}`, { label: ui.t(level.label), hint: level.on ? "" : ui.t("pb.aboutProject"), value: String(level.count), checked: ui.checked(`level${index}`, level.on), defining: index === 0 })).join("");
    const where = radios(ui.t("pb.where"), choice(ui, "target", "repo", { label: ui.t("pb.targetRepo"), selected: target, defining: true })
      + (target === "repo" ? `<div class="indent">${address(ui, "public-url", ui.t("pb.address"), addressValue, { invalid: refusal })}</div>` : "")
      + choice(ui, "target", "file", { label: ui.t("pb.targetFile"), selected: target }));
    const licence = `<div class="unit"><div class="row choice-row"><span class="row-body"><span class="row-label">${ui.t("pb.license")}</span></span><select class="select" aria-label="${esc(ui.t("pb.license"))}" data-select="license">${["CC BY 4.0", "CC0 1.0", "MIT"].map((name) => `<option ${ui.value("license", "CC BY 4.0") === name ? "selected" : ""}>${name}</option>`).join("")}</select></div></div>`;
    const body = section(sectionHead(ui.t("pb.levels")), `<div class="rows">${levels}</div>`) + section(sectionHead(ui.t("pb.where")), where + licence);
    return { page: { back: toProfile(ui, "profile:public-copy"), step: step(ui, 1), title: ui.t("pb.title"), explain: explain(ui.t("pb.text")), body,
      foot: { note: refusal ? ui.t("pb.changeHint") : "", primary: btn(ui.t("pb.start"), { go: "publish:cleaning", disabled: !!refusal }) } } };
  }

  const toFile = (ui) => ui.value("target", "repo") === "file";
  const publishLabel = (ui, n) => ui.t(toFile(ui) ? "pb.saveFile" : "pb.publish", { n, rules: ui.plural("rules", n), target: `<span class="nowrap">${D.publicName}</span>` });

  /* A changed row: the public text first, the private text under it (beside it
     on a wide column), the reason, then the level as a meta line with «Leave out». */
  function diffRow(ui, entry, index, { refusedReason = "" } = {}) {
    const out = ui.checked(`out${index}`);
    const levels = entry.to && entry.to !== entry.from ? `${ui.t(entry.from)} → ${ui.t(entry.to)}` : ui.t(entry.from);
    const texts = entry.public
      ? `<div class="sides diff-sides">${ruleText(ui.x(entry.public))}<p class="private pad"><span class="private-label">${ui.t("pb.privateLabel")}</span> ${prose(ui.x(entry.private))}</p></div>`
      : ruleText(ui.x(entry.private));
    const leave = refusedReason ? "" : textAction(ui.t(out ? "pb.putBack" : "pb.leaveOut"), `data-press="out${index}"`, out);
    const reason = refusedReason || (entry.reason ? ui.x(entry.reason) : "");
    return item(`<div class="diff${out ? " off" : ""}${refusedReason ? " refused" : ""}">${texts}${reason ? `<p class="reason pad">${reason}</p>` : ""}`
      + `<div class="meta-line pad"><span class="meta-words">${out ? `<span data-defining>${ui.t("pb.leftOut")}</span> · ` : ""}${levels}</span>${leave}</div></div>`, `data-diff="${index}"`);
  }

  /* Two muted column labels, once per group, where the texts stand side by side. */
  const columns = (ui) => `<div class="cols-head pad" aria-hidden="true"><span>${ui.t("pb.publicText")}</span><span>${ui.t("pb.privateText")}</span></div>`;

  function diffGroups(ui, { refused = false } = {}) {
    const turnedDown = refused ? D.refused.map((entry) => entry.index) : [];
    const rows = D.diff.map((entry, index) => ({ entry, index })).filter(({ index }) => !turnedDown.includes(index));
    const of = (kind) => rows.filter(({ entry }) => entry.kind === kind);
    let html = "";
    if (refused) {
      html += section(sectionHead(`<span data-defining>${ui.t("pb.refused")}</span>`, D.refused.length),
        `${columns(ui)}<div class="items">${D.refused.map((entry) => diffRow(ui, D.diff[entry.index], entry.index, { refusedReason: ui.x(entry.reason) })).join("")}</div>`);
    }
    const rewritten = of("rewrite"), moved = of("move");
    if (rewritten.length) html += section(sectionHead(ui.t("pb.rewritten"), rewritten.length), `${columns(ui)}<div class="items">${rewritten.map(({ entry, index }) => diffRow(ui, entry, index)).join("")}</div>`, refused ? "" : "data-first");
    if (moved.length) html += section(sectionHead(ui.t("pb.moved"), moved.length), `<div class="items">${moved.map(({ entry, index }) => diffRow(ui, entry, index)).join("")}</div>`);
    const kept = of("keep"), dropped = of("drop");
    html += `<div class="rows gap">${group(ui, "unchanged", { label: ui.t("pb.unchanged"), count: kept.length, open: ui.open("unchanged"), body: kept.map(({ entry }) => `<div class="sub">${meta(ui.t(entry.from))}${ruleText(ui.x(entry.private))}</div>`).join("") })}`
      + `${group(ui, "removed", { label: ui.t("pb.removed"), count: dropped.length, open: ui.open("removed"), body: dropped.map(({ entry }) => `<div class="sub">${ruleText(ui.x(entry.private))}${meta(ui.x(entry.reason), "hint")}</div>`).join("") })}`
      + `${group(ui, "held", { label: ui.t("pb.held"), count: D.heldByChecks.length, open: ui.open("held"), body: D.heldByChecks.map((entry) => `<div class="sub">${ruleText(ui.x(entry.text))}${meta(ui.x(entry.reason), "hint")}</div>`).join("") })}</div>`;
    const count = rows.filter(({ entry, index }) => entry.kind !== "drop" && !ui.checked(`out${index}`)).length;
    return { html, count };
  }

  function diffView(ui, { refused = false, preset = {} } = {}) {
    for (const [id, on] of Object.entries(preset)) ui.preset(id, on);
    const { html, count } = diffGroups(ui, { refused });
    return { page: { wide: true, back: toSetup(ui), step: step(ui, 3), title: ui.t("pb.review"), explain: explain(ui.t(refused ? "pb.refusedText" : "pb.reviewText")), body: html,
      foot: { note: toFile(ui) ? ui.t("pb.fileNote") : `<span class="mono">${url(D.publicTarget)}</span>`, primary: btn(publishLabel(ui, count), { go: "publish:published", disabled: count < 1, defining: true }) } } };
  }

  function updateView(ui) {
    const kinds = [["added", "pb.added"], ["changed", "pb.changed"], ["removed", "pb.removedUpdate"]];
    const html = kinds.map(([kind, key]) => {
      const entries = D.update.filter((entry) => entry.kind === kind);
      return section(sectionHead(ui.t(key), entries.length), `<div class="items">${entries.map((entry) => item((entry.after ? ruleText(ui.x(entry.after), entry.kind === "removed" ? "" : "") : "")
        + (entry.before ? `<p class="private pad"><span class="private-label">${ui.t("pb.nowPublished")}</span> ${prose(ui.x(entry.before))}</p>` : "")
        + meta(ui.t(entry.to)))).join("")}</div>`);
    }).join("");
    return { page: { wide: true, back: { label: ui.t("back.publicCopy"), go: "profile:public-copy-published" }, step: step(ui, 3), title: ui.t("pb.update"), explain: explain(ui.t("pb.updateText")), body: html,
      foot: { note: `<span class="mono">${url(D.publicTarget)}</span>`, primary: btn(ui.t("pb.publishChanges", { n: D.update.length, changes: ui.plural("changes", D.update.length), target: `<span class="nowrap">${D.publicName}</span>` }), { go: "publish:published" }) } } };
  }

  /* ── Every state ───────────────────────────────────────────────────── */

  const dialog = (title, text, { cancel, no, yes, body = "" }) => ({ title, text, cancel, body, no, yes });

  const STATES = {
    profile: {
      entry: (ui) => rulesView(ui, {}),
      "entry-conflicts": (ui) => rulesView(ui, { row: ROW_CONFLICTS }),
      "entry-popover": (ui) => rulesView(ui, { definingRow: false, popover: "profile-row" }),
      "entry-rule": (ui) => rulesView(ui, { phonePane: true, definingRow: false, definingRule: true }),
      "entry-none": (ui) => rulesView(ui, { row: ROW_NONE }),
      none: noProfile,
      "choose-storage": (ui) => chooseStorage(ui, "local"),
      "choose-storage-remote": (ui) => chooseStorage(ui, "remote"),
      checking: (ui) => ({ page: { back: { label: ui.t("back.storageChoice"), go: "profile:choose-storage-remote" }, title: ui.t("checking.title"),
        explain: explain(url(D.otherHostUrl)),
        body: `<div class="rows">${stepRow(ui, { id: "check-anonymous", tone: "ok", name: ui.t("checking.anonymous"), word: ui.t("checking.anonymousDone"), note: ui.t("checking.anonymousDone") })}`
          + `${stepRow(ui, { id: "check-server", tone: "off", name: ui.t("checking.server"), word: ui.t("checking.serverNow"), note: ui.t("checking.serverNow") })}</div>`
          + `<div class="block pad">${textAction(ui.t("checking.stop"), 'data-go="profile:choose-storage-remote"')}</div>`, foot: null } }),
      "other-host": (ui) => ({ page: { back: { label: ui.t("back.storageChoice"), go: "profile:choose-storage-remote" }, title: ui.t("host.title"), explain: explain(ui.t("host.text")),
        body: details(ui, [[ui.t("d.address"), url(D.otherHostUrl)], [ui.t("host.anonymous"), ui.t("host.anonymousValue")], [ui.t("host.server"), ui.t("host.serverValue")]]),
        foot: { note: ui.t("host.note"), primary: btn(ui.t("host.confirm"), { go: "profile:syncing", defining: true }) } } }),
      creating: (ui) => progress(ui, ui.t("creating.title"), `<span data-defining>${ui.t("creating.count")}</span>`, { label: ui.t("back.newProfile"), go: "profile:none" }),
      local: (ui) => panel(ui, "local"),
      synced: (ui) => panel(ui, "synced"),
      published: (ui) => panel(ui, "published"),
      syncing: (ui) => panel(ui, "syncing"),
      incoming: (ui) => panel(ui, "incoming"),
      conflicts: (ui) => panel(ui, "conflicts"),
      "public-stopped": (ui) => panel(ui, "public-stopped"),
      unreachable: (ui) => panel(ui, "unreachable"),
      "not-delivered": (ui) => panel(ui, "not-delivered"),
      "not-delivered-switch": (ui) => panel(ui, "not-delivered-switch"),
      "not-owner": (ui) => panel(ui, "not-owner"),
      storage: (ui) => storagePage(ui, false),
      "storage-local": (ui) => storagePage(ui, true),
      machines: machinesPage,
      history: (ui) => historyPage(ui),
      commit: (ui) => commitPage(ui, 3),
      "commit-sync": (ui) => commitPage(ui, 1),
      "not-synced": notSyncedPage,
      held: heldPage,
      "public-copy": (ui) => publicPage(ui, false),
      "public-copy-published": (ui) => publicPage(ui, true),
      "restore-confirm": (ui) => Object.assign(commitPage(ui, 3), { dialog: dialog(ui.t("restore.title"), ui.t("restore.text"), { cancel: "profile:commit",
        no: { label: ui.t("restore.no"), go: "profile:commit" }, yes: { label: ui.t("restore.go"), go: "merge:review" } }) }),
      "only-here-confirm": (ui) => Object.assign(rulesView(ui, { phonePane: true, definingRow: false }), { dialog: dialog(ui.t("only.title"), ui.t("only.text"), { cancel: "profile:entry-rule",
        body: check(ui, "also", { label: ui.t("only.also"), hint: ui.t("only.alsoHint"), checked: ui.checked("also", true), defining: true }),
        no: { label: ui.t("only.no"), go: "profile:entry-rule" }, yes: { label: ui.t("only.go"), go: "profile:entry-rule" } }) }),
      "stop-confirm": (ui) => Object.assign(publicPage(ui, true), { dialog: dialog(ui.t("stop.title"), ui.t("stop.text"), { cancel: "profile:public-copy-published",
        no: { label: ui.t("stop.no"), go: "profile:public-copy-published" }, yes: { label: ui.t("stop.go"), go: "profile:public-copy" } }) }),
    },

    transfer: {
      chooser,
      save: savePage,
      source: (ui) => source(ui, "file"),
      "source-url": (ui) => source(ui, "url"),
      reading: (ui) => progress(ui, ui.t("tr.reading"), `<code class="mono">${D.importFile}</code>`, toImport(ui)),
      invalid: (ui) => result(ui, ui.t("tr.invalid"), ui.t("tr.invalidText"), { body: details(ui, [[ui.t("d.reason"), ui.t("tr.invalidReason")]]), foot: { primary: btn(ui.t("tr.other"), { go: "transfer:source" }) } }),
      "invalid-file": (ui) => result(ui, ui.t("tr.invalidFile"), ui.t("tr.invalidFileText"), { body: `<div class="rows">${valueRow(ui.t("tr.fileRow"), url(D.brokenFile), { defining: true })}</div>`, foot: { primary: btn(ui.t("tr.other"), { go: "transfer:source" }) } }),
      "newer-format": (ui) => result(ui, ui.t("tr.newer"), ui.t("tr.newerText"), { foot: { primary: btn(ui.t("tr.updates"), { noop: true }) } }),
      "dry-run": dryRun,
      "dry-run-levels": dryRunLevels,
      "folder-mapping": folderMapping,
      exported: (ui) => result(ui, ui.t("tr.saved"), `<code class="mono">${D.exportFile}</code> · ${ui.t("tr.savedSize")}`, { back: toTransfer(ui), defText: true, foot: { primary: btn(ui.t("done"), { go: "profile:synced" }) } }),
    },

    merge: {
      computing: (ui) => progress(ui, ui.t("mg.computing"), ui.t("mg.computingText"), { label: ui.t("back.dryRun"), go: "transfer:folder-mapping" }),
      identical: (ui) => result(ui, ui.t("mg.identical"), ui.t("mg.identicalText"), { back: toProfile(ui, "profile:synced"), foot: { primary: btn(ui.t("done"), { go: "profile:synced" }) } }),
      review: (ui) => review(ui),
      "review-more": (ui) => review(ui, { more: ["c1"] }),
      "review-added": (ui) => review(ui, { openAdded: true, untick: [3] }),
      "review-menu": (ui) => review(ui, { menu: true }),
      "review-ready": (ui) => review(ui, { c1: "there", c2: "machine", c3: "delete", untick: [3] }),
      replace: replaceReview,
      applying: (ui) => progress(ui, ui.t("mg.applying"), ui.t("mg.applyingText"), toProfile(ui, "profile:synced")),
      "applied-join": (ui) => applied(ui, "join"),
      applied: (ui) => applied(ui, "later"),
      "applying-replace": (ui) => progress(ui, ui.t("mg.applyingReplace"), ui.t("mg.applyingText"), toProfile(ui, "profile:synced")),
      "applied-replace": (ui) => applied(ui, "replace"),
      "unjoin-confirm": (ui) => Object.assign(applied(ui, "join"), { dialog: dialog(ui.t("unjoin.title"), ui.t("unjoin.text"), { cancel: "merge:applied-join",
        no: { label: ui.t("unjoin.no"), go: "merge:applied-join" }, yes: { label: ui.t("mg.unjoin"), go: "merge:join-undone" } }) }),
      "undo-confirm": (ui) => Object.assign(syncRecord(ui), { dialog: dialog(ui.t("undo.title"), ui.t("undo.text"), { cancel: "merge:sync-record",
        no: { label: ui.t("undo.no"), go: "merge:sync-record" }, yes: { label: ui.t("mg.undo"), go: "merge:undone" } }) }),
      undone: (ui) => result(ui, ui.t("undone.title"), ui.t("undone.text"), { back: toProfile(ui, "profile:synced"), foot: { primary: btn(ui.t("done"), { go: "profile:synced" }) } }),
      "join-undone": (ui) => result(ui, ui.t("unjoined.title"), ui.t("unjoined.text"), { back: { label: ui.t("back.rules"), go: "profile:entry-none" }, foot: { primary: btn(ui.t("done"), { go: "profile:none" }) } }),
      incoming: (ui) => incoming(ui),
      "incoming-ready": (ui) => incoming(ui, { own0: "keep", own1: "remove" }),
      "applying-incoming": (ui) => progress(ui, ui.t("mg.applyingIncoming"), ui.t("mg.applyingText"), toProfile(ui, "profile:synced")),
      "undo-partial": (ui) => result(ui, ui.t("partial.title"), ui.t("partial.text"), { back: toProfile(ui, "profile:synced"),
        body: `<div class="items plain">${D.partial.map((entry) => item(ruleText(ui.x(entry.text)) + meta(ui.t(entry.by)))).join("")}</div>`, foot: { primary: btn(ui.t("done"), { go: "profile:synced" }) } }),
      stale: (ui) => result(ui, ui.t("stale.title"), ui.t("stale.text"), { back: toProfile(ui), foot: { primary: btn(ui.t("stale.again"), { go: "merge:computing" }) } }),
      "sync-record": syncRecord,
    },

    publish: {
      setup: (ui) => setup(ui),
      cleaning: (ui) => ({ page: { back: toSetup(ui), step: step(ui, 2), title: ui.t("pb.cleaning"), explain: explain(ui.t("pb.cleaningText")),
        body: `<div class="rows">${stepRow(ui, { id: "clean-checks", tone: "ok", name: ui.t("pb.checks"), word: ui.t("pb.checksDone"), note: ui.t("pb.checksDone") })}`
          + `${stepRow(ui, { id: "clean-agent", tone: "off", name: ui.t("pb.agent"), word: ui.t("pb.agentNow"), note: ui.t("pb.agentNow") })}`
          + `${stepRow(ui, { id: "clean-gate", tone: "off", name: ui.t("pb.gate"), word: ui.t("pb.gateWait"), note: ui.t("pb.gateWait") })}</div>`
          + `<div class="block pad">${textAction(ui.t("pb.stop"), 'data-go="publish:setup"')}</div>`
          + details(ui, [[ui.t("pb.checks"), ui.t("pb.checksNote")], [ui.t("pb.agent"), ui.t("pb.agentNote")], [ui.t("pb.gate"), ui.t("pb.gateNote")]]), foot: null } }),
      diff: (ui) => diffView(ui),
      "diff-left-out": (ui) => diffView(ui, { preset: { out0: true } }),
      "diff-file": (ui) => { ui.presetValue("target", "file"); return diffView(ui); },
      nothing: (ui) => ({ page: { back: toSetup(ui), step: step(ui, 3), title: ui.t("pb.nothing"), explain: explain(ui.t("pb.nothingText")),
        body: `<div class="rows">${row(ui, { label: ui.t("pb.held"), value: String(D.heldByChecks.length) })}${row(ui, { label: ui.t("pb.byAgent"), value: "8" })}</div>`,
        foot: { primary: btn(ui.t("pb.change"), { go: "publish:setup" }) } } }),
      "gate-refused": (ui) => diffView(ui, { refused: true }),
      "target-private": (ui) => setup(ui, { addressValue: D.privateUrl, refusal: ui.t("pb.privateTarget") }),
      "target-not-public": (ui) => setup(ui, { addressValue: "https://git.example.com/me/memory-public-copy", refusal: ui.t("pb.notPublic") }),
      stale: (ui) => ({ page: { back: toSetup(ui), step: step(ui, 3), title: ui.t("pb.stale"), explain: explain(ui.t("pb.staleText")), body: "", foot: { primary: btn(ui.t("pb.again"), { go: "publish:cleaning" }) } } }),
      published: (ui) => toFile(ui)
        ? { page: { back: toProfile(ui, "profile:synced"), title: ui.t("pb.fileSaved"), explain: explain(ui.t("pb.fileSavedText"), true), body: "", foot: { primary: btn(ui.t("done"), { go: "profile:synced" }) } } }
        : { page: { back: toProfile(ui, "profile:published"), title: ui.t("pb.published"), explain: explain(ui.t("pb.publishedText")),
          body: `<div class="rows">${valueRow(ui.t("public.link"), url(D.publicTarget), { defining: true })}</div>`, foot: { primary: btn(ui.t("done"), { go: "profile:published" }) } } },
      "push-failed": (ui) => ({ page: { back: toSetup(ui), title: ui.t("pb.failed"), explain: explain(ui.t("pb.failedText"), true),
        body: details(ui, [[ui.t("d.exit"), "403"], [ui.t("d.address"), url(D.publicTarget)]]), foot: { primary: btn(ui.t("retry"), { go: "publish:published" }) } } }),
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

  window.SCREENS = { titles: SCREEN_TITLES, states: STATES, autoAdvance: AUTO_ADVANCE, url, esc };
})();
