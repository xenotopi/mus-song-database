'use strict';

const assert = require('node:assert/strict');
const {same, sha} = require('./policy.cjs');
const {verifySite} = require('./site.cjs');
const targets = require('./recovery-targets.json');
const {assertPublisherRun,artifactIdentity,listEvidenceArtifacts,pagesStatus,publisherJobs,validatePagesEvidence}=require('./pages-evidence.cjs');
const {archiveKey,archiveBinding}=require('./publication-archive.cjs');

// One reviewed deployment that reached Pages but skipped the verify job before PR #22.
const verifySkippedIncident = {
  runId:47318729724,
  sourceSha:'99b299cb79e07d7439a754e4cac14ed821e2c0b7',
  target:{
    dataRevision:'sha256-cd904713a558ae3d2b5b978d243646a4caa6427d1e7256a2200b7a552663febe',
    outputRevision:'sha256-201bb3b60b42d93c7b7157a4251163ffcb042f081541ea694a1460c4de90e7cc'
  },
  receiptSha256:'f3dc5f580211fc3ac0efa1555e8814c411ef124bff99634ef2c1aa8229cd1fba',
  inventorySha256:'b484b7f8636210ae6d96705df766da53041be1b6c84e4df79fb386ea3c2d7b6d',
  deploymentId:'99b299cb79e07d7439a754e4cac14ed821e2c0b7',
  repositoryDeploymentId:8283660887,
  pagesArtifactId:15831744877,
  predecessorRunId:47293788999,
  predecessorReleaseId:468927368,
  predecessorAssetId:831391662,
  predecessorZipSha256:'732510ec558a16215b03c184eb3995e9827471223ca7402476be90dc3c685eb2',
  artifacts:{
    'sync-build-receipt':[15833500810,'c71e5789b688ca1242ec7411091ff2e01dffe64c531a6580eaeddfea4051f7b1'],
    'sync-pages-request':[15834115553,'44429757c17c46cb11b13ca4e02e706eb3ace46d5981e9d3467c85474d1c12e8'],
    'sync-deployment-state':[15833782293,'609d896dfe0793670f32b33b267c166973fc64708c5943a0e3743565b15f817d'],
    'sync-validated-site':[15833565630,'41944e72ee5426e9866fc2633e5f667d392e7cf67d1e44feeb07e7c4980866cd']
  }
};

async function requireRecoveryIncident(http, config, run, targetId) {
  const pinned=verifySkippedIncident;
  if(run.id!==pinned.runId){
    assert.ok(run.status==='completed' && run.conclusion==='failure','Failed publication is unconfirmed');
    const jobs=await publisherJobs(http,run);
    assert.ok(jobs.get('build')==='success' && ['success','failure'].includes(jobs.get('deploy')) &&
      jobs.get('verify')!=='success','Failed deployment jobs are unconfirmed');
    return null;
  }
  assertPublisherRun(run,pinned,config);
  assert.ok(targetId==='previous-verified' && run.event==='workflow_run' && run.actor?.id===311514545 &&
    run.status==='completed' && run.conclusion==='success','Reviewed verify-skipped Run identity changed');
  const [jobs,artifacts]=await Promise.all([publisherJobs(http,run),listEvidenceArtifacts(http.gh,run.id)]);
  assert.ok(jobs.get('build')==='success' && jobs.get('deploy')==='success' && jobs.get('verify')==='skipped',
    'Reviewed verify-skipped jobs changed');
  assert.ok(!artifacts.some(({name})=>['sync-pages-verification','sync-http-verification-state'].includes(name)),
    'Reviewed verify-skipped Run now has verification evidence');
  for(const [name,[id,digest]] of Object.entries(pinned.artifacts)){
    const entries=artifacts.filter(artifact=>artifact.name===name);
    assert.equal(entries.length,1,'Reviewed incident Artifact is missing or ambiguous');
    const [artifact]=entries;
    const identity=artifactIdentity(artifact,run.id,name);
    assert.ok(identity.id===id && identity.digest==='sha256:'+digest && artifact.expired===false &&
      Date.parse(identity.expiresAt)>Date.now(),'Reviewed incident Artifact changed or expired');
  }
  const submission=validatePagesEvidence(await http.runEvidence(run.id,'sync-pages-request','pages-deployment.json'),pinned);
  assert.ok(submission.kind==='publish' && submission.status==='succeed' && submission.deploymentId===pinned.deploymentId &&
    submission.artifactId===pinned.pagesArtifactId,'Reviewed incident Pages request changed');
  return submission;
}

