// A sidebar panel that shows the bearings of one open Firstmate. It never switches tabs.
// openAskDialog opens a dialog (this same mod as an overlay) that sends one note to that Firstmate.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea, InputState, Input, Select, Popup } from "gpui-base";
import { spaces, panes, machines, exec, theme, props, openOverlay, closeOverlay, notify, appHome, readTextFile, writeTextFile, shared, setShared } from "herdr";
import { awayPath, chooseHome, findCandidates, inboxPath, listHomes, loginShellArgs, needsCheck, scriptPath, showPath, spaceHomeKeys } from "./homes.js";
import { REVEAL_FLAGS, cardOf, isAwayRefusal, readBearings, repoOf } from "./bearings.js";
import { dropGoneRecords, keysToFetch, retryFailedRecords } from "./records.js";
import { parseTaskRecord } from "./toon.js";
import { discussLabel, noteArgs, newRequestId, toFirstmate, isSendKey, SENT_SHARED_KEY } from "./ask.js";
import { ACTIONS, actionArgs, actionsFor } from "./actions.js";
import { splitUrls } from "./urls.js";
import { labelOf, typedFields } from "./fields.js";
import { readConfig } from "./config.js";
import { DEMO_HOME, demoBearings } from "./demo.js";
import { LOG_FILE, formatLine, appendLine } from "./log.js";
import { ALL_REPOS, filterSections, filterSummary, isFiltering, repoOptions, validRepo } from "./filters.js";
import { withPanel } from "./panels.js";
import { allClosed, loadPicks, loadSet, savePick, saveSet, saveSnapshot, toggleAll, toggleId } from "./state.js";

const FETCH_EVERY_MS = 30000;
const CLOCK_EVERY_MS = 5000;
const SENT_FLASH_MS = 3000;
const REPO_URL = "https://github.com/chrisggraham/herdr-firstmate-bearings";
const PANEL_ID = "firstmate-bearings";
const PICK_STORE = "spacePicks";
const LAST_STORE = "lastViewed";
const COLLAPSED_STORE = "collapsed";
const EXPANDED_STORE = "expanded";
const SNAPSHOT_STORE = "snapshots";
const SHOW_PARALLEL = 3;
const FILTER_HEIGHT = 28;
const REPO_LIST_MIN_WIDTH = 140;
const REPO_LIST_MAX_HEIGHT = 280;
const DEFAULT_PANEL_WIDTH = 368;
const PILL_ALPHA = "26";
const CHIP_HOVER_ALPHA = "40";

const ago = (ms) => {
  const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return seconds < 60 ? `${seconds}s ago` : `${Math.round(seconds / 60)}m ago`;
};

// A remote machine answers only once its layout is ready; asking sooner fails.
const machineReady = (machine) => machine === null || machines().some((m) => m.name === machine && m.layout === "ready");

const shownSpace = () => spaces().find((space) => space.active);

const firstLine = (text) => String(text).trim().split("\n")[0];

export default class FirstmateBearings extends View {
  init(_props, cx) {
    if (props()?.ask) return this.initAsk(cx);
    if (props()?.confirm) return this.initConfirm();
    // The tab bar remembers an open panel per space only if its id is in "workspace.panels".
    const panels = withPanel(shared("workspace.panels"), PANEL_ID);
    if (panels) setShared("workspace.panels", panels);
    this.checks = new Map();
    this.counts = new Map();
    this.away = false;
    this.awayHomes = new Set();
    this.homes = [];
    this.config = readConfig(null);
    this.picks = loadPicks(localStorage, PICK_STORE);
    this.last = localStorage.getItem(LAST_STORE);
    this.listOpen = false;
    // Kept in storage: the panel is built again when the person switches spaces and comes back.
    this.collapsed = loadSet(localStorage, COLLAPSED_STORE);
    this.expanded = loadSet(localStorage, EXPANDED_STORE);
    this.snapshots = loadPicks(localStorage, SNAPSHOT_STORE);
    // Full task records by Firstmate: home key -> task id -> { signature, record }.
    this.records = new Map();
    this.logging = Promise.resolve();
    this.pending = new Set();
    this.sentKeys = new Set();
    this.shown = null;
    this.running = null;
    this.initFilters(cx);
    cx.timer.every(FETCH_EVERY_MS, (cx) => { this.fetch(cx); this.checkAway(cx); });
    this.reloadConfig(cx);
    cx.timer.every(CLOCK_EVERY_MS, (cx) => { this.reloadConfig(cx); cx.notify(); });
  }

  // The filters live in the panel only: a new panel starts with none. The state is made here, never in render.
  initFilters(cx) {
    this.search = "";
    this.repo = ALL_REPOS;
    this.repoOpen = false;
    this.searchFocused = false;
    this.searchInput = InputState.new({ placeholder: "Search" });
    this.searchInput.on("change", (_e, cx) => { this.search = this.searchInput.value(); cx.notify(); });
    this.searchInput.on("focus", () => { this.searchFocused = true; });
    this.searchInput.on("blur", () => { this.searchFocused = false; });
    this.panelHandle = cx.focus_handle();
    this.repoTriggerFocus = cx.focus_handle();
    this.repoListFocus = cx.focus_handle();
  }

