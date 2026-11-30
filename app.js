// Bump alongside sw.js's CACHE_NAME and version.json's "version" field
// on every release — this is what the update banner compares against.
// Semantic versioning: 0.1.x = Pre-release (you, solo testing), 0.2.x =
// Beta (others using it), 1.0.0+ = Release. APP_STAGE is the human label
// shown alongside the number — bump it (and version.json's "stage") when
// you actually move to the next phase, not on every release.
const APP_VERSION = '0.1.71';
const APP_STAGE = 'Pre-release';

const STATUSES = ["Open","In Progress","Awaiting Parts","Done"];
const STATUS_ORDER = {"Open":0,"In Progress":1,"Awaiting Parts":1,"Done":2};

// The stored/compared value stays "Done" everywhere (Firestore data,
// filters, CSS classes) so existing jobs and rules don't need touching
// — only what's actually shown to a person reads "Closed" instead.
const STATUS_LABELS = { "Done": "Closed" };
function jobStatusLabel(status){
  return STATUS_LABELS[status] || status;
}

let jobs = [];
let rooms = [];      // { id, number, floorLevel, floorName }
// Assets ({ assetKey, floorLevel, floorName, room, kind, zone, name,
// type, parentKey, active } — see README's "3D model integration")
// are deliberately NOT held in a global array here. The collection
// runs into the tens of thousands of documents for a full hotel, and
// a live listener on the whole thing re-reads all of them on every
// client reconnect — see DB.getAssetByKey()/getAssetsForRoom() in
// db.js, fetched on demand instead.
let walks = [];       // completed Fire & Security Walk sessions
let ppmTasks = [];    // planned preventative maintenance schedules
let config = { siteName: "Maintenance Tracker", siteCode: "JOB", floors: [], commonIssues: [], departments: [], walkFaults: [] };
let activeFilter = "Active"; // "Active" = everything except Done, the default view
let expandedAreas = new Set(); // floor names the user has manually expanded (default: all collapsed)
let expandedRoomAreas = new Set(); // same, for the Settings > Rooms list

// config.floors is [{level, name}], synced from the 3D model (see
// scripts/sync-assets.js) — level gives the correct basement-to-roof
// sort for free, so nothing here needs to guess it from the name.
function floorNames(){
  return (config.floors||[]).slice().sort((a,b)=>a.level-b.level).map(f=>f.name);
}
function floorLevelFor(name){
  const f = (config.floors||[]).find(f=>f.name===name);
  return f ? f.level : null;
}
// Adds a manually-typed floor name that isn't in the synced list yet.
// It has no real level from the model, so it sorts after every synced
// floor rather than guessing where it goes.
async function ensureFloorExists(name){
  if(!name || floorNames().includes(name)) return;
  const maxLevel = (config.floors||[]).reduce((m,f)=>Math.max(m,f.level), -Infinity);
  config.floors = [...(config.floors||[]), { level: Number.isFinite(maxLevel) ? maxLevel+1 : 0, name }];
  await DB.setConfig(config);
}
let viewedJobIds = new Set(); // jobs opened this session — no longer "new" even if within the unseen window
let editingId = null;
let ppmEditingId = null;
let currentRole = null;
let currentUser = null;   // { uid, role, name, department }
let sheetReadOnly = false;
let lastSeenAt = null;

// Every role except viewer can log and edit jobs (fields, status,
// notes) — only maintenance can delete one, or touch Settings/PPM.
// "viewer" is the read-only role for anyone who wants oversight
// without the ability to change anything.
const JOB_EDIT_ROLES = ['maintenance', 'housekeeping', 'management'];
function canEditJobs(){
  return JOB_EDIT_ROLES.includes(currentRole);
}

let unsubJobs = null, unsubRooms = null, unsubConfig = null, unsubLastSeen = null, unsubWalks = null, unsubPpmTasks = null;

const el = id => document.getElementById(id);

// Null-safe event wiring: if index.html and app.js ever briefly mismatch
// (a stale cached page paired with a freshly-fetched newer script, or
// simply a typo) this skips the one missing element instead of throwing
// and aborting every wiring call after it in the same script — a single
// missing button shouldn't take the logout button down with it.
function on(id, event, handler){
  const node = el(id);
  if(node) node.addEventListener(event, handler);
  else console.warn(`on(): #${id} not found — skipping "${event}" wiring`);
}

function toast(msg){
  const t = el('toast');
  t.textContent = msg;
  t.classList.add('show');
  setTimeout(()=>t.classList.remove('show'), 1600);
}

// A yes/no confirm sheet matching the rest of the app, instead of the
// browser's own confirm() — which shows its own title (the page's
// address) that can't be changed or removed. Resolves true/false.
function showConfirm(title, body, yesLabel, noLabel){
  return new Promise(resolve=>{
    el('confirmTitle').textContent = title;
    el('confirmBody').textContent = body;
    el('confirmYesBtn').textContent = yesLabel || 'OK';
    el('confirmNoBtn').textContent = noLabel || 'Cancel';
    const cleanup = (result)=>{
      el('confirmBackdrop').classList.remove('open');
      el('confirmYesBtn').removeEventListener('click', onYes);
      el('confirmNoBtn').removeEventListener('click', onNo);
      resolve(result);
    };
    const onYes = ()=> cleanup(true);
    const onNo = ()=> cleanup(false);
    el('confirmYesBtn').addEventListener('click', onYes);
    el('confirmNoBtn').addEventListener('click', onNo);
    el('confirmBackdrop').classList.add('open');
  });
}

function escapeHtml(s){
  return (s||'').replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function fmtDate(iso){
  if(!iso) return '';
  const d = new Date(iso);
  return d.toLocaleDateString('en-GB',{day:'2-digit',month:'short'});
}

// For populating a <input type="date"> from a stored ISO instant — needs
// the LOCAL calendar date (matching what fmtDate() shows), not a raw
// slice of the ISO string's UTC date, which is a day off from British
// Summer Time onwards (a stored local midnight becomes 23:00 the
// previous day in UTC).
function toDateInputValue(iso){
  const d = iso ? new Date(iso) : new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth()+1).padStart(2,'0');
  const day = String(d.getDate()).padStart(2,'0');
  return `${y}-${m}-${day}`;
}

function fmtDateTime(iso){
  if(!iso) return '';
  const d = new Date(iso);
  const date = d.toLocaleDateString('en-GB',{day:'2-digit',month:'short'});
  const time = d.toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit'});
  return `${date}, ${time}`;
}

function fmtTimeOnly(iso){
  if(!iso) return '';
  return new Date(iso).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',second:'2-digit'});
}

function fmtElapsed(ms){
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return m > 0 ? `${m}m ${String(s).padStart(2,'0')}s` : `${s}s`;
}

function uid(prefix){
  return prefix + Date.now() + Math.random().toString(36).slice(2,7);
}

// A wizard step often looks nearly identical to the one before it (another
// floor, same layout) — easy to tap Next mid-walk and not be sure it
// registered. A short buzz on every step change is a tactile "yes, that
// worked" independent of what's on screen; a two-pulse one on finishing
// says "done" more distinctly than a step change would. Vibration API
// support varies a lot — solid on Android Chrome, completely absent on iOS
// Safari (including installed to the home screen; Apple has never
// implemented it, no workaround exists) — so this is feature-detected and
// wrapped to be a silent no-op anywhere it isn't supported, never a thrown
// error.
function hapticTick(){
  try{ if(navigator.vibrate) navigator.vibrate(15); }catch(e){}
}
function hapticDone(){
  try{ if(navigator.vibrate) navigator.vibrate([15, 60, 15]); }catch(e){}
}

// A handful of room/space names legitimately repeat across floors (the
// Duke Lane/Eyre Lane elevation columns, the Linen room riser, 1st-9th) —
// matching rooms by number alone always finds the SAME one of those,
// regardless of which floor a job actually belongs to. floorNameHint is
// whatever a job/task stored for itself at save time (see
// handleSaveJob/handleSaveNewJob/handleSavePpmTask) and is trusted
// directly without a lookup; only a job saved before that existed falls
// back to the ambiguous number-only match.
function roomFloor(roomNumber, floorNameHint){
  if(floorNameHint) return floorNameHint;
  const r = rooms.find(r => r.number === roomNumber);
  return r ? r.floorName : 'Unassigned';
}

// Notes used to be a single overwritable string; they're now a list of
// individually-signed entries. This reads either shape as a normalized
// array without touching the job — jobs migrate to the new shape the
// next time a note is actually added to them.
function normalizeNotes(job){
  if(Array.isArray(job.notes)) return job.notes;
  if(typeof job.notes === 'string' && job.notes.trim()){
    return [{
      text: job.notes,
      authorName: job.notesUpdatedByName || job.createdByName || '',
      authorUid: job.notesUpdatedByUid || job.createdByUid || '',
      createdAt: job.notesUpdatedAt || job.dateLogged
    }];
  }
  return [];
}

// Which model build the current asset list was synced from — sync-assets.js records it in config.modelBuild
// from the stamp the model puts in its export. Without this, a changed asset key has only a file date behind
// it; with it, there is a version to point at.
function renderModelBuild(){
  const b = config.modelBuild, p = el('s_modelBuild');
  if(!p) return;
  if(!b || !b.version){ p.style.display = 'none'; return; }
  const when = b.syncedAt ? new Date(b.syncedAt).toLocaleDateString('en-GB',
    { day:'numeric', month:'short', year:'numeric' }) : '';
  p.textContent = `Assets last synced from model v${b.version}`
    + (b.stage ? ` (${b.stage})` : '')
    + (b.commit ? ` · ${b.commit}` : '')
    + (b.built ? ` · built ${b.built}` : '')
    + (when ? ` · synced ${when}` : '');
  p.style.display = '';
}

// ---------------- version check ----------------

let updateAvailable = false;

async function checkForUpdate(){
  if(updateAvailable) return; // already showing the banner, no need to re-check
  try{
    const res = await fetch('version.json?_=' + Date.now(), { cache: 'no-store' });
    if(!res.ok) return;
    const data = await res.json();
    const changed = (data.version && String(data.version) !== APP_VERSION)
      || (data.stage && String(data.stage) !== APP_STAGE);
    if(changed){
      updateAvailable = true;
      el('updateBanner').classList.add('show');
      if('serviceWorker' in navigator){
        const reg = await navigator.serviceWorker.getRegistration();
        if(reg) reg.update().catch(()=>{});
      }
    }
  }catch(e){
    // Offline or blocked — nothing to do, the currently loaded copy still works.
  }
}

async function reloadForUpdate(){
  try{
    if('serviceWorker' in navigator){
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map(r => r.unregister()));
    }
    if(window.caches){
      const keys = await caches.keys();
      await Promise.all(keys.map(k => caches.delete(k)));
    }
  }catch(e){
    // Best effort — reload regardless, the new service worker/cache will
    // still take over on the next load even if cleanup partly failed.
  }
  // Clearing the service worker's own Cache Storage (above) doesn't touch
  // the browser's separate HTTP cache — a plain location.reload() can
  // still be answered from there with the exact same stale app.js,
  // leaving the update banner stuck reappearing every time it's tapped.
  // A cache-busting query string forces a genuinely fresh request.
  const url = new URL(location.href);
  url.searchParams.set('_', Date.now());
  location.href = url.toString();
}

// ---------------- login ----------------

function resetLoginForm(){
  el('usernameInput').value = '';
  el('pinInput').value = '';
  el('loginError').textContent = '';
}

async function handleLogin(){
  const username = el('usernameInput').value.trim();
  const pin = el('pinInput').value.trim();
  if(!username || !pin){ el('loginError').textContent = 'Enter your username and PIN.'; return; }
  el('pinSubmitBtn').disabled = true;
  try{
    await DB.signIn(username, pin);
    // DB.onAuthChange fires and drives the rest of the UI switch.
  }catch(e){
    el('loginError').textContent = 'Incorrect username or PIN.';
  }finally{
    el('pinSubmitBtn').disabled = false;
  }
}

async function handleLogout(){
  if(unsubJobs) unsubJobs();
  if(unsubRooms) unsubRooms();
  if(unsubConfig) unsubConfig();
  if(unsubLastSeen) unsubLastSeen();
  if(unsubWalks) unsubWalks();
  if(unsubPpmTasks) unsubPpmTasks();
  unsubJobs = unsubRooms = unsubConfig = unsubLastSeen = unsubWalks = unsubPpmTasks = null;
  lastSeenAt = null;
  lastAlertedTime = null; // a different person may sign in next on this device
  viewedJobIds = new Set();
  currentView = 'home';
  configLoaded = roomsLoaded = false;
  deepLinkApplied = false;
  clearWalkDraft(); // same reasoning — don't hand the next person on this device someone else's half-finished walk
  await DB.signOut();
}

function applyRolePermissions(role){
  const roleLabel = role[0].toUpperCase()+role.slice(1);
  el('roleBadge').textContent = currentUser.name ? `${currentUser.name} · ${roleLabel}` : roleLabel;
  el('settingsBtn').style.display = (role === 'maintenance') ? '' : 'none';
  el('walkBtn').style.display = (role === 'maintenance' || role === 'housekeeping') ? '' : 'none';

  // FAB's onclick is role-based and set once here; whether it's actually
  // visible also depends on which screen is showing — see showView().
  // Housekeeping keeps its own quick "Report a problem" flow (auto-tags
  // their department); everyone else who can create a job uses the
  // full New Job wizard.
  if(role === 'housekeeping'){
    el('fabAdd').onclick = ()=>openReportSheet();
  } else if(JOB_EDIT_ROLES.includes(role)){
    el('fabAdd').onclick = ()=>openJobWizard();
  }
}

// ---------------- home screen ----------------
// The landing screen after login — tiles into each section, tailored to
// what the signed-in role can actually do. "Job List" is its own screen
// now rather than the default landing; the 🏠 header icon (or tapping
// the header title) gets back here from anywhere.

const HOME_ICONS = {
  newJob: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>`,
  list: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="8" y1="6" x2="21" y2="6"></line><line x1="8" y1="12" x2="21" y2="12"></line><line x1="8" y1="18" x2="21" y2="18"></line><line x1="3" y1="6" x2="3.01" y2="6"></line><line x1="3" y1="12" x2="3.01" y2="12"></line><line x1="3" y1="18" x2="3.01" y2="18"></line></svg>`,
  walk: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="2" width="8" height="4" rx="1" ry="1"></rect><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path><polyline points="9 14 11 16 15 12"></polyline></svg>`,
  history: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><polyline points="12 7 12 12 16 14"></polyline></svg>`,
  ppm: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line></svg>`,
  reports: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"></line><line x1="12" y1="20" x2="12" y2="4"></line><line x1="6" y1="20" x2="6" y2="14"></line></svg>`,
  model3d: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"></path><polyline points="3.27 6.96 12 12.01 20.73 6.96"></polyline><line x1="12" y1="22.08" x2="12" y2="12"></line></svg>`,
  settings: `⚙`
};

function homeTilesForRole(role){
  let tiles;
  if(role === 'maintenance'){
    tiles = [
      { icon: HOME_ICONS.newJob, label: 'New Job', action: 'newJob' },
      { icon: HOME_ICONS.list, label: 'Job List', action: 'jobs' },
      { icon: HOME_ICONS.walk, label: 'Fire & Security Walk', action: 'walk' },
      { icon: HOME_ICONS.history, label: 'Walk History', action: 'walkHistory' },
      { icon: HOME_ICONS.ppm, label: 'PPM', action: 'ppm' },
      { icon: HOME_ICONS.reports, label: 'Reports', action: 'reports' },
      { icon: HOME_ICONS.settings, label: 'Settings', action: 'settings' }
    ];
  } else if(role === 'housekeeping'){
    tiles = [
      { icon: HOME_ICONS.newJob, label: 'Report a Problem', action: 'report' },
      { icon: HOME_ICONS.list, label: 'Job List', action: 'jobs' },
      { icon: HOME_ICONS.walk, label: 'Fire & Security Walk', action: 'walk' }
    ];
  } else if(role === 'management'){
    tiles = [
      { icon: HOME_ICONS.newJob, label: 'New Job', action: 'newJob' },
      { icon: HOME_ICONS.list, label: 'Job List', action: 'jobs' },
      { icon: HOME_ICONS.history, label: 'Walk History', action: 'walkHistory' },
      { icon: HOME_ICONS.reports, label: 'Reports', action: 'reports' }
    ];
  } else {
    // viewer — read-only oversight, no way to create or change anything
    tiles = [
      { icon: HOME_ICONS.list, label: 'Job List', action: 'jobs' },
      { icon: HOME_ICONS.history, label: 'Walk History', action: 'walkHistory' },
      { icon: HOME_ICONS.reports, label: 'Reports', action: 'reports' }
    ];
  }
  // The 3D model is hosted (and logged into) entirely separately from
  // this app — this tile is just a convenience shortcut, shown to
  // every role once a link is set, and hidden again if it's cleared.
  if(config.modelUrl){
    tiles = [...tiles, { icon: HOME_ICONS.model3d, label: '3D Model', action: 'model3d' }];
  }
  return tiles;
}

