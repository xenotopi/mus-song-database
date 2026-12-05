'use strict';

const assert=require('node:assert/strict');
const {generateKeyPairSync}=require('node:crypto');
const {execFileSync}=require('node:child_process');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {test}=require('node:test');
// Archive tests supply their own keys, including the unconfigured case.
const {publicationArchivePublicKey:_configuredKey,publicationArchiveKeys:_configuredRegistry,...defaults}=
  require('../tools/auto-sync/config.json');
const {sha,deploymentGate}=require('../tools/auto-sync/policy.cjs');
const {authorizeAutomaticBuild}=require('../tools/auto-sync/completion-event.cjs');
const {client}=require('../tools/auto-sync/http.cjs');
const {archiveBinding,archiveReleaseBody,collectArchiveProof,confirmArchiveHistory,loadArchive,signArchive,verifyArchive}=require('../tools/auto-sync/publication-archive.cjs');
const {resolveRecoveryTarget,requireRecoveryReady,recoveryArchiveGate,selectRecoveryTarget,recoveryAssetBinding}=require('../tools/auto-sync/recovery-target.cjs');
const {recoveryDiff}=require('../tools/auto-sync/recovery-diff.cjs');
const {submitPages,recheckArchive}=require('../tools/auto-sync/pages-request.cjs');
const {approvalBinding,approvalComment}=require('../tools/auto-sync/publication-approval.cjs');
const {storeArchive,inspectZip,memoryJournal}=require('../tools/auto-sync/archive-published.cjs');
const {makeEvidenceReader,verifiedReviewedRestoration}=require('../tools/auto-sync/pages-evidence.cjs');

const pair={dataRevision:'sha256-'+'b'.repeat(64),outputRevision:'sha256-'+'c'.repeat(64)};
const asJson=value=>({json:()=>structuredClone(value)});
const hash=char=>char.repeat(64);
const commit='d'.repeat(40);
const repo={id:Number(defaults.signedReadiness.repositoryId)};
const {publicKey,privateKey}=generateKeyPairSync('ed25519');
const config={...defaults,publicationArchivePublicKey:publicKey.export({format:'der',type:'spki'}).toString('base64')};
const signer=privateKey.export({format:'pem',type:'pkcs8'});
const stamp='2025-01-02T00:00:00.000Z';
const expiry='2025-04-01T00:00:00.000Z';
const pastExpiry=Date.parse('2025-07-03T00:00:00.000Z');
const asBytes=value=>Buffer.isBuffer(value)?value:Buffer.from(JSON.stringify(value));
const row=(path,bytes)=>({path,bytes:bytes.length,sha256:sha(bytes)});

function runAt(id,sourceSha=commit){
  return {id,head_sha:sourceSha,head_branch:config.branch,path:config.publishWorkflowPath,
    workflow_id:config.publishWorkflowId,repository:repo,head_repository:repo,run_attempt:1,run_number:id,
    event:'workflow_run',status:'completed',conclusion:'success',updated_at:stamp};
}

