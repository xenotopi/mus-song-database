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

// Run 47469730603 remains a failed workflow. Its successful Pages request
// was independently verified against all public ZIP files and 593 removed paths.
const reviewedRestoration = {
  runId:47469730603, workflowId:425703665, actorId:311514545,
  workflow:'.github/workflows/auto-sync-pages-migration.yml',
  sourceSha:'f68f63fc883157e30a229450f77483b97fef3491',
  pagesArtifactId:15911335762, repositoryDeploymentId:8302863740,
  targetRunId:47293788999, releaseId:468927368, assetId:831391662,
  zipSha256:'732510ec558a16215b03c184eb3995e9827471223ca7402476be90dc3c685eb2',
  receiptSha256:'2df4702b629455d0b7a1c79fe4bad95605b4b34be71fedf2441d52766dcc3e4c',
  publishedAt:'2026-12-05T03:00:33Z',
  approvalSha256:'cc9859c52b02432c671cb645fa6668acae282ed008500f09b662d456a0e0c87d',
  artifact:{
    id:15911782006,name:'sync-recovery-evidence',runId:47469730603,
    digest:'sha256:c816a0d7665a8e5721bab58b241033445a6ef74cea8b0a8ea9b914a09b2637e8',
    expiresAt:'2027-03-05T02:48:59Z'
  }
};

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

async function verifiedReviewedRestoration(http,proof,config) {
  const pinned=reviewedRestoration;
  const {binding}=proof;
  if(binding.runId!==pinned.targetRunId || binding.receiptSha256!==pinned.receiptSha256)return null;
  assert.ok(proof.releaseId===pinned.releaseId && proof.zip.id===pinned.assetId &&
    proof.zip.sha256===pinned.zipSha256,'Reviewed restoration ZIP changed');
  const endpoint='/actions/runs/'+pinned.runId;
  const [run,jobs,approvals,deployments]=await Promise.all([
    http.gh(endpoint),http.gh(endpoint+'/attempts/1/jobs?per_page=100'),http.gh(endpoint+'/approvals'),
    http.gh('/deployments?environment=github-pages&per_page=1')
  ]).then(results=>results.map(r=>r.json()));
  const repoId=Number(config.signedReadiness.repositoryId);
  assert.ok(run.id===pinned.runId && run.workflow_id===pinned.workflowId && run.path===pinned.workflow &&
    run.head_sha===pinned.sourceSha && run.head_branch===config.branch && run.run_attempt===1 &&
    run.repository?.id===repoId && run.head_repository?.id===repoId && run.event==='workflow_dispatch' &&
    run.actor?.id===pinned.actorId && run.triggering_actor?.id===pinned.actorId &&
    run.status==='completed' && run.conclusion==='failure','Reviewed restoration Run changed');
  assert.ok(approvals.length===1 && approvals[0].state==='approved' && approvals[0].user?.id===pinned.actorId &&
    approvals[0].environments?.length===1 && approvals[0].environments[0].name==='musdb-pages-approval' &&
    typeof approvals[0].comment==='string' && sha(approvals[0].comment)===pinned.approvalSha256,
    'Reviewed restoration approval changed');
  assert.ok(jobs.total_count===3 && jobs.jobs?.length===3,'Incomplete reviewed restoration jobs');
  for(const [name,conclusion] of [['prepare','success'],['approve','success'],['deploy','failure']]){
    const matches=jobs.jobs.filter(j=>j.name===name && j.run_id===run.id && j.head_sha===run.head_sha);
    assert.ok(matches.length===1 && matches[0].status==='completed' && matches[0].conclusion===conclusion,
      'Reviewed restoration job changed');
  }
  const steps=jobs.jobs.find(j=>j.name==='deploy').steps;
  assert.ok(steps?.some(s=>s.name.includes('tools/auto-sync/pages-request.cjs') && s.conclusion==='success' &&
    s.completed_at===pinned.publishedAt) && steps.some(s=>s.name==='Verify restored public bytes and keep the coordinator lease' &&
    s.conclusion==='failure'),'Reviewed restoration steps changed');
  assert.ok(deployments.length===1 && deployments[0].id===pinned.repositoryDeploymentId &&
    deployments[0].sha===pinned.sourceSha && deployments[0].environment==='github-pages',
    'Reviewed restoration is no longer the latest recovery deployment');
  const submission=await http.runEvidence(pinned.runId,pinned.artifact.name,'pages-deployment.json',{expected:pinned.artifact});
  validatePagesEvidence(submission,{...binding,runId:pinned.runId,sourceSha:pinned.sourceSha});
  assert.ok(submission.kind==='recovery' && submission.status==='succeed' && submission.artifactId===pinned.pagesArtifactId &&
    submission.deploymentId===pinned.sourceSha && await pagesStatus(http,submission.deploymentId)==='succeed',
    'Reviewed restoration is no longer confirmed by Pages');
  return pinned.publishedAt;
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
  verifiedPredecessor, verifiedPublication, verifiedReviewedRestoration, artifactIdentity,listEvidenceArtifacts};