function handleHomeTile(action){
  if(action === 'newJob'){ showView('jobs'); openJobWizard(); }
  else if(action === 'report'){ showView('jobs'); openReportSheet(); }
  else if(action === 'jobs'){ showView('jobs'); }
  else if(action === 'walk'){ openWalkWizard(); }
  else if(action === 'walkHistory'){ openWalkHistory(); }
  else if(action === 'ppm'){ openPpmList(); }
  else if(action === 'reports'){ openReports(); }
  else if(action === 'settings'){ openSettings(); }
  else if(action === 'model3d'){ if(config.modelUrl) window.open(config.modelUrl, '_blank', 'noopener'); }
}

function renderHome(){
  const wrap = el('homeTiles');
  wrap.innerHTML = '';
  homeTilesForRole(currentRole).forEach(t=>{
    const btn = document.createElement('button');
    btn.className = 'home-tile';
    btn.innerHTML = `<span class="home-tile-icon">${t.icon}</span><span class="home-tile-label">${escapeHtml(t.label)}</span>`;
    btn.addEventListener('click', ()=>handleHomeTile(t.action));
    wrap.appendChild(btn);
  });
}

let currentView = 'home';
function showView(view){
  currentView = view;
  const showJobs = view === 'jobs';
  el('homeScreen').style.display = showJobs ? 'none' : '';
  el('controls').style.display = showJobs ? '' : 'none';
  el('list').style.display = showJobs ? '' : 'none';
  el('fabAdd').style.display = (showJobs && JOB_EDIT_ROLES.includes(currentRole)) ? '' : 'none';
  if(!showJobs) renderHome();
}

// ---------------- realtime data wiring ----------------

// Config (site name, areas, common issues) is authenticated-only, like
// everything else operational — the login screen shows a generic name
// rather than exposing the real site name (and areas/common issues) to
// anyone who finds the public repo's Firebase project, unauthenticated.
// Set once each of config/rooms has had its first snapshot since
// sign-in — the 3D-model deep link (see maybeApplyDeepLink() below)
// needs both loaded before it can resolve a room against a real
// floor, so it waits for this rather than firing on whichever listener
// happens to come back first. Asset lookup itself is a one-off fetch
// by key (see applyJobRequest()), not something to wait on here.
let configLoaded = false, roomsLoaded = false;
let deepLinkApplied = false;

function subscribeData(){
  unsubJobs = DB.onJobsChange(list => { jobs = list; render(); renderNotifications(); });
  unsubRooms = DB.onRoomsChange(list => { rooms = list; roomsLoaded = true; renderAreaSelects(); renderRoomSelect(); render(); maybeApplyDeepLink(); maybeApplyPendingModelMessage(); maybeApplyPendingLaunch(); });
  unsubWalks = DB.onWalksChange(list => { walks = list; renderWalkHistory(); });
  unsubPpmTasks = DB.onPpmTasksChange(list => { ppmTasks = list; renderPpmList(); checkPpmDue(); });
  unsubConfig = DB.onConfigChange(cfg => {
    config = cfg || { siteName: "Maintenance Tracker", siteCode: "JOB", floors: [], itemTypes: [], itemFaults: {}, commonIssues: [], departments: [], walkFaults: [] };
    if(!Array.isArray(config.floors)) config.floors = [];
    if(!Array.isArray(config.itemTypes)) config.itemTypes = [];
    if(!config.itemFaults || typeof config.itemFaults !== 'object') config.itemFaults = {};
    if(!config.commonIssues) config.commonIssues = [];
    // Departments, walk faults and the site code get a sensible starter
    // value the first time this config doc is ever seen missing them —
    // distinct from a deliberately emptied/changed value, which is left
    // alone. Only maintenance can write config (see firestore.rules), so
    // only seed from that role.
    let needsSeed = false;
    if(!config.departments){
      config.departments = ['Housekeeping','Reception','Night Team','Duty Manager','Maintenance','Maintenance (3d model)','Fire & Security Walk'];
      needsSeed = true;
    }
    if(!config.walkFaults){
      config.walkFaults = ['Corridor lighting','P10 fault','Fire door','Fire extinguisher','Emergency lighting','Exit sign','Other'];
      needsSeed = true;
    }
    if(!config.siteCode){
      config.siteCode = 'JOB';
      needsSeed = true;
    }
    if(needsSeed && currentRole === 'maintenance'){
      DB.setConfig(config).catch(()=>{});
    }
    configLoaded = true;
    renderHeader();
    renderAreaSelects();
    renderIssuePresetSelects();
    renderSourceSelect();
    render();
    maybeApplyDeepLink();
    maybeApplyPendingModelMessage();
    maybeApplyPendingLaunch();
  });
  unsubLastSeen = DB.onLastSeenChange(ts => {
    if(ts === null){
      // Never checked before — seed to "now" so the whole pre-existing
      // backlog doesn't dump into the panel the first time this ships.
      lastSeenAt = new Date().toISOString();
      DB.markNotificationsSeen().catch(()=>{});
    } else {
      lastSeenAt = ts;
    }
    renderNotifications();
  });
}

// ---------------- rendering: header / chips ----------------

function renderHeader(){
  el('siteTitle').textContent = config.siteName ? `Maintenance Tracker @ ${config.siteName}` : 'Maintenance Tracker';
}

function renderChips(){
  const wrap = el('statusChips');
  wrap.innerHTML = '';
  ['Active', 'All', ...STATUSES].forEach(s=>{
    const c = document.createElement('div');
    c.className = 'chip' + (activeFilter===s ? ' active':'');
    c.textContent = jobStatusLabel(s);
    c.onclick = ()=>{ activeFilter = s; render(); };
    wrap.appendChild(c);
  });
}

function renderAreaSelects(){
  const names = floorNames();
  const options = `<option value="">Select floor…</option>` +
    names.map(a=>`<option value="${escapeHtml(a)}">${escapeHtml(a)}</option>`).join('');
  const currentJobArea = el('f_area').value;
  const currentNjArea = el('nj_area').value;
  const currentReportArea = el('r_area').value;
  const currentPpmArea = el('p_area').value;
  const currentSettingsArea = el('s_newRoomArea').value;
  el('f_area').innerHTML = options;
  el('nj_area').innerHTML = options;
  el('r_area').innerHTML = options;
  el('p_area').innerHTML = options;
  el('s_newRoomArea').innerHTML = options;
  if(names.includes(currentJobArea)) el('f_area').value = currentJobArea;
  if(names.includes(currentNjArea)) el('nj_area').value = currentNjArea;
  if(names.includes(currentReportArea)) el('r_area').value = currentReportArea;
  if(names.includes(currentPpmArea)) el('p_area').value = currentPpmArea;
  if(names.includes(currentSettingsArea)) el('s_newRoomArea').value = currentSettingsArea;

  // Walk fault restriction is optional — "All floors" (no restriction)
  // is the default and first option, unlike the pickers above where a
  // real floor must be chosen.
  const currentWalkFaultArea = el('s_newWalkFaultArea').value;
  el('s_newWalkFaultArea').innerHTML = `<option value="">All floors</option>` +
    names.map(a=>`<option value="${escapeHtml(a)}">${escapeHtml(a)}</option>`).join('');
  if(names.includes(currentWalkFaultArea)) el('s_newWalkFaultArea').value = currentWalkFaultArea;
}

// Quick Pick is scoped to whichever Item is currently selected —
// config.itemFaults[name] if that item has faults of its own defined
// yet in Settings -> Item Faults, falling back to the generic
// config.commonIssues list otherwise (which covers every item that
// hasn't been curated yet, and anything logged with no specific item
// at all — Housekeeping's reports, walk findings, etc.).
function itemFaultsFor(itemName){
  const specific = itemName && (config.itemFaults||{})[itemName];
  return (specific && specific.length) ? specific : (config.commonIssues||[]);
}

function populateIssuePresetSelect(selectId, itemName){
  const sorted = [...itemFaultsFor(itemName)].sort((a,b)=> a.localeCompare(b));
  const current = el(selectId).value;
  el(selectId).innerHTML = `<option value="">Other (type your own)…</option>` +
    sorted.map(i=>`<option value="${escapeHtml(i)}">${escapeHtml(i)}</option>`).join('');
  if(sorted.includes(current)) el(selectId).value = current;
}

// A select's own currently-chosen option text is the item's name (see
// populateAssetSelect) — "" whenever nothing specific is picked, which
// correctly falls through to the generic list above.
function selectedItemName(selectId){
  const sel = el(selectId);
  if(!sel || !sel.value) return '';
  return sel.selectedOptions[0] ? sel.selectedOptions[0].textContent : '';
}

// Re-derives all three from whatever's currently selected in each
// sheet — called once on config load, and again whenever config
// itself changes (e.g. Maintenance edits an item's fault list in
// Settings while someone else has a sheet open).
function renderIssuePresetSelects(){
  populateIssuePresetSelect('f_issuePreset', selectedItemName('f_asset'));
  populateIssuePresetSelect('nj_issuePreset', njPendingAssetName);
  populateIssuePresetSelect('r_issuePreset', selectedItemName('r_asset'));
}

function renderSourceSelect(){
  const current = el('f_source').value;
  const currentNj = el('nj_source').value;
  const options = `<option value="">Select…</option>` +
    (config.departments||[]).map(d=>`<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`).join('');
  el('f_source').innerHTML = options;
  el('nj_source').innerHTML = options;
  if((config.departments||[]).includes(current)) el('f_source').value = current;
  if((config.departments||[]).includes(currentNj)) el('nj_source').value = currentNj;
}

// The room list is scoped to whichever floor is currently picked in that
// sheet — with a couple hundred rooms across a real hotel, one flat
// "every room" dropdown is unusable, so Floor is chosen first and Room
// is filtered down to just that floor's handful of options.
function populateRoomSelect(selectId, areaId){
  const floorName = el(areaId).value;
  const filtered = rooms.filter(r => r.floorName === floorName)
    .sort((a,b)=> a.number.localeCompare(b.number, undefined, {numeric:true}));
  const current = el(selectId).value;
  el(selectId).innerHTML = floorName
    ? `<option value="">Select room…</option>` + filtered.map(r=>`<option value="${escapeHtml(r.number)}">${escapeHtml(r.number)}</option>`).join('')
    : `<option value="">Select a floor first…</option>`;
  if(filtered.some(r=>r.number === current)) el(selectId).value = current;
}

// Scoped to whichever room is currently picked — lets staff tag a job
// against an item already in the 3D model's register without having
// gone through the model itself. "No specific item" is always first
// and the default. Fetched on demand (a handful of documents for one
// room) rather than from a live whole-collection listener — see
// DB.getAssetsForRoom()'s comment in db.js for why that matters once
// the register runs into the thousands.
// Fire-and-forget by every caller — the select shows "Loading…" then
// fills in once the fetch resolves, same lazy-stream feel as the rest
// of the wizard, rather than making every caller await a network
// round trip before a step or sheet can even appear. preferredKey
// (e.g. a deep link's already-resolved asset, or a job being edited)
// is selected once the real options are in, falling back to whatever
// the field's own current value already is.
// Maps each Item select to the Quick Pick select it should keep in
// step — see populateIssuePresetSelect(). nj_asset's own counterpart
// (nj_issuePreset) is driven by njPendingAssetName instead, further
// down, since that also has to survive a deep link's "not in the
// register" case where the select itself shows nothing picked.
const ASSET_ISSUE_PRESET = { f_asset: 'f_issuePreset', r_asset: 'r_issuePreset' };

let assetSelectRequestId = 0;
async function populateAssetSelect(selectId, roomId, preferredKey){
  const room = el(roomId).value;
  const requestId = ++assetSelectRequestId;
  if(!room){
    el(selectId).innerHTML = `<option value="">Select a room first…</option>`;
    if(ASSET_ISSUE_PRESET[selectId]) populateIssuePresetSelect(ASSET_ISSUE_PRESET[selectId], '');
    return;
  }
  // Room names aren't always floor-unique (Linen room riser, 1st-9th) — scope
  // to whichever floor this room select's own paired floor select has chosen,
  // so picking "4th floor, Linen room riser" never offers the 9th floor's
  // items too. roomId/areaId follow the same _room/_area naming pattern
  // everywhere this is called (f_/nj_/r_).
  const areaEl = el(roomId.replace(/_room$/, '_area'));
  const floorLevel = areaEl && areaEl.value ? floorLevelFor(areaEl.value) : null;
  const want = preferredKey !== undefined ? preferredKey : el(selectId).value;
  el(selectId).innerHTML = `<option value="">Loading…</option>`;
  let items;
  try{
    items = await DB.getAssetsForRoom(room, floorLevel);
  }catch(e){
    items = [];
  }
  if(requestId !== assetSelectRequestId) return; // a newer room change already superseded this fetch
  items.sort((a,b)=> a.name.localeCompare(b.name));
  el(selectId).innerHTML = `<option value="">No specific item (optional)</option>` +
    items.map(a=>`<option value="${escapeHtml(a.assetKey)}">${escapeHtml(a.name)}</option>`).join('');
  if(items.some(a=>a.assetKey === want)) el(selectId).value = want;
  if(ASSET_ISSUE_PRESET[selectId]) populateIssuePresetSelect(ASSET_ISSUE_PRESET[selectId], selectedItemName(selectId));
}

function renderRoomSelect(){
  populateRoomSelect('r_room', 'r_area');
  populateRoomSelect('f_room', 'f_area');
  populateRoomSelect('nj_room', 'nj_area');
  populateRoomSelect('p_room', 'p_area');
}

// ---------------- notifications ----------------
// In-app only: derived live from the jobs already synced, compared
// against a per-person "last seen" watermark. Nothing is pushed while
// the app is closed, but nothing is lost either — reopening the app
// recomputes exactly what happened since last time, however long ago.

// A short beep for a genuinely new notification arriving while the app
// is open — a synthesized tone rather than an audio file, so there's
// nothing to fetch or cache. One AudioContext is created lazily and
// reused (browsers require a real user gesture to unlock audio, and by
// the time any notification exists the user has already signed in —
// a tap — so the context created on that first call stays usable for
// the rest of the session). Failing silently (blocked, unsupported) is
// fine — the visual badge is the notification; sound is a bonus.
let notifAudioCtx = null;
function playNotifSound(){
  try{
    if(!notifAudioCtx) notifAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if(notifAudioCtx.state === 'suspended') notifAudioCtx.resume().catch(()=>{});
    const osc = notifAudioCtx.createOscillator();
    const gain = notifAudioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 880;
    const now = notifAudioCtx.currentTime;
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.25, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.35);
    osc.connect(gain);
    gain.connect(notifAudioCtx.destination);
    osc.start(now);
    osc.stop(now + 0.35);
  }catch(e){
    // Audio blocked or unsupported — the visual badge still works.
  }
}

// Highest notification timestamp already alerted on this session — set
// on the very first computation after login without a sound (so
// reopening the app after being away doesn't blast a backlog of beeps
// for everything that happened while it was closed), then only beeps
// for something genuinely newer arriving after that.
let lastAlertedTime = null;

function computeNotifications(){
  if(!currentUser || !lastSeenAt) return [];
  const since = new Date(lastSeenAt).getTime();
  const items = [];

  jobs.forEach(j=>{
    if(viewedJobIds.has(j.id)) return; // already opened it — no longer "new"
    // New job reported by someone else — surfaced to Maintenance.
    if(currentRole === 'maintenance' && j.createdByUid && j.createdByUid !== currentUser.uid){
      const t = new Date(j.dateLogged).getTime();
      if(t > since){
        items.push({
          time: t, tag: 'New',
          title: `${j.room} — ${j.issue || '(no description)'}`,
          meta: `Reported by ${j.createdByName || 'someone'} · ${fmtDateTime(j.dateLogged)}`,
          job: j
        });
      }
    }
    // A job you logged was changed by someone else.
    if(j.createdByUid === currentUser.uid && j.updatedByUid && j.updatedByUid !== currentUser.uid && j.updatedAt){
      const t = new Date(j.updatedAt).getTime();
      if(t > since){
        items.push({
          time: t, tag: 'Updated',
          title: `${j.room} — now ${jobStatusLabel(j.status)}`,
          meta: `By ${j.updatedByName || 'someone'} · ${fmtDateTime(j.updatedAt)}`,
          job: j
        });
      }
    }
  });

  items.sort((a,b)=> b.time - a.time);
  return items.slice(0, 20);
}