async function fixture(runId=45000000002,artifactExpiry=expiry){
  const current={...pair,revision:pair.outputRevision,manifest:'./'+pair.outputRevision+'/manifest.json'};
  const manifest={...pair,revision:pair.outputRevision};
  const inventory={schemaVersion:1,files:[]};
  const release={...pair,schemaVersion:1,sourceSha:commit,runId,fingerprint:hash('a'),
    filesManifestSha256:sha(asBytes(inventory)),currentSha256:sha(asBytes(current)),snapshotManifestSha256:sha(asBytes(manifest))};
  const receipt=row('data/sync-release.json',asBytes(release));
  const binding=archiveBinding(release,receipt.sha256),run=runAt(runId);
  const jobs=['build','deploy','verify'].map(name=>({name,run_id:runId,head_sha:commit,status:'completed',conclusion:'success'}));
  const submission={schemaVersion:1,runId,attempt:1,sourceSha:commit,target:pair,receiptSha256:receipt.sha256,
    inventorySha256:binding.inventorySha256,deploymentId:'pages-'+runId,artifactId:203,status:'succeed'};
  const verified={...submission,verification:'VERIFIED'};
  const names=['sync-pages-request','sync-pages-verification'];
  const artifacts=names.map((name,index)=>({id:201+index,name,expired:false,expires_at:artifactExpiry,digest:'sha256:'+hash('a'),workflow_run:{id:runId}}));
  const state={artifacts,run,jobs,submission,verified,pages:'succeed'};
  const assets=new Map();
  const mocks=new Map();
  const root='/actions/runs/'+runId;
  function api(p){
    if(mocks.has(p))return mocks.get(p);
    if(p===root)return state.run;
    if(p===root+'/attempts/1/jobs?per_page=100')return state.jobs&&{jobs:state.jobs,total_count:state.jobs.length};
    if(p===root+'/artifacts?per_page=100')return state.artifacts&&{artifacts:state.artifacts,total_count:state.artifacts.length};
    if(p.startsWith('/actions/artifacts/'))return artifacts.find(artifact=>p.endsWith('/'+artifact.id))??null;
    if(p==='/pages/deployments/'+submission.deploymentId)return {status:state.pages};
    throw Error('Unexpected mock endpoint '+p);
  }
  const reader={
    gh:async(p,options)=>{const value=api(p);if(value==null){if(options?.allow404)return null;throw Error('Read HTTP 404');}return asJson(value);},
    releaseAsset:async id=>{assert.ok(assets.has(id),'Asset bytes missing');return assets.get(id);},
  };
  reader.runEvidence=makeEvidenceReader({gh:reader.gh,config,token:'mock',
    decode:({artifact})=>structuredClone(artifact.id===201?state.submission:state.verified)});
  const zipBytes=Buffer.from('mock-verified-site-zip');
  const zip={id:88,name:'site.zip',size:zipBytes.length,sha256:sha(zipBytes)};
  const proof=await collectArchiveProof({http:reader,config,binding,paths:7463,releaseId:77,zip,now:()=>Date.parse(stamp)+1000});
  const meta=(description)=>({id:description.id,name:description.name,size:description.size,state:'uploaded',digest:'sha256:'+description.sha256});
  const envelope=asBytes(signArchive(proof,config,signer));
  const proofMeta={id:89,name:'publication-proof.json',size:envelope.length,sha256:sha(envelope)};
  const descriptor={id:proof.releaseId,draft:false,prerelease:true,tag_name:proof.tag,assets:[meta(zip),meta(proofMeta)],
    body:archiveReleaseBody(proof,proofMeta,config,signer)};
  const ref={ref:'refs/tags/'+proof.tag,object:{type:'commit',sha:commit}};
  mocks.set('/releases/tags/'+proof.tag,descriptor);
  mocks.set('/releases/assets/'+zip.id,descriptor.assets[0]);
  mocks.set('/releases/assets/'+proofMeta.id,descriptor.assets[1]);
  mocks.set('/git/ref/tags/'+proof.tag,ref);
  assets.set(zip.id,zipBytes);
  assets.set(proofMeta.id,envelope);
  const online=client(config,{token:'mock',downloadReleaseAsset:reader.releaseAsset,
    fetch:async url=>{
      const {origin,pathname,search}=new URL(url);
      const value=origin==='https://api.github.com'?api(pathname.slice(('/repos/'+config.repository).length)+search):({
        '/data/current.json':current,'/data/sync-release.json':release,
        ['/data/snapshots/'+pair.outputRevision+'/manifest.json']:manifest,'/data/sync-files.json':inventory
      })[pathname];
      return new Response(value==null?null:asBytes(value),{status:value==null?404:200});
    },decodeEvidence:({artifact})=>artifact.id===201?state.submission:state.verified});
  const published={...pair,verified:true,release,runId,receiptEntry:{sha256:receipt.sha256}};
  reader.published=async()=>published;
  reader.publicationArchive=async(expected,{readZip,withIdentity}={})=>{
    const result=await loadArchive({http:reader,config,expected,readZip,withIdentity});
    await confirmArchiveHistory(reader,withIdentity?result.proof:result,config,{now:pastExpiry});
    return result;
  };
  const site={release,rows:[receipt,row('data/current.json',asBytes(current)),row('data/sync-files.json',asBytes(inventory)),
    row('data/snapshots/'+pair.outputRevision+'/manifest.json',asBytes(manifest))]};
  return {reader,online,release,receipt,binding,proof,descriptor,ref,assets,mocks,state,published,zipBytes,meta,site};
}

test('verified Release continues after confirmed Artifact expiry while a missing Run blocks',async()=>{
  const f=await fixture();
  assert.deepEqual(await f.reader.publicationArchive(f.binding,{readZip:true}),f.proof);
  assert.equal((await f.online.published()).verified,true);
  f.state.artifacts.forEach(artifact=>{artifact.expired=true;});
  assert.equal((await f.online.published()).verified,true);
  await requireRecoveryReady(f.online,await f.online.published(),config);
  f.state.run=null;
  assert.equal((await f.online.published()).verified,false);
});

test('premature expiry, API refusal, live verification contradictions and non-successful Pages cannot use an archive',async()=>{
  const f=await fixture();
  f.state.artifacts=[];
  await assert.rejects(confirmArchiveHistory(f.reader,f.proof,config,{now:Date.parse(stamp)+86400000}),/Missing/);
  await assert.rejects(confirmArchiveHistory(f.reader,f.proof,config,{now:pastExpiry}),/expiry unconfirmed/);
  const forbidden={...f.reader,runEvidence:async()=>{throw Error('403');}};
  await assert.rejects(confirmArchiveHistory(forbidden,f.proof,config,{now:pastExpiry}),/403/);
  f.state.artifacts=[f.proof.artifacts.submission,f.proof.artifacts.verification].map((entry,index)=>
    ({...entry,expired:index===0,expires_at:expiry,workflow_run:{id:f.binding.runId}}));
  f.state.verified={...f.state.verified,verification:'FAILED'};
  await assert.rejects(f.reader.publicationArchive(f.binding),/HTTP verification/);
  f.state.pages='deployment_failed';
  await assert.rejects(f.reader.publicationArchive(f.binding),/live Pages/);
});

test('an empty old Pages status trusts matching retained historical evidence alone',async()=>{
  const f=await fixture(undefined,'2099-01-01T00:00:00.000Z');
  f.state.pages='';
  const archive=await f.online.publicationArchive(f.binding,{readZip:true,withIdentity:true});
  assert.equal(archive.historicalPagesStatus,'');
  assert.deepEqual(archive.proof,f.proof);
  assert.equal((await f.online.published()).verified,false);
  await assert.rejects(collectArchiveProof({http:f.reader,config,binding:f.binding,paths:f.proof.paths,
    releaseId:f.proof.releaseId,zip:f.proof.zip,now:()=>Date.parse(stamp)+1000}),/Archive Pages/);
});

