'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const config=require('../tools/auto-sync/config.json');
const {assertOwnerDispatch,approvalBinding,approvalComment,verifyApproval}=require('../tools/auto-sync/publication-approval.cjs');
const {submitPages,recheckArchive}=require('../tools/auto-sync/pages-request.cjs');
const {verifiedPublication}=require('../tools/auto-sync/pages-evidence.cjs');
const {verifyRecoveryDiff,verifyRestoredSite}=require('../tools/auto-sync/recovery-diff.cjs');
const {client}=require('../tools/auto-sync/http.cjs');
const {selectRecoveryTarget,resolveRecoveryTarget,requireRecoveryReady,requireCurrentRecoveryIncident,
  recoveryArchiveGate,recoveryAssetBinding}=require('../tools/auto-sync/recovery-target.cjs');
const {sha}=require('../tools/auto-sync/policy.cjs');
const {refreshRecoveryEvidence}=require('../tools/auto-sync/publication-operator.cjs');

const sourceSha='b'.repeat(40), runId=46702410376;
const target={dataRevision:'sha256-'+'c'.repeat(64),outputRevision:'sha256-'+'d'.repeat(64)};
const historical=selectRecoveryTarget('pages-44928928159');
const repo={id:Number(config.signedReadiness.repositoryId)};
const env={
  GITHUB_ACTOR_ID:'101',MUSDB_EVENT_ACTOR_ID:'101',GITHUB_EVENT_NAME:'workflow_dispatch',
  GITHUB_REPOSITORY:config.repository,GITHUB_REPOSITORY_ID:config.signedReadiness.repositoryId,
  GITHUB_REF:'refs/heads/main',GITHUB_SHA:sourceSha,MUSDB_RUN_REF_PROTECTED:'true',
  GITHUB_RUN_ID:String(runId), GITHUB_RUN_ATTEMPT:'1',
  GITHUB_WORKFLOW_REF:config.repository+'/'+config.publishWorkflowPath+'@refs/heads/main',
};
const run={id:runId,head_sha:sourceSha,head_branch:'main',event:'workflow_dispatch',path:config.publishWorkflowPath,
  workflow_id:config.publishWorkflowId,run_attempt:1,repository:repo,head_repository:repo,
  actor:{id:101},triggering_actor:{id:101},status:'completed',conclusion:'failure'};
const json=value=>({json:()=>value});
const hash=char=>char.repeat(64);

test('manual actor and attempt guards refuse dispatch before approval checks',()=>{
  assert.equal(assertOwnerDispatch(env,config.publishWorkflowPath),'101');
  for(const delta of [{GITHUB_ACTOR_ID:'102'},{MUSDB_EVENT_ACTOR_ID:undefined},{GITHUB_RUN_ATTEMPT:'2'},
    {GITHUB_WORKFLOW_REF:'different'},{MUSDB_RUN_REF_PROTECTED:'false'}]) {
    assert.throws(()=>assertOwnerDispatch({...env,...delta},config.publishWorkflowPath));
  }
});

test('approval is bound to the owner, run, attempt, source, revisions and exact package',async()=>{
  const input={kind:'publish',env,path:config.publishWorkflowPath,target,receiptSha256:hash('e'),inventorySha256:hash('f')};
  const approval=approvalBinding(input);
  const review={state:'approved',user:{id:101},environments:[{name:'musdb-pages-approval'}],comment:approvalComment(approval)};
  const http=(reviews,actual=run)=>({gh:async endpoint=>json(endpoint.endsWith('/approvals')?reviews:actual)});
  await verifyApproval(http([review]),approval);
  for(const reviews of [[],[review,review],[{...review,state:'rejected'}],[{...review,user:{id:102}}],
    [{...review,environments:[{name:'github-pages'}]}]])await assert.rejects(verifyApproval(http(reviews),approval));
  for(const delta of [{run_attempt:2},{triggering_actor:{id:102}},{head_sha:'0'.repeat(40)},{id:runId+1}]){
    await assert.rejects(verifyApproval(http([review],{...run,...delta}),approval));
  }
  for(const change of [{receiptSha256:hash('0')},{inventorySha256:hash('0')},{target:{...target,dataRevision:historical.dataRevision}}]){
    await assert.rejects(verifyApproval(http([review]),approvalBinding({...input,...change})),/does not bind/);
  }
  const next=approvalBinding({...input,env:{...env,GITHUB_RUN_ID:String(runId+1)}});
  await assert.rejects(verifyApproval(http([review],{...run,id:runId+1}),next),/does not bind/);
});