function renderNotifications(){
  const items = computeNotifications();

  if(items.length > 0){
    const newestTime = items[0].time;
    if(lastAlertedTime !== null && newestTime > lastAlertedTime) playNotifSound();
    lastAlertedTime = (lastAlertedTime === null) ? newestTime : Math.max(lastAlertedTime, newestTime);
  }

  const countEl = el('notifCount');
  if(items.length > 0){
    countEl.textContent = items.length > 9 ? '9+' : String(items.length);
    countEl.classList.add('show');
  } else {
    countEl.classList.remove('show');
  }

  const list = el('notifList');
  list.innerHTML = '';
  if(items.length === 0){
    list.innerHTML = `<div class="notif-empty">No new notifications</div>`;
    return;
  }
  items.forEach(n=>{
    const btn = document.createElement('button');
    btn.className = 'notif-item';
    btn.innerHTML = `
      <span class="notif-tag">${escapeHtml(n.tag)}</span>
      <span class="notif-body">
        <div class="notif-title">${escapeHtml(n.title)}</div>
        <div class="notif-meta">${escapeHtml(n.meta)}</div>
      </span>
    `;
    btn.addEventListener('click', ()=>{
      closeNotifPanel();
      openJobSheet(n.job);
    });
    list.appendChild(btn);
  });
}

function openNotifPanel(){
  renderNotifications();
  el('notifBackdrop').classList.add('open');
}

function closeNotifPanel(){
  el('notifBackdrop').classList.remove('open');
  // Mark as seen on close, not open — so the list doesn't empty out from
  // under someone while they're still looking at what's new.
  DB.markNotificationsSeen().catch(()=>{});
}

// ---------------- rendering: job list ----------------

function render(){
  const q = el('searchInput').value.trim().toLowerCase();
  let filtered = jobs.filter(j=>{
    if(activeFilter === 'Active'){ if(j.status === 'Done') return false; }
    else if(activeFilter !== 'All' && j.status !== activeFilter) return false;
    if(q && !j.room.toLowerCase().includes(q)) return false;
    return true;
  });

  filtered.sort((a,b)=>{
    const so = STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
    if(so !== 0) return so;
    return (b.dateLogged||'').localeCompare(a.dateLogged||'');
  });

  if(jobs.length === 0){
    el('summaryLine').textContent = 'No jobs logged yet';
  } else {
    const counts = { Open:0, "In Progress":0, "Awaiting Parts":0, Done:0 };
    jobs.forEach(j=>{ if(counts[j.status] !== undefined) counts[j.status]++; });
    el('summaryLine').textContent =
      `${counts.Open} Open · ${counts["In Progress"]} In Progress · ${counts["Awaiting Parts"]} Awaiting Parts · ${counts.Done} ${jobStatusLabel('Done')}`;
  }

  const list = el('list');
  list.innerHTML = '';

  if(filtered.length === 0){
    list.innerHTML = `<div class="empty"><div class="big">No jobs match</div></div>`;
    return;
  }

  // group by area, then room
  const byArea = {};
  filtered.forEach(j=>{
    const area = roomFloor(j.room, j.floorName);
    if(!byArea[area]) byArea[area] = {};
    if(!byArea[area][j.room]) byArea[area][j.room] = [];
    byArea[area][j.room].push(j);
  });

  const areaKeys = Object.keys(byArea).sort((a,b)=>{
    const names = floorNames();
    const idxA = names.indexOf(a);
    const idxB = names.indexOf(b);
    if(idxA === -1 && idxB === -1) return a.localeCompare(b);
    if(idxA === -1) return 1;
    if(idxB === -1) return -1;
    return idxA - idxB;
  });

  // Same "unseen since last checked" set the notification bell uses —
  // an area with one of these jobs inside it gets a red count badge,
  // so something new doesn't go unnoticed just because its area starts
  // collapsed. Clears the same way the bell's own badge does: opening
  // and closing the notifications panel marks everything seen.
  const unseenJobIds = new Set(computeNotifications().map(n => n.job.id));

  areaKeys.forEach(area=>{
    const areaJobs = Object.values(byArea[area]).flat();
    const areaJobCount = areaJobs.length;
    const hasUnseen = areaJobs.some(j => unseenJobIds.has(j.id));
    const g = document.createElement('details');
    g.className = 'group';
    if(expandedAreas.has(area)) g.open = true;
    g.addEventListener('toggle', ()=>{
      if(g.open) expandedAreas.add(area); else expandedAreas.delete(area);
    });
    g.innerHTML = `<summary class="group-label"><span class="area-label">${escapeHtml(area)}</span><span class="group-count${hasUnseen ? ' has-new' : ''}">${areaJobCount}</span><div class="rule"></div></summary>`;

    const roomKeys = Object.keys(byArea[area]).sort((a,b)=> a.localeCompare(b, undefined, {numeric:true}));
    roomKeys.forEach(room=>{
      byArea[area][room].forEach(j=>{
        const card = document.createElement('div');
        card.className = 'card';
        const statusClass = 'status-' + j.status.replace(/ /g,'-');
        const canEdit = canEditJobs();
        const noteEntries = normalizeNotes(j);
        const lastNote = noteEntries[noteEntries.length - 1];
        const plaqueClass = 'plaque' + (j.room.length > 7 ? ' long' : '');
        card.innerHTML = `
          <div class="${plaqueClass}">${escapeHtml(j.room)}</div>
          <div class="card-body">
            <div class="card-top">
              <div class="issue">${escapeHtml(j.issue || '(no description)')}</div>
              ${canEdit
                ? `<button class="status-btn ${statusClass}" data-id="${j.id}">${jobStatusLabel(j.status)}</button>`
                : `<span class="status-badge ${statusClass}">${jobStatusLabel(j.status)}</span>`}
            </div>
            <div class="meta">
              ${j.createdByName
                ? `<div>${j.jobNumber ? escapeHtml(j.jobNumber) + ' · ' : ''}Logged ${fmtDateTime(j.dateLogged)} · ${escapeHtml(j.createdByName)}${j.source ? ` · ${escapeHtml(j.source)}` : ''}</div>`
                : `<div>${j.jobNumber ? escapeHtml(j.jobNumber) + ' · ' : ''}${fmtDateTime(j.dateLogged)}${j.source ? ` · ${escapeHtml(j.source)}` : ''}</div>`}
              ${(j.updatedByName && j.updatedAt && j.updatedAt !== j.dateLogged)
                ? `<div>Updated ${fmtDateTime(j.updatedAt)} · ${escapeHtml(j.updatedByName)}</div>` : ''}
            </div>
            ${lastNote ? `<div class="notes">${escapeHtml(lastNote.text)}
              <span class="notes-meta">— ${escapeHtml(lastNote.authorName || 'someone')}, ${fmtDateTime(lastNote.createdAt)}</span>
              ${noteEntries.length > 1 ? `<span class="notes-meta"> (+${noteEntries.length - 1} more)</span>` : ''}
            </div>` : ''}
          </div>
        `;
        card.querySelector('.card-body').addEventListener('click', (e)=>{
          if(e.target.classList.contains('status-btn')) return;
          openJobSheet(j);
        });
        const btn = card.querySelector('.status-btn');
        if(btn){
          btn.addEventListener('click', (e)=>{
            e.stopPropagation();
            cycleStatus(j);
          });
        }
        g.appendChild(card);
      });
    });
    list.appendChild(g);
  });
}

function stampAudit(job, isNew){
  job.updatedByUid = currentUser.uid;
  job.updatedByName = currentUser.name;
  job.updatedAt = new Date().toISOString();
  if(isNew){
    job.createdByUid = currentUser.uid;
    job.createdByName = currentUser.name;
  }
}

async function cycleStatus(j){
  if(!canEditJobs()) return;
  const idx = STATUSES.indexOf(j.status);
  const nextStatus = STATUSES[(idx+1) % STATUSES.length];
  if(nextStatus === 'Done'){
    // Marking a job Done needs a record of what was actually done to
    // fix it — open the sheet instead of applying the status instantly,
    // so there's somewhere to add that note before it's saved.
    openJobSheet(j);
    el('f_status').value = 'Done';
    el('f_newNote').focus();
    toast('Add a note on what was done, then Save');
    return;
  }
  j.status = nextStatus;
  j.dateClosed = '';
  stampAudit(j, false);
  await DB.putJob(j);
  toast(`${j.room} → ${jobStatusLabel(j.status)}`);
}

// ---------------- job sheet (job-edit roles: edit, viewer: read-only) ----------------

function openJobSheet(job){
  const canEdit = canEditJobs();
  const canDelete = currentRole === 'maintenance';
  sheetReadOnly = !canEdit;
  editingId = job ? job.id : null;
  if(job && !viewedJobIds.has(job.id)){
    // Opening a job acknowledges just that one — its "new" badge (area
    // group, notification bell) clears without needing to mark every
    // other unrelated notification seen too.
    viewedJobIds.add(job.id);
    render();
    renderNotifications();
  }
  el('sheetTitle').textContent = job ? `${canEdit ? 'Edit' : 'View'} — ${job.room}` : 'New job';
  el('f_area').value = job ? roomFloor(job.room, job.floorName) : '';
  populateRoomSelect('f_room', 'f_area');
  if(job) el('f_room').value = job.room;
  populateAssetSelect('f_asset', 'f_room', (job && job.assetKey) || '');
  el('f_issuePreset').value = '';
  el('f_issue').value = job ? (job.issue||'') : '';
  el('f_status').value = job ? job.status : 'Open';
  el('f_source').value = job ? (job.source||'') : (currentUser.department || '');
  // New jobs always start Open — status only becomes changeable once a
  // job exists, and only job-edit roles can change it (cycle button or here).
  el('statusField').style.display = job ? '' : 'none';

  if(job && job.createdByName){
    const numberLine = job.jobNumber ? `${job.jobNumber} — ` : '';
    const createdLine = `Logged by ${job.createdByName} on ${fmtDateTime(job.dateLogged)}`;
    const hasUpdate = job.updatedByName && job.updatedAt && job.updatedAt !== job.dateLogged;
    const updatedLine = hasUpdate
      ? ` · Updated by ${job.updatedByName} on ${fmtDateTime(job.updatedAt)}` : '';
    const sourceLine = job.source ? ` · Reported by ${job.source}` : '';
    const assetLine = job.assetKey
      ? ` · 3D model: ${job.assetName || job.assetKey}${job.assetUnmatched ? ' (not in asset register)' : ''}`
      : '';
    el('sheetAudit').textContent = numberLine + createdLine + updatedLine + sourceLine + assetLine;
  } else {
    el('sheetAudit').textContent = '';
  }

  renderNotesList(job);
  el('f_newNote').value = '';
  el('addNoteRow').style.display = (job && canEdit) ? 'flex' : 'none';

  ['f_area','f_room','f_asset','f_source','f_issuePreset','f_issue','f_status'].forEach(id=>{
    el(id).disabled = sheetReadOnly;
  });
  el('deleteBtn').style.display = (job && canDelete) ? 'block' : 'none';
  el('saveBtn').style.display = canEdit ? 'block' : 'none';
  el('cancelBtn').textContent = canEdit ? 'Cancel' : 'Close';
  el('sheetBackdrop').classList.add('open');
}

function closeJobSheet(){
  el('sheetBackdrop').classList.remove('open');
  editingId = null;
}

// ---------------- new job wizard ----------------
// Creating a job is the one flow with no existing data to show —
// floor, then room, then what's wrong — so it's a short step-by-step
// wizard instead of a page of fields shown at once. Mirrors the Walk
// wizard's shape (progress line, Back/Next, Cancel confirms once
// there's something to lose) but has no draft persistence: a new job
// is a couple of taps, not a session spread across floors.
const NJ_STEP_LABELS = ['Floor', 'Room', 'Item', 'Issue details'];
let njStep = 0;
let njSubmitting = false;

// Set when the wizard was opened from a 3D-model deep link (see
// maybeApplyDeepLink() below) rather than manually — carried through to
// the saved job so it's traceable back to the exact tapped item, even
// though the asset key itself isn't a visible field anywhere in the UI.
let njPendingAssetKey = null;
let njPendingAssetName = '';
let njPendingAssetUnmatched = false;

function njHasProgress(){
  return !!(el('nj_area').value || el('nj_room').value || el('nj_issue').value.trim());
}

function openJobWizard(){
  njStep = 0;
  njPendingAssetKey = null;
  njPendingAssetName = '';
  njPendingAssetUnmatched = false;
  el('nj_area').value = '';
  populateRoomSelect('nj_room', 'nj_area');
  el('nj_asset').value = '';
  el('nj_source').value = currentUser.department || '';
  populateIssuePresetSelect('nj_issuePreset', '');
  el('nj_issue').value = '';
  renderJobWizardStep();
  el('jobWizardBackdrop').classList.add('open');
}

function closeJobWizard(){
  el('jobWizardBackdrop').classList.remove('open');
}

async function handleCancelJobWizard(){
  if(njHasProgress() && !(await showConfirm('Cancel this job?', 'What you’ve entered so far will be lost.', 'Cancel', 'Keep going'))) return;
  closeJobWizard();
}

// ---------------- 3D model deep link ----------------
// The 3D hotel model's "Log a job" button opens this app as a plain
// hyperlink — no shared login, no API, nothing the model needs to
// authenticate: ?new=1&asset=<assetKey>&source=3d-model&floor=...
// &location=...&name=.... The model doesn't need to know whether its
// own asset key is actually in our register; this app resolves it
// against the assets collection (populated from the model's own export
// by scripts/sync-assets.js — see README's "3D model integration").
// An unrecognised or not-yet-synced key still opens a prefilled job
// rather than failing outright, flagged so it's easy to find and match
// up later — the link must never be a dead end.
const DEEP_LINK_SOURCE_MAP = { '3d-model': 'Maintenance (3d model)' };

// Shared by the URL deep link (maybeApplyDeepLink, below) and the
// postMessage path (applyModelMessage, further down) — same fields,
// same prefill/fallback logic, whichever way the model actually
// delivered them.
async function applyJobRequest({ assetKey, fallbackFloor, fallbackLocation, fallbackName, sourceParam }){
  if(!canEditJobs()){
    showView('jobs');
    toast("This account can't log jobs — ask Maintenance, Housekeeping or Management");
    return;
  }
  if(!assetKey && !fallbackName && !fallbackLocation) return;

  let asset = null;
  if(assetKey){
    try{ asset = await DB.getAssetByKey(assetKey); }catch(e){ asset = null; }
  }

  showView('jobs');
  openJobWizard();

  njPendingAssetKey = assetKey || null;
  njPendingAssetUnmatched = !asset;
  njPendingAssetName = asset ? asset.name : fallbackName;

  const mappedSource = DEEP_LINK_SOURCE_MAP[sourceParam] || sourceParam;
  if(mappedSource && (config.departments||[]).includes(mappedSource)){
    el('nj_source').value = mappedSource;
  }

  const area = asset ? asset.floorName : '';
  const room = asset ? asset.room : '';
  const areaResolved = area && floorNames().includes(area);
  if(areaResolved){
    el('nj_area').value = area;
    njAdvanceFromArea();
    if(room){
      el('nj_room').value = room;
      if(el('nj_room').value === room) njAdvanceFromRoom();
    }
  }

  const issueBits = [];
  if(njPendingAssetName) issueBits.push(njPendingAssetName);
  if(!asset){
    const where = [fallbackLocation, fallbackFloor ? `${fallbackFloor} floor` : ''].filter(Boolean).join(', ');
    if(where) issueBits.push(where);
    if(assetKey) issueBits.push(`not in asset register: ${assetKey}`);
  } else if(!areaResolved){
    issueBits.push(`expected ${[area, room].filter(Boolean).join(' · ')} — pick manually`);
  }
  if(issueBits.length) el('nj_issue').value = issueBits.join(' — ') + ': ';

  renderJobWizardStep();
  toast(asset ? 'Prefilled from 3D model' : 'Opened from 3D model — asset not in register yet');
}