test('empty old Pages status requires valid signatures, exact original Artifacts and successes',async()=>{
  const f=await fixture(undefined,'2099-01-01T00:00:00.000Z');
  f.state.pages='';
  f.state.verified={...f.state.verified,verification:'FAILED'};
  await assert.rejects(f.online.publicationArchive(f.binding),/HTTP verification/);
  f.state.verified={...f.state.verified,verification:'VERIFIED'};
  f.state.jobs[2].conclusion='skipped';
  await assert.rejects(f.online.publicationArchive(f.binding),/job did not succeed/);
  f.state.jobs[2].conclusion='success';
  f.state.artifacts[0].digest='sha256:'+hash('0');
  await assert.rejects(f.online.publicationArchive(f.binding),/Artifact identity changed/);
  f.state.artifacts[0].digest=f.proof.artifacts.submission.digest;
  f.state.artifacts[0].expired=true;
  await assert.rejects(f.online.publicationArchive(f.binding),/expiry/);
  f.state.artifacts[0].expired=false;
  const offline={...f.reader,gh:async endpoint=>{
    if(endpoint.startsWith('/pages/deployments/'))throw Error('Read HTTP 503');
    return f.reader.gh(endpoint);
  }};
  await assert.rejects(confirmArchiveHistory(offline,f.proof,config),/503/);
  for(const status of [undefined,'deployment_failed','deployment_cancelled','deployment_queued',' ']){
    f.state.pages=status;
    await assert.rejects(f.online.publicationArchive(f.binding),/live Pages/);
  }
  f.state.pages='';
  const signed=JSON.parse(f.assets.get(89));
  f.assets.set(89,asBytes({...signed,signature:Buffer.alloc(64).toString('base64')}));
  await assert.rejects(f.online.publicationArchive(f.binding),/hash|SHA256|signature/i);
});

test('reviewed restored baseline binds the active Pages deployment even though the recovery Run failed',async()=>{
  const runId=47469730603,sourceSha='f68f63fc883157e30a229450f77483b97fef3491';
  const restoredAt='2026-12-05T03:00:33Z',endpoint='/actions/runs/'+runId;
  const receiptSha256='2df4702b629455d0b7a1c79fe4bad95605b4b34be71fedf2441d52766dcc3e4c';
  const proof={binding:{runId:47293788999,target:pair,receiptSha256,inventorySha256:hash('e')},releaseId:468927368,
    zip:{id:831391662,sha256:'732510ec558a16215b03c184eb3995e9827471223ca7402476be90dc3c685eb2'}};
  const requester={id:311514545},run={...runAt(runId,sourceSha),event:'workflow_dispatch',actor:requester,triggering_actor:requester,
    workflow_id:425703665,path:'.github/workflows/auto-sync-pages-migration.yml',conclusion:'failure'};
  const jobs=['prepare','approve','deploy'].map(name=>({name,run_id:runId,head_sha:sourceSha,status:'completed',
    conclusion:name==='deploy'?'failure':'success'}));
  jobs[2].steps=[
    {name:'Run node tools/auto-sync/pages-request.cjs',conclusion:'success',completed_at:restoredAt},
    {name:'Verify restored public bytes and keep the coordinator lease',conclusion:'failure'}
  ];
  const approvals=[{state:'approved',user:requester,environments:[{name:'musdb-pages-approval'}],
    comment:'MUSDB recovery a038da38d5e5fac8632ee289944d0f89080e4004b289c9ed76891683f01674a6'}];
  const deployments=[{id:8302863740,sha:sourceSha,environment:'github-pages'}];
  const pages={status:'succeed'};
  const submission={...proof.binding,schemaVersion:1,kind:'recovery',runId,sourceSha,attempt:1,
    deploymentId:sourceSha,artifactId:15911335762,status:'succeed'};
  const api=new Map([[endpoint,run],[endpoint+'/attempts/1/jobs?per_page=100',{total_count:3,jobs}],
    [endpoint+'/approvals',approvals],['/deployments?environment=github-pages&per_page=1',deployments],
    ['/pages/deployments/'+sourceSha,pages]]);
  const http={gh:async key=>{assert.ok(api.has(key));return asJson(api.get(key));},
    runEvidence:async(id,name,file,{expected})=>{
      assert.equal(id,runId);
      assert.equal(name,'sync-recovery-evidence');
      assert.equal(file,'pages-deployment.json');
      assert.equal(expected.id,15911782006);
      return submission;
    }};
  const check=()=>verifiedReviewedRestoration(http,proof,config);
  assert.equal(await check(),restoredAt);
  assert.equal(run.conclusion,'failure');
  assert.equal(await verifiedReviewedRestoration(http,{...proof,binding:{...proof.binding,runId:runId+1}},config),null);
  for(const status of ['','deployment_failed']){
    pages.status=status;
    await assert.rejects(check(),/no longer confirmed by Pages/);
  }
  pages.status='succeed';
  const old=deployments[0].id;
  deployments[0].id=old+1;
  await assert.rejects(check(),/no longer the latest/);
  deployments[0].id=old;
  submission.receiptSha256=hash('0');
  await assert.rejects(check(),/does not bind/);
  submission.receiptSha256=receiptSha256;
  approvals[0].comment='unrelated approval';
  await assert.rejects(check(),/approval changed/);
});