  async loadConfig() {
    this.config = readConfig(await readTextFile(`${appHome()}/mods/firstmate-bearings/config.json`).catch(() => null));
  }

  // Reads config.json again, so a change to the demo setting shows within a few seconds.
  reloadConfig(cx) {
    cx.spawn(async (cx) => { await this.loadConfig(); cx.notify(); });
  }

  // Adds one line to the log file in the Herdr app folder and to the app log. Never throws.
  logError(source, error) {
    const line = formatLine(new Date(), source, error);
    console.log(`firstmate-bearings ${line}`);
    const path = `${appHome()}/${LOG_FILE}`;
    this.logging = this.logging.then(async () => {
      const before = await readTextFile(path);
      await writeTextFile(path, appendLine(before, line), before);
    }).catch(() => {});
  }

  // Finds out which candidate folders are Firstmate homes. A folder that is not a home is checked
  // again after each fetch interval, because it may become one; a home is not checked again.
  discover(candidates, cx) {
    const now = Date.now();
    for (const candidate of candidates) {
      if (!needsCheck(this.checks, candidate.key, now, FETCH_EVERY_MS) || !machineReady(candidate.machine)) continue;
      this.checks.set(candidate.key, { found: false, at: now });
      cx.spawn(async (cx) => {
        const found = await this.hasScript(candidate);
        this.checks.set(candidate.key, { found, at: now });
        cx.notify();
      });
    }
  }

  // The Firstmates found in the open panes.
  discoverHomes(cx) {
    const candidates = findCandidates(spaces(), panes());
    this.discover(candidates, cx);
    return listHomes(candidates, this.checks);
  }

  // One cheap test per Firstmate: its state/.afk file exists while it is in away mode.
  checkAway(cx) {
    if (this.config.demo) return;
    for (const home of this.homes) {
      if (!machineReady(home.machine)) continue;
      cx.spawn(async (cx) => {
        try {
          const result = await exec("test", ["-e", awayPath(home)], { on: home.machine });
          if (result.code === 0) this.awayHomes.add(home.key); else this.awayHomes.delete(home.key);
        } catch (e) {
          this.logError("away", e);
        }
        cx.notify();
      });
    }
  }

  async hasScript(candidate) {
    try {
      const result = await exec("test", ["-x", scriptPath(candidate)], { on: candidate.machine });
      return result.code === 0;
    } catch (e) {
      this.logError("discover", e);
      return false;
    }
  }

  // The Firstmate whose bearings show, or null when the list shows.
  currentHome(homes) {
    if (this.listOpen) return null;
    const space = shownSpace();
    return chooseHome(homes, spaceHomeKeys(space, panes()), this.picks[space?.id], this.last);
  }

  // The last Firstmate shown is the fallback for a space that has no pane and no pick yet.
  remember(home) {
    if (!home || home.demo || home.key === this.last) return;
    this.last = home.key;
    localStorage.setItem(LAST_STORE, home.key);
  }

  // Shows the last bearings kept for the Firstmate at once, then starts a fresh fetch. The fetch
  // replaces them when it ends; a failed fetch leaves them on screen with the error line.
  seedFrom(home) {
    const snapshot = this.snapshots[home?.key];
    this.data = snapshot?.data ?? null;
    this.updated = snapshot?.at ?? null;
  }

  // Starts a fresh fetch when the shown Firstmate changes.
  follow(home, cx) {
    const key = home?.key ?? null;
    // A remote machine that was not ready at the first fetch is tried again as soon as it is.
    if (key === this.shown) {
      if (home && !this.data && !this.error) this.fetch(cx);
      return;
    }
    this.shown = key;
    this.home = home;
    this.error = null;
    this.away = false;
    this.seedFrom(home);
    if (home) this.fetch(cx);
  }

  pick(home, cx) {
    const space = shownSpace();
    if (space) this.picks = savePick(localStorage, PICK_STORE, this.picks, space.id, home.key, spaces().map((s) => s.id));
    this.listOpen = false;
    cx.notify();
  }

  fetch(cx) {
    const home = this.home;
    if (home?.demo) return this.showDemo(home, cx);
    if (!home || this.running === home.key || !machineReady(home.machine)) return;
    this.running = home.key;
    cx.spawn(async (cx) => {
      try {
        await this.loadConfig();
        const result = await exec("/bin/sh", loginShellArgs(scriptPath(home), ["--json", ...REVEAL_FLAGS]), { on: home.machine });
        if (isAwayRefusal(result.code, result.stderr)) {
          this.awayHomes.add(home.key);
          if (this.home?.key === home.key) Object.assign(this, { away: true, error: null });
          return;
        }
        if (result.code !== 0) throw new Error(firstLine(result.stderr) || `exit code ${result.code}`);
        const bearings = readBearings(result.stdout, { hideEmpty: this.config.hideEmptySections });
        const at = Date.now();
        if (this.home?.key === home.key) {
          Object.assign(this, { data: bearings, error: null, away: false, updated: at });
          this.awayHomes.delete(home.key);
        }
        this.snapshots = saveSnapshot(localStorage, SNAPSHOT_STORE, this.snapshots, home.key, bearings, at, this.homes.map((h) => h.key));
        this.counts.set(home.key, bearings.counts);
        this.fetchRecords(home, bearings.records, cx);
      } catch (e) {
        this.logError("fetch", e);
        if (this.home?.key === home.key) this.error = firstLine(e.message ?? e);
      } finally {
        if (this.running === home.key) this.running = null;
        cx.notify();
      }
    });
  }

