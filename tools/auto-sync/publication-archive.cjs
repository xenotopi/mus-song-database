'use strict';

const assert = require('node:assert/strict');
const {createPrivateKey, createPublicKey, sign, verify} = require('node:crypto');
const {same, sha, revisions} = require('./policy.cjs');
const {assertPublisherRun, validatePagesEvidence, pagesStatus, artifactIdentity, listEvidenceArtifacts} = require('./pages-evidence.cjs');

const digest = /^[a-f0-9]{64}$/;
const commit = /^[a-f0-9]{40}$/;
const jobsRequired = ['build', 'deploy', 'verify'];
const names = {submission:'sync-pages-request', verification:'sync-pages-verification'};
const filenames = {submission:'pages-deployment.json', verification:'verification.json'};
const proofName = 'publication-proof.json';
const maxZip = 1024 ** 3;
const keyIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

function archiveTag(runId) {
  assert.ok(Number.isSafeInteger(runId) && runId > 0, 'Invalid archive Run ID');
  return 'pages-proof-' + runId;
}

function archiveKey(config, {keyId, signing=false}={}) {
  const registry=config.publicationArchiveKeys;
  let value;
  if(registry){
    assert.ok(!config.publicationArchivePublicKey,'Ambiguous archive trust configuration');
    const id=signing?registry.current:keyId??registry.legacyKeyId;
    assert.ok(keyIdPattern.test(id??'') && registry.keys && Object.hasOwn(registry.keys,id),'Unknown archive signing key');
    const entry=registry.keys[id];
    assert.ok(signing ? entry.status==='active' : ['active','verify-only'].includes(entry.status),'Archive signing key disabled');
    value=entry.publicKey;
  } else {
    assert.equal(keyId,undefined,'Unknown archive signing key');
    value=config.publicationArchivePublicKey;
  }
  assert.ok(typeof value === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(value), 'Publication archive trust key is not configured');
  const key = createPublicKey({key:Buffer.from(value,'base64'),format:'der',type:'spki'});
  assert.equal(key.asymmetricKeyType, 'ed25519');
  return key;
}

function positiveId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function archiveBinding(release, receiptSha256) {
  const bound = {
    runId:release.runId, sourceSha:release.sourceSha, target:revisions(release), receiptSha256,
    inventorySha256:release.filesManifestSha256, currentSha256:release.currentSha256,
    snapshotManifestSha256:release.snapshotManifestSha256, fingerprint:release.fingerprint
  };
  archiveTag(bound.runId);
  assert.match(bound.sourceSha,commit);
  for (const key of ['receiptSha256','inventorySha256','currentSha256','snapshotManifestSha256','fingerprint'])
    assert.match(bound[key],digest,'Missing publication binding '+key);
  return bound;
}

function projectRun(run) {
  return {
    id:run.id, head_branch:run.head_branch, head_sha:run.head_sha, path:run.path, workflow_id:run.workflow_id,
    repository:{id:run.repository?.id}, head_repository:{id:run.head_repository?.id}, run_attempt:run.run_attempt,
    run_number:run.run_number, event:run.event, status:run.status, conclusion:run.conclusion, updated_at:run.updated_at
  };
}

function projectJobs(list, run) {
  assert.ok(Array.isArray(list?.jobs) && list.jobs.length === list.total_count,'Incomplete publication jobs');
  return jobsRequired.map(name=>{
    const matches=list.jobs.filter(job=>job.name===name);
    assert.equal(matches.length,1,'Missing or duplicate publication job');
    const job=matches[0];
    assert.ok(job.run_id===run.id && job.head_sha===run.head_sha && job.status==='completed' && job.conclusion==='success',
      'Publication job did not succeed');
    return {name,run_id:job.run_id,head_sha:job.head_sha,status:job.status,conclusion:job.conclusion};
  });
}