test('new signed completion can build over the restored publisher and still requires Pages opt-in',async()=>{
  const now=Date.parse('2026-12-05T03:30:00Z');
  const latest={
    dataRevision:'sha256-cd904713a558ae3d2b5b978d243646a4caa6427d1e7256a2200b7a552663febe',
    outputRevision:'sha256-201bb3b60b42d93c7b7157a4251163ffcb042f081541ea694a1460c4de90e7cc'
  };
  const previous=await fixture(47293788999,'2099-01-01T00:00:00.000Z');
  const published={...previous.published,runState:'success',runNumber:10,publishedAt:'2026-12-05T03:00:33Z'};
  const ready={schemaVersion:1,state:'ready',authority:'shared-update-completion-v1',...latest,
    allStepsSucceeded:true,updateLogWritten:true,activeUpdate:false,completionId:'qa-new-completion',source:'pc',
    sourceImageSha256:hash('e'),observedAt:new Date(now-1000).toISOString(),completedAt:new Date(now-100000).toISOString()};
  const completionNotice={schemaVersion:2,completionIdSha256:sha(ready.completionId),sourceImageSha256:ready.sourceImageSha256,...latest};
  const actor={id:311514545};
  const settings={...config,repositoryId:repo.id,monitorWorkflowId:425885956,trustedDispatchActorId:actor.id};
  const mainSha='f'.repeat(40);
  const invocation={event:'workflow_run',protected:true,repositoryId:repo.id,ref:'refs/heads/main',runAttempt:1,sha:mainSha};
  const run={id:48000000001,status:'completed',conclusion:'success',path:settings.monitorWorkflowPath,
    head_sha:mainSha,head_branch:'main',event:'workflow_dispatch',run_attempt:1,workflow_id:settings.monitorWorkflowId,
    repository:{...repo,full_name:config.repository},head_repository:{...repo,full_name:config.repository},actor,triggering_actor:actor};
  const candidate={repository:config.repository,monitorRunId:run.id,sourceSha:mainSha,decision:'CHECK',target:latest,
    fingerprint:hash('f'),retryFailedRunId:null,completionNotice};
  const http={latest:async()=>latest,published:async()=>published,mainSha:async()=>mainSha,readReadiness:async()=>ready,
    lastFailure:async()=>({id:47318729723,head_sha:commit,updated_at:'2026-12-04T10:00:00Z'})};
  const decision=await authorizeAutomaticBuild({http,candidate,run,config:settings,invocation,mainSha,enabled:true,completionOptions:{now}});
  assert.equal(decision.decision,'BUILD');
  assert.equal(decision.reason,'DATA_CHANGED');
  assert.equal(decision.sourceImageSha256,ready.sourceImageSha256);
  const checks={capture:'PASS',validator:'PASS',integrity:'PASS',provenance:'VERIFIED',bindings:'PASS',derived:'PASS',
    privacy:'PASS',regressions:'PASS',browser:'PASS'};
  const plan={...decision,sourceSha:mainSha};
  const gate={config:settings,context:{...invocation,repository:config.repository,mainSha,runId:run.id+1,runNumber:11},
    plan,latest,fingerprint:plan.fingerprint,published,readiness:ready,checks,now};
  assert.throws(()=>deploymentGate({...gate,enabledVariable:'false'}),/Publication disabled by repository variable/);
  assert.equal(deploymentGate({...gate,enabledVariable:'true'}).status,'DEPLOY_ALLOWED');
});

test('changed ZIP, replaced proof Asset, deleted Asset and changed tag are rejected',async()=>{
  const f=await fixture();
  f.assets.set(f.proof.zip.id,Buffer.from('tampered'));
  await assert.rejects(f.reader.publicationArchive(f.binding,{readZip:true}),/SHA256 or size/);
  f.assets.set(f.proof.zip.id,f.zipBytes);
  const proof=f.descriptor.assets[1];
  f.descriptor.assets[1]={...proof,id:999};
  await assert.rejects(f.reader.publicationArchive(f.binding),/Proof Asset or archive Release/);
  f.descriptor.assets[1]=proof;
  f.assets.delete(proof.id);
  await assert.rejects(f.reader.publicationArchive(f.binding),/Asset bytes missing/);
  f.assets.set(proof.id,asBytes(signArchive(f.proof,config,signer)));
  f.ref.object.sha='0'.repeat(40);
  await assert.rejects(f.reader.publicationArchive(f.binding),/tag changed/);
});

test('different Run, Revision, public ledger and signing authority cannot reuse a valid proof',async()=>{
  const f=await fixture();
  for(const expected of [{...f.binding,target:{...pair,outputRevision:pair.dataRevision}},
    {...f.binding,inventorySha256:hash('4')},{...f.binding,receiptSha256:hash('4')}]) {
    await assert.rejects(f.reader.publicationArchive(expected),/Revision|ledger/);
  }
  const envelope=signArchive(f.proof,config,signer);
  assert.throws(()=>verifyArchive(envelope,{...f.binding,runId:f.binding.runId+1},config),/another Run/);
  assert.throws(()=>verifyArchive({...envelope,proof:{...envelope.proof,paths:1}},f.binding,config),/signature/);
});