  // Demo mode: the sample Firstmate's bearings and records come from demo.js. Nothing runs and nothing is written.
  showDemo(home, cx) {
    const { snapshot, records } = demoBearings(Date.now());
    const bearings = readBearings(JSON.stringify(snapshot), { hideEmpty: this.config.hideEmptySections });
    Object.assign(this, { data: bearings, error: null, away: false, updated: Date.now() });
    this.counts.set(home.key, bearings.counts);
    const cache = new Map(bearings.records.map(({ id, signature }) => [id, { signature, record: records[id] ?? {} }]));
    this.records.set(home.key, cache);
    cx.notify();
  }

  // Fetches the full record of each task id that has none yet, a few at a time. An id is marked
  // as fetched before the call, so no id is asked for twice at once; a failed call leaves an empty record
  // marked failed, which is fetched again after RETRY_MS or on a click of the refresh button.
  fetchRecords(home, keys, cx) {
    const cache = this.records.get(home.key) ?? new Map();
    this.records.set(home.key, cache);
    dropGoneRecords(keys, cache);
    const queue = keysToFetch(keys, cache, Date.now());
    if (queue.length === 0) return;
    for (const { id, signature } of queue) cache.set(id, { signature, record: {} });
    const worker = async () => {
      for (let key = queue.shift(); key; key = queue.shift()) {
        await this.fetchRecord(home, key, cache);
        cx.notify();
      }
    };
    cx.spawn(() => Promise.all(Array.from({ length: SHOW_PARALLEL }, worker)));
  }

  async fetchRecord(home, { id, signature }, cache) {
    try {
      const result = await exec("/bin/sh", loginShellArgs(showPath(home), ["show", id, "--full"]), { on: home.machine });
      if (result.code !== 0) throw new Error(firstLine(result.stderr) || `exit code ${result.code}`);
      if (cache.get(id)?.signature === signature) cache.set(id, { signature, record: parseTaskRecord(result.stdout) });
    } catch (e) {
      this.logError("show", e);
      if (cache.get(id)?.signature === signature) cache.set(id, { signature, record: {}, failedAt: Date.now() });
    }
  }

  toggle(id, cx) {
    toggleId(this.collapsed, id);
    saveSet(localStorage, COLLAPSED_STORE, this.collapsed);
    cx.notify();
  }

  collapseAll(cx) {
    toggleAll(this.sectionIds(), this.collapsed, this.expanded);
    saveSet(localStorage, COLLAPSED_STORE, this.collapsed);
    saveSet(localStorage, EXPANDED_STORE, this.expanded);
    cx.notify();
  }

  sectionIds() {
    return (this.data?.sections ?? []).map((section) => section.id);
  }

  toggleCard(id, cx) {
    toggleId(this.expanded, id);
    saveSet(localStorage, EXPANDED_STORE, this.expanded);
    cx.notify();
  }

  clearSearch(cx) {
    this.searchInput.set_value("");
    this.search = "";
    cx.notify();
  }

  clearFilters(cx) {
    this.repo = ALL_REPOS;
    this.clearSearch(cx);
  }

  chooseRepo(repo, cx) {
    this.repo = repo;
    this.repoOpen = false;
    cx.notify();
  }

  // "/" focuses the search box unless it already has the keyboard; Esc in it clears the text.
  panelKey(e, cx) {
    if (e.key === "/" && !this.searchFocused && !e.modifiers?.control && !e.modifiers?.platform && !e.modifiers?.alt) {
      this.searchInput.focus();
      cx.stop_propagation();
    } else if (e.key === "escape" && this.searchFocused && this.search !== "") {
      this.clearSearch(cx);
      cx.stop_propagation();
    }
  }

  // The text of a card as it shows: the full title and the repo, from the task record when there is one.
  viewOf(row) {
    const record = this.records.get(this.home?.key)?.get(row.itemId)?.record;
    return { title: cardOf(row, record).title, repo: repoOf(row, record) };
  }

  // A click on the refresh button fetches at once; a fetch that is running ignores it.
  refresh(cx) {
    const cache = this.records.get(this.home?.key);
    if (cache) retryFailedRecords(cache);
    this.fetch(cx);
    cx.notify();
  }

  // The dialog: one multi-line text box, Cancel and Send. It runs no timers and no discovery.
  initAsk(cx) {
    this.ask = props().ask;
    this.requestId = newRequestId();
    this.text = "";
    this.sending = false;
    this.failure = null;
    this.input = TextareaState.new({ value: "", rows: 4 });
    this.input.on("change", (_e, cx) => { this.text = this.input.value(); cx.notify(); });
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.handle = cx.focus_handle();
  }

  // The way in for the panel: call this from the discuss button of an expanded card.
  openAskDialog(sectionId, itemId) {
    const home = this.home;
    const ask = { machine: home.machine, folder: home.folder, homeName: home.name, demo: home.demo, sectionId, itemId };
    openOverlay({ mod: "firstmate-bearings", kind: "dialog", width: 420, props: { ask } });
  }