test('only the pinned historical receipt can use the pre-evidence compatibility path',async()=>{
  const old={...run,id:historical.runId,head_sha:historical.sourceSha,conclusion:'success'};
  const release={...historical,filesManifestSha256:historical.inventorySha256};
  const http={gh:async()=>{throw Error('Historical deployment artifacts unexpectedly requested');}};
  assert.equal(await verifiedPublication({http,config,run:old,release,receiptSha256:historical.receiptSha256}),true);
  assert.equal(await verifiedPublication({http,config,run:old,release,receiptSha256:hash('f')}),false);
  assert.equal(await verifiedPublication({http,config,run:old,release:{...release,filesManifestSha256:hash('f')},receiptSha256:historical.receiptSha256}),false);
});

function recoveryFixture({pages='succeed',visible='failed',wrongBytes=false,proofMismatch=false,jobsVerify='failure',leftover=false}={}){
  const repoPath=path=>new URL(path,config.siteUrl).pathname.slice(1);
  const make=(path,text)=>({path,bytes:Buffer.byteLength(text),sha256:sha(text)});
  const contents={
    old:{'index.html':'prior','data/sync-release.json':'old receipt','data/sync-files.json':'old inventory','.nojekyll':''},
    failed:{'index.html':'attempted','data/sync-release.json':'attempted receipt','data/sync-files.json':'attempted inventory',
      '.nojekyll':'','data/snapshots/new.json':'added'},
  };
  const files=mode=>Object.entries(contents[mode]).map(([path,body])=>make(path,body));
  const oldReceipt=sha(contents.old['data/sync-release.json']),oldInventory=sha(contents.old['data/sync-files.json']);
  const pinned={...historical,receiptSha256:oldReceipt,inventorySha256:oldInventory};
  const previous={release:{...historical,filesManifestSha256:oldInventory},rows:files('old')};
  const failed={release:{runId,sourceSha,...target,previousVerified:historical,filesManifestSha256:sha(contents.failed['data/sync-files.json'])},rows:files('failed')};
  const evidence={schemaVersion:1,runId,sourceSha,attempt:1,target,receiptSha256:sha(contents.failed['data/sync-release.json']),
    inventorySha256:failed.release.filesManifestSha256,deploymentId:'incident-1',artifactId:50};
  const jobs=['build','deploy','verify'].map((name,i)=>({name,run_id:runId,head_sha:sourceSha,status:'completed',
    conclusion:['success','success',jobsVerify][i]}));
  let reads=0;
  const http={
    gh:async url=>{
      if(url.endsWith('/jobs?per_page=100'))return json({total_count:jobs.length,jobs});
      if(url==='/pages/deployments/incident-1')return json({status:pages});
      assert.equal(url,'/actions/runs/'+runId);
      return json(run);
    },
    runEvidence:async()=>({...evidence,...(proofMismatch?{inventorySha256:hash('0')}:{})}),
    published:async()=>visible==='old'?{...historical,release:previous.release,receiptEntry:{sha256:oldReceipt}}:
      {...target,release:failed.release,receiptEntry:{sha256:visible==='unknown'?hash('0'):evidence.receiptSha256}},
    get:async (url,options)=>{
      reads++;
      const path=repoPath(url);
      assert.notEqual(path,'.nojekyll','Archive-only control file must not be used as an HTTP URL');
      const content=contents[visible][path]??(leftover?contents.failed[path]:undefined);
      if(content===undefined&&options.allow404)return null;
      return {bytes:Buffer.from(wrongBytes&&path==='index.html'?'x'.repeat(Buffer.byteLength(content)):content)};
    },
  };
  return {http,config,previous,failed,failedRunId:runId,target:pinned,checkBytes:true,get reads(){return reads;}};
}