function projectRecord(record, binding, verified) {
  validatePagesEvidence(record,binding);
  assert.equal(record.status,'succeed','Pages request did not succeed');
  if(verified)assert.equal(record.verification,'VERIFIED','HTTP verification did not succeed');
  return {schemaVersion:1,runId:record.runId,attempt:record.attempt,sourceSha:record.sourceSha,
    target:revisions(record.target),receiptSha256:record.receiptSha256,inventorySha256:record.inventorySha256,
    deploymentId:record.deploymentId,artifactId:record.artifactId,status:record.status,...(verified?{verification:'VERIFIED'}:{})};
}

function validateRun(run,binding,config) {
  assertPublisherRun(run,{runId:binding.runId,sourceSha:binding.sourceSha},config);
  assert.ok(run.status==='completed' && run.conclusion==='success' && positiveId(run.run_number) &&
    Number.isFinite(Date.parse(run.updated_at)),'Publication Run did not succeed');
}

function validateProof(proof, config) {
  assert.ok([1,2].includes(proof?.schemaVersion) && proof.repository===config.repository && proof.repositoryId===Number(config.signedReadiness.repositoryId),
    'Untrusted publication archive');
  const {binding,zip,run,jobs,submission,verification,expires,artifacts,paths}=proof;
  assert.deepEqual(binding,archiveBinding({...binding,...binding.target,filesManifestSha256:binding.inventorySha256},binding.receiptSha256));
  assert.ok(proof.tag===archiveTag(binding.runId) && positiveId(proof.releaseId),'Archive Release does not bind the Run');
  validateRun(run,binding,config);
  assert.deepEqual(jobs,projectJobs({jobs,total_count:jobs.length},run));
  assert.deepEqual(submission,projectRecord(submission,binding,false));
  assert.deepEqual(verification,projectRecord(verification,binding,true));
  assert.ok(submission.deploymentId===verification.deploymentId && submission.artifactId===verification.artifactId &&
    proof.pages?.deploymentId===submission.deploymentId && proof.pages.status==='succeed','Archive Pages IDs or status disagree');
  assert.ok(positiveId(paths) && paths<=100000 && Number.isFinite(Date.parse(proof.savedAt)) &&
    Date.parse(proof.savedAt)>=Date.parse(run.updated_at),'Invalid archive path count or observation time');
  for(const key of Object.keys(names)){
    assert.ok(Date.parse(expires?.[key])>Date.parse(run.updated_at),'Missing artifact expiry');
    if(proof.schemaVersion===2){
      const entry=artifacts?.[key];
      assert.ok(positiveId(entry?.id) && digest.test(entry.digest?.slice(7)??'') && entry.digest.startsWith('sha256:') &&
        entry.name===names[key] && entry.runId===run.id && entry.expiresAt===expires[key],'Invalid archived Artifact identity');
    }
  }
  assert.ok(positiveId(zip?.id) && zip.name==='site.zip' && positiveId(zip.size) && zip.size<=maxZip && digest.test(zip.sha256),
    'Invalid archive ZIP binding');
  return proof;
}

function signedBytes(record,keyId) {
  return Buffer.from(JSON.stringify(keyId===undefined?record:['musdb-archive-signature-v2',keyId,record]));
}

function signRecord(record, config, privateKey) {
  const key=createPrivateKey(privateKey);
  const keyId=config.publicationArchiveKeys?.current;
  const bytes=signedBytes(record,keyId);
  const signature=sign(null,bytes,key);
  assert.ok(verify(null,bytes,archiveKey(config,{signing:true}),signature),'Archive signing key disagrees with pinned key');
  return {...(keyId===undefined?{}:{keyId}),signature:signature.toString('base64')};
}

function verifyRecord(record,{keyId,signature},config){
  assert.ok(record && typeof signature==='string' && /^[A-Za-z0-9+/]{86}==$/.test(signature),'Publication archive signature missing');
  assert.ok((keyId===undefined || typeof keyId==='string' && keyIdPattern.test(keyId)) &&
    verify(null,signedBytes(record,keyId),archiveKey(config,{keyId}),Buffer.from(signature,'base64')),
    'Publication archive signature is invalid');
}

function signArchive(proof, config, privateKey) {
  validateProof(proof,config);
  return {proof,...signRecord(proof,config,privateKey)};
}

