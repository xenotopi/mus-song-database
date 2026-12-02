'use strict';

const assert = require('node:assert/strict');
const {same, sha} = require('./policy.cjs');
const {verifySite} = require('./site.cjs');
const targets = require('./recovery-targets.json');
const {assertPublisherRun,publisherJobs}=require('./pages-evidence.cjs');
const {archiveKey,archiveBinding}=require('./publication-archive.cjs');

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
  assert.ok(failed.status==='completed' && failed.conclusion==='failure','Failed publication is unconfirmed');
  const jobs=await publisherJobs(http,failed);
  assert.ok(jobs.get('build')==='success' && ['success','failure'].includes(jobs.get('deploy')) &&
    jobs.get('verify')!=='success','Failed deployment jobs are unconfirmed');
  const previous=release?.previousVerified;
  assert.ok(Number.isSafeInteger(previous?.runId) && previous.runId<failedRunId,'No preceding verified publication');
  assert.notEqual(previous.runId,44928928159,'Select the explicitly pinned historical recovery target');
  const proof=await http.publicationArchive({runId:previous.runId,sourceSha:previous.sourceSha,
    target:{dataRevision:previous.dataRevision,outputRevision:previous.outputRevision}});
  assert.ok(proof.binding.fingerprint===previous.fingerprint && proof.run.run_number===previous.runNumber,
    'Failed candidate binds a different preceding publication');
  const {binding,zip}=proof;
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

module.exports={selectRecoveryTarget,resolveRecoveryTarget,requireRecoveryReady,recoveryArchiveGate,recoveryAssetBinding,verifyRecoveryArchive,verifyRecoveryOrigin,verifyRecoverySite};