test('a confirmed failed deployment may restore only the pinned bytes and remove its known new paths',async()=>{
  const fixture=recoveryFixture();
  const decision=await verifyRecoveryDiff(fixture);
  assert.equal(decision.status,'PASS');
  assert.deepEqual(decision.diff.removed,['data/snapshots/new.json']);
  assert.ok(decision.diff.changed.includes('index.html'));
  assert.equal(decision.incident.deploymentId,'incident-1');
  assert.equal(fixture.reads,4);
  const alreadyOld=recoveryFixture({visible:'old',pages:'deployment_failed'});
  assert.equal((await verifyRecoveryDiff(alreadyOld)).status,'NO_OP');
});

test('unknown deployment, mixed or altered site, wrong deployment evidence and missing previous URLs block recovery',async()=>{
  for(const [overrides,reason] of [
    [{pages:'unknown_status'},/unknown/],
    [{visible:'unknown'},/documented failed deployment/],
    [{wrongBytes:true},/Unexpected public bytes/],
    [{proofMismatch:true},/does not bind/],
    [{jobsVerify:'success'},/jobs are unconfirmed/],
    [{visible:'old',leftover:true},/Failed release path still visible/],
  ])await assert.rejects(verifyRecoveryDiff(recoveryFixture(overrides)),reason);
  const fixture=recoveryFixture();
  fixture.failed.rows=fixture.failed.rows.filter(row=>row.path!=='index.html');
  await assert.rejects(verifyRecoveryDiff(fixture),/missing an existing URL/);
});

function mockPublicReads(fixture,responses) {
  const reads=[];
  const fixtureGet=fixture.http.get;
  // Use the real GET client so a simulated HTTP response has the production error shape.
  fixture.http.get=client(config,{fetch:async(endpoint,{method})=>{
    assert.equal(method,'GET');
    const path=endpoint.pathname.slice(1);
    reads.push(path);
    const status=responses[path]?.shift();
    if(status!==undefined)return new Response(null,{status});
    const result=await fixtureGet(endpoint,{allow404:true});
    return result===null?new Response(null,{status:404}):new Response(result.bytes);
  }}).get;
  return reads;
}

function retryLog(t) {
  const waits=t.mock.method(globalThis,'setTimeout',(callback)=>queueMicrotask(callback));
  const warnings=t.mock.method(console,'warn',()=>{});
  return {
    delays:()=>waits.mock.calls.map(call=>call.arguments[1]),
    entries:()=>warnings.mock.calls.map(({arguments:[message]})=>{
      assert.match(message,/^MUSDB_RECOVERY_PUBLIC_GET_RETRY /);
      return JSON.parse(message.slice(message.indexOf(' ')+1));
    }),
  };
}

test('pre-recovery full scan retries only the affected GET at 2, 4 and 8 seconds',async t=>{
  const log=retryLog(t),fixture=recoveryFixture();
  const reads=mockPublicReads(fixture,{'index.html':[503,503,503]});
  assert.equal((await verifyRecoveryDiff(fixture)).status,'PASS');
  assert.equal(reads.filter(path=>path==='index.html').length,4);
  assert.equal(reads.filter(path=>path!=='index.html').length,3);
  assert.deepEqual(log.delays(),[2000,4000,8000]);
  assert.deepEqual(log.entries(),[2000,4000,8000].map((delayMs,i)=>({path:'index.html',retry:i+1,delayMs})));
});

test('post-recovery full scan retries both restored files and removed-path checks',async t=>{
  const log=retryLog(t),fixture=recoveryFixture({visible:'old'});
  const {http,previous,target}=fixture;
  http.published=async()=>({...target,verified:true,receiptEntry:{sha256:target.receiptSha256}});
  const removed='data/snapshots/new.json';
  const reads=mockPublicReads(fixture,{'index.html':[503],[removed]:[503]});
  await verifyRestoredSite(http,config,previous,target,[removed]);
  assert.equal(reads.filter(path=>path==='index.html').length,2);
  assert.equal(reads.filter(path=>path===removed).length,2);
  assert.deepEqual(log.entries().map(entry=>entry.path).sort(),[removed,'index.html']);
  assert.deepEqual(log.delays(),[2000,2000]);
});