  // Sends one note to a Firstmate. Returns null when the note was sent, else the error text; a failure also shows a toast.
  async deliver({ machine, folder, homeName, demo }, args) {
    if (demo) return null;
    try {
      const result = await exec(inboxPath({ machine, folder }), args, { on: machine });
      if (result.code !== 0) throw new Error(firstLine(result.stderr) || `exit code ${result.code}`);
      return null;
    } catch (e) {
      const error = firstLine(e.message ?? e);
      notify({ title: toFirstmate("Could not send to", homeName), body: error, level: "error" });
      return error;
    }
  }

  send(cx) {
    if (this.sending) return;
    this.sending = true;
    const { sectionId, itemId } = this.ask;
    cx.spawn(async (cx) => this.finishSend(cx, await this.deliver(this.ask, noteArgs(this.requestId, sectionId, itemId, this.text))));
  }

  // After a send: on success the dialog closes (a Discuss send also marks its card icon); on failure it stays open with the error text.
  finishSend(cx, error) {
    this.sending = false;
    this.failure = error;
    if (!error) {
      if (this.ask) setShared(SENT_SHARED_KEY, { key: this.sentKey(this.ask), at: Date.now() });
      closeOverlay(props().overlay);
      return;
    }
    cx.notify();
  }

  sentKey({ sectionId, itemId }) { return `ask ${sectionId} ${itemId}`; }

  // A button of a card: Drop and Stop ask first, the others send at once.
  runAction(action, section, row, cx) {
    const home = this.home;
    const target = { machine: home.machine, folder: home.folder, homeName: home.name, demo: home.demo };
    if (ACTIONS[action].confirm) {
      const confirm = { ...target, action, sectionId: section.id, itemId: row.itemId, title: row.title || row.itemId };
      openOverlay({ mod: "firstmate-bearings", kind: "dialog", width: 380, props: { confirm } });
      return;
    }
    // A second click while the first note is on its way would send the action twice.
    const key = `${action} ${section.id} ${row.itemId}`;
    if (this.pending.has(key)) return;
    this.pending.add(key);
    this.deliver(target, actionArgs(newRequestId(), action, section.id, row.itemId))
      .then((error) => { if (!error) this.flashSent(key, cx); })
      .finally(() => this.pending.delete(key));
  }

  // The Discuss dialog is another copy of this mod, so it reports a send through shared state.
  discussSent(sectionId, itemId) {
    const sent = shared(SENT_SHARED_KEY);
    return sent?.key === this.sentKey({ sectionId, itemId }) && Date.now() - sent.at < SENT_FLASH_MS;
  }

  // The button shows a check for a few seconds after its action was sent.
  flashSent(key, cx) {
    this.sentKeys.add(key);
    cx.notify();
    cx.timer.after(SENT_FLASH_MS, () => { this.sentKeys.delete(key); cx.notify(); });
  }

  // The confirm dialog: "<Action> <title>?" with Cancel and the action.
  initConfirm() {
    this.confirm = props().confirm;
    this.requestId = newRequestId();
    this.sending = false;
    this.failure = null;
  }

  sendConfirmed(cx) {
    if (this.sending) return;
    this.sending = true;
    const { action, sectionId, itemId } = this.confirm;
    cx.spawn(async (cx) => this.finishSend(cx, await this.deliver(this.confirm, actionArgs(this.requestId, action, sectionId, itemId))));
  }

  failureLine(t) {
    return this.failure ? div().pt(10).text_size(12).text_color(t.blocked).child(`Could not send: ${this.failure}`) : null;
  }

  confirmView() {
    const t = theme();
    const { action, title } = this.confirm;
    const label = ACTIONS[action].label;
    return v_flex().id("firstmate-confirm").w_full().min_h(0).p(18).bg(t.popover).text_color(t.foreground)
      .child(div().text_size(14).font_semibold().child(`${label} ${title}?`))
      .children([this.failureLine(t)].filter(Boolean))
      .child(h_flex().pt(20).gap(8).justify_end()
        .child(this.dialogButton(t, "confirm-cancel", "Cancel", false, () => closeOverlay(props().overlay)))
        .child(this.dialogButton(t, "confirm-send", this.sending ? "Sending…" : label, true, (_e, cx) => this.sendConfirmed(cx))));
  }