function verifyArchive(envelope, expected, config) {
  const proof=envelope?.proof;
  verifyRecord(proof,envelope??{},config);
  validateProof(proof,config);
  assert.ok(proof.binding.runId===expected.runId && proof.binding.sourceSha===expected.sourceSha &&
    same(proof.binding.target,expected.target),'Archive belongs to another Run or Revision');
  if(expected.receiptSha256)assert.deepEqual(proof.binding,expected,'Archive conflicts with public ledger');
  return proof;
}

function assetMatches(asset, expected) {
  assert.ok(asset?.id===expected.id && asset.name===expected.name && asset.state==='uploaded' &&
    asset.size===expected.size && asset.digest==='sha256:'+expected.sha256,
  'Release Asset was removed or replaced');
}

function assetBytesMatch(bytes, expected) {
  assert.ok(bytes.length===expected.size && sha(bytes)===expected.sha256,'Release Asset SHA256 or size mismatch');
}

const bodyPrefix='Verified public Pages recovery package. Signed evidence Asset registration follows.\n\n';

function registration(releaseId,tag,asset,config){
  return {type:'musdb-publication-proof-asset-v1',repository:config.repository,
    repositoryId:Number(config.signedReadiness.repositoryId),releaseId,tag,asset};
}

function archiveReleaseBody(proof,asset,config,privateKey){
  const record=registration(proof.releaseId,proof.tag,asset,config);
  return bodyPrefix+JSON.stringify({record,...signRecord(record,config,privateKey)});
}

async function loadArchive({http,config,expected,readZip=false,withIdentity=false}) {
  const tag=archiveTag(expected.runId);
  const release=(await http.gh('/releases/tags/'+tag)).json();
  assert.ok(release.tag_name===tag && release.draft===false && release.prerelease===true &&
    positiveId(release.id) && release.assets?.length===2,'Unexpected publication archive Release');
  const entry=release.assets.find(asset=>asset.name===proofName);
  assert.ok(positiveId(entry?.id) && positiveId(entry.size) && entry.size<=262144 &&
    /^sha256:[a-f0-9]{64}$/.test(entry.digest??''),'Archive proof Asset is invalid');
  const entryBinding={id:entry.id,name:proofName,size:entry.size,sha256:entry.digest.slice(7)};
  assert.ok(release.body?.startsWith(bodyPrefix) && release.body.length<=4096,'Signed proof Asset registration missing');
  const registrationEnvelope=JSON.parse(release.body.slice(bodyPrefix.length));
  const {record}=registrationEnvelope;
  verifyRecord(record,registrationEnvelope,config);
  assert.deepEqual(record,registration(release.id,tag,entryBinding,config),'Proof Asset or archive Release was replaced');
  const [proofBytes,proofAsset,ref]=await Promise.all([http.releaseAsset(entry.id,262144),
    http.gh('/releases/assets/'+entry.id),http.gh('/git/ref/tags/'+tag)]);
  assetMatches(proofAsset.json(),entryBinding);
  assetBytesMatch(proofBytes,entryBinding);
  const envelope=JSON.parse(proofBytes);
  assert.equal(envelope.keyId,registrationEnvelope.keyId,'Archive signatures use different keys');
  const proof=verifyArchive(envelope,expected,config);
  assert.equal(release.id,proof.releaseId,'Archive Release ID changed');
  const reference=ref.json();
  assert.ok(reference.ref==='refs/tags/'+tag && reference.object?.type==='commit' &&
    reference.object.sha===proof.binding.sourceSha,'Publication archive tag changed');
  assetMatches(release.assets.find(asset=>asset.name==='site.zip'),proof.zip);
  assetMatches((await http.gh('/releases/assets/'+proof.zip.id)).json(),proof.zip);
  if(readZip){
    if(http.verifyArchiveZip)await http.verifyArchiveZip(proof.zip,proof);
    else assetBytesMatch(await http.releaseAsset(proof.zip.id,proof.zip.size),proof.zip);
  }
  return withIdentity?{proof,identity:{releaseId:release.id,tag,zip:proof.zip,proofAsset:entryBinding}}:proof;
}