function maybeApplyDeepLink(){
  if(deepLinkApplied) return;
  if(!(configLoaded && roomsLoaded)) return;
  deepLinkApplied = true; // consumed at most once per sign-in, whatever the outcome

  const params = new URLSearchParams(location.search);
  if([...params.keys()].length){
    // Strip the query string immediately so reloading, or just leaving
    // the tab open and coming back later, doesn't reopen the same link.
    const cleanUrl = new URL(location.href);
    cleanUrl.search = '';
    history.replaceState(null, '', cleanUrl.toString());
  }
  if(params.get('new') !== '1') return;

  applyJobRequest({
    assetKey: params.get('asset') || '',
    fallbackFloor: params.get('floor') || '',
    fallbackLocation: params.get('location') || '',
    fallbackName: params.get('name') || '',
    sourceParam: params.get('source') || ''
  });
}

// Alternative to the plain URL link above: if the model keeps one tab
// open (window.open with a fixed target name) and sends later taps via
// postMessage instead of re-navigating it, each one applies here
// without a full page reload — no repeated Firestore listener
// reconnects, no pile of abandoned tabs. Trusted purely by origin,
// matched against whatever's set in Settings -> Site -> 3D model link;
// nothing is accepted if that's not configured. A message that arrives
// before config/rooms have loaded (e.g. the very first one, right
// after this tab was opened) is held and applied once they have, same
// as the URL path waits for the same two flags.
let pendingModelMessage = null;

function trustedModelOrigin(){
  if(!config.modelUrl) return null;
  try{ return new URL(config.modelUrl).origin; }catch(e){ return null; }
}

function applyModelMessage(data){
  applyJobRequest({
    assetKey: data.asset || '',
    fallbackFloor: data.floor || '',
    fallbackLocation: data.location || '',
    fallbackName: data.name || '',
    sourceParam: data.source || ''
  });
}

function maybeApplyPendingModelMessage(){
  if(!pendingModelMessage) return;
  if(!(configLoaded && roomsLoaded)) return;
  const data = pendingModelMessage;
  pendingModelMessage = null;
  applyModelMessage(data);
}

// Third way a deep link can arrive, desktop/Edge only: once someone switches on "open
// supported links" for this installed app (needs launch_handler in manifest.webmanifest,
// below), a plain <a> link to MaintDB — the model's own, or anywhere else — is handed to
// the already-running installed app window instead of opening a fresh browser tab, via
// the Launch Handler API rather than a URL load or a postMessage. Same ?new=1&asset=...
// fields as the URL path above, just delivered a third way; not gated by deepLinkApplied
// since each launch here is a genuinely new request, same reasoning as pendingModelMessage.
let pendingLaunchParams = null;

function applyLaunchParams(targetURL){
  let url;
  try{ url = new URL(targetURL); }catch(e){ return; }
  const params = new URLSearchParams(url.search);
  if(params.get('new') !== '1') return;
  applyJobRequest({
    assetKey: params.get('asset') || '',
    fallbackFloor: params.get('floor') || '',
    fallbackLocation: params.get('location') || '',
    fallbackName: params.get('name') || '',
    sourceParam: params.get('source') || ''
  });
}

function maybeApplyPendingLaunch(){
  if(!pendingLaunchParams) return;
  if(!(configLoaded && roomsLoaded)) return;
  const targetURL = pendingLaunchParams;
  pendingLaunchParams = null;
  applyLaunchParams(targetURL);
}

if('launchQueue' in window){
  window.launchQueue.setConsumer(launchParams => {
    if(!launchParams.targetURL) return;
    if(configLoaded && roomsLoaded) applyLaunchParams(launchParams.targetURL);
    else pendingLaunchParams = launchParams.targetURL; // only the latest matters, same as pendingModelMessage
  });
}

window.addEventListener('message', (event)=>{
  const trusted = trustedModelOrigin();
  if(!trusted || event.origin !== trusted) return;
  if(!event.data || event.data.type !== 'maintdb:logJob') return;
  if(configLoaded && roomsLoaded){
    applyModelMessage(event.data);
  } else {
    pendingModelMessage = event.data; // only the latest pending one matters
  }
});

function renderJobWizardStep(){
  hapticTick();
  el('njProgress').textContent = `Step ${njStep + 1} of ${NJ_STEP_LABELS.length} — ${NJ_STEP_LABELS[njStep]}`;
  // Once you've moved past picking Area/Room, those fields are hidden —
  // this line keeps them (and the 3D-model item, if this came from a
  // deep link) in view so it's obvious where the job you're about to
  // save is actually against.
  const picked = [el('nj_area').value, njStep >= 2 ? el('nj_room').value : '', njStep >= 3 ? njPendingAssetName : ''].filter(Boolean);
  el('njSummary').textContent = picked.join(' · ');
  el('njSummary').style.display = picked.length ? '' : 'none';
  el('njStepArea').style.display = njStep === 0 ? '' : 'none';
  el('njStepRoom').style.display = njStep === 1 ? '' : 'none';
  el('njStepAsset').style.display = njStep === 2 ? '' : 'none';
  el('njStepIssue').style.display = njStep === 3 ? '' : 'none';
  el('njBackBtn').style.display = njStep === 0 ? 'none' : '';
  el('njNextBtn').textContent = njStep === NJ_STEP_LABELS.length - 1 ? 'Save job' : 'Next';
}

function njGoBack(){
  if(njStep === 0) return;
  njStep--;
  renderJobWizardStep();
}

// Picking an area or room is a one-tap choice with only one sensible
// next move, so both auto-advance the wizard instead of making people
// tap Next again — Next/Back still work as a manual fallback (e.g.
// re-opening a step to double-check a choice).
function njAdvanceFromArea(){
  if(!el('nj_area').value) return;
  populateRoomSelect('nj_room', 'nj_area');
  njStep = 1;
  renderJobWizardStep();
}

function njAdvanceFromRoom(){
  if(!el('nj_room').value) return;
  // A deep link may already have resolved a specific item — show it
  // picked once the list loads, rather than blank, still changeable
  // from here.
  populateAssetSelect('nj_asset', 'nj_room', njPendingAssetKey || '');
  njStep = 2;
  renderJobWizardStep();
}

// The Item step is optional — picking one resolves it same as a deep
// link would; leaving it blank keeps whatever a deep link already
// resolved (including a deliberately "not in the register" match) so
// landing on this step without touching it never throws that away.
// The picked option's own text is the asset's name — no separate
// lookup needed, since populateAssetSelect() already fetched it.
function njAdvanceFromAsset(){
  const select = el('nj_asset');
  const picked = select.value;
  if(picked){
    njPendingAssetKey = picked;
    njPendingAssetName = select.selectedOptions[0] ? select.selectedOptions[0].textContent : '';
    njPendingAssetUnmatched = false;
  } else if(!njPendingAssetUnmatched){
    njPendingAssetKey = null;
    njPendingAssetName = '';
  }
  // njPendingAssetName is the authoritative source here (not the
  // select's own value) precisely because of the unmatched case above.
  populateIssuePresetSelect('nj_issuePreset', njPendingAssetName);
  njStep = 3;
  renderJobWizardStep();
}

async function njGoNext(){
  if(njStep === 0){
    if(!el('nj_area').value){ toast('Select a floor'); return; }
    njAdvanceFromArea();
    return;
  }
  if(njStep === 1){
    if(!el('nj_room').value){ toast('Select a room'); return; }
    njAdvanceFromRoom();
    return;
  }
  if(njStep === 2){
    njAdvanceFromAsset();
    return;
  }
  if(njSubmitting) return;
  njSubmitting = true;
  el('njNextBtn').disabled = true;
  try{
    await handleSaveNewJob();
  } finally {
    njSubmitting = false;
    el('njNextBtn').disabled = false;
  }
}

async function handleSaveNewJob(){
  const room = el('nj_room').value.trim();
  if(!room){ toast('Room is required'); return; }
  const job = { id: uid('j'), dateLogged: new Date().toISOString() };
  job.room = room;
  job.floorName = el('nj_area').value || null; // disambiguates roomFloor() for a room/space name shared by more than one floor
  job.issue = el('nj_issue').value.trim();
  job.status = 'Open';
  job.source = el('nj_source').value || currentUser.department || 'Maintenance';
  job.dateClosed = '';
  if(njPendingAssetKey){
    job.assetKey = njPendingAssetKey;
    job.assetName = njPendingAssetName || '';
    job.assetUnmatched = njPendingAssetUnmatched;
  }
  stampAudit(job, true);

  job.jobNumber = await DB.claimJobNumber(config.siteCode || 'JOB');
  await DB.putJob(job);
  hapticDone();
  closeJobWizard();
  toast(`Saved — ${job.jobNumber}`);
}

function renderNotesList(job){
  const wrap = el('notesList');
  const entries = job ? normalizeNotes(job) : [];
  if(entries.length === 0){
    wrap.innerHTML = `<div class="notes-empty">No notes yet</div>`;
    return;
  }
  wrap.innerHTML = entries.map(n => `
    <div class="note-entry">
      <div class="note-text">${escapeHtml(n.text)}</div>
      <div class="notes-meta">${escapeHtml(n.authorName || 'someone')}, ${fmtDateTime(n.createdAt)}</div>
    </div>
  `).join('');
}

async function handleAddNote(){
  if(!canEditJobs() || !editingId) return;
  const text = el('f_newNote').value.trim();
  if(!text) return;
  const job = jobs.find(j=>j.id===editingId);
  if(!job) return;

  const notes = normalizeNotes(job);
  notes.push({
    text,
    authorUid: currentUser.uid,
    authorName: currentUser.name,
    createdAt: new Date().toISOString()
  });
  job.notes = notes;
  stampAudit(job, false);

  await DB.putJob(job);
  el('f_newNote').value = '';
  renderNotesList(job);
  toast('Note added');
}

async function ensureRoomExists(number, floorName){
  if(!number) return;
  if(floorName) await ensureFloorExists(floorName);
  const floorLevel = floorName ? floorLevelFor(floorName) : null;
  // Matched by number AND floor, not number alone — a handful of room/space names
  // legitimately repeat across floors (Duke Lane/Eyre Lane elevation, Linen room
  // riser), and a number-only match would find whichever floor's room happens to
  // come first and overwrite ITS floorName with this one's, corrupting data that
  // scripts/sync-assets.js already got right.
  let r = rooms.find(r => r.number === number && (floorLevel == null || r.floorLevel === floorLevel));
  if(!r){
    r = { id: uid('r'), number, floorLevel, floorName: floorName || 'Unassigned' };
    await DB.putRoom(r);
  } else if(floorName && r.floorName !== floorName){
    r.floorName = floorName;
    r.floorLevel = floorLevel;
    await DB.putRoom(r);
  }
}

async function handleSaveJob(){
  if(!canEditJobs()) return;
  const room = el('f_room').value.trim();
  if(!room){ toast('Room is required'); return; }

  const isNew = !editingId;
  let job = editingId ? jobs.find(j=>j.id===editingId) : null;
  const previousStatus = job ? job.status : null;
  if(!job){
    job = { id: uid('j'), dateLogged: new Date().toISOString() };
  }
  // New jobs always start Open regardless of who's creating them — the
  // status field is only shown (and only readable from f_status) when
  // editing an existing job.
  const status = isNew ? 'Open' : el('f_status').value;

  // Marking a job Done needs a record of what was actually done to fix
  // it — block the save until the note thread has at least one entry
  // (add one via the Notes section above, then Save again).
  if(status === 'Done' && normalizeNotes(job).length === 0){
    toast('Add a note on what was done before marking it Closed');
    el('f_newNote').focus();
    return;
  }

  job.room = room;
  job.floorName = el('f_area').value || null; // disambiguates roomFloor() for a room/space name shared by more than one floor
  job.issue = el('f_issue').value.trim();
  job.status = status;
  job.source = el('f_source').value || currentUser.department || 'Maintenance';
  job.dateClosed = (status === 'Done') ? (job.dateClosed || new Date().toISOString()) : '';

  const fAssetSelect = el('f_asset');
  const pickedAssetKey = fAssetSelect.value;
  if(pickedAssetKey){
    job.assetKey = pickedAssetKey;
    job.assetName = fAssetSelect.selectedOptions[0] ? fAssetSelect.selectedOptions[0].textContent : '';
    job.assetUnmatched = false;
  } else if(!job.assetUnmatched){
    // Leave a deep-link's "not in the register" tag alone unless the
    // picker is actually used to resolve or clear it deliberately —
    // the field offers only in-register items, so it has no way to
    // represent that state itself.
    delete job.assetKey;
    delete job.assetName;
    delete job.assetUnmatched;
  }

  stampAudit(job, isNew);

  await DB.putJob(job);

  // Completing a PPM-generated job is what advances its schedule — the
  // task doc is only touched on the Open→Done transition, never on
  // every save, so re-saving an already-Done job doesn't push the date
  // out again.
  if(job.ppmTaskId && status === 'Done' && previousStatus !== 'Done'){
    const task = ppmTasks.find(t=>t.id === job.ppmTaskId);
    if(task){
      const basis = task.recurrenceType === 'fixed' ? task.nextDueAt : new Date().toISOString();
      task.nextDueAt = advanceDueDate(basis, task);
      task.lastCompletedAt = new Date().toISOString();
      task.lastCompletedJobId = job.id;
      task.activeJobId = null;
      await DB.putPpmTask(task);
    }
  }

  closeJobSheet();
  toast('Saved');
}

// Deleting a job removes it entirely — unlike marking Done, there's no
// note thread left behind to explain why. A reason is required and
// kept as a permanent record (with a full snapshot of the job) in a
// separate deletedJobs collection, so the "why" survives even though
// the job itself doesn't.
function openDeleteConfirm(){
  if(currentRole !== 'maintenance' || !editingId) return;
  const job = jobs.find(j=>j.id===editingId);
  if(!job) return;
  el('deleteConfirmSummary').textContent = `${job.room} — ${job.issue || '(no description)'}`;
  el('deleteReason').value = '';
  el('deleteConfirmBackdrop').classList.add('open');
}

function closeDeleteConfirm(){
  el('deleteConfirmBackdrop').classList.remove('open');
}

async function handleConfirmDelete(){
  if(currentRole !== 'maintenance' || !editingId) return;
  const reason = el('deleteReason').value.trim();
  if(!reason){ toast('A reason is required'); return; }
  const job = jobs.find(j=>j.id===editingId);
  if(!job) return;

  await DB.putDeletedJobRecord({
    id: uid('d'),
    job,
    reason,
    deletedByUid: currentUser.uid,
    deletedByName: currentUser.name,
    deletedAt: new Date().toISOString()
  });
  await DB.deleteJob(editingId);

  closeDeleteConfirm();
  closeJobSheet();
  toast('Deleted');
}

// ---------------- report sheet (housekeeping: raise a problem) ----------------

function openReportSheet(){
  el('r_area').value = '';
  populateRoomSelect('r_room', 'r_area');
  el('r_asset').value = '';
  populateAssetSelect('r_asset', 'r_room'); // room is blank, so this also resets r_issuePreset to the generic list
  el('r_issue').value = '';
  el('reportBackdrop').classList.add('open');
}

function closeReportSheet(){
  el('reportBackdrop').classList.remove('open');
}

async function handleSubmitReport(){
  const room = el('r_room').value.trim();
  if(!room){ toast('Select a room'); return; }
  const issue = el('r_issue').value.trim();
  if(!issue){ toast('Describe the problem'); return; }

  const job = {
    id: uid('j'),
    room,
    issue,
    status: 'Open',
    notes: '',
    source: currentUser.department || 'Housekeeping',
    dateLogged: new Date().toISOString(),
    dateClosed: ''
  };
  const rAssetSelect = el('r_asset');
  const pickedAssetKey = rAssetSelect.value;
  if(pickedAssetKey){
    job.assetKey = pickedAssetKey;
    job.assetName = rAssetSelect.selectedOptions[0] ? rAssetSelect.selectedOptions[0].textContent : '';
    job.assetUnmatched = false;
  }
  stampAudit(job, true);
  job.jobNumber = await DB.claimJobNumber(config.siteCode || 'JOB');
  await DB.putJob(job);
  closeReportSheet();
  toast(`Reported — thanks! (${job.jobNumber})`);
}