test('live success cannot authorize next deployment when archive storage is absent',async()=>{
  const f=await fixture();
  assert.equal((await f.online.published()).verified,true);
  f.mocks.set('/releases/tags/'+f.proof.tag,null);
  await assert.rejects(requireRecoveryReady(f.online,f.published,config),/Read HTTP 404/);
  await assert.rejects(requireRecoveryReady(f.online,f.published,defaults),/trust key is not configured/);
});

test('A then B then failed C selects B from the failed receipt and rejects unknown targets or missing incident evidence',async()=>{
  const a=await fixture(45000000001),b=await fixture();
  const id=b.binding.runId+1,failed={...runAt(id),conclusion:'failure'};
  const jobs=b.state.jobs.map(job=>({...job,run_id:id,conclusion:job.name==='verify'?'failure':'success'}));
  const previousVerified={...b.binding.target,runId:b.binding.runId,sourceSha:b.binding.sourceSha,
    fingerprint:b.binding.fingerprint,runNumber:b.proof.run.run_number};
  const http={
    gh:async p=>p.endsWith('/jobs?per_page=100')?asJson({jobs,total_count:jobs.length}):asJson(failed),
    runEvidence:async()=>({release:{runId:id,sourceSha:commit,previousVerified},status:'PASS'}),
    publicationArchive:async expected=>{
      if(expected.runId===a.binding.runId)return a.reader.publicationArchive(expected);
      return b.reader.publicationArchive(expected);
    }
  };
  const input={http,config,id:'previous-verified',failedRunId:id};
  const target=await resolveRecoveryTarget(input);
  assert.equal(target.runId,b.binding.runId);
  assert.notEqual(target.releaseTag,a.proof.tag);
  assert.equal(target.receiptSha256,b.receipt.sha256);
  const unchanged=row('event.html',Buffer.from('event'));
  assert.deepEqual(recoveryDiff({rows:[unchanged]},{rows:[unchanged,row('song/new.html',Buffer.from('new'))]}),
    {changed:[],removed:['song/new.html']});
  assert.equal((await resolveRecoveryTarget({...input,id:'pages-44928928159'})).runId,selectRecoveryTarget('pages-44928928159').runId);
  await assert.rejects(resolveRecoveryTarget({...input,id:'arbitrary-release'}),/not approved/);
  previousVerified.fingerprint=hash('2');
  await assert.rejects(resolveRecoveryTarget(input),/different preceding publication/);
  http.runEvidence=async()=>{throw Error('missing failed candidate');};
  await assert.rejects(resolveRecoveryTarget(input),/missing failed candidate/);
});

function storage(f){
  const calls=[],downloads=[],journal=memoryJournal();
  let release;
  const writer={
    find:async()=>structuredClone(release),
    assertTagUnused:async()=>calls.push('unique'),
    createDraft:async(tag,sourceSha)=>{
      calls.push('draft');
      release={id:74,tag_name:tag,target_commitish:sourceSha,draft:true,prerelease:true,assets:[],
        body:'Verified public Pages recovery package and signed publication evidence.'};
      return structuredClone(release);
    },
    upload:async(_release,{name,bytes})=>{
      calls.push(name);
      const stored=bytes??f.zipBytes;
      const id=name==='site.zip'?92:93;
      const asset=f.meta({id,name,size:stored.length,sha256:sha(stored)});
      f.assets.set(id,stored);
      f.mocks.set('/releases/assets/'+id,asset);
      release.assets.push(asset);
      return structuredClone(asset);
    },
    readZip:async asset=>{downloads.push(asset.id);return f.site;},
    download:async id=>{downloads.push(id);return f.assets.get(id);},
    publish:async(id,body)=>{
      assert.equal(id,release.id);
      calls.push('publish');
      release.draft=false;
      release.body=body;
      Object.assign(f.descriptor,release);
    }
  };
  const input={http:f.reader,writer,config,zip:{size:f.zipBytes.length,sha256:sha(f.zipBytes)},site:f.site,
    privateKey:signer,journal,now:()=>Date.parse(stamp)+1000};
  return {input,writer,calls,downloads,journal};
}

test('archive writer does not write on deploy SKIP and never publishes a failed draft readback',async()=>{
  const f=await fixture();
  const {input,writer,calls}=storage(f);
  writer.download=async()=>Buffer.from('bad readback');
  f.state.jobs[1].conclusion='skipped';
  await assert.rejects(storeArchive(input),/job did not succeed/);
  assert.deepEqual(calls,[]);
  f.state.jobs[1].conclusion='success';
  await assert.rejects(storeArchive(input),/SHA256 or size/);
  assert.deepEqual(calls,['unique','draft','site.zip','publication-proof.json']);
});

test('archive writer signs real Release and Asset IDs and reads back before completion',async()=>{
  const f=await fixture();
  const {input,downloads,calls,journal}=storage(f);
  const result=await storeArchive(input);
  assert.deepEqual(result,{runId:f.binding.runId,releaseId:74,assetId:92,sha256:sha(f.zipBytes)});
  assert.deepEqual(downloads,[92,93]);
  assert.equal(journal.read().stage,'VERIFIED');
  assert.deepEqual(await storeArchive(input),result);
  assert.deepEqual(calls,['unique','draft','site.zip','publication-proof.json','publish']);
});

