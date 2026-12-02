'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {same, revisions, sha} = require('./policy.cjs');
const historical = require('./recovery-targets.json')['pages-44928928159'];
const digest = /^[a-f0-9]{64}$/;
const pageId = /^[a-zA-Z0-9_-]{1,128}$/;

function assertPublisherRun(run, release, config) {
  const repositoryId = Number(config.signedReadiness.repositoryId);
  assert.ok(run.id === release.runId && run.head_branch === config.branch && run.head_sha === release.sourceSha &&
    run.path === config.publishWorkflowPath && run.workflow_id === config.publishWorkflowId &&
    run.repository?.id === repositoryId && run.head_repository?.id === repositoryId && run.run_attempt === 1 &&
    ['workflow_run', 'workflow_dispatch'].includes(run.event), 'Publication run identity mismatch');
}

function validatePagesEvidence(record, {runId, sourceSha, target, receiptSha256, inventorySha256}) {
  assert.ok(record?.schemaVersion === 1 && record.runId === runId && record.attempt === 1 &&
    record.sourceSha === sourceSha && same(record.target, target) && record.receiptSha256 === receiptSha256 &&
    record.inventorySha256 === inventorySha256 && digest.test(receiptSha256) && digest.test(inventorySha256) &&
    pageId.test(record.deploymentId ?? '') && Number.isSafeInteger(record.artifactId) && record.artifactId > 0,
  'Pages deployment does not bind this run and package');
  return record;
}

async function pagesStatus(http, deploymentId) {
  assert.match(deploymentId ?? '', pageId, 'Missing exact Pages deployment ID');
  return (await http.gh('/pages/deployments/' + deploymentId)).json().status;
}

async function publisherJobs(http, run) {
  const jobs = (await http.gh('/actions/runs/' + run.id + '/attempts/1/jobs?per_page=100')).json();
  assert.equal(jobs.jobs?.length, jobs.total_count, 'Incomplete publishing job list');
  const byName = new Map();
  for (const job of jobs.jobs) {
    if (!['build', 'deploy', 'verify'].includes(job.name)) continue;
    assert.ok(!byName.has(job.name) && job.run_id === run.id &&
      job.head_sha === run.head_sha && job.status === 'completed', 'Ambiguous publication job');
    byName.set(job.name, job.conclusion);
  }
  return byName;
}

function isHistorical(release, receiptSha256) {
  return release.runId === historical.runId && release.sourceSha === historical.sourceSha &&
    receiptSha256 === historical.receiptSha256 && release.filesManifestSha256 === historical.inventorySha256 &&
    same(release, historical);
}

async function verifiedPublication({http, release, receiptSha256, run, config}) {
  if (run.status !== 'completed' || run.conclusion !== 'success') return false;
  try {
    assertPublisherRun(run, release, config);
    // The sole pre-evidence release is pinned by its exact receipt and inventory.
    if (isHistorical(release, receiptSha256)) return true;
    const jobs = await publisherJobs(http, run);
    if (jobs.get('build') !== 'success' || jobs.get('deploy') !== 'success' || jobs.get('verify') !== 'success') return false;
    const binding = {runId:run.id,sourceSha:run.head_sha,target:revisions(release),receiptSha256,inventorySha256:release.filesManifestSha256};
    const [submission, verification] = await Promise.all([
      http.runEvidence(run.id, 'sync-pages-request', 'pages-deployment.json'),
      http.runEvidence(run.id, 'sync-pages-verification', 'verification.json'),
    ]);
    validatePagesEvidence(submission, binding);
    validatePagesEvidence(verification, binding);
    assert.equal(verification.verification, 'VERIFIED');
    assert.equal(verification.deploymentId, submission.deploymentId);
    assert.equal(verification.artifactId, submission.artifactId);
    return await pagesStatus(http, submission.deploymentId) === 'succeed';
  } catch {
    return false;
  }
}

async function verifiedPredecessor(http, previous, currentRunId, config) {
  try {
    if(!previous || !Number.isSafeInteger(previous.runId) || previous.runId>=currentRunId)return null;
    const run=(await http.gh('/actions/runs/'+previous.runId)).json();
    const proof=previous.runId===historical.runId?{
      receiptSha256:historical.receiptSha256,inventorySha256:historical.inventorySha256,
    }:await http.runEvidence(previous.runId,'sync-pages-verification','verification.json');
    const release={...previous,filesManifestSha256:proof.inventorySha256};
    return await verifiedPublication({http,release,receiptSha256:proof.receiptSha256,run,config})?
      {...previous,verified:true}:null;
  } catch {
    return null;
  }
}