// ---------------- Fire & Security Walk wizard ----------------
// Floor-by-floor (one step per Area), each with a multi-select fault
// checklist that defaults to none selected ("all in order") plus an
// optional freehand note. Nothing is written to Firestore until "Finish
// walk" on the last floor — everything lives in memory until then, so
// "Cancel walk" can discard it all with zero partial writes. Each
// tapped fault gets its own room, defaulting to an auto-created
// "{Area} Corridor" catch-all (a floor-unique room, so different
// floors' corridor jobs don't collide into one room group) but
// switchable to any real room on that floor — e.g. the AC control
// panel a P10 fault actually lives in, or whichever room is nearest an
// emergency light — so the job lands on the right room, not just "the
// floor" in general.

let walkAreas = [];
let walkIndex = 0;
let walkData = {}; // { [area]: { faults: Map<issue, room>, note: string, completedAt: string|null } }
let walkStartedAt = null;

// A walk fault is normally just its name (a plain string) and applies
// to every floor, with its room picker scoped to that floor — the
// common case, and how every fault worked before per-floor
// restriction existed. A fault tied to one specific floor (e.g. a P10
// error code only visible on the 6th floor's AC panel) is instead
// {name, areas: [floor], wholeHotelRooms}: `areas` limits which
// floor(s) offer it as an option at all, and `wholeHotelRooms` — for
// when the thing being checked in one place can actually affect a
// room anywhere — widens its room picker to every room in the hotel
// instead of just the floor it's checked from.
function walkFaultName(f){ return typeof f === 'string' ? f : f.name; }
function walkFaultAreas(f){ return (typeof f === 'string' || !f.areas || !f.areas.length) ? null : f.areas; }
function walkFaultWholeHotel(f){ return typeof f === 'string' ? false : !!f.wholeHotelRooms; }
function walkFaultsForArea(area){
  return (config.walkFaults||[]).filter(f=>{
    const areas = walkFaultAreas(f);
    return !areas || areas.includes(area);
  });
}

// Walk order: floors highest-to-lowest (Roof/9th down to Basement, by
// the model's own floorLevel), then any manually-added non-floor areas
// (Bar, Kitchen, Reception, ...) after, in whatever order they were
// added. This only affects the walk's own step order — the main job
// list still groups by floorNames()' order.
function walkAreaOrder(areas){
  const withLevel = [], others = [];
  areas.forEach(a=>{
    const lvl = floorLevelFor(a);
    if(lvl !== null) withLevel.push({a, lvl}); else others.push(a);
  });
  withLevel.sort((x,y)=> y.lvl - x.lvl);
  return [...withLevel.map(f=>f.a), ...others];
}

// Saved to localStorage on every meaningful change so a walk survives
// the app being backgrounded, reloaded, or actually closed mid-walk —
// not just a stray tap. The backdrop no longer closes the wizard at
// all (see wiring below); Cancel is the only deliberate way out, and
// confirms once there's anything to lose.
const WALK_DRAFT_KEY = 'walkDraft';

function walkHasProgress(){
  return walkIndex > 0 || walkAreas.some(a => walkData[a] && (walkData[a].faults.size > 0 || walkData[a].note));
}

function persistWalkDraft(){
  try{
    const data = {};
    walkAreas.forEach(a=>{
      data[a] = { faults: Array.from(walkData[a].faults.entries()), note: walkData[a].note, completedAt: walkData[a].completedAt };
    });
    localStorage.setItem(WALK_DRAFT_KEY, JSON.stringify({ walkAreas, walkIndex, walkStartedAt, data }));
  }catch(e){}
}

function clearWalkDraft(){
  try{ localStorage.removeItem(WALK_DRAFT_KEY); }catch(e){}
}

function loadWalkDraft(){
  try{
    const raw = localStorage.getItem(WALK_DRAFT_KEY);
    if(!raw) return null;
    const parsed = JSON.parse(raw);
    return (parsed && Array.isArray(parsed.walkAreas)) ? parsed : null;
  }catch(e){ return null; }
}

function draftHasProgress(draft){
  if(draft.walkIndex > 0) return true;
  return Object.values(draft.data || {}).some(d => (d.faults && d.faults.length) || d.note);
}

async function openWalkWizard(){
  if(!floorNames().length){ toast('Add floors in Settings first'); return; }

  const draft = loadWalkDraft();
  if(draft && draftHasProgress(draft) &&
     await showConfirm('Resume walk?', `You started a walk earlier — floor ${draft.walkIndex + 1} of ${draft.walkAreas.length}. Resume it, or start fresh?`, 'Resume', 'Start fresh')){
    walkAreas = draft.walkAreas;
    walkIndex = draft.walkIndex;
    walkStartedAt = draft.walkStartedAt;
    walkData = {};
    walkAreas.forEach(a=>{
      const d = (draft.data && draft.data[a]) || { faults: [], note: '', completedAt: null };
      walkData[a] = { faults: new Map(d.faults), note: d.note || '', completedAt: d.completedAt || null };
    });
  } else {
    clearWalkDraft();
    walkAreas = walkAreaOrder(floorNames());
    walkIndex = 0;
    walkData = {};
    walkStartedAt = new Date().toISOString();
    walkAreas.forEach(a => walkData[a] = { faults: new Map(), note: '', completedAt: null });
    persistWalkDraft();
  }
  renderWalkStep();
  el('walkBackdrop').classList.add('open');
}

function closeWalkWizard(){
  el('walkBackdrop').classList.remove('open');
}

// Cancelling is now the only deliberate way to abandon a walk (the
// backdrop tap that used to do this silently is gone) — still a
// one-tap no-op if nothing's actually been logged yet, but confirms
// once there's real progress on the line.
async function handleCancelWalk(){
  if(walkHasProgress() && !(await showConfirm('Cancel this walk?', 'Everything logged so far will be lost.', 'Cancel walk', 'Keep walking'))) return;
  clearWalkDraft();
  closeWalkWizard();
}

function renderWalkStep(){
  hapticTick();
  const area = walkAreas[walkIndex];
  const data = walkData[area];
  el('walkProgress').textContent = `Floor ${walkIndex + 1} of ${walkAreas.length}`;
  el('walkFloorName').textContent = area;

  const defaultRoom = `${area} Corridor`;
  const areaRooms = rooms.filter(r => r.floorName === area)
    .sort((a,b)=> a.number.localeCompare(b.number, undefined, {numeric:true}));
  const floorRoomOptionsHtml = `<option value="${escapeHtml(defaultRoom)}">${escapeHtml(defaultRoom)} (default)</option>` +
    areaRooms.map(r=>`<option value="${escapeHtml(r.number)}">${escapeHtml(r.number)}</option>`).join('');

  // A whole-hotel fault (e.g. P10, checked from the 6th floor panel but
  // possibly about a unit on any floor) offers every room, grouped by
  // area, instead of just this floor's — built once per render since
  // it doesn't depend on which floor is being walked.
  const hotelRoomOptionsHtml = `<option value="${escapeHtml(defaultRoom)}">${escapeHtml(defaultRoom)} (default)</option>` +
    walkAreaOrder(floorNames()).map(a=>{
      const areaRoomList = rooms.filter(r=>r.floorName===a)
        .sort((x,y)=> x.number.localeCompare(y.number, undefined, {numeric:true}));
      if(!areaRoomList.length) return '';
      return `<optgroup label="${escapeHtml(a)}">` +
        areaRoomList.map(r=>`<option value="${escapeHtml(r.number)}">${escapeHtml(r.number)}</option>`).join('') +
        `</optgroup>`;
    }).join('');

  // Each fault's room picker is built once per render and toggled via
  // direct DOM manipulation (not a full re-render on every tap) — a
  // full re-render would stomp on whatever's mid-typed in the Note box
  // below, since that's only saved back to walkData on Back/Next. A
  // fault can have more than one room (e.g. several P10s found around
  // the hotel in one walk) — tapping the chip logs the default room to
  // start, and "+ Add another room" appends more, each independently
  // removable.
  const wrap = el('walkFaultChips');
  wrap.innerHTML = '';
  walkFaultsForArea(area).forEach(f=>{
    const name = walkFaultName(f);
    const roomOptionsHtml = walkFaultWholeHotel(f) ? hotelRoomOptionsHtml : floorRoomOptionsHtml;

    const row = document.createElement('div');
    row.className = 'walk-fault-row';

    const chip = document.createElement('div');
    chip.className = 'chip' + (data.faults.has(name) ? ' active' : '');
    chip.textContent = name;
    row.appendChild(chip);

    const roomsWrap = document.createElement('div');
    roomsWrap.className = 'walk-fault-rooms';
    roomsWrap.style.display = data.faults.has(name) ? '' : 'none';
    row.appendChild(roomsWrap);

    const linesWrap = document.createElement('div');
    linesWrap.className = 'walk-fault-room-lines';
    roomsWrap.appendChild(linesWrap);

    function syncRooms(){
      data.faults.set(name, Array.from(linesWrap.querySelectorAll('select')).map(s=>s.value));
      persistWalkDraft();
    }

    function addRoomLine(room){
      const line = document.createElement('div');
      line.className = 'walk-fault-room-line';

      const select = document.createElement('select');
      select.className = 'walk-fault-room';
      select.innerHTML = roomOptionsHtml;
      select.value = room;
      select.addEventListener('click', e => e.stopPropagation());
      select.addEventListener('change', syncRooms);

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'walk-fault-room-remove';
      removeBtn.textContent = '×';
      removeBtn.addEventListener('click', e=>{
        e.stopPropagation();
        line.remove();
        if(linesWrap.children.length === 0){
          // no rooms left for this fault — untick it entirely
          data.faults.delete(name);
          chip.classList.remove('active');
          roomsWrap.style.display = 'none';
          persistWalkDraft();
        } else {
          syncRooms();
        }
      });

      line.appendChild(select);
      line.appendChild(removeBtn);
      linesWrap.appendChild(line);
    }

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'walk-fault-room-add';
    addBtn.textContent = '+ Add another room';
    addBtn.addEventListener('click', e=>{
      e.stopPropagation();
      addRoomLine(defaultRoom);
      syncRooms();
    });
    roomsWrap.appendChild(addBtn);

    if(data.faults.has(name)){
      const existingRooms = data.faults.get(name);
      (existingRooms && existingRooms.length ? existingRooms : [defaultRoom]).forEach(addRoomLine);
    }

    chip.addEventListener('click', ()=>{
      if(data.faults.has(name)){
        data.faults.delete(name);
        chip.classList.remove('active');
        roomsWrap.style.display = 'none';
        linesWrap.innerHTML = '';
      } else {
        linesWrap.innerHTML = '';
        data.faults.set(name, [defaultRoom]);
        addRoomLine(defaultRoom);
        chip.classList.add('active');
        roomsWrap.style.display = '';
      }
      persistWalkDraft();
    });

    wrap.appendChild(row);
  });

  el('walkNote').value = data.note;
  el('walkBackBtn').style.display = walkIndex > 0 ? '' : 'none';
  el('walkNextBtn').textContent = (walkIndex === walkAreas.length - 1) ? 'Finish walk' : 'Next floor';
}

function saveCurrentWalkStep(){
  const area = walkAreas[walkIndex];
  if(area) walkData[area].note = el('walkNote').value.trim();
  persistWalkDraft();
}

function walkGoBack(){
  saveCurrentWalkStep();
  if(walkIndex > 0){
    walkIndex--;
    renderWalkStep();
    persistWalkDraft();
  }
}

// finishWalk() below does one sequential Firestore write per fault
// plus the walk record itself — on a slow connection with several
// faults logged, that's a real window where the button is still
// sitting there tappable. A second tap (impatience, or just a
// touchscreen double-tap) would re-enter this while walkIndex is
// still on the last floor, calling finishWalk() again and writing a
// second walk record — and very possibly duplicate jobs too, since
// the per-fault duplicate check reads the local jobs cache, which
// won't have caught up between two near-simultaneous calls. The guard
// below makes a second tap during submission a no-op.
let walkSubmitting = false;

async function walkGoNext(){
  if(walkSubmitting) return;
  saveCurrentWalkStep();
  // Stamped on forward progress only — going Back to revise a floor
  // doesn't count as re-completing it until Next is tapped again, so a
  // gap between two floors' timestamps always reflects real time spent.
  walkData[walkAreas[walkIndex]].completedAt = new Date().toISOString();
  if(walkIndex === walkAreas.length - 1){
    walkSubmitting = true;
    el('walkNextBtn').disabled = true;
    try {
      await finishWalk();
    } finally {
      walkSubmitting = false;
      el('walkNextBtn').disabled = false;
    }
  } else {
    walkIndex++;
    renderWalkStep();
    persistWalkDraft();
  }
}

async function createWalkJob(room, issue, note, floorName){
  const job = {
    id: uid('j'),
    room,
    floorName: floorName || null,
    issue,
    status: 'Open',
    source: 'Fire & Security Walk',
    dateLogged: new Date().toISOString(),
    dateClosed: ''
  };
  if(note){
    job.notes = [{
      text: note,
      authorUid: currentUser.uid,
      authorName: currentUser.name,
      createdAt: job.dateLogged
    }];
  }
  stampAudit(job, true);
  job.jobNumber = await DB.claimJobNumber(config.siteCode || 'JOB');
  await DB.putJob(job);
}

// A named fault (from the Walk Faults checklist, not a freehand "Walk
// note") gets matched against any job already open for that exact
// room + issue text before logging a new one — so a fault a walk keeps
// re-finding (an EM light fitting that takes days to build, test and
// fit) stays as the ONE job it already is, tracked through its status
// changes, rather than spawning a fresh duplicate every walk that
// re-confirms it's still broken. Matching is on room *and* issue, so
// picking a different room for the same fault on a later walk (e.g.
// "nearest room" judged differently) starts a fresh job rather than
// reconfirming the old one — the trade-off for room-level precision.
// Returns true if a new job was created, false if an existing one was
// found (and, when possible, reconfirmed).
async function logWalkFinding(room, issue, note, floorName){
  const existing = jobs.find(j => j.room === room && j.issue === issue && j.status !== 'Done');
  if(existing){
    // Both roles that can run a walk (maintenance, housekeeping) can
    // now update an existing job, so either appends a "still present"
    // note here. The walk's own record (Walk History) shows the fault
    // was found again today either way.
    if(canEditJobs()){
      const notes = normalizeNotes(existing);
      notes.push({
        text: note || "Still present on today's walk",
        authorUid: currentUser.uid,
        authorName: currentUser.name,
        createdAt: new Date().toISOString()
      });
      existing.notes = notes;
      stampAudit(existing, false);
      await DB.putJob(existing);
    }
    return false;
  }
  await createWalkJob(room, issue, note, floorName);
  return true;
}

async function finishWalk(){
  const floors = walkAreas.map(area=>{
    const data = walkData[area];
    // A fault can carry more than one room (e.g. several P10s found in
    // one walk) — de-duplicated so picking the same room twice by
    // accident doesn't log the same finding as two separate jobs.
    const faults = Array.from(data.faults, ([issue, rooms]) => ({issue, rooms: [...new Set(rooms)]}));
    return { area, faults, note: data.note || '', allClear: faults.length === 0 && !data.note, completedAt: data.completedAt };
  });

  let newCount = 0, reconfirmedCount = 0;
  for(const floor of floors){
    if(floor.allClear) continue;
    if(floor.faults.length === 0){
      // Freehand notes aren't matched/de-duplicated — different days'
      // notes are usually about different things, so each is its own job.
      const room = `${floor.area} Corridor`;
      await ensureRoomExists(room, floor.area);
      await createWalkJob(room, 'Walk note', floor.note, floor.area);
      newCount++;
    } else {
      for(const {issue, rooms: faultRooms} of floor.faults){
        for(const room of faultRooms){
          // A whole-hotel fault's room can belong to a different floor
          // than the one actually being walked (that's the point) — if
          // the room already exists, keep its own area rather than
          // stamping it with whichever floor this walk step is on;
          // only a genuinely new room (the {Floor} Corridor catch-all)
          // should be created against the floor being walked. The job
          // gets the same resolved floor, for the same reason roomFloor()
          // now prefers a stored floorName over a number-only room
          // lookup — this name may exist on more than one floor.
          const knownRoom = rooms.find(r => r.number === room);
          const resolvedFloor = knownRoom ? knownRoom.floorName : floor.area;
          await ensureRoomExists(room, resolvedFloor);
          const isNew = await logWalkFinding(room, issue, floor.note, resolvedFloor);
          if(isNew) newCount++; else reconfirmedCount++;
        }
      }
    }
  }

  // Record the walk itself — even an all-clear one — so there's proof
  // the walk actually happened, not just a trail of faults found.
  const walk = {
    id: uid('w'),
    conductedByUid: currentUser.uid,
    conductedByName: currentUser.name,
    startedAt: walkStartedAt,
    finishedAt: new Date().toISOString(),
    floors
  };
  await DB.putWalk(walk);

  hapticDone();
  clearWalkDraft();
  closeWalkWizard();
  let msg;
  if(newCount === 0 && reconfirmedCount === 0) msg = 'Walk logged — all in order';
  else if(newCount > 0 && reconfirmedCount > 0) msg = `Walk logged — ${newCount} new, ${reconfirmedCount} still open`;
  else if(newCount > 0) msg = `Walk logged — ${newCount} new issue${newCount===1?'':'s'}`;
  else msg = `Walk logged — ${reconfirmedCount} already logged`;
  toast(msg);
}