test('four HTTP 503 responses stop the scan before the final publication check',async t=>{
  const log=retryLog(t),fixture=recoveryFixture();
  const reads=mockPublicReads(fixture,{'index.html':[503,503,503,503]});
  const published=t.mock.method(fixture.http,'published');
  await assert.rejects(verifyRecoveryDiff(fixture),/Read HTTP 503/);
  assert.equal(reads.filter(path=>path==='index.html').length,4);
  assert.equal(published.mock.callCount(),1);
  assert.equal(log.entries().length,3);
});

test('a missing or altered file and HTTP 502 still stop without retry',async t=>{
  const log=retryLog(t);
  for(const [status,reason] of [[404,/Read HTTP 404/],[502,/Read HTTP 502/],[undefined,/Unexpected public bytes/]]){
    const fixture=recoveryFixture({wrongBytes:status===undefined});
    const reads=mockPublicReads(fixture,{'index.html':status===undefined?[]:[status]});
    await assert.rejects(verifyRecoveryDiff(fixture),reason);
    assert.equal(reads.filter(path=>path==='index.html').length,1);
  }
  assert.deepEqual(log.delays(),[]);
  assert.deepEqual(log.entries(),[]);
});

test('a 503 from publication metadata remains outside the recovery file retry',async t=>{
  const log=retryLog(t),fixture=recoveryFixture();
  const get=client(config,{fetch:async()=>new Response(null,{status:503})}).get;
  const published=t.mock.method(fixture.http,'published',()=>get(new URL('data/current.json',config.siteUrl)));
  await assert.rejects(verifyRecoveryDiff(fixture),/Read HTTP 503/);
  assert.equal(published.mock.callCount(),1);
  assert.equal(fixture.reads,0);
  assert.deepEqual(log.entries(),[]);
});

