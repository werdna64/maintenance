#!/usr/bin/env node
/*
 * scripts/firestore-usage.js — snapshot today's cumulative Firestore
 * read/write/delete counts from Cloud Monitoring, against the Spark free
 * daily tier (50k reads / 20k writes / 20k deletes) that Blaze still
 * bills overage against.
 *
 * Run once before a sync and once after to see what that sync actually
 * cost, rather than estimating from memory — normal app usage (staff
 * opening the app, the model's own reads) happens in the gap too, so the
 * difference is "that sync plus whatever else ran meanwhile", not a
 * perfectly isolated number, but it's close over the few minutes a sync
 * actually takes.
 *
 * Needs the service account to hold Monitoring Viewer (or broader) in
 * IAM — a separate grant from the Firestore read/write access
 * serviceAccountKey.json already has; see README.
 *
 * Usage: node scripts/firestore-usage.js
 */

'use strict';

const path = require('path');
const { GoogleAuth } = require('google-auth-library');

const FREE_TIER = { reads: 50000, writes: 20000, deletes: 20000 };
const METRICS = {
  reads: 'firestore.googleapis.com/document/read_count',
  writes: 'firestore.googleapis.com/document/write_count',
  deletes: 'firestore.googleapis.com/document/delete_count',
};

async function main(){
  const keyPath = path.join(__dirname, '..', 'serviceAccountKey.json');
  const auth = new GoogleAuth({ keyFile: keyPath, scopes: ['https://www.googleapis.com/auth/monitoring.read'] });
  const client = await auth.getClient();
  const projectId = await auth.getProjectId();
  const url = `https://monitoring.googleapis.com/v3/projects/${projectId}/timeSeries`;

  const now = new Date();
  const startOfDayUTC = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const elapsedSeconds = Math.max(60, Math.floor((now - startOfDayUTC) / 1000));

  const totals = { reads: 0, writes: 0, deletes: 0 };
  for(const [label, metricType] of Object.entries(METRICS)){
    const params = {
      'interval.endTime': now.toISOString(),
      'interval.startTime': startOfDayUTC.toISOString(),
      'filter': `metric.type="${metricType}"`,
      'aggregation.alignmentPeriod': `${elapsedSeconds}s`,
      'aggregation.perSeriesAligner': 'ALIGN_SUM',
      'aggregation.crossSeriesReducer': 'REDUCE_SUM',
    };
    const res = await client.request({ url, params });
    for(const ts of (res.data.timeSeries || [])){
      for(const pt of ts.points){
        // A non-round alignment period (today's elapsed seconds, not some
        // tidy 3600/86400) makes the API hand back an extra bucket that
        // straddles backward past our requested start — e.g. asking from
        // today's midnight can come back with a second point starting the
        // previous afternoon. Only count a point that actually starts
        // inside the window we asked for.
        if(pt.interval.startTime < startOfDayUTC.toISOString()) continue;
        totals[label] += parseInt(pt.value.int64Value || '0', 10);
      }
    }
  }

  console.log(`Firestore usage today (${startOfDayUTC.toISOString().slice(0, 10)} UTC, through ${now.toISOString()}):`);
  for(const k of ['reads', 'writes', 'deletes']){
    const over = Math.max(0, totals[k] - FREE_TIER[k]);
    console.log(`  ${k}: ${totals[k]}${over ? `  (${over} OVER the ${FREE_TIER[k]}/day free tier)` : `  (within the ${FREE_TIER[k]}/day free tier)`}`);
  }
  console.log('\nCloud Monitoring can lag a few minutes behind real usage — rerun shortly if a just-finished operation seems missing.');
}

main().catch(e => {
  console.error(e.response ? JSON.stringify(e.response.data) : e.message);
  process.exit(1);
});