// Called before recovery approval and submission. Target selection must also work after restoration.
async function requireCurrentRecoveryIncident(http, runId, published) {
  const pinned=verifySkippedIncident;
  if(runId!==pinned.runId)return;
  published=published ?? await http.published();
  assert.ok(published.runId===pinned.runId && published.verified===false && same(published,pinned.target) &&
    published.release?.sourceSha===pinned.sourceSha && published.receiptEntry?.sha256===pinned.receiptSha256 &&
    published.release.filesManifestSha256===pinned.inventorySha256,'Current Pages site does not match the reviewed incident');
  const [deployments,statuses,pages]=await Promise.all([
    http.gh('/deployments?environment=musdb-sync-signing&per_page=1'),
    http.gh('/deployments/'+pinned.repositoryDeploymentId+'/statuses?per_page=1'),
    pagesStatus(http,pinned.deploymentId)
  ]);
  const latest=deployments.json(), status=statuses.json();
  assert.ok(latest.length===1 && latest[0].id===pinned.repositoryDeploymentId && latest[0].sha===pinned.sourceSha &&
    latest[0].environment==='musdb-sync-signing' && status.length===1 && status[0].state==='success' &&
    pages==='succeed','Current Pages deployment does not match the reviewed incident');
}

function selectRecoveryTarget(id) {
  assert.ok(Object.hasOwn(targets, id), 'Recovery target is not approved');
  const target = targets[id];
  const binding = [id, target.runId, target.sourceSha, target.releaseTag, target.assetName, target.archiveBytes, target.archiveSha256,
    target.paths, target.receiptSha256, target.inventorySha256, target.dataRevision, target.outputRevision];
  return {id, ...target, targetSha256:sha(JSON.stringify(binding))};
}

function recoveryAssetBinding(target) {
  assert.ok(Number.isSafeInteger(target.releaseId) && target.releaseId>0 && Number.isSafeInteger(target.assetId) && target.assetId>0,
    'Recovery Release and Asset IDs are not pinned');
  return {releaseId:target.releaseId, assetId:target.assetId, archiveSha256:target.archiveSha256,
    dataRevision:target.dataRevision, outputRevision:target.outputRevision};
}

async function resolveRecoveryTarget({http,config,id,failedRunId}) {
  if(id!=='previous-verified')return selectRecoveryTarget(id);
  assert.ok(Number.isSafeInteger(failedRunId)&&failedRunId>0,'Missing failed publisher Run ID');
  const failed=(await http.gh('/actions/runs/'+failedRunId)).json();
  const {release,status}=await http.runEvidence(failedRunId,'sync-build-receipt','build.json');
  assert.equal(status,'PASS','Failed Run does not have a verified candidate');
  assert.equal(release?.runId,failedRunId);
  assertPublisherRun(failed,release,config);
  const reviewed=await requireRecoveryIncident(http,config,failed,id);
  const previous=release?.previousVerified;
  assert.ok(Number.isSafeInteger(previous?.runId) && previous.runId<failedRunId,'No preceding verified publication');
  assert.notEqual(previous.runId,44928928159,'Select the explicitly pinned historical recovery target');
  if(reviewed)assert.equal(previous.runId,verifySkippedIncident.predecessorRunId,'Reviewed incident predecessor changed');
  const proof=await http.publicationArchive({runId:previous.runId,sourceSha:previous.sourceSha,
    target:{dataRevision:previous.dataRevision,outputRevision:previous.outputRevision}});
  assert.ok(proof.binding.fingerprint===previous.fingerprint && proof.run.run_number===previous.runNumber,
    'Failed candidate binds a different preceding publication');
  const {binding,zip}=proof;
  if(reviewed)assert.ok(proof.releaseId===verifySkippedIncident.predecessorReleaseId &&
    zip.id===verifySkippedIncident.predecessorAssetId && zip.sha256===verifySkippedIncident.predecessorZipSha256,
    'Reviewed incident recovery Asset changed');
  const target={id,runId:binding.runId,sourceSha:binding.sourceSha,...binding.target,fingerprint:binding.fingerprint,
    releaseId:proof.releaseId,releaseTag:proof.tag,assetId:zip.id,assetName:zip.name,archiveBytes:zip.size,
    archiveSha256:zip.sha256,paths:proof.paths,receiptSha256:binding.receiptSha256,inventorySha256:binding.inventorySha256};
  return {...target,targetSha256:sha(JSON.stringify(target))};
}

async function requireRecoveryReady(http,published,config) {
  assert.ok(published.verified && published.release,'Current publication is unverified');
  // Before any new deployment, the configured signer must be ready to archive it.
  archiveKey(config,{signing:true});
  const historical=selectRecoveryTarget('pages-44928928159');
  if(published.runId===historical.runId){
    assert.ok(published.release.sourceSha===historical.sourceSha && same(published,historical) &&
      published.receiptEntry.sha256===historical.receiptSha256 &&
      published.release.filesManifestSha256===historical.inventorySha256,'Historical publication evidence differs');
    await verifyRecoveryOrigin({http,target:historical});
    await verifyTargetZip(http,historical);
    return {type:'historical',target:historical};
  }
  const binding=archiveBinding(published.release,published.receiptEntry.sha256);
  const {identity}=await http.publicationArchive(binding,{readZip:true,withIdentity:true});
  return {type:'signed',binding,identity};
}

