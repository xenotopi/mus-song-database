'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const config=require('../tools/auto-sync/config.json');
const {assertOwnerDispatch,approvalBinding,approvalComment,verifyApproval}=require('../tools/auto-sync/publication-approval.cjs');
const {submitPages}=require('../tools/auto-sync/pages-request.cjs');
const {verifiedPublication}=require('../tools/auto-sync/pages-evidence.cjs');
const {verifyRecoveryDiff}=require('../tools/auto-sync/recovery-diff.cjs');
const {selectRecoveryTarget}=require('../tools/auto-sync/recovery-target.cjs');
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
      return {bytes:Buffer.from(wrongBytes&&path==='index.html'?'unexplained live change':content)};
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
