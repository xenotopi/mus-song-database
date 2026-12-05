'use strict';

const assert = require('node:assert/strict');
const {same, sha, revisions} = require('./policy.cjs');
const {assertPublisherRun, pagesStatus, validatePagesEvidence} = require('./pages-evidence.cjs');
const {requireRecoveryIncident,requireCurrentRecoveryIncident} = require('./recovery-target.cjs');

const releaseFile = 'data/sync-release.json';
const inventoryFile = 'data/sync-files.json';
// The pinned Pages upload action excludes this archive control file.
const archiveOnly = '.nojekyll';
const publicReadRetryMs = [2000,4000,8000];

function rowsOf(site) {
  const result = new Map(site.rows.map(row=>[row.path,row]));
  assert.equal(result.size,site.rows.length,'Duplicate recovery inventory path');
  return result;
}

function recoveryDiff(previous, failed) {
  const old=rowsOf(previous), next=rowsOf(failed);
  // A normal release must have retained every previously public URL.
  for(const path of old.keys()) assert.ok(next.has(path),'Failed candidate was missing an existing URL');
  const changed=[],removed=[];
  for(const [path,row] of next) {
    const baseline=old.get(path);
    if(path===archiveOnly) assert.ok(baseline?.bytes===row.bytes && baseline.sha256===row.sha256,
      'Archive-only control file changed');
    if(!baseline) {
      removed.push(path);
    } else if(baseline.bytes!==row.bytes || baseline.sha256!==row.sha256) {
      changed.push(path);
    }
  }
  changed.sort();
  removed.sort();
  return {changed,removed};
}

async function incidentBinding(http, config, failedRunId, failed, target) {
  assert.ok(Number.isSafeInteger(failedRunId) && failedRunId>target.runId &&
    failed.release.runId===failedRunId,'Failed run does not own this bundle');
  const run=(await http.gh('/actions/runs/'+failedRunId)).json();
  assertPublisherRun(run,failed.release,config);
  const reviewed=await requireRecoveryIncident(http,config,run,target.id);
  assert.ok(failed.release.previousVerified?.runId===target.runId &&
    failed.release.previousVerified.sourceSha===target.sourceSha && same(failed.release.previousVerified,target) &&
    (!target.fingerprint || failed.release.previousVerified.fingerprint===target.fingerprint),
  'Failed candidate was not generated from the approved recovery base');
  const files=rowsOf(failed);
  const receiptSha256=files.get(releaseFile)?.sha256;
  const inventorySha256=files.get(inventoryFile)?.sha256;
  assert.equal(inventorySha256,failed.release.filesManifestSha256,'Failed candidate inventory mismatch');
  const submission=reviewed ?? await http.runEvidence(failedRunId,'sync-pages-request','pages-deployment.json');
  validatePagesEvidence(submission,{runId:failedRunId,sourceSha:run.head_sha,target:failed.release,receiptSha256,inventorySha256});
  const status=await pagesStatus(http,submission.deploymentId);
  assert.ok(['succeed','deployment_failed','deployment_perms_error','deployment_content_failed','deployment_cancelled'].includes(status),
    'Pages result is unknown; keep the lease');
  return {runId:failedRunId,attempt:1,sourceSha:run.head_sha,deploymentId:submission.deploymentId,
    status,receiptSha256,inventorySha256,...revisions(failed.release)};
}

async function confirmPublicBytes(http, siteUrl, rows, absent=[]) {
  // Compare bytes against the locally verified package, including all paths
  // the rollback would remove. A partial/mixed CDN response is a stop.
  const list=[...rows.values()].filter(row=>row.path!==archiveOnly)
    .concat(absent.map(path=>({path,absent:true})));
  const url=new URL(siteUrl);
  let cursor=0, firstError;
  async function readPublicFile(row, options) {
    const endpoint=new URL(row.path,url);
    for(let retries=0;;retries++) {
      try {
        return await http.get(endpoint,options);
      } catch(error) {
        // http.get reports HTTP status through its status assertion.
        const delayMs=publicReadRetryMs[retries];
        if(delayMs===undefined || endpoint.origin!==url.origin || error?.code!=='ERR_ASSERTION' ||
          error.actual!==503 || error.expected!==200 || error.message.split('\n',1)[0]!=='Read HTTP 503') throw error;
        if(firstError) throw firstError;
        await new Promise(resolve=>setTimeout(resolve,delayMs));
        if(firstError) throw firstError;
        console.warn('MUSDB_RECOVERY_PUBLIC_GET_RETRY '+JSON.stringify({path:row.path,retry:retries+1,delayMs}));
      }
    }
  }
  await Promise.all(Array.from({length:Math.min(12,list.length)},async()=>{
    while(!firstError && cursor<list.length) {
      const row=list[cursor++];
      try {
        if(row.absent) {
          assert.equal(await readPublicFile(row,{allow404:true,maxBytes:16*1024*1024}),null,
            'Failed release path still visible: '+row.path);
          continue;
        }
        const content=await readPublicFile(row,{maxBytes:Math.max(1,row.bytes)});
        assert.ok(content.bytes.length===row.bytes && sha(content.bytes)===row.sha256,
          'Unexpected public bytes at '+row.path);
      } catch(error) { firstError??=error; }
    }
  }));
  if(firstError) throw firstError;
}

async function verifyRecoveryDiff({http,config,previous,failed,failedRunId,target,checkBytes=false}) {
  const old=rowsOf(previous), next=rowsOf(failed);
  const incident=await incidentBinding(http,config,failedRunId,failed,target);
  const diff=recoveryDiff(previous,failed);
  const observed=await http.published();
  const isOld=observed.release?.runId===target.runId && same(observed,target) &&
    observed.receiptEntry?.sha256===target.receiptSha256 &&
    observed.release.filesManifestSha256===target.inventorySha256;
  if(isOld){
    await confirmPublicBytes(http,config.siteUrl,old,diff.removed);
    return {status:'NO_OP',incident};
  }
  assert.ok(incident.status==='succeed' && observed.release?.runId===incident.runId && same(observed,incident) &&
    observed.receiptEntry?.sha256===incident.receiptSha256 && observed.release.filesManifestSha256===incident.inventorySha256,
    'Public site does not match the documented failed deployment');
  await requireCurrentRecoveryIncident(http,incident.runId,observed);
  if(checkBytes) {
    await confirmPublicBytes(http,config.siteUrl,next);
    // Recheck the exact public receipt and Pages result after the scan.
    const after=await http.published();
    assert.ok(after.receiptEntry?.sha256===incident.receiptSha256 &&
      await pagesStatus(http,incident.deploymentId)===incident.status,'Recovery baseline changed during scan');
    await requireCurrentRecoveryIncident(http,incident.runId,after);
  }
  return {status:'PASS',incident,diff};
}

async function verifyRestoredSite(http,config,previous,target,removed) {
  assert.ok(Array.isArray(removed),'Missing approved recovery removal inventory');
  await confirmPublicBytes(http,config.siteUrl,rowsOf(previous),removed);
  const observed=await http.published();
  assert.ok(observed.verified && observed.runId===target.runId && same(observed,target) &&
    observed.receiptEntry?.sha256===target.receiptSha256, 'Restored receipt or revision differs from the approved release');
}

module.exports={recoveryDiff,verifyRecoveryDiff,verifyRestoredSite};
