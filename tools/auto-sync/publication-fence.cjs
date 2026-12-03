'use strict';

const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {createHash,createHmac,randomBytes}=require('node:crypto');
const {performance}=require('node:perf_hooks');
const config=require('./config.json');
const {requirePagesDeployment}=require('./publication-mode.cjs');
const {selectRecoveryTarget,recoveryAssetBinding}=require('./recovery-target.cjs');
const {assertOwnerDispatch}=require('./publication-approval.cjs');

const domain='musdb-publication-v1';
const operations={
  check:['publish/check','CONFIRMED'],
  'open-source':['source/open','FROZEN'],
  acquire:['publish/acquire','ACQUIRED','BUSY'],
  begin:['publish/begin','DEPLOY_ALLOWED'],
  abandon:['publish/abandon','RELEASED'],
  verified:['publish/verified','RELEASED'],
  'baseline-begin':['baseline/begin-v3','DEPLOY_ALLOWED']
};

function signedCommand({role,route,payload,key,issuedAt,nonce}){
  if(typeof key!=='string'||! /^[a-f0-9]{64}$/.test(key))throw Error('PUBLICATION_KEY_UNAVAILABLE');
  const fields=[1,role,route,issuedAt,nonce,payload];
  const mac=createHmac('sha256',key).update(JSON.stringify(['POST',domain,...fields])).digest('hex');
  return JSON.stringify([...fields,mac]);
}

class DirectCallError extends Error {
  constructor(code,{elapsedMs,method,httpStatus,timeout}){
    const status=Number.isInteger(httpStatus)&&httpStatus>=100&&httpStatus<=599?' httpStatus='+httpStatus:'';
    super('PUBLICATION_FENCE_UNCONFIRMED '+code+' elapsedMs='+elapsedMs+
      (method?' method='+method:'')+status+(timeout?' timeout=true':''));
    this.code=code;
    this.elapsedMs=elapsedMs;
  }
}

async function callDirect({role,route,payload,key,fetch=global.fetch,now=Date.now}){
  const started=performance.now();
  let stage='ENDPOINT_INVALID',method,signal,httpStatus;
  try{
    const endpoint=new URL(config.apiUrl);
    assert.equal(endpoint.origin,'https://script.google.com');
    assert.match(endpoint.pathname,/^\/macros\/s\/[A-Za-z0-9_-]+\/exec$/);
    assert.ok(!endpoint.search&&!endpoint.hash&&!endpoint.username&&!endpoint.password);
    stage='SIGNING_FAILED';
    const nonce=randomBytes(16).toString('hex');
    const body=signedCommand({role,route,payload,key,issuedAt:now(),nonce});
    signal=AbortSignal.timeout(30000);
    const options={redirect:'manual',referrerPolicy:'no-referrer',signal};
    method='POST';
    stage='POST_TRANSPORT';
    let response=await fetch(endpoint,{...options,method,headers:{'content-type':'application/json'},body});
    httpStatus=response.status;
    if([302,303].includes(httpStatus)){
      stage='REDIRECT_INVALID';
      const redirect=new URL(response.headers.get('location'));
      assert.equal(redirect.origin,'https://script.googleusercontent.com');
      assert.equal(redirect.pathname,'/macros/echo');
      assert.ok(!redirect.username&&!redirect.password&&!redirect.hash);
      method='GET';
      httpStatus=undefined;
      stage='GET_TRANSPORT';
      response=await fetch(redirect,{...options,method});
      httpStatus=response.status;
    }
    stage='HTTP_STATUS';
    assert.equal(response.status,200);
    stage='CONTENT_TYPE';
    assert.match(response.headers.get('content-type')||'',/^application\/json\b/i);
    stage='BODY_READ';
    const chunks=[];
    let size=0;
    for await(const chunk of response.body){
      size+=chunk.length;
      if(size>16384){
        stage='BODY_TOO_LARGE';
        throw new Error();
      }
      chunks.push(chunk);
    }
    stage='JSON_INVALID';
    const result=JSON.parse(Buffer.concat(chunks));
    stage='RESPONSE_SCHEMA';
    if(result?.success===false || (result?.success===true && result.data?.success===false)){
      stage='GAS_REJECTED';
    }
    assert.equal(result.success,true);
    assert.equal(result.data?.success,true);
    stage='NONCE_MISMATCH';
    assert.equal(result.data?.nonce,nonce);
    return result.data;
  }catch(error){
    const code=stage==='SIGNING_FAILED'&&error?.message==='PUBLICATION_KEY_UNAVAILABLE'?'KEY_INVALID':stage;
    const timeout=signal?.aborted&&['POST_TRANSPORT','GET_TRANSPORT','BODY_READ'].includes(stage);
    // Original errors may include the URL, signed request, or response contents.
    throw new DirectCallError(code,{elapsedMs:Math.round(performance.now()-started),method,httpStatus,timeout});
  }
}

