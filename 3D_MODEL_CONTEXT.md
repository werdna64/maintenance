# 3D Building Model – context for MaintDB

_Last updated: 28 Nov 2026_

What the 3D building model is, where it lives, and how it connects to this app. MaintDB is a static PWA on GitHub Pages with **Firebase Auth + Firestore** (no SQL, no server of its own). The app-side integration is already built – see README → "3D model integration". This file covers the model side and what is still to do.

## 1. What the 3D model is

An interactive three.js model of **Leonardo Hotel Sheffield**: 12 levels (Basement, Lower Ground, Ground, 1–9), ~580 spaces, 259 bedrooms, plant rooms, the LG switch room with its distribution boards, AC condensers, doors and fire zones.

- One self-contained page, `index.html` (~1.2 MB): three.js and all building data inlined, **no network requests**.
- Tap a space → info panel. Fitted-out spaces and every bedroom have a **close-up view** with tappable items (lamps, WC, TV, distribution boards…).
- Tapping an item opens an asset sheet with a **Log a job** button that deep-links into MaintDB.
- Distribution boards show their circuit chart laid out like the board, with red ON / green OFF breaker flags.

## 2. Where everything lives

| Thing | Location | Visibility |
| --- | --- | --- |
| Model source + built page | GitHub `werdna64/themodel` (`main`) | **Private** |
| Live model | `https://themodel-b4w.pages.dev` – Cloudflare Pages, auto-deploys on push to `main` | Behind **Cloudflare Access** (emailed one-time code, allow-list) |
| MaintDB | GitHub `werdna64/maintenance` → `https://werdna64.github.io/maintenance/` | **Public** repo and site; data in Firestore behind Firebase Auth |
| Circuit register (interim) | Claude Sheets "Leonardo Sheffield – Circuit Register" | Private |
| Integration brief (background) | Claude Doc "3D Hotel Model ↔ Maintenance Tracker – Integration Brief" – written before MaintDB's Firestore design was known; its SQL is superseded by this file and the README | Private |

`werdna64/themodel` layout: `index.html` (built model) · `build.sh` (rebuilds it) · `src/hotel.py`, `src/build.py` (geometry, fixtures, boards → `src/out/viewer_data.json`) · `src/viewer.html` (viewer, panels, Log-a-job link) · `src/make_html.py` (assembles `index.html`, stamps "Model updated <date>") · `src/three_bundle.js`.

## 3. Security rules for this repo

- **Never copy the model, `viewer_data.json`, floor geometry or screenshots of plant/switch rooms into this repo.** It and its Pages site are public; the model shows the hotel layout, plant and switch rooms, CCTV positions and fire routes.
- `assets.json` from the model is fine to pass to `scripts/sync-assets.js` locally, but **do not commit it** here (it lists rooms and equipment locations). Add it to `.gitignore` if it is ever placed in the repo folder.
- Linking **to** the model is fine: its URL goes in ⚙ Settings → Site → **3D model link**. Cloudflare Access controls who gets in; staff are managed in Cloudflare Zero Trust → Access controls → Policies → **Hotel staff**.
- `serviceAccountKey.json` must never be committed (already git-ignored).

## 4. Status

