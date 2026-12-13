# Firstmate Bearings

A sidebar panel for [Firstmate](https://github.com/kunchenguid/firstmate), the open-source supervisor that runs a team of coding agents. It shows your Firstmate's work in progress, open PRs and the decisions that wait on you.

![Firstmate Bearings](preview.png)

This recipe builds the mod, or installs it from this repo, for a Herdr agent.

## What you see

A **Firstmate** button in the tab bar opens a sidebar panel. The panel lists open Firstmates, then shows the picked one's bearings: a header (back arrow, name, "updated Ns ago", Collapse all, refresh), then six collapsible sections with counts.

## How it behaves

- Candidates are the folders of all open panes in all spaces, with the machine of each pane's space. Mod panes and empty folders are skipped.
- A candidate is a Firstmate home when `test -x <folder>/bin/fm-bearings-snapshot.sh` exits 0 on its machine. The result is cached per machine and folder.
- Only the picked Firstmate is fetched, right away and then every 30 seconds: `exec("<home>/bin/fm-bearings-snapshot.sh", ["--json"], {on: machine})`. One run at a time.
- The schema must be `fm-bearings.v1`; anything else shows "Unsupported bearings version (got X)".
- The PR chip of a PR row calls `cx.open_url(url)`.

## Built from

- `mods/firstmate-bearings/homes.js`: candidates, dedupe and names. No Herdr calls.
- `mods/firstmate-bearings/bearings.js`: parse, schema check and sections. No Herdr calls.
- `mods/firstmate-bearings/main.js`: the view, the picker (picks kept per space in `localStorage`), timers and `exec`.
- `mod.json`: `{"place": "none", "title": "Firstmate Bearings", "version": "0.1.0", "herdr_version": "0.1.21"}`.

## Install into the user's Herdr

1. Warn the user: this mod runs a program (`bin/fm-bearings-snapshot.sh`) on their machines. Continue only if they agree.
2. Put `mods/firstmate-bearings` in `~/.config/herdr-app/mods/`.
3. If the user has their own tab bar and layout, edit them. If they use Herdr's stock ones, first run `herdr-app do layout.clone '{"name":"main","as":"main-firstmate"}'` and `herdr-app do mod.clone '{"name":"tabs","as":"tabs-firstmate"}'`, then edit the copies.
4. In the layout, add this block to the `panel-body` stack: `{"id": "firstmate-bearings", "type": "block", "content": {"mod": "firstmate-bearings"}}`.
5. In the tab-bar mod, add a line like Herdr's Files button: `panelButton("firstmate-bearings", "Firstmate", "mods/firstmate-bearings/icon.svg")`.

## Watch out

- A Firstmate with no pane in its home folder is not found.
- Open or closed state of the panel is the tab bar's, not the mod's. The tab bar remembers it per space only for ids in the shared `workspace.panels` list. The mod appends `firstmate-bearings` to that list when the panel first loads, and removes nothing. If the panel still closes when you return to a space, add `"firstmate-bearings"` to `workspace.panels` in `shared.json` in the Herdr config folder, with Herdr closed.
- The panel is one panel for the whole window, shown or hidden per space. The tab bar has no setting to keep it open in every space like the left sidebar.
- The mod reads only `state/.afk` (away mode) from a Firstmate's `state/`, never `data/`, and never uses the snapshot's `home` field.

## Done when

- `herdr-app check mods/firstmate-bearings` passes and `node --test` passes.
- From a tab with no Firstmate, the panel lists the open Firstmates.
- Picking one shows its bearings within 5 seconds without changing the tab.
- Closing every tab of a Firstmate removes it from the list.
- With the Firstmate's machine disconnected, the last data stays, marked stale, with an error line.
- After a Herdr restart, each space shows the same Firstmate as before.
- A space with a pane in a Firstmate home shows that Firstmate. A space without one shows the Firstmate last picked there, else the last viewed.