function verifySkippedFixture(){
  const id=47318729724, revision={
    dataRevision:'sha256-cd904713a558ae3d2b5b978d243646a4caa6427d1e7256a2200b7a552663febe',
    outputRevision:'sha256-201bb3b60b42d93c7b7157a4251163ffcb042f081541ea694a1460c4de90e7cc'
  };
  const previous={
    runId:47293788999,sourceSha:'99b299cb79e07d7439a754e4cac14ed821e2c0b7',runNumber:10,fingerprint:hash('e'),
    dataRevision:'sha256-798f4242eeb4a04cb4efb524a747774a964775d3cbe2b80f268d8f01a6ef6be4',
    outputRevision:'sha256-2cf352c11632f79eadc8794e143e3fe3a69a9d637ba00f05a323c17ca782e59d'
  };
  const receipt='f3dc5f580211fc3ac0efa1555e8814c411ef124bff99634ef2c1aa8229cd1fba';
  const inventory='b484b7f8636210ae6d96705df766da53041be1b6c84e4df79fb386ea3c2d7b6d';
  const oldReceipt=sha('previous receipt'),oldInventory=sha('previous inventory');
  const incident={...run,id,actor:{id:311514545},head_sha:previous.sourceSha,event:'workflow_run',conclusion:'success'};
  const jobs=['build','deploy','verify'].map((name,i)=>({name,run_id:id,head_sha:previous.sourceSha,status:'completed',
    conclusion:['success','success','skipped'][i]}));
  const artifacts=[
    ['sync-build-receipt',15833500810,'c71e5789b688ca1242ec7411091ff2e01dffe64c531a6580eaeddfea4051f7b1'],
    ['sync-pages-request',15834115553,'44429757c17c46cb11b13ca4e02e706eb3ace46d5981e9d3467c85474d1c12e8'],
    ['sync-deployment-state',15833782293,'609d896dfe0793670f32b33b267c166973fc64708c5943a0e3743565b15f817d'],
    ['sync-validated-site',15833565630,'41944e72ee5426e9866fc2633e5f667d392e7cf67d1e44feeb07e7c4980866cd']
  ].map(([name,idNumber,digest])=>({name,id:idNumber,digest:'sha256:'+digest,expired:false,expires_at:'2099-12-18T10:56:07Z',workflow_run:{id}}));
  const submission={schemaVersion:1,kind:'publish',runId:id,attempt:1,sourceSha:previous.sourceSha,target:revision,
    receiptSha256:receipt,inventorySha256:inventory,status:'succeed',deploymentId:previous.sourceSha,artifactId:15831744877};
  const release={runId:id,sourceSha:previous.sourceSha,previousVerified:previous,filesManifestSha256:inventory,...revision};
  const zip={id:831391662,name:'site.zip',size:62877461,sha256:'732510ec558a16215b03c184eb3995e9827471223ca7402476be90dc3c685eb2'};
  const proof={releaseId:468927368,tag:'pages-proof-47293788999',zip,paths:2,run:{run_number:previous.runNumber},
    binding:{runId:previous.runId,sourceSha:previous.sourceSha,target:{dataRevision:previous.dataRevision,outputRevision:previous.outputRevision},
      fingerprint:previous.fingerprint,receiptSha256:oldReceipt,inventorySha256:oldInventory}};
  const deployment={id:8283660887,sha:previous.sourceSha,environment:'musdb-sync-signing'};
  const state={pageStatus:'succeed',deploymentStatus:'success',published:{runId:id,...revision,verified:false,release,receiptEntry:{sha256:receipt}}};
  const http={
    async gh(endpoint){
      if(endpoint==='/actions/runs/'+id)return json(incident);
      if(endpoint==='/actions/runs/'+id+'/attempts/1/jobs?per_page=100')return json({total_count:jobs.length,jobs});
      if(endpoint==='/actions/runs/'+id+'/artifacts?per_page=100')return json({total_count:artifacts.length,artifacts});
      if(endpoint==='/deployments?environment=musdb-sync-signing&per_page=1')return json([deployment]);
      if(endpoint==='/deployments/8283660887/statuses?per_page=1')return json([{state:state.deploymentStatus}]);
      if(endpoint==='/pages/deployments/'+submission.sourceSha)return json({status:state.pageStatus});
      assert.fail('Unexpected GitHub read '+endpoint);
    },
    async runEvidence(runId,name,file){
      assert.equal(runId,id);
      if(name==='sync-build-receipt'&&file==='build.json')return {status:'PASS',release};
      if(name==='sync-pages-request'&&file==='pages-deployment.json')return submission;
      assert.fail('Unexpected Artifact read '+name);
    },
    async publicationArchive(expected,options){
      assert.equal(expected.runId,47293788999);
      assert.equal(expected.sourceSha,previous.sourceSha);
      assert.deepEqual(expected.target,proof.binding.target);
      if(options?.withIdentity)return {proof,identity:{releaseId:proof.releaseId,tag:proof.tag,zip}};
      return proof;
    },
    async published(){return state.published;}
  };
  const old={release:{...previous,filesManifestSha256:oldInventory},rows:[
    {path:'data/sync-release.json',bytes:16,sha256:oldReceipt},{path:'data/sync-files.json',bytes:18,sha256:oldInventory}
  ]};
  const failed={release,rows:[
    {path:'data/sync-release.json',bytes:16,sha256:receipt},{path:'data/sync-files.json',bytes:18,sha256:inventory}
  ]};
  return {http,id,incident,jobs,artifacts,submission,release,proof,deployment,state,old,failed,
    select:(targetId='previous-verified')=>resolveRecoveryTarget({http,config,id:targetId,failedRunId:id})};
}

test('only the reviewed verify-skipped deployment selects its signed predecessor; it remains unverified for publication',async()=>{
  const f=verifySkippedFixture();
  const chosen=await f.select();
  assert.equal(chosen.runId,47293788999);
  assert.equal(chosen.releaseId,468927368);
  assert.equal(chosen.assetId,831391662);
  assert.equal((await verifyRecoveryDiff({http:f.http,config,previous:f.old,failed:f.failed,failedRunId:f.id,target:chosen})).status,'PASS');
  await assert.rejects(requireRecoveryReady(f.http,f.state.published,config),/Current publication is unverified/);
  f.state.published={...f.old.release,verified:true,receiptEntry:{sha256:chosen.receiptSha256}};
  // Recovery verification resolves the approved package again after the predecessor is live.
  assert.deepEqual(await f.select(),chosen);
});