// ---------------- Walk History report (all signed-in roles) ----------------

function openWalkHistory(){
  renderWalkHistory();
  el('walkHistoryBackdrop').classList.add('open');
}

function closeWalkHistory(){
  el('walkHistoryBackdrop').classList.remove('open');
}

// Local calendar day the walk started on (not the raw UTC date in the
// ISO string) — so a late-night walk groups with the day staff would
// actually call "today."
function walkDayKey(iso){
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

function fmtDayHeading(dayKey){
  const [y,m,d] = dayKey.split('-').map(Number);
  return new Date(y, m-1, d).toLocaleDateString('en-GB', {weekday:'long', day:'numeric', month:'long'});
}

// A walk record's own faults[] has changed shape as the walk feature
// grew — a plain string (oldest walks, one room-less job per fault), a
// single {issue, room} (one room per fault), or the current {issue,
// rooms} (a fault can cover several rooms in one walk). Normalizing
// here means every reader just deals with {issue, rooms}.
function normalizeWalkFault(f){
  if(typeof f === 'string') return { issue: f, rooms: [] };
  if(Array.isArray(f.rooms)) return { issue: f.issue, rooms: f.rooms };
  if(f.room) return { issue: f.issue, rooms: [f.room] };
  return { issue: f.issue, rooms: [] };
}

function walkSummary(w){
  const floors = w.floors || [];
  const totalFaults = floors.reduce((n,f)=> n + (f.faults||[]).reduce((m,x)=>{
    const { rooms } = normalizeWalkFault(x);
    return m + Math.max(rooms.length, 1);
  }, 0), 0);
  const anyIssues = floors.some(f=>!f.allClear);
  const label = !anyIssues ? 'All clear' : (totalFaults > 0 ? `${totalFaults} issue${totalFaults===1?'':'s'} found` : 'Notes only');
  return { totalFaults, anyIssues, label };
}

function renderWalkHistory(){
  const wrap = el('walkHistoryList');
  const sorted = [...walks].sort((a,b)=> (b.startedAt||'').localeCompare(a.startedAt||''));

  if(sorted.length === 0){
    wrap.innerHTML = `<div class="notif-empty">No walks logged yet</div>`;
    return;
  }

  // Group into calendar days, most recent first — only the most recent
  // day starts expanded, so a long history stays a scroll of headings
  // rather than a wall of every walk ever done.
  const dayKeys = [];
  const byDay = {};
  sorted.forEach(w=>{
    const key = walkDayKey(w.startedAt);
    if(!byDay[key]){ byDay[key] = []; dayKeys.push(key); }
    byDay[key].push(w);
  });

  wrap.innerHTML = dayKeys.map((key, dayIdx)=>{
    const dayWalks = byDay[key];
    const dayFaults = dayWalks.reduce((n,w)=> n + walkSummary(w).totalFaults, 0);
    const dayIssueWalks = dayWalks.filter(w=>walkSummary(w).anyIssues).length;
    const dayStats = dayIssueWalks === 0
      ? `${dayWalks.length} walk${dayWalks.length===1?'':'s'} · all clear`
      : `${dayWalks.length} walk${dayWalks.length===1?'':'s'} · ${dayFaults} issue${dayFaults===1?'':'s'}`;

    return `
      <details class="walk-day"${dayIdx===0?' open':''}>
        <summary>
          <span class="walk-day-date">${escapeHtml(fmtDayHeading(key))}</span>
          <span class="walk-day-stats">${escapeHtml(dayStats)}</span>
        </summary>
        <div class="walk-day-body">
          ${dayWalks.map(w=>renderWalkEntry(w)).join('')}
        </div>
      </details>
    `;
  }).join('');
}

function renderWalkEntry(w){
  const floors = w.floors || [];
  const { anyIssues, label } = walkSummary(w);

  return `
      <div class="walk-entry">
        <div class="walk-entry-head">
          <div>
            <div class="walk-entry-date">${fmtDateTime(w.startedAt)}</div>
            <div class="walk-entry-by">${escapeHtml(w.conductedByName || 'someone')}</div>
          </div>
          <span class="walk-entry-summary ${anyIssues ? 'has-issues' : 'clear'}">${escapeHtml(label)}</span>
        </div>
        <div class="walk-entry-floors">
          ${floors.map((f,i)=>{
            // Elapsed since the previous floor was completed (or since
            // the walk started, for the first floor) — a run of very
            // short gaps is the tell for someone tapping through at
            // their desk instead of actually walking the floors.
            const prevTime = i === 0 ? w.startedAt : floors[i-1].completedAt;
            const elapsed = (f.completedAt && prevTime)
              ? fmtElapsed(new Date(f.completedAt) - new Date(prevTime)) : '';
            return `
            <div class="walk-floor-row">
              <span class="walk-floor-label">${escapeHtml(f.area)}</span>
              ${f.allClear
                ? `<span class="walk-clear-badge">All clear</span>`
                : (f.faults && f.faults.length
                  ? `<span class="walk-fault-list">${f.faults.map(fault=>{
                      const { issue, rooms } = normalizeWalkFault(fault);
                      // One chip per room the fault was found in (so
                      // several P10s in one walk show as separate
                      // entries) — a room matching the plain corridor
                      // catch-all isn't worth calling out, and a fault
                      // logged with no room at all (pre-room-picker
                      // walks) just shows the issue name once.
                      const tagRooms = rooms.filter(r=>r!==`${f.area} Corridor`);
                      if(rooms.length === 0){
                        return `<span class="fault-chip">${escapeHtml(issue)}</span>`;
                      }
                      return rooms.map(room=>{
                        const roomTag = tagRooms.includes(room) ? ` · ${escapeHtml(room)}` : '';
                        return `<span class="fault-chip">${escapeHtml(issue)}${roomTag}</span>`;
                      }).join('');
                    }).join('')}</span>`
                  : '')}
              ${f.completedAt ? `<span class="walk-floor-time">${fmtTimeOnly(f.completedAt)}${elapsed ? ` · +${elapsed}` : ''}</span>` : ''}
              ${f.note ? `<div class="walk-floor-note">${escapeHtml(f.note)}</div>` : ''}
            </div>
          `;
          }).join('')}
        </div>
      </div>
    `;
}

// ---------------- User Guide (static content, works pre- and post-login) ----------------

function openGuide(){
  el('guideBackdrop').classList.add('open');
}

function closeGuide(){
  el('guideBackdrop').classList.remove('open');
}

// ---------------- PPM: planned preventative maintenance (maintenance only) ----------------
// Recurring/compliance schedules (fire alarm tests, servicing, statutory
// checks) rather than reactive faults. A task's own doc just holds the
// schedule; when it falls due, checkPpmDue() creates an ordinary job for
// it (source: 'PPM', linked via ppmTaskId) — completing that job through
// the normal Done flow is what advances the schedule. See checkPpmDue()
// and the PPM hook in handleSaveJob() below.

function fmtRecurrence(task){
  const unit = task.intervalValue === 1 ? task.intervalUnit.replace(/s$/,'') : task.intervalUnit;
  const freq = `Every ${task.intervalValue} ${unit}`;
  return task.recurrenceType === 'fixed' ? `${freq} (fixed)` : `${freq} (rolling)`;
}

function ppmDueStatus(task){
  const daysUntil = (new Date(task.nextDueAt).getTime() - Date.now()) / 86400000;
  if(daysUntil < 0) return 'overdue';
  if(daysUntil <= 7) return 'soon';
  return 'ok';
}

// Fixed: next due is always computed from the previous *scheduled* date,
// so a late completion doesn't shift the whole future schedule. Rolling:
// next due is computed from whenever the task actually gets completed.
function advanceDueDate(fromIso, task){
  const d = new Date(fromIso);
  const n = task.intervalValue;
  switch(task.intervalUnit){
    case 'days': d.setDate(d.getDate() + n); break;
    case 'weeks': d.setDate(d.getDate() + n*7); break;
    case 'months': d.setMonth(d.getMonth() + n); break;
    case 'years': d.setFullYear(d.getFullYear() + n); break;
  }
  return d.toISOString();
}

// There's no server/cron in this architecture, so a PPM task only comes
// due when someone with the app open triggers this check (on data load
// and every 15 minutes thereafter, same cadence as checkForUpdate()) —
// if nobody opens the app on the day something falls due, it won't
// appear as a job until someone next does. Each due task becomes one
// ordinary job (source: 'PPM', linked via ppmTaskId); activeJobId stops
// the same task spawning a second job while the first is still open.
async function checkPpmDue(){
  if(currentRole !== 'maintenance' || !currentUser) return;
  const now = Date.now();
  for(const task of ppmTasks){
    if(task.activeJobId) continue;
    if(new Date(task.nextDueAt).getTime() > now) continue;
    const job = {
      id: uid('j'),
      room: task.room,
      floorName: task.floorName || null,
      issue: task.name,
      status: 'Open',
      source: 'PPM',
      ppmTaskId: task.id,
      dateLogged: new Date().toISOString(),
      dateClosed: ''
    };
    stampAudit(job, true);
    // Claim-and-create happens in one Firestore transaction (see
    // db.js) — this check firing again for the same task while this
    // call is still mid-loop (its own writes re-trigger the realtime
    // listener) is exactly what this guards against, so a fresh
    // uid('j') per re-entrant attempt is fine: only one ever wins.
    await DB.claimPpmTaskAndCreateJob(task.id, job, config.siteCode || 'JOB');
  }
}

function openPpmList(){
  renderPpmList();
  el('ppmBackdrop').classList.add('open');
}

function closePpmList(){
  el('ppmBackdrop').classList.remove('open');
}

function renderPpmList(){
  const wrap = el('ppmList');
  if(!wrap) return; // called from subscribeData() before the DOM exists on very first paint is not possible, but stay defensive
  if(ppmTasks.length === 0){
    wrap.innerHTML = `<div class="notif-empty">No PPM tasks yet — tap Add task to create one</div>`;
    return;
  }
  const sorted = [...ppmTasks].sort((a,b)=> new Date(a.nextDueAt) - new Date(b.nextDueAt));
  const statusLabel = { overdue: 'Overdue', soon: 'Due soon', ok: 'Upcoming' };
  wrap.innerHTML = sorted.map(t=>{
    const status = ppmDueStatus(t);
    const metaParts = [fmtRecurrence(t)];
    if(t.room) metaParts.unshift(t.room);
    if(t.contractor) metaParts.push(t.contractor);
    return `
      <div class="ppm-item" data-id="${t.id}">
        <div class="ppm-item-top">
          <div class="ppm-item-name">${escapeHtml(t.name)}</div>
          <span class="ppm-status ppm-status-${status}">${statusLabel[status]}</span>
        </div>
        <div class="ppm-item-meta">${escapeHtml(metaParts.join(' · '))}</div>
        <div class="ppm-item-due">Due ${fmtDate(t.nextDueAt)}</div>
      </div>
    `;
  }).join('');
  wrap.querySelectorAll('.ppm-item').forEach(node=>{
    node.addEventListener('click', ()=>{
      const task = ppmTasks.find(t=>t.id === node.dataset.id);
      if(task) openPpmTaskSheet(task);
    });
  });
}

function openPpmTaskSheet(task){
  if(currentRole !== 'maintenance') return;
  ppmEditingId = task ? task.id : null;
  el('ppmTaskSheetTitle').textContent = task ? 'Edit PPM Task' : 'New PPM Task';
  el('p_name').value = task ? task.name : '';
  el('p_area').value = (task && task.room) ? roomFloor(task.room, task.floorName) : '';
  populateRoomSelect('p_room', 'p_area');
  if(task && task.room) el('p_room').value = task.room;
  el('p_recurrenceType').value = task ? task.recurrenceType : 'fixed';
  el('p_intervalValue').value = task ? task.intervalValue : 1;
  el('p_intervalUnit').value = task ? task.intervalUnit : 'weeks';
  el('p_nextDueAt').value = task ? toDateInputValue(task.nextDueAt) : toDateInputValue();
  el('p_contractor').value = task ? (task.contractor || '') : '';
  el('ppmTaskDeleteBtn').style.display = task ? 'block' : 'none';
  if(task){
    const parts = [];
    if(task.lastCompletedAt) parts.push(`Last done ${fmtDateTime(task.lastCompletedAt)}`);
    if(task.createdByName) parts.push(`Added by ${task.createdByName}`);
    el('ppmTaskAudit').textContent = parts.join(' · ');
  } else {
    el('ppmTaskAudit').textContent = '';
  }
  el('ppmTaskBackdrop').classList.add('open');
}

function closePpmTaskSheet(){
  el('ppmTaskBackdrop').classList.remove('open');
  ppmEditingId = null;
}

async function handleSavePpmTask(){
  if(currentRole !== 'maintenance') return;
  const name = el('p_name').value.trim();
  if(!name){ toast('Task name is required'); return; }
  const room = el('p_room').value.trim();
  if(!room){ toast('Room is required'); return; }
  const nextDueRaw = el('p_nextDueAt').value;
  if(!nextDueRaw){ toast('Next due date is required'); return; }
  const intervalValue = parseInt(el('p_intervalValue').value, 10);
  if(!intervalValue || intervalValue < 1){ toast('Enter a valid interval'); return; }

  const isNew = !ppmEditingId;
  let task = ppmEditingId ? ppmTasks.find(t=>t.id===ppmEditingId) : null;
  if(!task) task = { id: uid('p') };

  task.name = name;
  task.room = room;
  task.floorName = el('p_area').value || null; // disambiguates roomFloor() for a room/space name shared by more than one floor
  task.recurrenceType = el('p_recurrenceType').value;
  task.intervalValue = intervalValue;
  task.intervalUnit = el('p_intervalUnit').value;
  task.nextDueAt = new Date(nextDueRaw + 'T00:00:00').toISOString();
  task.contractor = el('p_contractor').value.trim();
  task.updatedByUid = currentUser.uid;
  task.updatedByName = currentUser.name;
  task.updatedAt = new Date().toISOString();
  if(isNew){
    task.createdByUid = currentUser.uid;
    task.createdByName = currentUser.name;
    task.createdAt = task.updatedAt;
    task.lastCompletedAt = null;
    task.lastCompletedJobId = null;
    task.activeJobId = null;
  }

  await DB.putPpmTask(task);
  closePpmTaskSheet();
  toast('Saved');
}

async function handleDeletePpmTask(){
  if(currentRole !== 'maintenance' || !ppmEditingId) return;
  await DB.deletePpmTask(ppmEditingId);
  closePpmTaskSheet();
  toast('Deleted');
}

// ---------------- Reports (maintenance and management) ----------------
// Two views built from data already loaded client-side (jobs, walks,
// ppmTasks) — nothing new synced from Firestore, purely computed on
// open/tab-switch. Summary is period-scoped (all time / last 30 / 90
// days); Faults by Room is deliberately all-time, since spotting a
// recurring problem needs the full history, not a rolling window.

let reportsTab = 'summary';
let reportsPeriod = '30';

function reportPeriodCutoff(period){
  if(period === 'all') return null;
  const days = { '7': 7, '30': 30, '90': 90 }[period] || 30;
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString();
}

function fmtDuration(ms){
  if(ms == null) return '—';
  const hours = ms / 3600000;
  return hours < 24 ? `${hours.toFixed(1)}h` : `${(hours/24).toFixed(1)}d`;
}

function computeSummaryReport(period){
  const cutoff = reportPeriodCutoff(period);
  const loggedInPeriod = jobs.filter(j => !cutoff || j.dateLogged >= cutoff);
  const closedInPeriod = jobs.filter(j => j.status === 'Done' && j.dateClosed && (!cutoff || j.dateClosed >= cutoff));
  const openNow = jobs.filter(j => j.status !== 'Done');

  const byArea = {};
  loggedInPeriod.forEach(j=>{ const a = roomFloor(j.room, j.floorName); byArea[a] = (byArea[a]||0) + 1; });
  const bySource = {};
  loggedInPeriod.forEach(j=>{ const s = j.source || 'Unknown'; bySource[s] = (bySource[s]||0) + 1; });

  let avgCloseMs = null;
  if(closedInPeriod.length){
    const total = closedInPeriod.reduce((sum,j)=> sum + (new Date(j.dateClosed) - new Date(j.dateLogged)), 0);
    avgCloseMs = total / closedInPeriod.length;
  }

  const walksInPeriod = walks.filter(w => !cutoff || w.startedAt >= cutoff);
  const walksWithIssues = walksInPeriod.filter(w => (w.floors||[]).some(f=>!f.allClear));

  return {
    loggedInPeriod, closedInPeriod, openNow,
    loggedCount: loggedInPeriod.length,
    closedCount: closedInPeriod.length,
    openNowCount: openNow.length,
    byArea, bySource, avgCloseMs,
    walksCount: walksInPeriod.length,
    walksWithIssuesCount: walksWithIssues.length,
    ppmOverdue: ppmTasks.filter(t=>ppmDueStatus(t)==='overdue').length,
    ppmSoon: ppmTasks.filter(t=>ppmDueStatus(t)==='soon').length
  };
}

// Every job ever logged against each room, all-time — a room with only
// one job ever isn't a "pattern", so the render step below only shows
// rooms with 2+, and flags individual issue text that's recurred.
function computeFaultsByRoom(){
  const byRoom = {};
  jobs.forEach(j=>{
    if(!j.room) return;
    if(!byRoom[j.room]) byRoom[j.room] = { area: roomFloor(j.room, j.floorName), total: 0, closedCount: 0, closedMsTotal: 0, issues: {} };
    const entry = byRoom[j.room];
    entry.total++;
    if(j.status === 'Done' && j.dateClosed){
      entry.closedCount++;
      entry.closedMsTotal += (new Date(j.dateClosed) - new Date(j.dateLogged));
    }
    const key = (j.issue||'(no description)').trim().toLowerCase();
    if(!entry.issues[key]) entry.issues[key] = { text: j.issue || '(no description)', count: 0 };
    entry.issues[key].count++;
  });
  return byRoom;
}

// Same all-time philosophy as Faults by Room, but cutting the other
// way: which *kind* of problem recurs most across the whole hotel,
// rather than which room. Only issues with 2+ jobs ever are worth
// calling a pattern — a one-off isn't one.
function computeFaultsByIssue(){
  const byIssue = {};
  jobs.forEach(j=>{
    const key = (j.issue||'(no description)').trim().toLowerCase();
    if(!byIssue[key]) byIssue[key] = { text: j.issue || '(no description)', total: 0, rooms: new Set(), closedCount: 0, closedMsTotal: 0 };
    const entry = byIssue[key];
    entry.total++;
    if(j.room) entry.rooms.add(j.room);
    if(j.status === 'Done' && j.dateClosed){
      entry.closedCount++;
      entry.closedMsTotal += (new Date(j.dateClosed) - new Date(j.dateLogged));
    }
  });
  return byIssue;
}

// Tapping any report item — a bar row, a room, an issue, a stat tile —
// drills into the actual jobs behind the number, reusing the existing
// job sheet for full detail rather than building a second read-only
// view of the same data.
function openReportDrilldown(title, jobList){
  el('reportDrillTitle').textContent = title;
  const wrap = el('reportDrillList');
  const sorted = [...jobList].sort((a,b)=> (b.dateLogged||'').localeCompare(a.dateLogged||''));
  if(sorted.length === 0){
    wrap.innerHTML = `<div class="notif-empty">No jobs</div>`;
  } else {
    wrap.innerHTML = sorted.map(j=>{
      const statusClass = 'status-' + j.status.replace(/ /g,'-');
      return `
        <div class="drill-job-row" data-id="${j.id}">
          <div class="drill-job-top">
            <span class="drill-job-room">${escapeHtml(j.room)}</span>
            <span class="status-badge ${statusClass}">${jobStatusLabel(j.status)}</span>
          </div>
          <div class="drill-job-issue">${escapeHtml(j.issue || '(no description)')}</div>
          <div class="drill-job-meta">${j.jobNumber ? escapeHtml(j.jobNumber) + ' · ' : ''}${fmtDateTime(j.dateLogged)}${j.source ? ` · ${escapeHtml(j.source)}` : ''}</div>
        </div>
      `;
    }).join('');
    wrap.querySelectorAll('.drill-job-row').forEach(row=>{
      row.addEventListener('click', ()=>{
        const job = jobs.find(j=>j.id === row.dataset.id);
        if(job) openJobSheet(job);
      });
    });
  }
  el('reportDrillBackdrop').classList.add('open');
}
function closeReportDrilldown(){
  el('reportDrillBackdrop').classList.remove('open');
}

function renderReportBarList(counts, wrap, onRowClick){
  const entries = Object.entries(counts).sort((a,b)=> b[1]-a[1]);
  if(entries.length === 0){ wrap.innerHTML = `<div class="notif-empty">Nothing in this period</div>`; return; }
  const max = entries[0][1];
  wrap.innerHTML = entries.map(([label,count])=>`
    <div class="report-bar-row" data-label="${escapeHtml(label)}">
      <div class="report-bar-row-top">
        <span class="report-bar-row-label">${escapeHtml(label)}</span>
        <span class="report-bar-row-count">${count}</span>
      </div>
      <div class="report-bar-track"><div class="report-bar-fill" style="width:${Math.max(4, Math.round(count/max*100))}%"></div></div>
    </div>
  `).join('');
  if(onRowClick){
    wrap.querySelectorAll('.report-bar-row').forEach(row=>{
      row.addEventListener('click', ()=> onRowClick(row.dataset.label));
    });
  }
}

function renderReportsSummary(){
  const s = computeSummaryReport(reportsPeriod);
  el('reportStatOpen').textContent = s.openNowCount;
  el('reportStatLogged').textContent = s.loggedCount;
  el('reportStatClosed').textContent = s.closedCount;
  el('reportStatAvgClose').textContent = fmtDuration(s.avgCloseMs);
  el('reportStatWalks').textContent = s.walksCount;
  el('reportStatWalksIssues').textContent = s.walksWithIssuesCount;
  el('reportStatPpmOverdue').textContent = s.ppmOverdue;
  el('reportStatPpmSoon').textContent = s.ppmSoon;

  el('reportStatOpen').onclick = ()=> openReportDrilldown('Outstanding now', s.openNow);
  el('reportStatLogged').onclick = ()=> openReportDrilldown('Logged this period', s.loggedInPeriod);
  el('reportStatClosed').onclick = ()=> openReportDrilldown('Closed this period', s.closedInPeriod);
  el('reportStatAvgClose').onclick = ()=> openReportDrilldown('Closed this period', s.closedInPeriod);
  el('reportStatWalks').onclick = openWalkHistory;
  el('reportStatWalksIssues').onclick = openWalkHistory;
  el('reportStatPpmOverdue').onclick = openPpmList;
  el('reportStatPpmSoon').onclick = openPpmList;

  renderReportBarList(s.byArea, el('reportByArea'), (area)=>
    openReportDrilldown(area, s.loggedInPeriod.filter(j=>roomFloor(j.room, j.floorName)===area)));
  renderReportBarList(s.bySource, el('reportBySource'), (source)=>
    openReportDrilldown(source, s.loggedInPeriod.filter(j=>(j.source||'Unknown')===source)));
}

function renderReportsFaults(){
  const byRoom = computeFaultsByRoom();
  const byArea = {};
  Object.entries(byRoom).forEach(([room, data])=>{
    if(data.total < 2) return; // not a pattern with just one job ever
    if(!byArea[data.area]) byArea[data.area] = [];
    byArea[data.area].push({ room, ...data });
  });

  const areaKeys = Object.keys(byArea).sort((a,b)=>{
    const names = floorNames();
    const idxA = names.indexOf(a);
    const idxB = names.indexOf(b);
    if(idxA === -1 && idxB === -1) return a.localeCompare(b);
    if(idxA === -1) return 1;
    if(idxB === -1) return -1;
    return idxA - idxB;
  });

  const wrap = el('reportFaultsList');
  if(areaKeys.length === 0){
    wrap.innerHTML = `<div class="notif-empty">No room has 2+ jobs logged against it yet</div>`;
    return;
  }

  wrap.innerHTML = areaKeys.map(area=>{
    const rooms = byArea[area].sort((a,b)=> b.total - a.total);
    return `
      <details class="group" open>
        <summary class="group-label"><span class="area-label">${escapeHtml(area)}</span><span class="group-count">${rooms.length}</span><div class="rule"></div></summary>
        ${rooms.map(r=>{
          const recurring = Object.values(r.issues).filter(i=>i.count >= 2).sort((a,b)=>b.count-a.count);
          const avgClose = r.closedCount ? fmtDuration(r.closedMsTotal / r.closedCount) : null;
          return `
            <div class="fault-room-row" data-room="${escapeHtml(r.room)}">
              <div class="fault-room-top">
                <span>${escapeHtml(r.room)}</span>
                <span class="fault-room-count">${r.total} job${r.total===1?'':'s'}</span>
              </div>
              ${avgClose ? `<div class="fault-room-meta">Avg ${avgClose} to close</div>` : ''}
              ${recurring.length ? `<div class="fault-room-issues">${recurring.map(i=>
                `<span class="fault-issue-chip">${escapeHtml(i.text)} ×${i.count}</span>`
              ).join('')}</div>` : ''}
            </div>
          `;
        }).join('')}
      </details>
    `;
  }).join('');

  wrap.querySelectorAll('.fault-room-row').forEach(row=>{
    row.addEventListener('click', ()=>{
      const room = row.dataset.room;
      openReportDrilldown(room, jobs.filter(j=>j.room === room));
    });
  });
}

function renderReportsIssues(){
  const byIssue = computeFaultsByIssue();
  const patterns = Object.entries(byIssue)
    .filter(([,i])=>i.total >= 2)
    .sort((a,b)=> b[1].total - a[1].total);

  const wrap = el('reportIssuesList');
  if(patterns.length === 0){
    wrap.innerHTML = `<div class="notif-empty">No issue has come up 2+ times yet</div>`;
    return;
  }

  wrap.innerHTML = patterns.map(([key,i])=>{
    const avgClose = i.closedCount ? fmtDuration(i.closedMsTotal / i.closedCount) : null;
    const roomCount = i.rooms.size;
    const metaParts = [`in ${roomCount} room${roomCount===1?'':'s'}`];
    if(avgClose) metaParts.push(`avg ${avgClose} to close`);
    return `
      <div class="fault-room-row" data-issue-key="${escapeHtml(key)}">
        <div class="fault-room-top">
          <span>${escapeHtml(i.text)}</span>
          <span class="fault-room-count">${i.total} job${i.total===1?'':'s'}</span>
        </div>
        <div class="fault-room-meta">${escapeHtml(metaParts.join(' · '))}</div>
      </div>
    `;
  }).join('');

  wrap.querySelectorAll('.fault-room-row').forEach(row=>{
    row.addEventListener('click', ()=>{
      const key = row.dataset.issueKey;
      const matches = jobs.filter(j => (j.issue||'(no description)').trim().toLowerCase() === key);
      openReportDrilldown(matches[0] ? (matches[0].issue || '(no description)') : key, matches);
    });
  });
}

function renderReports(){
  el('reportsSummaryView').style.display = reportsTab === 'summary' ? '' : 'none';
  el('reportsFaultsView').style.display = reportsTab === 'faults' ? '' : 'none';
  el('reportsIssuesView').style.display = reportsTab === 'issues' ? '' : 'none';
  el('reportsPeriodChips').style.display = reportsTab === 'summary' ? '' : 'none';
  document.querySelectorAll('#reportsTabChips .chip').forEach(c=>{
    c.classList.toggle('active', c.dataset.tab === reportsTab);
  });
  document.querySelectorAll('#reportsPeriodChips .chip').forEach(c=>{
    c.classList.toggle('active', c.dataset.period === reportsPeriod);
  });
  if(reportsTab === 'summary') renderReportsSummary();
  else if(reportsTab === 'faults') renderReportsFaults();
  else renderReportsIssues();
}

function openReports(){
  renderReports();
  el('reportsBackdrop').classList.add('open');
}
function closeReports(){
  el('reportsBackdrop').classList.remove('open');
}

// ---------------- settings sheet (maintenance only) ----------------

// Settings itself is a Home-style tile screen (same pattern as the
// main Home screen) rather than one long scrolling sheet — each tile
// opens its own section as a sheet stacked on top, closed back to this
// tile screen rather than out of Settings entirely.
const SETTINGS_TILES = [
  { id: 'settingsSiteBackdrop', label: 'Site',
    icon: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.59 13.41L13.42 20.58a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"></path><line x1="7" y1="7" x2="7.01" y2="7"></line></svg>`,
    onOpen: ()=>{ el('s_siteName').value = config.siteName || ''; el('s_siteCode').value = config.siteCode || ''; el('s_modelUrl').value = config.modelUrl || ''; renderModelBuild(); } },
  { id: 'settingsAreasBackdrop', label: 'Floors',
    icon: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"></polygon><polyline points="2 17 12 22 22 17"></polyline><polyline points="2 12 12 17 22 12"></polyline></svg>`,
    onOpen: renderAreaTags },
  { id: 'settingsCommonIssuesBackdrop', label: 'Common Issues',
    icon: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 11 12 14 22 4"></polyline><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path></svg>`,
    onOpen: renderCommonIssueTags },
  { id: 'settingsItemFaultsBackdrop', label: 'Item Faults',
    icon: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>`,
    onOpen: renderItemFaultsScreen },
  { id: 'settingsDepartmentsBackdrop', label: 'Departments',
    icon: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M23 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path></svg>`,
    onOpen: renderDepartmentTags },
  { id: 'settingsWalkFaultsBackdrop', label: 'Walk Faults',
    icon: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>`,
    onOpen: renderWalkFaultTags },
  { id: 'settingsRoomsBackdrop', label: 'Rooms',
    icon: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7"></rect><rect x="14" y="3" width="7" height="7"></rect><rect x="14" y="14" width="7" height="7"></rect><rect x="3" y="14" width="7" height="7"></rect></svg>`,
    onOpen: renderRoomList }
];

function renderSettingsHome(){
  const wrap = el('settingsTiles');
  wrap.innerHTML = '';
  SETTINGS_TILES.forEach(t=>{
    const btn = document.createElement('button');
    btn.className = 'home-tile';
    btn.innerHTML = `<span class="home-tile-icon">${t.icon}</span><span class="home-tile-label">${escapeHtml(t.label)}</span>`;
    btn.addEventListener('click', ()=>{
      t.onOpen();
      el(t.id).classList.add('open');
    });
    wrap.appendChild(btn);
  });
}

function openSettings(){
  renderSettingsHome();
  el('settingsBackdrop').classList.add('open');
}
function closeSettings(){
  el('settingsBackdrop').classList.remove('open');
}

function renderAreaTags(){
  const wrap = el('areaTagList');
  wrap.innerHTML = '';
  floorNames().forEach(a=>{
    const tag = document.createElement('div');
    tag.className = 'tag';
    tag.innerHTML = `<span>${escapeHtml(a)}</span><button data-area="${escapeHtml(a)}">×</button>`;
    tag.querySelector('button').addEventListener('click', async ()=>{
      config.floors = config.floors.filter(f=>f.name!==a);
      await DB.setConfig(config);
      toast('Floor removed');
    });
    wrap.appendChild(tag);
  });
}

function renderCommonIssueTags(){
  const wrap = el('commonIssueTagList');
  wrap.innerHTML = '';
  [...(config.commonIssues||[])].sort((a,b)=> a.localeCompare(b)).forEach(i=>{
    const tag = document.createElement('div');
    tag.className = 'tag';
    tag.innerHTML = `<span>${escapeHtml(i)}</span><button data-issue="${escapeHtml(i)}">×</button>`;
    tag.querySelector('button').addEventListener('click', async ()=>{
      config.commonIssues = config.commonIssues.filter(x=>x!==i);
      await DB.setConfig(config);
      toast('Common issue removed');
    });
    wrap.appendChild(tag);
  });
}

// Item type options come from config.itemTypes (synced from the 3D
// model, same reasoning as the Floors picker) - never hand-typed, so
// a fault list can't be filed against a name that doesn't match any
// real item. Picking a type re-renders the tag list below it for
// whichever faults are already defined against that exact name.
function renderItemFaultsScreen(){
  const select = el('s_itemFaultType');
  const current = select.value;
  const types = [...(config.itemTypes||[])].sort((a,b)=> a.localeCompare(b));
  select.innerHTML = `<option value="">Select an item…</option>` +
    types.map(t=>`<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('');
  if(types.includes(current)) select.value = current;
  renderItemFaultTags();
}

function renderItemFaultTags(){
  const wrap = el('itemFaultTagList');
  wrap.innerHTML = '';
  const itemType = el('s_itemFaultType').value;
  if(!itemType) return;
  const faults = ((config.itemFaults||{})[itemType] || []).slice().sort((a,b)=> a.localeCompare(b));
  faults.forEach(f=>{
    const tag = document.createElement('div');
    tag.className = 'tag';
    tag.innerHTML = `<span>${escapeHtml(f)}</span><button data-fault="${escapeHtml(f)}">×</button>`;
    tag.querySelector('button').addEventListener('click', async ()=>{
      config.itemFaults[itemType] = config.itemFaults[itemType].filter(x=>x!==f);
      await DB.setConfig(config);
      renderItemFaultTags();
      toast('Fault removed');
    });
    wrap.appendChild(tag);
  });
}

async function handleAddItemFault(){
  const itemType = el('s_itemFaultType').value;
  if(!itemType){ toast('Select an item type first'); return; }
  const val = el('s_newItemFault').value.trim();
  if(!val) return;
  if(!config.itemFaults[itemType]) config.itemFaults[itemType] = [];
  if(!config.itemFaults[itemType].includes(val)){
    config.itemFaults[itemType] = [...config.itemFaults[itemType], val];
    await DB.setConfig(config);
    renderItemFaultTags();
  }
  el('s_newItemFault').value = '';
}

function renderDepartmentTags(){
  const wrap = el('departmentTagList');
  wrap.innerHTML = '';
  (config.departments||[]).forEach(d=>{
    const tag = document.createElement('div');
    tag.className = 'tag';
    tag.innerHTML = `<span>${escapeHtml(d)}</span><button data-department="${escapeHtml(d)}">×</button>`;
    tag.querySelector('button').addEventListener('click', async ()=>{
      config.departments = config.departments.filter(x=>x!==d);
      await DB.setConfig(config);
      toast('Department removed');
    });
    wrap.appendChild(tag);
  });
}

function renderWalkFaultTags(){
  const wrap = el('walkFaultTagList');
  wrap.innerHTML = '';
  (config.walkFaults||[]).forEach(f=>{
    const areas = walkFaultAreas(f);
    const detailParts = [];
    if(areas) detailParts.push(areas.join(', '));
    if(walkFaultWholeHotel(f)) detailParts.push('any room');
    const detail = detailParts.length ? ` <span class="tag-detail">(${escapeHtml(detailParts.join(' · '))})</span>` : '';
    const tag = document.createElement('div');
    tag.className = 'tag';
    tag.innerHTML = `<span>${escapeHtml(walkFaultName(f))}${detail}</span><button>×</button>`;
    tag.querySelector('button').addEventListener('click', async ()=>{
      config.walkFaults = config.walkFaults.filter(x=>x!==f);
      await DB.setConfig(config);
      toast('Walk fault removed');
    });
    wrap.appendChild(tag);
  });
}

// Grouped by area/floor, collapsed by default — same pattern as the
// main job list, since a flat alphabetical list of every room in the
// hotel is unusable once there's a real room count in it.
function renderRoomList(){
  const wrap = el('roomList');
  wrap.innerHTML = '';

  if(rooms.length === 0){
    wrap.innerHTML = `<div class="notif-empty">No rooms yet — add one below</div>`;
    return;
  }

  const byArea = {};
  rooms.forEach(r=>{
    const area = r.floorName || 'Unassigned';
    if(!byArea[area]) byArea[area] = [];
    byArea[area].push(r);
  });

  const areaKeys = Object.keys(byArea).sort((a,b)=>{
    const names = floorNames();
    const idxA = names.indexOf(a);
    const idxB = names.indexOf(b);
    if(idxA === -1 && idxB === -1) return a.localeCompare(b);
    if(idxA === -1) return 1;
    if(idxB === -1) return -1;
    return idxA - idxB;
  });

  areaKeys.forEach(area=>{
    const areaRooms = byArea[area].sort((a,b)=> a.number.localeCompare(b.number, undefined, {numeric:true}));
    const g = document.createElement('details');
    g.className = 'group';
    if(expandedRoomAreas.has(area)) g.open = true;
    g.addEventListener('toggle', ()=>{
      if(g.open) expandedRoomAreas.add(area); else expandedRoomAreas.delete(area);
    });

    const summary = document.createElement('summary');
    summary.className = 'group-label';
    summary.innerHTML = `<span class="area-label">${escapeHtml(area)}</span><span class="group-count">${areaRooms.length}</span><div class="rule"></div>`;
    g.appendChild(summary);

    areaRooms.forEach(r=>{
      const row = document.createElement('div');
      row.className = 'room-row';
      row.innerHTML = `<span class="r-num">${escapeHtml(r.number)}</span><button data-id="${r.id}">×</button>`;
      row.querySelector('button').addEventListener('click', async ()=>{
        await DB.deleteRoom(r.id);
        renderRoomList();
        toast('Room removed');
      });
      g.appendChild(row);
    });

    wrap.appendChild(g);
  });
}

async function handleAddArea(){
  const val = el('s_newArea').value.trim();
  if(!val) return;
  await ensureFloorExists(val);
  el('s_newArea').value = '';
}

async function handleAddCommonIssue(){
  const val = el('s_newCommonIssue').value.trim();
  if(!val) return;
  if(!(config.commonIssues||[]).includes(val)){
    config.commonIssues = [...(config.commonIssues||[]), val];
    await DB.setConfig(config);
  }
  el('s_newCommonIssue').value = '';
}

async function handleAddDepartment(){
  const val = el('s_newDepartment').value.trim();
  if(!val) return;
  if(!(config.departments||[]).includes(val)){
    config.departments = [...(config.departments||[]), val];
    await DB.setConfig(config);
  }
  el('s_newDepartment').value = '';
}

async function handleAddWalkFault(){
  const val = el('s_newWalkFault').value.trim();
  if(!val) return;
  const restrictArea = el('s_newWalkFaultArea').value;
  const wholeHotel = el('s_newWalkFaultWholeHotel').checked;
  if((config.walkFaults||[]).some(f=>walkFaultName(f)===val)){
    toast('That fault is already on the list');
    return;
  }
  // Keep the common case (applies everywhere, room picker scoped to
  // that floor) as a plain string — only faults with a restriction
  // need the fuller {name, areas, wholeHotelRooms} shape.
  const entry = (restrictArea || wholeHotel)
    ? { name: val, areas: restrictArea ? [restrictArea] : [], wholeHotelRooms: wholeHotel }
    : val;
  config.walkFaults = [...(config.walkFaults||[]), entry];
  await DB.setConfig(config);
  el('s_newWalkFault').value = '';
  el('s_newWalkFaultArea').value = '';
  el('s_newWalkFaultWholeHotel').checked = false;
}

async function handleAddRoom(){
  const num = el('s_newRoomNum').value.trim();
  const area = el('s_newRoomArea').value.trim();
  if(!num){ toast('Room number required'); return; }
  await ensureRoomExists(num, area);
  el('s_newRoomNum').value = '';
  el('s_newRoomArea').value = '';
  toast('Room added');
}

// Bulk room entry: one "Number, Floor" pair per line. Reuses
// ensureRoomExists() line by line — a room number already on file gets
// its floor updated rather than duplicated, and anything not mentioned
// in the paste is left untouched, so this is safe to re-run.
async function handleBulkImportRooms(){
  const raw = el('s_bulkRooms').value;
  const lines = raw.split('\n').map(l=>l.trim()).filter(l=>l);
  if(lines.length === 0){ toast('Paste some rooms first'); return; }

  const btn = el('bulkImportRoomsBtn');
  btn.disabled = true;
  btn.textContent = 'Importing…';

  let added = 0, skipped = 0;
  for(const line of lines){
    const commaIdx = line.indexOf(',');
    if(commaIdx === -1){ skipped++; continue; }
    const num = line.slice(0, commaIdx).trim();
    const area = line.slice(commaIdx + 1).trim();
    if(!num || !area){ skipped++; continue; }
    await ensureRoomExists(num, area);
    added++;
  }

  renderRoomList();
  el('s_bulkRooms').value = '';
  btn.disabled = false;
  btn.textContent = 'Import rooms';
  toast(skipped > 0 ? `Imported ${added}, skipped ${skipped} (need "Number, Floor")` : `Imported ${added} rooms`);
}

async function handleSaveSiteName(){
  config.siteName = el('s_siteName').value.trim() || 'Maintenance Tracker';
  config.siteCode = el('s_siteCode').value.trim().toUpperCase() || 'JOB';
  config.modelUrl = el('s_modelUrl').value.trim();
  await DB.setConfig(config);
  renderHome(); // so the 3D Model tile appears/disappears immediately
}

// ---------------- wiring ----------------

on('pinSubmitBtn', 'click', handleLogin);
on('usernameInput', 'keydown', (e)=>{ if(e.key==='Enter') el('pinInput').focus(); });
on('pinInput', 'keydown', (e)=>{ if(e.key==='Enter') handleLogin(); });
on('logoutBtn', 'click', handleLogout);
on('siteTitle', 'click', ()=> showView('home'));
on('homeBtn', 'click', ()=> showView('home'));

on('f_area', 'change', ()=>{ populateRoomSelect('f_room', 'f_area'); populateAssetSelect('f_asset', 'f_room'); });
on('f_room', 'change', ()=>{ populateAssetSelect('f_asset', 'f_room'); });
on('f_issuePreset', 'change', ()=>{
  if(el('f_issuePreset').value) el('f_issue').value = el('f_issuePreset').value;
});
on('cancelBtn', 'click', closeJobSheet);
on('saveBtn', 'click', handleSaveJob);

on('nj_area', 'change', njAdvanceFromArea);
on('nj_room', 'change', njAdvanceFromRoom);
on('nj_asset', 'change', njAdvanceFromAsset);
on('nj_issuePreset', 'change', ()=>{
  if(el('nj_issuePreset').value) el('nj_issue').value = el('nj_issuePreset').value;
});
on('njCancelBtn', 'click', handleCancelJobWizard);
on('njBackBtn', 'click', njGoBack);
on('njNextBtn', 'click', njGoNext);
on('addNoteBtn', 'click', handleAddNote);
on('f_newNote', 'keydown', (e)=>{ if(e.key==='Enter'){ e.preventDefault(); handleAddNote(); } });
on('deleteBtn', 'click', openDeleteConfirm);
on('deleteConfirmCancelBtn', 'click', closeDeleteConfirm);
on('deleteConfirmBtn', 'click', handleConfirmDelete);

on('r_area', 'change', ()=>{ populateRoomSelect('r_room', 'r_area'); populateAssetSelect('r_asset', 'r_room'); });
on('r_room', 'change', ()=>{ populateAssetSelect('r_asset', 'r_room'); });
on('r_issuePreset', 'change', ()=>{
  if(el('r_issuePreset').value) el('r_issue').value = el('r_issuePreset').value;
});
on('reportCancelBtn', 'click', closeReportSheet);
on('reportSubmitBtn', 'click', handleSubmitReport);

on('walkBtn', 'click', openWalkWizard);
on('walkCancelBtn', 'click', handleCancelWalk);
on('walkBackBtn', 'click', walkGoBack);
on('walkNextBtn', 'click', walkGoNext);

on('walkHistoryBtn', 'click', openWalkHistory);
on('walkHistoryCloseBtn', 'click', closeWalkHistory);

on('guideBtn', 'click', openGuide);
on('loginGuideBtn', 'click', openGuide);
on('guideCloseBtn', 'click', closeGuide);

on('ppmCloseBtn', 'click', closePpmList);
on('ppmAddBtn', 'click', ()=>openPpmTaskSheet(null));
on('p_area', 'change', ()=>{ populateRoomSelect('p_room', 'p_area'); });
on('ppmTaskCancelBtn', 'click', closePpmTaskSheet);
on('ppmTaskSaveBtn', 'click', handleSavePpmTask);
on('ppmTaskDeleteBtn', 'click', handleDeletePpmTask);

on('reportsCloseBtn', 'click', closeReports);
on('reportDrillCloseBtn', 'click', closeReportDrilldown);
document.querySelectorAll('#reportsTabChips .chip').forEach(c=>{
  c.addEventListener('click', ()=>{ reportsTab = c.dataset.tab; renderReports(); });
});
document.querySelectorAll('#reportsPeriodChips .chip').forEach(c=>{
  c.addEventListener('click', ()=>{ reportsPeriod = c.dataset.period; renderReports(); });
});

on('searchInput', 'input', render);
on('showAllBtn', 'click', ()=>{
  el('searchInput').value = '';
  activeFilter = 'All';
  renderChips();
  render();
  toast('Showing all jobs');
});

on('notifBtn', 'click', openNotifPanel);
on('notifCloseBtn', 'click', closeNotifPanel);

on('settingsBtn', 'click', openSettings);
on('closeSettingsBtn', 'click', closeSettings);

// Each Settings tile's sheet just closes back to the Settings tile
// screen underneath (same stacked-sheet pattern as everywhere else) —
// Site additionally saves on close since it has no explicit Save
// button of its own, just the one text field.
async function closeSettingsSiteSheet(){
  await handleSaveSiteName();
  el('settingsSiteBackdrop').classList.remove('open');
}
on('closeSettingsSiteBtn', 'click', closeSettingsSiteSheet);

on('closeSettingsAreasBtn', 'click', ()=> el('settingsAreasBackdrop').classList.remove('open'));

on('closeSettingsCommonIssuesBtn', 'click', ()=> el('settingsCommonIssuesBackdrop').classList.remove('open'));

on('closeSettingsItemFaultsBtn', 'click', ()=> el('settingsItemFaultsBackdrop').classList.remove('open'));
on('s_itemFaultType', 'change', renderItemFaultTags);

on('closeSettingsDepartmentsBtn', 'click', ()=> el('settingsDepartmentsBackdrop').classList.remove('open'));

on('closeSettingsWalkFaultsBtn', 'click', ()=> el('settingsWalkFaultsBackdrop').classList.remove('open'));

on('closeSettingsRoomsBtn', 'click', ()=> el('settingsRoomsBackdrop').classList.remove('open'));

on('addAreaBtn', 'click', handleAddArea);
on('addCommonIssueBtn', 'click', handleAddCommonIssue);
on('addItemFaultBtn', 'click', handleAddItemFault);
on('addDepartmentBtn', 'click', handleAddDepartment);
on('addWalkFaultBtn', 'click', handleAddWalkFault);
on('addRoomBtn', 'click', handleAddRoom);
on('bulkImportRoomsBtn', 'click', handleBulkImportRooms);
on('s_siteName', 'blur', handleSaveSiteName);
on('s_siteCode', 'blur', handleSaveSiteName);
on('s_modelUrl', 'blur', handleSaveSiteName);

// ---------------- init ----------------

renderChips();

DB.onAuthChange((user)=>{
  if(user){
    currentUser = user;
    currentRole = user.role;
    el('loginScreen').style.display = 'none';
    el('appRoot').style.display = '';
    applyRolePermissions(currentRole);
    showView('home');
    subscribeData();
  } else {
    currentUser = null;
    currentRole = null;
    el('appRoot').style.display = 'none';
    el('loginScreen').style.display = '';
    resetLoginForm();
  }
});

if('serviceWorker' in navigator){
  navigator.serviceWorker.register('sw.js').catch(()=>{});
}

on('updateReloadBtn', 'click', reloadForUpdate);

el('versionTagLogin').textContent = `v${APP_VERSION} · ${APP_STAGE}`;

checkForUpdate();
setInterval(checkForUpdate, 15 * 60 * 1000); // catch a deploy while the app is left open
setInterval(checkPpmDue, 15 * 60 * 1000); // catch a PPM task falling due while the app is left open
document.addEventListener('visibilitychange', ()=>{
  if(document.visibilityState === 'visible'){
    checkForUpdate();
    checkPpmDue();
  }
});