| Piece | MaintDB (this repo) | 3D model (`themodel`) |
| --- | --- | --- |
| Deep link `?new=1&asset=…&floor&location&name&source=3d-model` with fallback | **Done** (app.js deep-link handler) | **Done** — sends `new, site, floor, location, name, asset, source`; `asset` is now the unique `assetKey`, `name` the display label |
| `assets` collection keyed by `assetKey` | **Done** (rules + `scripts/sync-assets.js`) | **Done** — every tappable item carries `userData.assetKey` (`assetKeyFor()` in `src/viewer.html`); **Export assets.json** link in the side panel (also `window.exportAssets()`) produces the file for `scripts/sync-assets.js`. Verified in a real headless-Chromium run (13,080 unique keys after the upstream columns/paving work, zero collisions). `FLOOR_TO_AREA`'s guess-table is gone — MaintDB now stores the model's own `floorLevel`/`floorName`/`kind`/`zone` directly (see section 5), so there's nothing left to check for a mismatch |
| Job numbers `SHF-000123` | **Done** (`counters/jobs` transaction; prefix in Settings → Site) | n/a |
| "3D Model" tile on Home | **Done** – needs the URL pasted into Settings → Site → 3D model link | Live at `https://themodel-b4w.pages.dev` |
| Circuits / breakers, supply tracing | Not started | Board charts exist in the model; register in Claude Sheets |
| Live open-job status in the model | **Done** — room-level "Open jobs" colour-by mode, reading Firestore directly (section 10) | n/a |
| Asset picker in MaintDB's own job sheet | **Done** — New Job wizard, the single-page job sheet, and Report a problem all have an optional **Item** field scoped to the selected room, fed from the synced `assets` collection (see README's "3D model integration"). This is what section 9/10 below call "closing the asset-key gap" — a job logged the normal way (not via the model's deep link) can now carry an `assetKey` too, so the live-status view isn't limited to model-originated jobs only | n/a |

## 5. Contract the model must meet (from README)

**Deep link** (model → app):

```
https://werdna64.github.io/maintenance/?new=1
  &asset=SHF.5.R505.BED.LAMP-L
  &source=3d-model
  &floor=Fifth
  &location=Room 505
  &name=Bedside lamp (left)
```

**`assets.json`** (model export → `node scripts/sync-assets.js path/to/assets.json`): a JSON array of

```json
{ "assetKey": "SHF.5.R505.BEDSIDE-LAMP-L", "floorLevel": 5, "floorName": "5th Floor", "room": "505", "kind": "room", "zone": null, "name": "Bedside lamp (left)", "type": "lamp", "parentKey": null }
```

**The model carries a version** (28/11). `VERSION` at the model repo's root holds `{version, stage}` on
MaintDB's scheme — 0.1.x pre-release, 0.2.x beta, 1.0.0+ release — but as its own number, since the two
diverge constantly. The model's build adds the short commit and the build time itself, and stamps all four
into the export as a `model` object. `sync-assets.js` records it as `config.modelBuild`, and Settings → Site
shows "Assets last synced from model v0.1.0 …" under the 3D model link. A changed asset key therefore has a
version behind it rather than only a file date — which matters, because the per-floor riser rename on 28/11
moved the location segment of every riser key.

**`parentKey` and `type: "component"` are now in use** (28/11). A child asset's key is its parent's key plus
its own short code, it carries no geometry of its own, and it is shown on the parent rather than separately in
the model. `sync-assets.js` already stores `parentKey`, and `assetKey` is the Firestore document id, so parents
and children can arrive in any order.

One thing to watch: `sync-assets.js` builds `config.itemTypes` from each asset's **`name`**, not its `type`.
Naming components after their make and model therefore puts every distinct model number into the Settings
"Item faults" picker, and leaves obsolete ones there after kit is replaced. Prefer a generic function as the
asset name — "Launch amplifier", "8-way tap" — and keep make, model and serial in the note.

**Dev backend — tried, then dropped (28 Nov 2026).** Both repos briefly
had a `?devBackend=1` switch (`connectToDevBackendIfRequested()` in
`db.js`, the matching `DEV_BACKEND`/`DEV_STATE` logic in
`src/viewer.html`) meant to point the real, deployed app/model at a
persistent Firestore emulator on a home-LAN box behind a Cloudflare
Tunnel, so testers could use realistic data without touching live
Firestore or its quota. It included a careful three-state design (off /
unconfigured / on) specifically so a request that couldn't be honoured
would warn loudly rather than silently fall back to live — worth
remembering if anything like this comes up again.

It was never actually deployed (the tunnel/hostnames stayed `null` on
both sides throughout), and Andrew decided to drop the plan once the
Firebase project moved to the Blaze billing plan — the quota pressure
that motivated it is gone, and with only Andrew and Duncan using
MaintDB today, "a tester's test data mixing with real records" isn't a
live concern either. Removed from both repos: the switch itself, the
`docker/dev-emulator/`+`cloudflared/` scaffolding and job-sample
scripts in this repo, and the equivalent pieces on the model side.
`npm run emulators` (the single-person, ad hoc local emulator, unrelated
to any of this) stays — see README's "Local emulator" section.

This matters more in MaintDB than in the model. The model only reads;
`db.js` writes jobs, and a job written to live while you believed you
were on the emulator is not something you can tell by looking.

**Breakers are not assets, by decision (19 Nov 2026).** Nobody raises a
maintenance job against a breaker -- the fault is in what it feeds --
and twenty ways per board would flood the Item Faults picker with
entries no one would ever choose. What is useful is the *relationship*,
so the model keeps a `SUPPLY` table read in both directions: an item's
sheet shows "Supplied from [board] - way N", and that board's chart
shows "serves [item]" on the matching way, each jumping to the other.
Jobs that genuinely are board-level (a missing way label, an EICR
remedial) go against the board, which is already an asset. Per-circuit
testing belongs in the circuit register, not here.

**The export carries the floor list (24 Nov 2026).** `assets.json` is now
`{ "floors": [{level, name}], "assets": [...] }` rather than a bare array
of assets. `sync-assets.js` accepts both shapes, so a half-deployed pair
is safe, and prefers `data.floors` for `config.floors`.

This exists because MaintDB used to infer its floors from whatever
assets turned up, which meant **a floor nobody had catalogued yet simply
did not exist**. The basement was invisible: 23 spaces including a
generator room, a substation and a sprinkler room, and not one asset,
because no basement space is in `FIT_OUT` so nothing inside is drawn as
an item. A floor is a place, not a consequence of its contents — and you
need to be able to log "car park light out, level -2" before anyone has
listed a light.

The tempting fix was to put a token clickable in the basement so the
floor appeared. Don't: it lands in the Item Faults picker as a
meaningless entry, and it only holds until the next empty floor.

**Item naming rules** (model side, agreed 18 Nov 2026). MaintDB builds
its Item Faults picker from the distinct `name` values in `assets.json`,
so every spelling variant the model invents becomes another entry in
that picker. Three rules keep it honest:

1. **One word per fixture.** A basin is a `Basin` whether it is wall
   hung or sat on a vanity; a socket is a `Socket` wherever it is. If
   the qualifier only records which *room type* you are in, drop it --
   the model already shows you which room you are looking at.
2. **A qualifier exists only to tell two of the same thing apart in the
   same space.** `Window (Duke Lane side)` and `Window (Eyre Street
   side)` earn their brackets because the corner rooms have both; every
   other room just has a `Window`. Qualifiers are lower case.
3. **Qualifiers are absolute, never relative.** Naming something by what
   happens to be next to it multiplies with the room handing. Bedside
   items are `(left)` and `(right)`, **as seen standing at the foot of
   the bed looking at the headboard** -- stated on the asset sheet in
   the model, because a convention nobody can see is not a convention.
   Note that **left is not a synonym for window side**: the hotel's
   mirrored room pairs mean the left lamp is the window-side one in
   roughly half the rooms and the bathroom-side one in the rest.

Vocabulary is shared with MaintDB's own common-issue wording -- that is
why the model says `Toilet` and not `WC`. If one side renames a fixture,
the other should follow, and `scripts/sync-assets.js` prunes
`config.itemTypes` so the old spelling drops out of the picker on the
next sync.

- `assetKey` format: `SHF.<FLOOR>.<LOCATION>[.<ZONE>].<ITEM>[-N]`, upper case, dot-separated, never reused. Floors `B`, `LG`, `G`, `1`–`9`, `ROOF`. Examples: `SHF.5.R505.BATH.EXTRACT`, `SHF.LG.SWITCH-ROOM.DB-HF`.
- **`floorLevel`/`floorName` are the model's own values, straight from each floor object** (`f.level`/`f.name` in `src/viewer.html`) — MaintDB no longer keeps a separately hand-typed "Area" list to match against. The old `FLOOR_TO_AREA` guess-table is gone entirely. `scripts/sync-assets.js` keeps MaintDB's Settings → Floors and the Item Faults picker's item-type list (`config.itemTypes`, from the distinct `name` values seen) in step automatically — nothing to reconcile by hand before a sync.
- `kind` is the model's own space kind (`room`/`corridor`/`plant`/`store`/...), `zone` its zone/wing grouping where it has one. Neither is used by the app yet, stored for later.
- `room` still has to be a stable string per physical space/room (its number, or a name for non-numbered spaces) — that part is unchanged.
- `active` is managed by the sync script; the model does not send it.

## 6. Open questions

1. ~~Area/Room naming matching exactly~~ — resolved; see `floorLevel`/`floorName` above. This is no longer a thing to check before syncing.
2. ~~Should breakers become assets?~~ — resolved 28/11. **No for breakers, yes for kit inside an enclosure.**
   The line is whether the thing is separately serviceable and replaceable: an amplifier, tap, splitter or
   filter sitting in a distribution enclosure gets its own asset, because it fails on its own, gets swapped on
   its own and is worth a job of its own. A breaker on a board does not — it stays part of the board's
   schedule, which the model already carries and renders. Circuit tracing remains a separate future data model.
3. ~~Which department should "3D Model" jobs map to?~~ — resolved 28/11.
   **Maintenance (3d model)**, a real entry in Settings → Departments (added to
   both the default seed list and the live project's `config.departments`).
   `DEEP_LINK_SOURCE_MAP` in `app.js` maps the deep link's `source=3d-model`
   to it directly, so a job logged from the model gets this department
   automatically rather than landing with none.
4. **How should authentication and roles change as the model and the database cooperate more?** (raised
   28/11, nothing decided.)

   The root of it is structural, not an auth problem: **the model has no identity because it is on a
   different origin, and it is on a different origin because the hotel layout cannot live in this public
   repo.** Anonymous sign-in is the workaround for having a second client that cannot share MaintDB's
   session. Every read rule here is `allow read: if signedIn()`, and `signedIn()` is `request.auth != null`,
   which an anonymous sign-in satisfies — so the model reads `jobs` without being anyone in particular.
   That is tolerable while the model only reads one collection and writes nothing. It stops being tolerable
   in any of the directions this is likely to grow:

   - **More to show** — PPM dates, last service, job history for the tapped item. All reads, but each new
     collection has to be opened to anonymous, so the gate widens one rule at a time.
   - **Acting in the model** — logging the job in the model instead of handing it to MaintDB, or ticking off
     a PPM while standing in the riser. Needs a real role; the honesty rules in `firestore.rules` would
     reject anonymous, by design.
   - **Per-person views** — "my open jobs". Needs to know who you are.
   - **Pushing the asset sync** from the model rather than running `sync-assets.js` with a service account.

   Three coherent directions, in increasing order of commitment:

   1. **The model stays a read-only viewer** and hands off every write. Cheapest, and honest if the division
      is that the model shows and MaintDB acts. Cost: `signedIn()` stays the read gate, and nothing
      per-person is ever possible.
   2. **The model gets its own real sign-in** — same project, same accounts, same `/users/{uid}` roles. Then
      `signedIn()` means a real person, the existing role machinery works untouched, and writes become
      possible. Cost: a second login to get through, on top of Cloudflare Access.
   3. **MaintDB serves the model** — same origin, one session, shared auth, and the origin problem in
      section 7 disappears outright. The one that makes everything else simple, but it means serving the
      model from the repo that serves MaintDB, and **this repo is public**, so it is only possible if MaintDB
      moves to a private host first.

   **Two cheap moves that cost nothing now and stop the gate widening**, whichever direction is chosen:
   add an `isStaff()` helper — signed in *and* holding a real profile — and use it for every new collection,
   leaving `jobs` on `signedIn()` as a single visible, documented exception rather than the default
   everything inherits. And settle whether the model will ever write, because that question decides the rest.

   **Two constraints worth knowing before designing anything.** A Firestore read is all-or-nothing per
   document, so the model cannot be granted "jobs, but only room and status" — if the read surface grows
   without the model being trusted, the shape is a denormalised model-view collection (room, status, a count)
   written by a Cloud Function and readable with weaker auth, while the real collections stay staff-only.
   And nothing secret can be baked into the model's `index.html`, because that file is also published as a
   Claude artifact. (The artifact copy cannot reach Firestore at all — see section 9 — so it is not a live
   read path, but it is a copy of the file.)

## 7. One tab, not a new one per tap (BOTH SIDES DONE — 28 Nov 2026)

Each "Log a job" click currently opens the deep link with an unnamed
target (e.g. `window.open(url, '_blank')` or a plain `<a target="_blank">`),
so every tap spawns a brand-new tab/window – a fresh full page load
(Firebase init, all Firestore listeners reconnecting) and a pile of
abandoned tabs after a few taps. Two independent model-side fixes,
either is worth doing, both together is the real cure:

**Quick fix – reuse one tab:** give `window.open` a fixed target name
instead of `_blank`, and keep the returned handle around:
```js
let maintdbWin = null;
function logJob(url){
  if(maintdbWin && !maintdbWin.closed){ maintdbWin.location.href = url; maintdbWin.focus(); }
  else { maintdbWin = window.open(url, 'maintdb-logjob'); }
}
```
Still a full page reload per tap, but only ever one tab.

**Better fix – skip the reload entirely:** MaintDB now also listens for
a `postMessage` on that same reused window, so a second/third tap on a
different item doesn't reload it at all – the wizard just resets and
re-prefills for the new item, same as a fresh deep link would, in
under a second:
```js
let maintdbWin = null;
function logJob({ asset, floor, location, name, source }){
  const payload = { type: 'maintdb:logJob', asset, floor, location, name, source };
  if(maintdbWin && !maintdbWin.closed){
    maintdbWin.postMessage(payload, 'https://werdna64.github.io');
    maintdbWin.focus();
  } else {
    const url = new URL('https://werdna64.github.io/maintenance/');
    url.searchParams.set('new', '1');
    Object.entries(payload).forEach(([k,v]) => { if(k !== 'type' && v) url.searchParams.set(k, v); });
    maintdbWin = window.open(url, 'maintdb-logjob');
  }
}
```
MaintDB only accepts a message whose `event.origin` matches whatever's
set in Settings → Site → 3D model link (`https://themodel-b4w.pages.dev`)
– nothing arrives until that field is filled in, and nothing from any
other origin is ever accepted. `type` must be exactly `maintdb:logJob`;
the other fields are the same `asset`/`floor`/`location`/`name`/`source`
as the URL link, just as object properties instead of query params.

Each message applies independently and immediately replaces whatever
was on screen in that tab – there's no "are you sure" if someone had
started typing a note for the previous item and then taps a different
one; that's deliberate (the whole point is tapping through several
items quickly), so keep that in mind if it ever feels like it's
discarding something you expected to keep.

### Both sides landed (28 Nov 2026)

The model side is done: `window.open` takes the fixed target name `maintdb-logjob`, the handle is kept in
`maintdbWin`, and once that tab exists a `postMessage` of type `maintdb:logJob` re-fills it with no reload at
all. `jobFields()` factors out the payload so the first open and later posts build identical fields. MaintDB
accepts the message only from the origin in Settings → Site → 3D model link, only that exact type, and holds
a message that arrives before config and rooms have loaded.

**One gap left, and it is a silent one.** `trustedModelOrigin()` returns null when that Settings field is
blank, and the listener drops everything. So the reuse engages only when the model is served from exactly
that origin. From any other origin the first tap still works, because it is a plain URL — but the second
posts a message that is dropped, and `logJob()` has no fallback: `maintdbWin` is open and not closed, so it
never reopens. The user sees a focused tab still showing the previous job and nothing in the console.
Closing it needs an acknowledgement from MaintDB and a short timeout in `logJob()` that falls back to
`window.open` if none arrives. Spans both repos; not done.

## 8. Next steps

- **Model side — done:** `assetKey` on every tappable item, `asset=<key>`/`name=<label>` both sent in the Log-a-job link, an **Export assets.json** link in the side panel, and the room-level "Open jobs" live status view (section 10). Still open: reuse one tab via a named `window.open` target and/or `postMessage` (section 7) – the MaintDB side of that is already live, the model side isn't wired up yet.
- **MaintDB side — done:** the Area/Floor schema mismatch is resolved (section 5), the sync script is diff-based and safe to re-run, and the Asset picker closing the "assetKey gap" (sections 9/10) is built. Next real decision on this side is section 10's item-level work (per-item job lists, a floor work list) now that the gap it was blocked on is closed.

## 9. Live status – the model reads Firestore directly (built — see section 4's status table)

No production data or users yet, so this is a good time to try real
two-way communication rather than staying one-way. The highest-value
piece: the model colours any tapped item by whether it currently has
an open job, read live from the same Firestore project MaintDB
already uses – no API, no new backend, same architecture as
everything else here.

**What the model needs:**

1. **The same public Firebase web config MaintDB already ships** –
   copy the values straight out of this repo's `firebase-config.js`
   (it's not a secret; Firestore's own rules are what actually gate
   access, same reasoning as this file's section 3 already covers for
   everything else).
2. **Anonymous Authentication turned on** – Firebase console →
   Authentication → Sign-in method → enable **Anonymous**. One console
   toggle, nothing in code on the MaintDB side.
3. **No `firestore.rules` change needed.** Every read the model needs
   (`jobs`, `rooms`, `config`, `assets`, `walks`, `ppmTasks`) is gated
   by `signedIn()` alone – `request.auth != null` – which an anonymous
   session satisfies exactly the same as a real staff login. Writes,
   and reads of `counters`/`deletedJobs`, stay blocked for an anonymous
   session (those check an actual role via `/users/{uid}`, which an
   anonymous UID never has) – correctly, since the model only ever
   needs to read.

**What to listen to:** the whole `jobs` collection, same scale
MaintDB's own `onJobsChange` already handles – no `where` clause,
no composite index, nothing to tune:

```js
firebase.initializeApp(FIREBASE_CONFIG); // from firebase-config.js
firebase.auth().signInAnonymously().then(() => {
  firebase.firestore().collection('jobs').onSnapshot(snap => {
    const statusByAsset = new Map();
    snap.docs.forEach(d => {
      const job = d.data();
      if(!job.assetKey || job.status === 'Done') return;
      statusByAsset.set(job.assetKey, job.status); // last one wins if >1 open job shares a key
    });
    applyAssetColours(statusByAsset); // model's own fn: walk tappable meshes, colour by userData.assetKey
  });
});
```

**The limitation this used to have, now closed (18 Nov 2026):** a job
only ever carried `assetKey` if it was created *through* the model's
own deep-link/message flow (section 7) — a job logged normally in
MaintDB (Housekeeping's "Report a problem", a Fire & Security Walk
finding, a PPM job, or the ordinary New Job wizard without going via
the model) had no `assetKey`, so it couldn't turn that item red even
though it was genuinely the same physical thing, and day one this
would have badly under-reported. MaintDB's job sheets (New Job wizard,
the single-page edit sheet, and Report a problem) now all have an
optional **Item** picker scoped to the selected room, fed from the
synced `assets` collection — picking one tags the job with that
`assetKey` the same as the model's own deep link would. So any job,
however it was raised, can now carry one.