test('reviewed recovery refuses changed Run, job, Artifact, Pages request, predecessor and ZIP evidence',async()=>{
  const scenarios=[
    [f=>{f.incident.run_attempt=2;},/run identity mismatch/],
    [f=>{f.incident.conclusion='failure';},/Run identity changed/],
    [f=>{f.incident.actor.id=101;},/Run identity changed/],
    [f=>{f.jobs[0].conclusion='failure';},/jobs changed/],
    [f=>{f.jobs[1].conclusion='failure';},/jobs changed/],
    [f=>{f.jobs[2].conclusion='success';},/jobs changed/],
    [f=>{f.jobs.pop();},/jobs changed/],
    [f=>{f.artifacts.push({name:'sync-pages-verification'});},/now has verification evidence/],
    [f=>{f.artifacts.push({name:'sync-http-verification-state',expired:true});},/now has verification evidence/],
    [f=>{f.artifacts.pop();},/missing or ambiguous/],
    [f=>{f.artifacts[0].digest='sha256:'+hash('a');},/changed or expired/],
    [f=>{f.artifacts[0].expired=true;},/changed or expired/],
    [f=>{f.artifacts[0].expires_at='2001-01-01T00:00:00Z';},/changed or expired/],
    [f=>{f.submission.artifactId++;},/Pages request changed/],
    [f=>{f.submission.inventorySha256=hash('a');},/does not bind/],
    [f=>{f.release.previousVerified={...f.release.previousVerified,runId:47062279680};},/predecessor changed/],
    [f=>{f.proof.releaseId++;},/Asset changed/],
    [f=>{f.proof.zip.id++;},/Asset changed/],
    [f=>{f.proof.zip.sha256=hash('a');},/Asset changed/],
  ];
  for(const [mutate,pattern] of scenarios){
    const f=verifySkippedFixture();
    mutate(f);
    await assert.rejects(f.select(),pattern);
  }
  const f=verifySkippedFixture();
  const originalGh=f.http.gh;
  f.http.gh=endpoint=>endpoint.endsWith('/artifacts?per_page=100')?Promise.reject(Error('Read HTTP 503')):originalGh(endpoint);
  await assert.rejects(f.select(),/Read HTTP 503/);
  const unrelated={...run,conclusion:'success'};
  const unrelatedRelease={runId,sourceSha,...target,previousVerified:historical};
  const other={gh:async()=>json(unrelated),runEvidence:async()=>({status:'PASS',release:unrelatedRelease})};
  await assert.rejects(resolveRecoveryTarget({http:other,config,id:'previous-verified',failedRunId:runId}),/Failed publication is unconfirmed/);
});

test('reviewed recovery checks the current deployment and receipt again at the final Pages gate',async()=>{
  const f=verifySkippedFixture(), chosen=await f.select();
  const diff=await verifyRecoveryDiff({http:f.http,config,previous:f.old,failed:f.failed,failedRunId:f.id,target:chosen});
  const archive=await recoveryArchiveGate(f.http,config,chosen);
  const workflow='.github/workflows/auto-sync-pages-migration.yml';
  const recoveryEnv={...env,GITHUB_RUN_ID:'47318729725',GITHUB_WORKFLOW_REF:config.repository+'/'+workflow+'@refs/heads/main'};
  const binding={kind:'recovery',target:chosen,receiptSha256:chosen.receiptSha256,inventorySha256:chosen.inventorySha256};
  const incident={...diff.incident,targetId:chosen.id,asset:recoveryAssetBinding(chosen)};
  const approval=approvalBinding({...binding,env:recoveryEnv,path:workflow,incident});
  const get=f.http.gh;
  let approvalsRead=0;
  f.http.gh=async endpoint=>{
    if(endpoint==='/actions/runs/47318729725')return json({...run,id:47318729725,path:workflow});
    if(endpoint==='/actions/runs/47318729725/approvals'){
      approvalsRead++;
      return json([{state:'approved',user:{id:101},environments:[{name:'musdb-pages-approval'}],comment:approvalComment(approval)}]);
    }
    return get(endpoint);
  };
  f.deployment.id++;
  const check=()=>recheckArchive({read:f.http,env:recoveryEnv,binding,workflow,archive,approval,settings:config});
  await assert.rejects(check(),/Current Pages deployment does not match/);
  assert.equal(approvalsRead,1);
  f.deployment.id--;
  await check();
  f.state.published.receiptEntry.sha256=hash('a');
  await assert.rejects(requireCurrentRecoveryIncident(f.http,f.id,f.state.published),/Current Pages site does not match/);
  f.state.published.receiptEntry.sha256=f.submission.receiptSha256;
  f.state.deploymentStatus='inactive';
  await assert.rejects(requireCurrentRecoveryIncident(f.http,f.id,f.state.published),/Current Pages deployment does not match/);
});