async function confirmArchiveHistory(http,proof,config,{now=Date.now()}={}) {
  const {binding,run,artifacts}=proof;
  const root='/actions/runs/'+binding.runId;
  const [liveRun,liveJobs,pages]=await Promise.all([http.gh(root),
    http.gh(root+'/attempts/1/jobs?per_page=100'),pagesStatus(http,proof.pages.deploymentId)]);
  validateRun(liveRun?.json(),binding,config);
  // The GitHub updated_at field can change when unrelated Run metadata changes.
  assert.deepEqual({...projectRun(liveRun.json()),updated_at:run.updated_at},run,'Archive conflicts with live Run');
  assert.deepEqual(projectJobs(liveJobs?.json(),run),proof.jobs,'Archive conflicts with live jobs');
  // A historical Pages lookup can return HTTP 200 with an empty status.
  // In that case require both original, identified Artifacts to remain readable.
  const historicalStatusMissing=pages==='' && proof.schemaVersion===2;
  assert.ok(pages==='succeed' || historicalStatusMissing,'Archive conflicts with live Pages status');
  await Promise.all(Object.keys(names).map(async key=>{
    if(historicalStatusMissing)assert.ok(artifacts?.[key] && now<Date.parse(artifacts[key].expiresAt),
      'Missing historical Pages status requires retained publication Artifacts');
    let actual;
    try { actual=await http.runEvidence(binding.runId,names[key],filenames[key],{expected:artifacts?.[key],now}); }
    catch(error) {
      if(!historicalStatusMissing && error.code==='PUBLICATION_EVIDENCE_EXPIRED' && artifacts?.[key] && now>=Date.parse(artifacts[key].expiresAt))return;
      throw error;
    }
    assert.deepEqual(projectRecord(actual,binding,key==='verification'),proof[key],'Archive conflicts with live artifacts');
  }));
  return pages;
}

async function collectArchiveProof({http,config,binding,paths,releaseId,zip,now=Date.now}) {
  const root='/actions/runs/'+binding.runId;
  const [runResponse,list,inventory]=await Promise.all([http.gh(root),
    http.gh(root+'/attempts/1/jobs?per_page=100'),listEvidenceArtifacts(http.gh,binding.runId)]);
  const run=projectRun(runResponse.json()), jobs=projectJobs(list.json(),run);
  validateRun(run,binding,config);
  const artifacts=Object.fromEntries(Object.entries(names).map(([key,name])=>{
    const matches=inventory.filter(x=>x.name===name);
    assert.ok(matches.length===1 && matches[0].expired===false,'Missing live evidence for archive');
    return [key,artifactIdentity(matches[0],binding.runId,name)];
  }));
  const observed=now();
  assert.ok(Object.values(artifacts).every(entry=>Date.parse(entry.expiresAt)>observed),'Cannot create archive after evidence expired');
  const [request,validated]=await Promise.all(Object.keys(names).map(key=>
    http.runEvidence(binding.runId,names[key],filenames[key],{expected:artifacts[key],now:observed})));
  const expires=Object.fromEntries(Object.entries(artifacts).map(([key,entry])=>[key,entry.expiresAt]));
  const submission=projectRecord(request,binding,false), verification=projectRecord(validated,binding,true);
  const pages={deploymentId:submission.deploymentId,status:await pagesStatus(http,submission.deploymentId)};
  return validateProof({schemaVersion:2,repository:config.repository,repositoryId:Number(config.signedReadiness.repositoryId),
    tag:archiveTag(binding.runId),releaseId,zip,binding,paths,run,jobs,submission,verification,pages,expires,artifacts,savedAt:new Date(observed).toISOString()},config);
}

module.exports={archiveTag,archiveKey,archiveBinding,signArchive,verifyArchive,loadArchive,confirmArchiveHistory,
  collectArchiveProof,archiveReleaseBody,assetMatches,assetBytesMatch,proofName,maxZip};