**Also worth being deliberate about:** this exposes full job documents
to the model (issue text, notes, staff names, department – not just a
status colour), to anything that can complete Firebase anonymous
auth. In practice that's already gated by the same Cloudflare Access
allow-list as the rest of the model, so it's not a new exposure in
practice – just flagging it as a conscious choice rather than an
accident. A tighter version (status only, no text) would need a
maintained `assetStatus/{assetKey}` summary collection instead of
reading `jobs` directly – real extra engineering (something has to
keep it in sync – client-side on every save, the same way
`counters/jobs` is maintained today, or a Cloud Function, which this
app has deliberately avoided so far) – worth it only once this first
version proves the idea is worth having.


## 10. Showing open jobs in the model – rooms first (room layer BUILT)

Section 9 covers *getting* the data. This covers showing it, and the
ordering matters more than it looks.

**Rooms before items.** Only a job raised through the model's own
deep-link/message flow carries an `assetKey` (section 9's "real
limitation"). Every job, however it was raised, carries a **room**. So a
room-level roll-up works against the jobs already in MaintDB today,
while item-level marking would show almost nothing until people have
been using the model to raise jobs for a while. Build the room layer
first; the item layer fills in on its own as asset keys accumulate.

**Built, model side:** a fourth **Open jobs** option on the model's
existing *Colour by* control, alongside Use / Fire zone / AC unit.
Picking it lazily loads the Firebase compat SDK (same 10.13.0 this app
uses), signs in anonymously, subscribes to the whole `jobs` collection
and colours each room by the **worst status currently open in it** –
Open red, Awaiting Parts purple, In Progress amber, nothing neutral
grey. Rooms are matched by room number, or by room name for the spaces
that have no number (plant rooms, stores, the suites). Tapping a room
also adds a line to its info panel: how many are open, the worst
status, and the age of the oldest. The Key panel opens itself in this
mode and reports the connection state, so a failure reads as "could
not reach the tracker" rather than a building with no jobs in it.

Nothing on the MaintDB side is needed for that except **enabling
Anonymous Authentication** in the Firebase console, exactly as section
9 describes. Until that toggle is on, the mode will say the tracker
refused the connection.

Deliberately avoided: recolouring the *items* inside a room close-up.
The model already uses an emissive green tint to mean "you tapped
this", and tinting a light fitting red makes it harder to tell what the
object actually is. When the item layer comes, it should be a small
floating marker above the item, coloured by status, leaving the object
itself alone.

**Not built, and what each needs:**

- **Per-item job lists in the asset sheet.** The asset sheet is already
  the per-entity surface and already carries "Log a job", so the open
  jobs for that item belong directly above that button – job number,
  status, a few words of the issue, age. A separate panel would
  duplicate it. *Needs on the MaintDB side:* a deep link to an
  **existing** job. Today there is only `?new=1&asset=…`; making those
  rows links needs something like `?job=<id>` that opens that job.
- **A floor work list.** "What's outstanding on 5" is a different
  question from "what's wrong with this light" – planning a round
  rather than inspecting one thing – so it does earn its own panel,
  driven off the same snapshot. Worth adding once the room layer has
  proved itself in use.

**The asset-key gap flagged above is now closed (18 Nov 2026)** — see
section 9's update. Jobs logged the normal way in MaintDB can carry an
`assetKey` now, not just model-originated ones, so the item layer
(the per-item job lists bullet above) is worth taking more seriously
than when this section was first written — it should get real data
sooner than "once people have been using the model to raise jobs for
a while" originally assumed.

One thing to be deliberate about, same as section 9: this reads whole
job documents, so issue text and staff names reach the model, not just
a status colour. In practice the model is behind the same Cloudflare
Access allow-list, so it is not a new exposure – but it is a choice,
not an accident.

### The embedded copy cannot do live colours (settled 17 Nov 2026)

The model is also published as a Claude artifact, which is handy for a
quick look on a phone, but that copy runs in a sandboxed frame. It
cannot load the Firebase library from gstatic **and** cannot reach
`firestore.googleapis.com` either – both were probed and both are
blocked. So bundling the SDK into the file would not help, and is not
worth the ~600 KB.

Live job colours are a Cloudflare-site feature only. The embedded copy
says so plainly in the Key panel rather than looking broken. Do not
re-investigate this without re-running the probe first.