test('confirmed ZIP may resume after lost upload response; absent or starter Asset stops without retransmission',async()=>{
  for(const mode of ['confirmed','missing','starter']){
    const f=await fixture();
    const {input,writer,calls,journal}=storage(f);
    const upload=writer.upload;
    writer.upload=async(release,shipment)=>{
      if(mode!=='missing'){
        await upload(release,shipment);
        if(mode==='starter')f.mocks.get('/releases/assets/92').state='starter';
      }
      throw Error('response lost');
    };
    await assert.rejects(storeArchive(input),/response lost/);
    assert.equal(journal.read().stage,'ZIP_PENDING');
    writer.upload=upload;
    if(mode==='confirmed'){
      await storeArchive(input);
      assert.deepEqual(calls,['unique','draft','site.zip','publication-proof.json','publish']);
    } else {
      await assert.rejects(storeArchive(input),/missing after a prior|removed or replaced/);
      assert.ok(!calls.includes('publication-proof.json') && !calls.includes('publish'));
    }
  }
});

test('unknown draft creation, unrelated draft ID and same-name Asset without checkpoint fail closed',async()=>{
  const f=await fixture();
  const {input,writer,journal,calls}=storage(f);
  const create=writer.createDraft;
  writer.createDraft=async(...args)=>{await create(...args);throw Error('draft response lost');};
  await assert.rejects(storeArchive(input),/draft response lost/);
  assert.equal(journal.read().stage,'CREATING');
  await assert.rejects(storeArchive(input),/Unconfirmed or changed archive draft/);
  const unmatched=memoryJournal();
  const draft=await writer.find();
  unmatched.write({...journal.read(),stage:'DRAFT',releaseId:draft.id+1});
  await assert.rejects(storeArchive({...input,journal:unmatched}),/Unconfirmed or changed archive draft/);
  const bound=memoryJournal();
  bound.write({...journal.read(),stage:'DRAFT',releaseId:draft.id});
  const find=writer.find;
  writer.find=async()=>({...await find(),assets:[{name:'site.zip',id:92,state:'uploaded'}]});
  await assert.rejects(storeArchive({...input,journal:bound}),/Unapproved same-name Asset/);
  assert.deepEqual(calls,['unique','draft']);
});

test('published Release lost acknowledgement is independently rechecked with no second write',async()=>{
  const f=await fixture();
  const {input,writer,calls,journal}=storage(f);
  const publish=writer.publish;
  writer.publish=async(...args)=>{await publish(...args);throw Error('publish response lost');};
  await assert.rejects(storeArchive(input),/publish response lost/);
  assert.equal(journal.read().stage,'PUBLISH_PENDING');
  await storeArchive(input);
  assert.equal(journal.read().stage,'VERIFIED');
  assert.equal(calls.filter(call=>call==='publish').length,1);
});

test('a lost proof upload receipt resumes only the exact signed proof from the checkpoint',async()=>{
  const f=await fixture();
  const {input,writer,calls,journal}=storage(f);
  const upload=writer.upload;
  writer.upload=async(release,shipment)=>{
    const receipt=await upload(release,shipment);
    if(shipment.name==='publication-proof.json')throw Error('proof response lost');
    return receipt;
  };
  await assert.rejects(storeArchive(input),/proof response lost/);
  assert.equal(journal.read().stage,'PROOF_PENDING');
  writer.upload=upload;
  await storeArchive(input);
  assert.equal(calls.filter(call=>call==='publication-proof.json').length,1);
  assert.deepEqual(JSON.parse(f.assets.get(93)),journal.read().proof);
});

test('archive key rotation keeps authentic old proof verification and rejects revoked or swapped key IDs',async()=>{
  const f=await fixture();
  const rotated=generateKeyPairSync('ed25519');
  const old=config.publicationArchivePublicKey;
  const current=rotated.publicKey.export({format:'der',type:'spki'}).toString('base64');
  const registry={current:'new',legacyKeyId:'old',keys:{
    new:{publicKey:current,status:'active'},old:{publicKey:old,status:'verify-only'}
  }};
  const settings={...defaults,publicationArchiveKeys:registry};
  const oldest=signArchive(f.proof,config,signer);
  assert.deepEqual(verifyArchive(oldest,f.binding,settings),f.proof);
  const first=signArchive(f.proof,{...defaults,publicationArchiveKeys:{current:'old',keys:{old:{publicKey:old,status:'active'}}}},signer);
  const latest=signArchive(f.proof,settings,rotated.privateKey.export({format:'pem',type:'pkcs8'}));
  assert.equal(latest.keyId,'new');
  assert.deepEqual(verifyArchive(first,f.binding,settings),f.proof);
  assert.deepEqual(verifyArchive(latest,f.binding,settings),f.proof);
  assert.throws(()=>signArchive(f.proof,settings,signer));
  assert.throws(()=>verifyArchive({...latest,keyId:'unknown'},f.binding,settings),/Unknown/);
  assert.throws(()=>verifyArchive({...latest,keyId:'old'},f.binding,settings),/signature is invalid/);
  registry.keys.old.status='revoked';
  assert.throws(()=>verifyArchive(first,f.binding,settings),/disabled/);
  assert.throws(()=>verifyArchive(oldest,f.binding,settings),/disabled/);
});