function invocation(action,env){
  const baseline=action==='baseline-begin';
  const workflow=baseline?'.github/workflows/auto-sync-pages-migration.yml':config.publishWorkflowPath;
  assert.equal(env.MUSDB_PUBLICATION_FENCE_ENABLED,'true');
  if (['acquire','begin','baseline-begin'].includes(action)) {
    requirePagesDeployment(env);
  }
  assert.equal(env.GITHUB_REPOSITORY,config.repository);
  assert.equal(env.GITHUB_REPOSITORY_ID,config.signedReadiness.repositoryId);
  assert.equal(env.GITHUB_REF,'refs/heads/'+config.branch);
  assert.equal(env.MUSDB_RUN_REF_PROTECTED,'true');
  assert.equal(env.GITHUB_WORKFLOW_REF,config.repository+'/'+workflow+'@'+env.GITHUB_REF);
  const auto=env.GITHUB_EVENT_NAME==='workflow_run';
  if(auto)assert.ok(!baseline&&env.MUSDB_EVENT_PUBLICATION_ENABLED==='true'&&env.GITHUB_RUN_ATTEMPT==='1');
  else assertOwnerDispatch(env,workflow);
  if(action==='check')assert.ok(auto);
  assert.match(env.GITHUB_RUN_ID,/^[1-9][0-9]{0,19}$/);
  assert.match(env.GITHUB_RUN_ATTEMPT,/^[1-9][0-9]{0,5}$/);
  assert.match(env.GITHUB_SHA,/^[a-f0-9]{40}$/);
  const mode=auto?'auto':'manual';
  const role=action==='open-source'?'source_'+mode:baseline?'baseline':auto?'publisher':'manual';
  return {role,mode,
    run:{runId:env.GITHUB_RUN_ID,attempt:Number(env.GITHUB_RUN_ATTEMPT),sourceSha:env.GITHUB_SHA}};
}

async function publicationFence(action,{env=process.env,fetch=global.fetch,payload={}}={}){
  assert.ok(Object.hasOwn(operations,action),'Unknown publication operation');
  let [route,...allowed]=operations[action];
  const {role,mode,run}=invocation(action,env);
  if (action==='baseline-begin') {
    assert.ok(typeof payload.ticket==='string' && /^[a-f0-9]{32}$/.test(payload.ticket),'Missing one-time approval');
    if(payload.targetId==='previous-verified'){
      assert.equal(payload.predecessor?.id,payload.targetId);
      assert.equal(payload.predecessor.targetSha256,payload.targetSha256);
      assert.equal(String(payload.failed?.runId),env.FAILED_RUN,'Recovery differs from the selected incident');
      assert.deepEqual(payload.asset,recoveryAssetBinding(payload.predecessor));
      route='baseline/begin-v4';
    } else {
      const target=selectRecoveryTarget(payload.targetId);
      assert.equal(payload.targetSha256,target.targetSha256,'Recovery target does not match the verified bundle');
      assert.deepEqual(payload.asset,recoveryAssetBinding(target),'Recovery approval does not bind the pinned Release Asset');
    }
  }
  const key=action==='open-source'?env.MUSDB_DIRECT_SOURCE_KEY:env.MUSDB_DIRECT_FENCE_KEY;
  const result=await callDirect({role,route,payload:{...payload,mode,run},key,fetch});
  assert.ok(allowed.includes(result.status),'Publication state not confirmed');
  return result.status;
}

function deploymentPayload(action,env){
  if(action==='baseline-begin'){
    requirePagesDeployment(env);
    const binding=env.MUSDB_RECOVERY_TARGET==='previous-verified'?JSON.parse(fs.readFileSync(
      path.join(env.RUNNER_TEMP,'recovery-diff','coordinator-binding.json'))):null;
    const target=binding?.target??selectRecoveryTarget(env.MUSDB_RECOVERY_TARGET);
    assert.equal(target.id,env.MUSDB_RECOVERY_TARGET);
    assert.equal(target.targetSha256,env.MUSDB_RECOVERY_TARGET_SHA256,'Recovery target changed after preparation');
    const asset=recoveryAssetBinding(target);
    assert.equal(env.MUSDB_RECOVERY_RELEASE_ID,String(asset.releaseId),'Prepared recovery Release differs from the pinned Release');
    assert.equal(env.MUSDB_RECOVERY_ASSET_ID,String(asset.assetId),'Prepared recovery Asset differs from the pinned Asset');
    return {ticket:env.MUSDB_BASELINE_RECOVERY_TICKET,targetId:target.id,
      targetSha256:env.MUSDB_RECOVERY_TARGET_SHA256,asset,
      ...(binding?{predecessor:target,failed:binding.failed}:{})};
  }
  if(!['begin','verified','check'].includes(action))return {};
  const filename=action==='check'?'candidate-plan.json':'accepted-plan.json';
  const plan=JSON.parse(fs.readFileSync(path.join(env.RUNNER_TEMP,'plan',filename)));
  assert.equal(plan.sourceSha,env.GITHUB_SHA);
  const binding={target:plan.target,sourceSha:plan.sourceSha,monitorRunId:String(plan.monitorRunId),
    notice:plan.completionNotice,sourceImageSha256:plan.sourceImageSha256,completionSha256:plan.completionSha256};
  if(action==='check')return binding;
  const release=fs.readFileSync(path.join(env.RUNNER_TEMP,'site','data','sync-release.json'));
  return {...binding,releaseSha256:createHash('sha256').update(release).digest('hex')};
}

module.exports={publicationFence,callDirect,signedCommand,deploymentPayload};

if(require.main===module)Promise.resolve().then(()=>{
  const action=process.argv[2];
  return publicationFence(action,{payload:deploymentPayload(action,process.env)});
}).then(status=>{
  const output={ACQUIRED:'acquired',BUSY:'acquired',DEPLOY_ALLOWED:'allowed',RELEASED:'released'}[status];
  if(output&&process.env.GITHUB_OUTPUT)fs.appendFileSync(process.env.GITHUB_OUTPUT,output+'='+(status!=='BUSY')+'\n');
  console.log(status);
}).catch(error=>{
  console.error(error instanceof DirectCallError?error.message:'PUBLICATION_FENCE_UNCONFIRMED');
  process.exitCode=1;
});