test('recovery approval binds Asset, failed deployment ID, ticket hash and recovery run',()=>{
  const input={kind:'recovery',env:{...env,GITHUB_WORKFLOW_REF:config.repository+'/.github/workflows/auto-sync-pages-migration.yml@refs/heads/main'},
    path:'.github/workflows/auto-sync-pages-migration.yml',target:historical,receiptSha256:historical.receiptSha256,
    inventorySha256:historical.inventorySha256,incident:{assetId:historical.assetId,deploymentId:'incident-1',ticketSha256:hash('1')}};
  const comment=approvalComment(approvalBinding(input));
  for(const changed of [{assetId:5},{deploymentId:'different'},{ticketSha256:hash('2')}]){
    assert.notEqual(approvalComment(approvalBinding({...input,incident:{...input.incident,...changed}})),comment);
  }
});

const fixtureOidc = environment => 'aaa.'+Buffer.from(JSON.stringify({environment})).toString('base64url')+'.ccc';

test('Pages OFF, wrong archive, or a previous attempt block submission; a lost POST is never resent',async()=>{
  const binding={kind:'publish',runId,sourceSha,target,receiptSha256:hash('a'),inventorySha256:hash('b')};
  const runtime={...env,MUSDB_PAGES_DEPLOY_ENABLED:'true',MUSDB_PAGES_ARTIFACT_ID:'11',GITHUB_TOKEN:'fixture',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN:'fixture',ACTIONS_ID_TOKEN_REQUEST_URL:'https://pipelines.actions.githubusercontent.com/token'};
  let journal,posts=0;
  const fetcher=async(_url,request)=>{
    if(request.method==='POST'){posts++;throw new Error('response lost');}
    return Response.json({value:fixtureOidc('musdb-sync-signing')});
  };
  const fixture={env:runtime,binding,existing:()=>!!journal,save:(data)=>{journal=data;},fetcher,recheck:async()=>{},
    read:{mainSha:async()=>sourceSha,gh:async()=>json({id:11,name:'github-pages',expired:false,size_in_bytes:100,
      workflow_run:{id:runId,head_sha:sourceSha}})}};
  await assert.rejects(submitPages({...fixture,env:{...runtime,MUSDB_PAGES_DEPLOY_ENABLED:'false'}}),/Pages deployment disabled/);
  await assert.rejects(submitPages({...fixture,env:{...runtime,MUSDB_PAGES_ARTIFACT_ID:'12'}}),/another run/);
  assert.equal(posts,0);
  await assert.rejects(submitPages(fixture),/response lost/);
  assert.equal(journal.status,'REQUEST_UNCONFIRMED');
  await assert.rejects(submitPages(fixture),/already attempted/);
  assert.equal(posts,1);
});