test('empty or incomplete artifact list, HTTP 404 and changing identity cannot attest expiry',async()=>{
  const f=await fixture();
  const root='/actions/runs/'+f.binding.runId+'/artifacts?per_page=100';
  f.mocks.set(root,{total_count:999,artifacts:f.state.artifacts});
  await assert.rejects(f.reader.publicationArchive(f.binding),/Incomplete run artifact list/);
  f.mocks.set(root,null);
  await assert.rejects(f.reader.publicationArchive(f.binding),/404/);
  f.mocks.delete(root);
  const original=f.state.artifacts;
  f.state.artifacts=[];
  f.mocks.set('/actions/artifacts/201',null);
  await assert.rejects(f.reader.publicationArchive(f.binding),/404/);
  f.mocks.delete('/actions/artifacts/201');
  original.forEach(artifact=>{artifact.expired=true;});
  assert.deepEqual(await f.reader.publicationArchive(f.binding),f.proof);
  f.state.artifacts=original;
  original[0].digest='sha256:'+hash('7');
  await assert.rejects(f.reader.publicationArchive(f.binding),/identity changed/);
});

function pagesSpec({f,kind,archive,approval,reader=f.reader}){
  const workflow=kind==='recovery'?'.github/workflows/auto-sync-pages-migration.yml':defaults.publishWorkflowPath;
  const runId=f.binding.runId+2;
  const env={MUSDB_PAGES_DEPLOY_ENABLED:'true',MUSDB_PAGES_ARTIFACT_ID:'81',GITHUB_TOKEN:'mock',
    GITHUB_RUN_ATTEMPT:'1',GITHUB_REPOSITORY:defaults.repository,GITHUB_REPOSITORY_ID:defaults.signedReadiness.repositoryId,
    GITHUB_REF:'refs/heads/main',MUSDB_RUN_REF_PROTECTED:'true',GITHUB_WORKFLOW_REF:defaults.repository+'/'+workflow+'@refs/heads/main',
    GITHUB_RUN_ID:String(runId),GITHUB_SHA:commit,GITHUB_EVENT_NAME:kind==='publish'?'workflow_run':'workflow_dispatch',
    GITHUB_ACTOR_ID:'99',MUSDB_EVENT_ACTOR_ID:'99',
    ACTIONS_ID_TOKEN_REQUEST_URL:'https://fixture.actions.githubusercontent.com/oidc',ACTIONS_ID_TOKEN_REQUEST_TOKEN:'mock'};
  const binding={kind,runId,sourceSha:commit,target:f.binding.target,receiptSha256:f.binding.receiptSha256,
    inventorySha256:f.binding.inventorySha256,archive,...(approval?{approval:approval(env,workflow)}:{})};
  const calls=[],journal=[],blocked=[];
  const input={env,binding,existing:()=>false,save:record=>journal.push(record),onBlocked:record=>blocked.push(record),
    fetcher:async(_url,request)=>{
      if(request.method==='POST'){calls.push('POST');return Response.json({id:'new-pages'});}
      const environment=kind==='recovery'?'github-pages':'musdb-sync-signing';
      return Response.json({value:'a.'+Buffer.from(JSON.stringify({environment})).toString('base64url')+'.c'});
    },read:{...reader,mainSha:async()=>commit,gh:async(url,options)=>{
      if(url==='/actions/artifacts/81')return asJson({id:81,name:'github-pages',expired:false,size_in_bytes:20,workflow_run:{id:runId,head_sha:commit}});
      if(url==='/pages/deployments/new-pages')return asJson({status:'succeed'});
      return reader.gh(url,options);
    }},recheck:options=>recheckArchive({...options,settings:config})};
  return {input,calls,journal,blocked};
}

test('publisher final gate rejects disappeared and replaced archives before journal or Pages POST',async()=>{
  const f=await fixture();
  const archive=await requireRecoveryReady(f.reader,f.published,config);
  const {input,calls,journal,blocked}=pagesSpec({f,kind:'publish',archive});
  const endpoint='/releases/tags/'+f.proof.tag;
  f.mocks.set(endpoint,null);
  await assert.rejects(submitPages(input),/BLOCKED_NO_REQUEST/);
  f.mocks.set(endpoint,f.descriptor);
  f.descriptor.assets[0].digest='sha256:'+hash('f');
  await assert.rejects(submitPages(input),/BLOCKED_NO_REQUEST/);
  f.descriptor.assets[0].digest='sha256:'+f.proof.zip.sha256;
  assert.deepEqual(calls,[]);
  assert.deepEqual(journal,[]);
  assert.equal(blocked.length,2);
  assert.ok(blocked.every(record=>record.lock==='retained' && record.status==='ARCHIVE_RECHECK_BLOCKED_NO_REQUEST'));
  const verify=input.read.publicationArchive;
  input.read.publicationArchive=(expected,options)=>options.readZip?verify(expected,options):Promise.reject(Error('Asset disappeared after ZIP readback'));
  await assert.rejects(submitPages(input),/BLOCKED_NO_REQUEST/);
  assert.deepEqual(calls,[]);
  input.read.publicationArchive=verify;
  await submitPages(input);
  assert.deepEqual(calls,['POST']);
});