  askKey(e, cx) {
    if (e.key === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); }
    else if (isSendKey(e)) { this.send(cx); cx.stop_propagation(); }
  }

  // A dialog button: the primary one is filled, the other has an outline.
  dialogButton(t, id, text, primary, run) {
    return h_flex().id(id).h(32).px(14).flex_none().items_center().rounded(8)
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().cursor_pointer()
      .hover((s) => s.opacity(0.88)).on_click(run).child(text);
  }

  askView() {
    const t = theme();
    return v_flex().id("firstmate-ask").track_focus(this.handle).on_key_down((e, cx) => this.askKey(e, cx))
      .w_full().min_h(0).p(18).bg(t.popover).text_color(t.foreground)
      .child(h_flex().items_center().child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().child(discussLabel(this.ask.homeName)))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(div().pt(14).pb(7).text_size(11.5).text_color(t.dim).child("Your note (optional)"))
      .child(Textarea.new(this.input).h(96).px(10).py(8).rounded(9).border_1().border_color(t.accent).bg(t.background).text_size(12.8).text_color(t.foreground))
      .children([this.failureLine(t)].filter(Boolean))
      .child(h_flex().pt(20).gap(8).items_center()
        .child(div().flex_1().min_w(0).text_size(11).text_color(t.dim).child("Enter adds a line. Cmd or Ctrl+Enter sends."))
        .child(this.dialogButton(t, "ask-cancel", "Cancel", false, () => closeOverlay(props().overlay)))
        .child(this.dialogButton(t, "ask-send", this.sending ? "Sending…" : "Send", true, (_e, cx) => this.send(cx))));
  }

  render(cx) {
    if (this.ask) return this.askView();
    if (this.confirm) return this.confirmView();
    const t = theme();
    const homes = this.config.demo ? [DEMO_HOME] : this.discoverHomes(cx);
    const keys = (list) => list.map((h) => h.key).join("|");
    const changed = keys(homes) !== keys(this.homes);
    this.homes = homes;
    if (changed) this.checkAway(cx);
    const home = this.currentHome(homes);
    this.follow(home, cx);
    this.remember(home);

    const body = home ? this.bearingsView(home, t) : this.listView(homes, t);
    return v_flex().id("firstmate-bearings").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background)
      .border_1().border_color(t.border).text_color(t.foreground).text_size(13).child(body);
  }

  // The first page: the mod's icon, what it is, the repo link and one card per Firstmate.
  listView(homes, t) {
    const link = div().id("repo-link").text_size(12).text_color(t.accent).cursor_pointer().hover((s) => s.opacity(0.8))
      .on_click((_e, cx) => cx.open_url(REPO_URL)).child("github.com/chrisggraham/herdr-firstmate-bearings");
    const intro = v_flex().flex_none().px(14).py(12).gap(6)
      .child(h_flex().gap(8).items_center().child(svg("mods/firstmate-bearings/icon.svg").size(18).flex_none().text_color(t.accent))
        .child(div().font_semibold().child("Firstmate Bearings")))
      .child(div().text_size(12).text_color(t.muted).child("Shows what each Firstmate is waiting on and working on."))
      .child(link);
    const cards = homes.map((home) => this.homeCard(home, t));
    const empty = div().px(14).text_size(12).text_color(t.dim).child("No Firstmate is open in any tab");
    return v_flex().flex_1().min_h(0)
      .child(v_flex().id("firstmate-list").flex_1().min_h(0).overflow_y_scrollbar().pb(6)
        .child(intro).children(cards).when(cards.length === 0, (el) => el.child(empty)));
  }

  // A card for one Firstmate: its name, its machine and short counts when a fetch has shown them.
  homeCard(home, t) {
    const counts = this.counts.get(home.key);
    return v_flex().id(`home-${home.key}`).flex_none().mx(10).mt(6).px(10).py(8).gap(3).rounded(8)
      .bg(t.raised).border_l(3).border_color(t.accent).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.pick(home, cx))
      .child(h_flex().gap(8).items_center().child(div().flex_1().min_w(0).truncate().font_semibold().child(home.name))
        .when(this.awayHomes.has(home.key), (el) => el.child(this.pill("away", t.muted, t.hover, "away.svg"))))
      .when(Boolean(home.machine), (el) => el.child(div().min_w(0).truncate().text_size(11).text_color(t.dim).child(home.machine)))
      .when(Boolean(counts), (el) => el.child(div().text_size(11.5).text_color(t.muted).child(counts)));
  }

  bearingsView(home, t) {
    const back = h_flex().id("firstmate-back").size(26).flex_none().items_center().justify_center().rounded(6)
      .text_size(18).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { this.listOpen = true; cx.notify(); }).child("‹");
    const name = div().min_w(0).truncate().font_bold().child(home.name);
    const machine = div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(home.machine ?? "");
    const updated = this.updated ? `updated ${ago(this.updated)}` : "loading…";
    const header = h_flex().h(42).flex_none().px(10).gap(8).items_center().border_b(1).border_color(t.border)
      .child(back).child(name).child(machine)
      .child(this.pill(updated, t.muted, t.hover))
      .child(this.collapseButton(t)).child(this.refreshButton(t));
    const all = this.data?.sections ?? [];
    const view = (row) => this.viewOf(row);
    const options = repoOptions(all, view);
    // A repo that no card has any more (it left the data) stops filtering.
    this.repo = validRepo(this.repo, options);
    const filter = { search: this.search, repo: this.repo };
    const filtering = isFiltering(filter);
    const sections = filterSections(all, filter, view);
    return v_flex().id("firstmate-panel").flex_1().min_h(0).track_focus(this.panelHandle)
      .on_key_down((e, cx) => this.panelKey(e, cx))
      .on_size_change((size, cx) => { if (size.width !== this.width) { this.width = size.width; cx.notify(); } })
      .child(header).child(this.filterRow(options, t))
      .children(filtering ? [this.filterSummaryLine(filterSummary(sections, all), t)] : [])
      .child(v_flex().id("firstmate-sections").flex_1().min_h(0).overflow_y_scrollbar().pb(6)
        .children(this.awayLines(home, t)).children(this.errorLines(t)).children(this.noteLines(t))
        .children(sections.map((section, i) => this.sectionView(section, t, i === 0, filtering))));
  }

  // The search box and the repo select, each half of the panel width.
  filterRow(options, t) {
    const search = h_flex().id("filter-search-box").w_1_2().h(FILTER_HEIGHT).min_w(0).px(8).gap(6).items_center().rounded(6).border_1()
      .border_color(this.searchFocused ? t.accent : t.border).bg(t.raised)
      .child(Input.new(this.searchInput).flex_1().min_w(0).text_size(12).text_color(t.foreground))
      .when(this.search !== "", (el) => el.child(h_flex().id("filter-search-clear").size(16).flex_none().items_center().justify_center().rounded(4)
        .text_size(13).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover)).tooltip("Clear search")
        .on_click((_e, cx) => this.clearSearch(cx)).child("×")));
    return h_flex().id("filter-row").flex_none().px(10).py(6).gap(6).items_center().border_b(1).border_color(t.border)
      .child(search).child(this.repoSelect(options, t));
  }

  // "Showing 3 of 12 · Clear filters", only while a filter is on.
  filterSummaryLine(text, t) {
    return h_flex().id("filter-summary").flex_none().px(12).py(4).gap(4).items_center().text_size(11.5).text_color(t.muted)
      .child(div().child(`${text} ·`))
      .child(div().id("filter-clear").text_color(t.accent).cursor_pointer().hover((s) => s.opacity(0.8))
        .on_click((_e, cx) => this.clearFilters(cx)).child("Clear filters"));
  }

  // The list of the repo select: "All repos" and each repo with its card count. A name wider than the panel is cut.
  // A scroll area can shrink to nothing, so the list keeps its content height up to its cap.
  repoList(options, t) {
    const entries = [{ repo: ALL_REPOS, text: "All repos", count: null }, ...options.map((o) => ({ repo: o.repo, text: o.repo, count: o.count }))];
    return v_flex().id("filter-repo-list").track_focus(this.repoListFocus).flex_none().mt(4).p(4).gap(2).min_w(REPO_LIST_MIN_WIDTH).max_w(Math.max(REPO_LIST_MIN_WIDTH, (this.width ?? DEFAULT_PANEL_WIDTH) - 20))
      .max_h(REPO_LIST_MAX_HEIGHT).overflow_y_scrollbar().rounded(8).border_1().border_color(t.border).bg(t.popover).shadow_md()
      .children(entries.map((entry, i) => h_flex().id(`filter-repo-${i}`).px(8).py(5).gap(8).items_center().rounded(5).cursor_pointer()
        .hover((s) => s.bg(t.hover)).bg(entry.repo === this.repo ? t.hover : t.popover)
        .on_click((_e, cx) => this.chooseRepo(entry.repo, cx))
        .child(div().flex_1().min_w(0).truncate().text_size(12).child(entry.text))
        .when(entry.count !== null, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(String(entry.count))))));
  }

  // The repo select: a trigger with the chosen repo cut to the box, and a list of "All repos" and each repo with its card count.
  repoSelect(options, t) {
    const label = this.repo === ALL_REPOS ? "All repos" : this.repo;
    const trigger = h_flex().id("filter-repo-trigger").w_full().h(FILTER_HEIGHT).px(8).gap(6).items_center().rounded(6).border_1()
      .border_color(this.repoOpen ? t.accent : t.border).bg(t.raised).cursor_pointer().hover((s) => s.bg(t.hover)).track_focus(this.repoTriggerFocus)
      .tooltip(label)
      .child(div().flex_1().min_w(0).truncate().text_size(12).child(label))
      .child(svg("mods/workspace-chrome/chevron-down.svg").size(11).flex_none().text_color(t.dim));
    return div().w_1_2().min_w(0).child(Select.new("filter-repo").accessibility_label("Repo").open(this.repoOpen)
      .track_focus(this.repoTriggerFocus).content_focus_handle(this.repoListFocus)
      .on_open_change((open, cx) => { this.repoOpen = open; cx.notify(); })
      .child(Popup.new("filter-repo-popup", trigger).anchor("bottom_left").when(this.repoOpen, (el) => el.content(this.repoList(options, t)))));
  }

  // A calm card while the Firstmate is in away mode. Data from before stays under it.
  awayLines(home, t) {
    if (!this.away) return [];
    const stale = this.updated ? `Showing data from ${ago(this.updated)}.` : "";
    return [v_flex().flex_none().mx(10).mt(8).px(10).py(8).gap(3).rounded(8).bg(t.raised)
      .child(div().text_size(12.5).font_medium().child(`Firstmate (${home.name}) is in away mode. Bearings shows again after it returns.`))
      .when(Boolean(stale), (el) => el.child(div().text_size(11.5).text_color(t.muted).child(stale)))];
  }

  // A small rounded label: text in a color on a faint tint of the same color.
  pill(text, color, background, icon) {
    return div().flex_none().px(6).h(18).flex().items_center().gap(3).rounded(5).bg(background).text_size(10.5).font_semibold().text_color(color)
      .when(icon, (el) => el.child(svg(`mods/firstmate-bearings/${icon}`).size(10).flex_none().text_color(color))).child(text);
  }

  statusPill(status, t) {
    const color = t[status.tone] ?? t.muted;
    return this.pill(status.text, color, color + PILL_ALPHA);
  }

  // The spinner shows while a fetch runs.
  refreshButton(t) {
    const busy = this.running !== null;
    const icon = busy ? svg("mods/workspace-chrome/spinner.svg").spin(900) : svg("mods/firstmate-bearings/refresh.svg");
    return h_flex().id("firstmate-refresh").size(26).flex_none().items_center().justify_center().rounded(6)
      .cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.refresh(cx))
      .child(icon.size(14).flex_none().text_color(busy ? t.working : t.foreground));
  }

  // Closes every section and card; when all are closed, opens every section.
  collapseButton(t) {
    const ids = this.sectionIds();
    const expand = ids.length > 0 && allClosed(ids, this.collapsed);
    const label = expand ? "Expand all" : "Collapse all";
    return h_flex().id("firstmate-collapse-all").size(26).flex_none().items_center().justify_center().rounded(6)
      .cursor_pointer().hover((s) => s.bg(t.hover)).tooltip(label).on_click((_e, cx) => this.collapseAll(cx))
      .child(svg(`mods/firstmate-bearings/${expand ? "expand-all" : "collapse-all"}.svg`).size(14).flex_none().text_color(t.foreground));
  }

  errorLines(t) {
    if (!this.error) return [];
    const stale = this.updated ? ` (showing data from ${ago(this.updated)})` : "";
    return [div().px(14).py(6).text_size(12).text_color(t.blocked).child(`Refresh failed: ${this.error}${stale}`)];
  }

  noteLines(t) {
    const texts = [this.data?.unsupported].filter(Boolean);
    return texts.map((text) => div().px(14).py(6).text_size(12).text_color(t.muted).child(text));
  }

  // A section header is a plain line, not a card: a divider above it, a bold title in the section's
  // accent color and a count pill in the same color.
  sectionView(section, t, first, filtering) {
    const open = !this.collapsed.has(section.id);
    const accent = t[section.tone] ?? t.muted;
    const header = h_flex().id(`section-${section.id}`).h(36).flex_none().mx(12).mt(14).pt(10).gap(7).items_center()
      .when(!first, (el) => el.border_t(1).border_color(t.border))
      .cursor_pointer().hover((s) => s.opacity(0.85)).on_click((_e, cx) => this.toggle(section.id, cx))
      .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(13).flex_none().text_color(accent))
      .child(div().flex_1().min_w(0).truncate().text_size(14).font_bold().text_color(accent).child(section.title))
      .child(this.pill(filtering ? `${section.rows.length} of ${section.total}` : String(section.count), accent, accent + PILL_ALPHA));
    const rows = open ? section.rows.map((row) => this.rowView(section, row, row.index, t)) : [];
    return v_flex().flex_none().child(header).children(rows);
  }

  // A card has a bar in its section's color and two lines. Line 1 is the title (one line cut to the width, wrapped in full when opened)
  // and the status pill; a click on it opens or closes the card. Line 2 is the repo and the PR chip on the left
  // and the action buttons on the right; a click on it only runs an action. The opened part below holds the badges, the detail,
  // the long texts and the other link chips.
  rowView(section, row, index, t) {
    const id = `${section.id}-${index}-${row.title}`;
    const open = this.expanded.has(id);
    const entry = this.records.get(this.home.key)?.get(row.itemId);
    const card = cardOf(row, entry?.record);
    const typed = typedFields(card.fields, Date.now());
    const prLink = row.pr ? { url: row.url, label: row.pr.label, isPr: true } : typed.links.find((link) => link.isPr);
    const otherLinks = typed.links.filter((link) => link !== prLink && link.url !== row.url);
    const title = div().flex_1().min_w(0).text_size(12.5).line_height("17px").font_medium().text_color(row.flagged ? t.blocked : t.foreground)
      .when(!open, (el) => el.truncate()).child(card.title);
    const top = h_flex().id(`row-${id}`).gap(8).items_start().cursor_pointer().on_click((_e, cx) => this.toggleCard(id, cx))
      .child(title).when(Boolean(row.status), (el) => el.child(this.statusPill(row.status, t)));
    const view = v_flex().flex_none().mx(10).mt(6).px(10).py(6).gap(3).rounded(8)
      .bg(t.raised).border_l(3).border_color(t[section.tone] ?? t.muted).child(top).child(this.secondLine(section, row, id, repoOf(row, entry?.record), prLink, t));
    return view.children(open ? this.openedRows(row, typed, otherLinks, entry, id, t) : []);
  }

  // The part of an opened card below the two lines: a divider, then all the badges, the detail, the long texts, the other link chips.
  openedRows(row, typed, otherLinks, entry, id, t) {
    const links = otherLinks.map((link, i) => this.linkChip(link, `${id}-${i}`, t));
    return [
      div().h(1).my(2).bg(t.border),
      ...this.fieldRows({ badges: typed.badges, texts: typed.texts }, t, row.detail),
      ...(entry?.failedAt !== undefined ? [div().text_size(10.5).text_color(t.dim).child("Details unavailable")] : []),
      ...(links.length > 0 ? [h_flex().flex_wrap().gap(4).items_center().mt(3).children(links)] : []),
    ];
  }

  // Line 2: the repo and the PR chip on the left, no wrap; all the action buttons then Discuss on the right.
  secondLine(section, row, id, repo, prLink, t) {
    const discuss = h_flex().id(`ask-${id}`).size(22).flex_none().items_center().justify_center().rounded(6)
      .text_color(t.muted).cursor_pointer().hover((s) => s.text_color(t.accent).bg(t.hover)).tooltip(discussLabel(this.home.name))
      .on_click((_e, cx) => { cx.stop_propagation(); this.openAskDialog(section.id, row.itemId); })
      .child(svg(`mods/firstmate-bearings/${this.discussSent(section.id, row.itemId) ? "action-done.svg" : "ask.svg"}`).size(13).flex_none());
    const buttons = actionsFor(section.id, row).map((action) => this.actionButton(action, section, row, id, t));
    const left = h_flex().flex_1().min_w(0).overflow_hidden().gap(4).items_center()
      .children([repo && this.repoLabel(repo, t), prLink && this.linkChip(prLink, `${id}-pr`, t)].filter(Boolean));
    return h_flex().gap(6).items_center().child(left)
      .child(h_flex().gap(2).items_center().flex_none().children(buttons).child(discuss));
  }

  // The muted repo name with the git-branch icon.
  repoLabel(repo, t) {
    return h_flex().flex_none().gap(4).items_center()
      .child(svg("mods/workspace-chrome/git-branch.svg").size(11).flex_none().text_color(t.dim))
      .child(div().text_size(11).text_color(t.dim).child(repo));
  }

  // A chip for a URL, like the PR chip: a pull request has the git-compare icon, any other link a link icon.
  linkChip({ url, label, isPr }, id, t) {
    const icon = isPr ? "mods/workspace-chrome/git-compare.svg" : "mods/firstmate-bearings/link.svg";
    return h_flex().id(`link-${id}`).flex_none().max_w(200).h(18).px(6).gap(4).items_center().rounded(5).bg(t.accent + PILL_ALPHA)
      .text_size(10.5).font_semibold().text_color(t.accent).cursor_pointer().hover((s) => s.bg(t.accent + CHIP_HOVER_ALPHA))
      .tooltip(url).on_click((_e, cx) => { cx.stop_propagation(); cx.open_url(url); })
      .child(svg(icon).size(11).flex_none()).child(div().min_w(0).truncate().child(label));
  }

  // A small icon button like Discuss: muted icon, accent on hover, the plain action name as tooltip.
  actionButton(action, section, row, id, t) {
    const { label, icon } = ACTIONS[action];
    const sentNow = this.sentKeys.has(`${action} ${section.id} ${row.itemId}`);
    return h_flex().id(`${action}-${id}`).size(22).flex_none().items_center().justify_center().rounded(6)
      .text_color(sentNow ? t.accent : t.muted).cursor_pointer().hover((s) => s.text_color(t.accent).bg(t.hover)).tooltip(sentNow ? "Sent" : label)
      .on_click((_e, cx) => { cx.stop_propagation(); this.runAction(action, section, row, cx); })
      .child(svg(`mods/firstmate-bearings/${sentNow ? "action-done.svg" : icon}`).size(13).flex_none());
  }

  // The fields of an opened card by type: one wrapping row of all the badges, then the detail, then each long text
  // under a small muted label. Links are below them.
  fieldRows({ badges, texts }, t, detail) {
    const row = badges.length > 0
      ? [h_flex().flex_wrap().gap(4).py(3).children(badges.map((badge, i) => this.badge(badge, i, t)))]
      : [];
    const description = detail ? [div().text_size(11).text_color(t.muted).child(detail)] : [];
    return [...row, ...description, ...texts.map((text, i) => this.textField(text, i, t))];
  }

  // A small rounded badge with a subtle background: the key as a dim prefix, then the value. A date shows its full date as tooltip.
  badge({ prefix, text, tip }, index, t) {
    return h_flex().id(`badge-${index}`).h(18).px(6).gap(4).items_center().rounded(5).bg(t.hover).text_size(10.5)
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .when(Boolean(prefix), (el) => el.child(div().text_color(t.dim).child(prefix)))
      .child(div().text_color(t.muted).child(text));
  }

  // A long text: a small uppercase dim label above its value, which wraps.
  textField({ label, value }, index, t) {
    return v_flex().gap(1).py(3)
      .child(div().text_size(10).font_semibold().text_color(t.dim).child(labelOf(label).toUpperCase()))
      .child(this.fieldValue(value, index, t));
  }

  // A field value: any http(s) URL in it is a link that opens in the browser; the rest is plain text.
  fieldValue(value, index, t) {
    const segments = splitUrls(value);
    const box = v_flex().flex_1().min_w(0).text_size(11.5).text_color(t.muted);
    if (!segments.some((s) => s.url)) return box.child(String(value));
    return box.children(segments.map((s, i) => s.url
      ? div().id(`url-${index}-${i}`).text_color(t.accent).cursor_pointer().hover((el) => el.opacity(0.7))
          .on_click((_e, cx) => { cx.stop_propagation(); cx.open_url(s.url); }).child(s.text)
      : div().child(s.text)));
  }
}