for(const [kind,environment] of [['publish','musdb-sync-signing'],['recovery','github-pages']])
test(kind+' explicitly submits to its OIDC Environment and records the actual deployment ID',async()=>{
  const binding={kind,runId,sourceSha,target,receiptSha256:hash('a'),inventorySha256:hash('b')};
  const workflow=kind==='recovery'?'.github/workflows/auto-sync-pages-migration.yml':config.publishWorkflowPath;
  const runtime={...env,MUSDB_PAGES_DEPLOY_ENABLED:'true',MUSDB_PAGES_ARTIFACT_ID:'11',GITHUB_TOKEN:'fixture',
    GITHUB_WORKFLOW_REF:config.repository+'/'+workflow+'@refs/heads/main',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN:'fixture',ACTIONS_ID_TOKEN_REQUEST_URL:'https://pipelines.actions.githubusercontent.com/token'};
  const records=[],poll=['deployment_in_progress','succeed'];
  const oidc=fixtureOidc(environment);
  let posts=0;
  await submitPages({env:runtime,binding,existing:()=>false,save:record=>records.push(record),sleep:async()=>{},recheck:async()=>{},
    fetcher:async(url,request)=>{
      if(request.method!=='POST')return Response.json({value:oidc});
      posts++;
      assert.ok(String(url).endsWith('/pages/deployments'));
      assert.deepEqual(JSON.parse(request.body),{artifact_id:11,environment,pages_build_version:sourceSha,oidc_token:oidc});
      assert.equal(records.at(-1).status,'REQUEST_UNCONFIRMED');
      return Response.json({id:'deployment-42'});
    },
    read:{mainSha:async()=>sourceSha,gh:async url=>{
      if(url==='/actions/artifacts/11')return json({id:11,name:'github-pages',expired:false,size_in_bytes:100,
        workflow_run:{id:runId,head_sha:sourceSha}});
      assert.equal(url,'/pages/deployments/deployment-42');
      assert.equal(records.at(-1).deploymentId,'deployment-42');
      return json({status:poll.shift()});
    }},
  });
  assert.equal(posts,1);
  assert.equal(records.at(-1).status,'succeed');
  assert.ok(!JSON.stringify(records).includes(oidc));
});

test('missing, malformed or conflicting OIDC Environment stops before Pages POST or the submission journal',async()=>{
  const binding={kind:'publish',runId,sourceSha,target,receiptSha256:hash('a'),inventorySha256:hash('b')};
  const runtime={...env,MUSDB_PAGES_DEPLOY_ENABLED:'true',MUSDB_PAGES_ARTIFACT_ID:'11',GITHUB_TOKEN:'fixture',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN:'fixture',ACTIONS_ID_TOKEN_REQUEST_URL:'https://pipelines.actions.githubusercontent.com/token'};
  for(const value of [fixtureOidc(undefined),fixtureOidc('github-pages'),'aaa.bbb.ccc']){
    const fixture={env:runtime,binding,existing:()=>false,save:()=>assert.fail('Unexpected journal'),
      fetcher:async(_url,request)=>{
        assert.notEqual(request.method,'POST');
        return Response.json({value});
      },
      read:{mainSha:async()=>assert.fail('Unexpected submission precheck'),gh:async()=>json({id:11,name:'github-pages',
        expired:false,size_in_bytes:100,workflow_run:{id:runId,head_sha:sourceSha}})}};
    await assert.rejects(submitPages(fixture),/OIDC (Environment|token claims invalid)/);
  }
});

test('operator cannot clear a deploying lease using an unrelated Pages ID or an unknown Pages result',async()=>{
  const receipt=Buffer.from('{}'),receiptSha256=sha(receipt),inventorySha256=hash('b');
  const lease={kind:'publish',phase:'DEPLOYING',target,releaseSha256:receiptSha256,
    run:{runId:String(runId),attempt:1,sourceSha}};
  const entered={latest:target,expectedPublic:{...target,path:'data/sync-release.json',sha256:receiptSha256},
    pages:{deploymentId:'other-deployment',status:'succeeded'}};
  let statusReads=0;
  const http={latest:async()=>target,get:async url=>String(url).endsWith('/current.json')?json(target):
    {...json(target),bytes:receipt},runEvidence:async()=>({schemaVersion:1,runId,attempt:1,sourceSha,target,
    receiptSha256,inventorySha256,artifactId:11,deploymentId:'recorded-deployment'}),
    gh:async path=>{
      if(path.startsWith('/actions/runs/'))return json(run);
      statusReads++;
      return json({status:'unknown_status'});
    }};
  await assert.rejects(refreshRecoveryEvidence({entered,state:{lease},http}),/not the recorded deployment/);
  assert.equal(statusReads,0);
  await assert.rejects(refreshRecoveryEvidence({entered:{...entered,pages:{...entered.pages,deploymentId:'recorded-deployment'}},
    state:{lease},http}),/still unconfirmed/);
  assert.equal(statusReads,1);
});