test('recovery final gate refuses changed approved Asset and Pages OFF without a POST',async()=>{
  const f=await fixture();
  const failedId=f.binding.runId+1;
  const failed={...runAt(failedId),conclusion:'failure'};
  const jobs=f.state.jobs.map(job=>({...job,run_id:failedId,conclusion:job.name==='verify'?'failure':'success'}));
  const previousVerified={...f.binding.target,runId:f.binding.runId,sourceSha:commit,fingerprint:f.binding.fingerprint,runNumber:f.proof.run.run_number};
  const attempted={runId:failedId,attempt:1,sourceSha:commit,deploymentId:'failed-attempt',
    receiptSha256:hash('f'),inventorySha256:hash('e'),...pair,status:'succeed'};
  f.mocks.set('/actions/runs/'+failedId,failed);
  f.mocks.set('/actions/runs/'+failedId+'/attempts/1/jobs?per_page=100',{jobs,total_count:jobs.length});
  const evidence=f.reader.runEvidence;
  f.reader.runEvidence=(id,...args)=>id!==failedId?evidence(id,...args):Promise.resolve(args[0]==='sync-build-receipt'?
    {status:'PASS',release:{runId:id,sourceSha:commit,previousVerified}}:
    {schemaVersion:1,...attempted,target:pair,artifactId:91});
  const chosen=await resolveRecoveryTarget({http:f.reader,config,id:'previous-verified',failedRunId:failedId});
  const archive=await recoveryArchiveGate(f.reader,config,chosen);
  const approval=(env,workflow)=>approvalBinding({kind:'recovery',env,path:workflow,target:pair,
    receiptSha256:f.binding.receiptSha256,inventorySha256:f.binding.inventorySha256,
    incident:{...attempted,targetId:'previous-verified',asset:recoveryAssetBinding(chosen)}});
  f.reader.published=async()=>({...pair,runId:failedId,receiptEntry:{sha256:attempted.receiptSha256},
    release:{sourceSha:commit,filesManifestSha256:attempted.inventorySha256}});
  const {input,calls,journal}=pagesSpec({f,kind:'recovery',archive,approval});
  await assert.rejects(submitPages({...input,env:{...input.env,MUSDB_PAGES_DEPLOY_ENABLED:'false'}}),/Pages deployment disabled/);
  f.descriptor.assets[0].id+=1;
  await assert.rejects(submitPages(input),/BLOCKED_NO_REQUEST/);
  assert.deepEqual(calls,[]);
  assert.deepEqual(journal,[]);
  f.descriptor.assets[0].id-=1;
  const path='/actions/runs/'+input.env.GITHUB_RUN_ID;
  f.mocks.set(path,{...runAt(Number(input.env.GITHUB_RUN_ID)),event:'workflow_dispatch',path:input.binding.approval.workflow,
    actor:{id:99},triggering_actor:{id:99}});
  f.mocks.set(path+'/approvals',[{state:'approved',user:{id:99},environments:[{name:'musdb-pages-approval'}],
    comment:approvalComment(input.binding.approval)}]);
  f.mocks.set('/pages/deployments/failed-attempt',{status:'unknown'});
  await assert.rejects(submitPages(input),/BLOCKED_NO_REQUEST/);
  assert.deepEqual(calls,[]);
  f.mocks.set('/pages/deployments/failed-attempt',{status:'succeed'});
  await submitPages(input);
  assert.deepEqual(calls,['POST']);
});

test('historical recovery stops before verifying a ZIP when the fixed original Run is unavailable',async()=>{
  await assert.rejects(recoveryArchiveGate({gh:async()=>{throw Error('Read HTTP 404');}},config,selectRecoveryTarget('pages-44928928159')),/404/);
});

test('ZIP verification rejects traversal and files outside the exact public inventory',()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'musdb-test-zip-'));
  const python=process.env.MUSDB_ARCHIVE_PYTHON||'python3';
  try {
    const zip=path.join(directory,'candidate.zip');
    const paths=require('../tools/auto-sync/public-card-tools.json');
    const html='<!doctype html><html><body>Public fixture</body></html>';
    const entries=Object.fromEntries(paths.map(name=>[name,name.endsWith('.js')?'const x=1;':
      name.endsWith('.css')?'body { color: black; }':name.endsWith('.json')?'{}':html]));
    Object.assign(entries,{'assets/js/common.js':'const x=1;','song/S001.html':html,'release/R0036.html':html,
      'share/song/S001.html':html,'data/current.json':JSON.stringify({...pair,revision:pair.outputRevision,manifest:'./'+pair.outputRevision+'/manifest.json'})});
    const inventory=JSON.stringify({files:Object.entries(entries).map(([name,contents])=>row(name,Buffer.from(contents)))});
    entries['data/sync-files.json']=inventory;
    entries['data/sync-release.json']=JSON.stringify({filesManifestSha256:sha(inventory)});
    const write=(files,extra='')=>execFileSync(python,['-c',`
import json, stat, sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as output:
    for name, value in json.load(sys.stdin).items():
        output.writestr(name,value)
    if sys.argv[2] == 'duplicate':
        output.writestr('data/current.json','{}')
    if sys.argv[2] == 'symlink':
        entry=zipfile.ZipInfo('data/no-symlink.json')
        entry.create_system=3
        entry.external_attr=stat.S_IFLNK << 16
        output.writestr(entry, 'data/current.json')
`,zip,extra],{input:JSON.stringify(files),timeout:10000,stdio:['pipe','ignore','ignore']});
    write(entries);
    assert.equal(inspectZip(zip,python).rows.length,Object.keys(entries).length);
    write({...entries,'../escape.json':'{}'});
    assert.throws(()=>inspectZip(zip,python));
    assert.equal(fs.existsSync(path.join(directory,'escape.json')),false);
    write({...entries,'private.json':'{}'});
    assert.throws(()=>inspectZip(zip,python));
    for(const extra of ['duplicate','symlink']){
      write(entries,extra);
      assert.throws(()=>inspectZip(zip,python));
    }
  } finally {
    fs.rmSync(directory,{recursive:true,force:true});
  }
});
