#!/usr/bin/env node
/*
 * scripts/sync-assets.js — one-way sync from the 3D hotel model's asset
 * export into this app's Firestore `assets` collection (and a drift
 * report between the two), plus the Rooms each asset implies and the
 * Floors list in config.
 *
 * Admin-only tooling, not part of the deployed app: uses a Firebase
 * service account key (full read/write, bypasses firestore.rules
 * entirely), never the public firebase-config.js the app itself uses.
 * See README's "3D model integration" section for full setup and the
 * exact assets.json field contract.
 *
 * Diff-and-batch, not read-then-write-per-item: the whole existing
 * `assets`/`rooms` state is read once, compared in memory against the
 * incoming file, and only the rows that actually changed are written,
 * in Firestore batches (<=500 writes each). A rerun against unchanged
 * data costs two collection reads and zero writes — safe to retry as
 * often as needed, and immune to the old version's failure mode where
 * every restart replayed a get()+set() for every already-synced item
 * from position zero, multiplying total Firestore operations with
 * each retry until it blew through the daily quota.
 *
 * Setup (once):
 *   1. Firebase console -> Project settings -> Service accounts ->
 *      Generate new private key. Save the downloaded file as
 *      serviceAccountKey.json in this repo's root (already gitignored
 *      — never commit it).
 *   2. npm install
 *
 * Usage:
 *   node scripts/sync-assets.js path/to/assets.json
 *   node scripts/sync-assets.js path/to/assets.json --service-account other-key.json
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function uid(prefix){
  return prefix + Date.now() + Math.random().toString(36).slice(2, 7);
}

function parseArgs(argv){
  const args = { assetsPath: null, serviceAccountPath: null, force: false };
  for(let i = 0; i < argv.length; i++){
    if(argv[i] === '--service-account'){
      args.serviceAccountPath = argv[++i];
    } else if(argv[i] === '--force'){
      args.force = true;
    } else if(!args.assetsPath){
      args.assetsPath = argv[i];
    }
  }
  return args;
}

// Tracks the hash of the last assets.json actually synced to each target
// (live/emulator are different databases, so each gets its own record),
// so a rerun against the exact same file can skip Firestore entirely
// instead of paying for a full collection read just to discover there's
// nothing to do - the single biggest cost in this script once the
// collection is large, and the thing that burns through daily quota
// fastest on a day with several syncs. Local-only, gitignored: this
// tracks "did the input change since this machine last synced it", not
// real Firestore state, so --force exists for when something else
// changed the database directly and the cache would otherwise be wrong.
const STATE_PATH = path.join(__dirname, '..', '.sync-assets-state.json');
function loadState(){
  if(!fs.existsSync(STATE_PATH)) return {};
  try{ return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); }catch(e){ return {}; }
}
function saveState(state){
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}
function hashFile(filePath){
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function loadJson(filePath, label){
  if(!fs.existsSync(filePath)){
    console.error(`${label} not found: ${filePath}`);
    process.exit(1);
  }
  try{
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  }catch(e){
    console.error(`${label} isn't valid JSON (${filePath}): ${e.message}`);
    process.exit(1);
  }
}

// Fields that actually describe the asset — active/floorLevel etc. are
// compared explicitly alongside these, so a doc is only rewritten when
// something a human would call "changed" actually did.
const ASSET_FIELDS = ['floorLevel', 'floorName', 'room', 'kind', 'zone', 'name', 'type', 'parentKey'];

function sameAsset(existing, incoming){
  if(!existing) return false;
  if(existing.active === false) return false; // reactivating always counts as a change
  return ASSET_FIELDS.every(f => (existing[f] ?? null) === (incoming[f] ?? null));
}

async function commitInChunks(db, ops){
  // ops: array of {type:'set'|'update'|'merge'|'delete', ref, data}
  let committed = 0;
  for(let i = 0; i < ops.length; i += 500){
    const batch = db.batch();
    for(const op of ops.slice(i, i + 500)){
      if(op.type === 'set') batch.set(op.ref, op.data);
      else if(op.type === 'merge') batch.set(op.ref, op.data, { merge: true });
      else if(op.type === 'delete') batch.delete(op.ref);
      else batch.update(op.ref, op.data);
    }
    await batch.commit();
    committed += Math.min(500, ops.length - i);
  }
  return committed;
}

async function main(){
  const { assetsPath, serviceAccountPath, force } = parseArgs(process.argv.slice(2));
  if(!assetsPath){
    console.error('Usage: node scripts/sync-assets.js <assets.json> [--service-account <key.json>] [--force]');
    process.exit(1);
  }
  if(!fs.existsSync(assetsPath)){
    console.error(`Assets file not found: ${assetsPath}`);
    process.exit(1);
  }

  // live/emulator are different databases and need their own record -
  // syncing the same file to both is normal (test, then go live) and
  // each leg should run once, not get skipped because the other already
  // ran. See STATE_PATH's own comment for why this check exists at all.
  const target = process.env.FIRESTORE_EMULATOR_HOST ? 'emulator' : 'live';
  const fileHash = hashFile(assetsPath);
  const state = loadState();
  if(!force && state[target] === fileHash){
    console.log(`${assetsPath} is byte-identical to what was last synced to ${target} - nothing to do (use --force to sync anyway).`);
    return;
  }

  const keyPath = serviceAccountPath || path.join(__dirname, '..', 'serviceAccountKey.json');
  const serviceAccount = loadJson(keyPath, 'Service account key');

  const admin = require('firebase-admin');
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
  const db = admin.firestore();

  const raw = loadJson(assetsPath, 'Assets file');
  // The model now exports { floors, assets }; older exports were a bare array of assets. Both are accepted so a
  // half-deployed pair never breaks the sync.
  const items = Array.isArray(raw) ? raw : raw && raw.assets;
  const exportedFloors = (raw && Array.isArray(raw.floors)) ? raw.floors : null;
  // Which model build produced this set. The model stamps it from its VERSION file plus the short commit;
  // recording it against the sync is what lets "why did these keys change, and when" be answered later, since
  // a file date cannot answer it. Absent from older exports, which is fine -- it just goes unrecorded.
  const exportedModel = (raw && raw.model && typeof raw.model === 'object') ? raw.model : null;
  if(!Array.isArray(items)){
    console.error('Assets file must be a JSON array of assets, or an object with an "assets" array.');
    process.exit(1);
  }
  if(!exportedFloors){
    console.warn('  No floors list in the export — falling back to inferring floors from the assets, which hides any floor that has none yet.');
  }

  if(exportedModel) console.log(`  export is from model v${exportedModel.version} ${exportedModel.stage} (${exportedModel.commit}), built ${exportedModel.built}`);
  console.log(`Loading current Firestore state (one read each, not per item)...`);
  const [assetsSnap, roomsSnap, configSnap] = await Promise.all([
    db.collection('assets').get(),
    db.collection('rooms').get(),
    db.collection('config').doc('main').get()
  ]);

  // A room's number/name is only unique within its own floor — most
  // spaces appear on exactly one floor so this never matters, but a
  // handful (the Duke Lane / Eyre Lane elevation columns) legitimately
  // exist on several floors under the same name, so the lookup key
  // has to include the floor too or later floors silently clobber it.
  const roomKey = (number, floorLevel) => number + '|' + floorLevel;
  const existingAssetsByKey = new Map(assetsSnap.docs.map(d => [d.id, d.data()]));
  const roomsByNumber = new Map(roomsSnap.docs.map(d => [roomKey(d.data().number, d.data().floorLevel), d.data()]));
  const config = configSnap.exists ? configSnap.data() : {};
  const existingFloors = Array.isArray(config.floors) ? config.floors : [];
  const existingItemTypes = Array.isArray(config.itemTypes) ? config.itemTypes : [];

  console.log(`  ${existingAssetsByKey.size} existing assets, ${roomsByNumber.size} existing rooms`);

  const seenKeys = new Set();
  const seenRoomKeys = new Set(); // roomKey(number, floorLevel) — see the stale-room cleanup below
  const seenFloors = new Map(); // level -> name
  const seenItemTypes = new Set(); // item name, for config.itemTypes (so the Settings "Item faults" picker always matches a real type, never a hand-typed guess)
  const ops = [];
  let created = 0, updated = 0, unchanged = 0, skipped = 0;
  let roomsCreated = 0, roomsUpdated = 0;

  for(const item of items){
    const { assetKey, floorLevel, floorName, room, kind, zone, name, type, parentKey, active } = item || {};
    if(!assetKey || floorLevel == null || !floorName || !room || !name){
      console.warn(`Skipping item missing assetKey/floorLevel/floorName/room/name: ${JSON.stringify(item)}`);
      skipped++;
      continue;
    }
    seenKeys.add(assetKey);
    seenFloors.set(floorLevel, floorName);
    seenItemTypes.add(name);

    const rKey = roomKey(room, floorLevel);
    seenRoomKeys.add(rKey);
    const existingRoom = roomsByNumber.get(rKey);
    if(!existingRoom){
      const newRoom = { id: uid('r'), number: room, floorLevel, floorName };
      ops.push({ type: 'set', ref: db.collection('rooms').doc(newRoom.id), data: newRoom });
      roomsByNumber.set(rKey, newRoom);
      roomsCreated++;
    } else if(existingRoom.floorName !== floorName){
      // floorLevel can't differ — it's part of the lookup key — but the
      // model could rename a floor (f.name) without changing its level.
      ops.push({ type: 'update', ref: db.collection('rooms').doc(existingRoom.id), data: { floorName } });
      existingRoom.floorName = floorName;
      roomsUpdated++;
    }

    const incoming = { assetKey, floorLevel, floorName, room, kind: kind || null, zone: zone || null, name, type: type || 'other', parentKey: parentKey || null, active: active !== false };
    const existing = existingAssetsByKey.get(assetKey);
    if(sameAsset(existing, incoming)){
      unchanged++;
      continue;
    }
    ops.push({ type: 'set', ref: db.collection('assets').doc(assetKey), data: incoming });
    existingAssetsByKey.set(assetKey, incoming);
    if(existing) updated++; else created++;
  }

  // Drift: assets this run's file didn't mention at all — left alone
  // rather than deleted (any job already logged against that key keeps
  // its link), but flagged inactive and printed so they can be
  // investigated. Reuses the collection read from the top of this run
  // instead of a second full scan at the end.
  const staleKeys = [];
  let deactivated = 0;
  for(const [key, data] of existingAssetsByKey){
    if(seenKeys.has(key)) continue;
    staleKeys.push(key);
    if(data.active !== false){
      ops.push({ type: 'update', ref: db.collection('assets').doc(key), data: { active: false } });
      data.active = false;
      deactivated++;
    }
  }

  // Stale rooms: unlike assets, a job never references a room by its Firestore
  // doc id — it stores room/floorName as plain strings at save time — so there's
  // no link to preserve by deactivating instead of deleting. A room this run's
  // file doesn't mention under its (number, floorLevel) key is simply gone from
  // the model's own export (a rename, like "Linen room riser" -> "{Floor} linen
  // room riser", looks exactly like this: the old key never reappears), so it's
  // deleted outright rather than left to clutter every Room picker forever.
  let roomsDeleted = 0;
  for(const [rKey, data] of roomsByNumber){
    if(seenRoomKeys.has(rKey)) continue;
    ops.push({ type: 'delete', ref: db.collection('rooms').doc(data.id) });
    roomsDeleted++;
  }

  // Floors list in config, derived entirely from what was just synced —
  // nothing here is hand-typed, so it can never drift from the model.
  // Prefer the model's own floor list: a floor exists because the building has it, not because something in it
  // happens to have been catalogued. The basement is the case this fixes -- real plant down there, no assets yet.
  const mergedFloors = new Map(existingFloors.map(f => [f.level, f.name]));
  for(const f of (exportedFloors || [])) mergedFloors.set(f.level, f.name);
  for(const [level, name] of seenFloors) mergedFloors.set(level, name);
  const newFloors = [...mergedFloors.entries()].map(([level, name]) => ({ level, name })).sort((a, b) => a.level - b.level);
  const floorsChanged = JSON.stringify(newFloors) !== JSON.stringify(existingFloors);
  // Item types list in config, same reasoning as floors — it's what
  // Settings -> Item Faults picks from, so it has to always match a
  // real name from the model rather than something hand-typed that
  // could silently never match any actual asset. Unlike floors, this
  // REPLACES rather than merges with what's there already: seenItemTypes
  // already covers every name in this run's file (the loop above adds to
  // it unconditionally, not just for changed items), and item names do
  // legitimately get renamed (e.g. "WC" -> "Toilet") - merging would
  // leave the old name sitting in the picker forever with nothing left
  // using it. Any fault list already defined against a name that drops
  // out isn't deleted, just not offered until that name reappears.
  const newItemTypes = [...seenItemTypes].sort((a, b) => a.localeCompare(b));
  const itemTypesChanged = JSON.stringify(newItemTypes) !== JSON.stringify(existingItemTypes);

  const configUpdate = {};
  if(floorsChanged) configUpdate.floors = newFloors;
  if(itemTypesChanged) configUpdate.itemTypes = newItemTypes;
  if(exportedModel){
    configUpdate.modelBuild = {
      version: String(exportedModel.version || ''),
      stage: String(exportedModel.stage || ''),
      commit: String(exportedModel.commit || ''),
      built: String(exportedModel.built || ''),
      syncedAt: new Date().toISOString()
    };
  }
  if(Object.keys(configUpdate).length){
    // merge, not a plain set() — config/main also holds siteName,
    // siteCode, departments, modelUrl, etc. and must not be clobbered.
    // Not update() either: that throws if config/main doesn't exist
    // yet at all (a brand new project, or a freshly started local
    // emulator) - merge:true creates it in that case instead of
    // requiring a separate seed step first.
    ops.push({ type: 'merge', ref: db.collection('config').doc('main'), data: configUpdate });
  }

  console.log(`Writing ${ops.length} change(s) in batches of up to 500...`);
  await commitInChunks(db, ops);

  console.log('');
  console.log(`Assets:  ${created} created, ${updated} updated, ${unchanged} unchanged, ${skipped} skipped (missing fields)`);
  console.log(`Rooms:   ${roomsCreated} created, ${roomsUpdated} updated, ${roomsDeleted} deleted (no longer in the model's own export)`);
  console.log(`Floors:  ${floorsChanged ? 'updated (' + newFloors.length + ' total)' : 'unchanged (' + newFloors.length + ' total)'}`);
  console.log(`Item types: ${itemTypesChanged ? 'updated (' + newItemTypes.length + ' total)' : 'unchanged (' + newItemTypes.length + ' total)'}`);
  if(staleKeys.length){
    console.log(`\nIn Firestore but not in this file (marked inactive, not deleted — ${deactivated} newly so):`);
    staleKeys.forEach(k => console.log(`  ${k}`));
  } else {
    console.log('\nNo stale asset keys — model and database match.');
  }

  state[target] = fileHash;
  saveState(state);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