async function verifyTargetZip(http,target) {
  if(http.verifyArchiveZip){
    const site=await http.verifyArchiveZip({id:target.assetId,size:target.archiveBytes,sha256:target.archiveSha256});
    if(site)verifyRecoverySite(target,null,()=>site);
  } else verifyRecoveryArchive(target,await http.releaseAsset(target.assetId,target.archiveBytes));
}

async function recoveryArchiveGate(http,config,target) {
  if(target.id!=='previous-verified'){
    const fixed=selectRecoveryTarget(target.id);
    assert.deepEqual(target,fixed,'Pinned recovery target changed');
    const run=(await http.gh('/actions/runs/'+fixed.runId)).json();
    assertPublisherRun(run,fixed,config);
    assert.ok(run.status==='completed' && run.conclusion==='success','Historical recovery Run is unverifiable');
    await verifyRecoveryOrigin({http,target:fixed});
    await verifyTargetZip(http,fixed);
    return {type:'historical',target:fixed};
  }
  const {proof,identity}=await http.publicationArchive({runId:target.runId,sourceSha:target.sourceSha,
    target:{dataRevision:target.dataRevision,outputRevision:target.outputRevision}},{readZip:true,withIdentity:true});
  assert.ok(identity.releaseId===target.releaseId && identity.tag===target.releaseTag &&
    identity.zip.id===target.assetId && identity.zip.name===target.assetName &&
    identity.zip.size===target.archiveBytes && identity.zip.sha256===target.archiveSha256 &&
    proof.binding.receiptSha256===target.receiptSha256 && proof.binding.inventorySha256===target.inventorySha256 &&
    proof.binding.fingerprint===target.fingerprint && proof.paths===target.paths,'Recovery archive changed');
  return {type:'signed',binding:proof.binding,identity};
}

async function verifyRecoveryOrigin({http,target}) {
  const binding=recoveryAssetBinding(target);
  const [release,asset,reference] = await Promise.all([
    http.gh('/releases/'+binding.releaseId),
    http.gh('/releases/assets/'+binding.assetId),
    http.gh('/git/ref/tags/'+encodeURIComponent(target.releaseTag))
  ]).then(responses=>responses.map(response=>response.json()));
  assert.ok(release.id===binding.releaseId && release.tag_name===target.releaseTag && release.draft===false &&
    release.prerelease===true && Array.isArray(release.assets) && release.assets.length===1,
    'Unexpected recovery Release');
  assert.ok(reference.ref==='refs/tags/'+target.releaseTag && reference.object?.type==='commit' &&
    reference.object.sha===target.sourceSha,'Recovery Release tag changed');
  for(const value of [asset,release.assets[0]]) {
    assert.ok(value?.id===binding.assetId && value.name===target.assetName && value.state==='uploaded' &&
      value.size===target.archiveBytes && value.digest==='sha256:'+binding.archiveSha256,
      'Recovery Release Asset unavailable or differs from approval');
  }
}

function verifyRecoveryArchive(target, bytes) {
  assert.ok(bytes.length===target.archiveBytes && sha(bytes)===target.archiveSha256, 'Recovery archive SHA256 or size mismatch');
}

function verifyRecoverySite(target, directory, verify=verifySite) {
  const site=verify(directory), release=site.release;
  assert.ok(release.runId===target.runId && release.sourceSha===target.sourceSha && same(release,target), 'Recovery release identity or Revision mismatch');
  assert.equal(site.rows.length,target.paths,'Unexpected recovery path count');
  const byPath=new Map(site.rows.map(row=>[row.path,row]));
  assert.equal(byPath.get('data/sync-release.json')?.sha256,target.receiptSha256,'Recovery receipt SHA256 mismatch');
  assert.equal(byPath.get('data/sync-files.json')?.sha256,target.inventorySha256,'Recovery inventory SHA256 mismatch');
  assert.equal(release.filesManifestSha256,target.inventorySha256,'Recovery release binds a different inventory');
  return site;
}

module.exports={selectRecoveryTarget,resolveRecoveryTarget,requireRecoveryIncident,requireCurrentRecoveryIncident,requireRecoveryReady,
  recoveryArchiveGate,recoveryAssetBinding,verifyRecoveryArchive,verifyRecoveryOrigin,verifyRecoverySite};