function readArchiveEntry({repository, artifact, file, token, limit=512*1024}) {
  assert.ok(Number.isSafeInteger(artifact.id) && artifact.id > 0 && artifact.digest?.startsWith('sha256:') &&
    Number.isSafeInteger(artifact.size_in_bytes) && artifact.size_in_bytes > 0 && artifact.size_in_bytes <= limit,
  'Invalid publication evidence artifact');
  assert.match(file, /^[a-z0-9-]+\.json$/);
  const bytes = execFileSync('gh', ['api', '--method', 'GET', '/repos/'+repository+'/actions/artifacts/'+artifact.id+'/zip'],
    {maxBuffer:limit,timeout:25_000,windowsHide:true,env:{...process.env,GH_TOKEN:token,GH_DEBUG:'',GH_PROMPT_DISABLED:'1'}});
  assert.equal('sha256:'+sha(bytes),artifact.digest,'Publication evidence archive hash mismatch');
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'musdb-evidence-'));
  const archive=path.join(folder,'evidence.zip');
  try {
    fs.writeFileSync(archive,bytes,{flag:'wx'});
    return JSON.parse(execFileSync('unzip',['-p',archive,file],{encoding:'utf8',timeout:10_000,maxBuffer:limit}));
  } finally {
    if(fs.existsSync(archive))fs.unlinkSync(archive);
    fs.rmdirSync(folder);
  }
}

function artifactIdentity(artifact,runId,name) {
  assert.ok(Number.isSafeInteger(artifact?.id) && artifact.id>0 && artifact.workflow_run?.id===runId &&
    artifact.name===name && /^sha256:[a-f0-9]{64}$/.test(artifact.digest??'') &&
    Number.isFinite(Date.parse(artifact.expires_at)), 'Invalid publication Artifact identity');
  return {id:artifact.id,name,runId,digest:artifact.digest,expiresAt:artifact.expires_at};
}

async function listEvidenceArtifacts(gh,runId) {
  const inventory=(await gh('/actions/runs/'+runId+'/artifacts?per_page=100')).json();
  assert.ok(Array.isArray(inventory.artifacts) && inventory.artifacts.length===inventory.total_count,'Incomplete run artifact list');
  return inventory.artifacts;
}

function makeEvidenceReader({gh, config, token, decode=readArchiveEntry}) {
  return async (runId, name, file, {expected,now=Date.now()}={}) => {
    assert.ok(Number.isSafeInteger(runId) && runId > 0 && token,'Evidence requires a verified GitHub run and reader');
    const matches=(await listEvidenceArtifacts(gh,runId)).filter(artifact=>artifact.name===name);
    if(matches.length===0 && expected && now>=Date.parse(expected.expiresAt)){
      const artifact=(await gh('/actions/artifacts/'+expected.id)).json();
      assert.deepEqual(artifactIdentity(artifact,runId,name),expected,'Publication Artifact identity changed');
      assert.equal(artifact.expired,true,'Artifact expiry unconfirmed');
      throw Object.assign(new Error('Publication Artifact expired'),{code:'PUBLICATION_EVIDENCE_EXPIRED'});
    }
    assert.equal(matches.length,1,'Missing or ambiguous publication evidence');
    assert.equal(matches[0].workflow_run?.id,runId,'Evidence artifact run mismatch');
    if(expected)assert.deepEqual(artifactIdentity(matches[0],runId,name),expected,'Publication Artifact identity changed');
    if(matches[0].expired===true && expected && now>=Date.parse(expected.expiresAt)){
      throw Object.assign(new Error('Publication Artifact expired'),{code:'PUBLICATION_EVIDENCE_EXPIRED'});
    }
    assert.equal(matches[0].expired,false,'Invalid publication evidence expiry');
    const limit=name==='sync-build-receipt' && file==='build.json'?16*1024*1024:512*1024;
    return decode({repository:config.repository,artifact:matches[0],file,token,limit});
  };
}

module.exports = {assertPublisherRun, makeEvidenceReader, pagesStatus, publisherJobs, validatePagesEvidence,
  verifiedPredecessor, verifiedPublication,artifactIdentity,listEvidenceArtifacts};
