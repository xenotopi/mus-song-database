'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const {setTimeout: wait} = require('node:timers/promises');
const config = require('./config.json');
const {client} = require('./http.cjs');
const {requirePagesDeployment} = require('./publication-mode.cjs');
const {pagesStatus, validatePagesEvidence} = require('./pages-evidence.cjs');
const {approvalBinding,verifyApproval}=require('./publication-approval.cjs');
const {requireRecoveryReady,requireCurrentRecoveryIncident,recoveryArchiveGate,resolveRecoveryTarget,recoveryAssetBinding,verifyRecoveryOrigin}=require('./recovery-target.cjs');
const {same}=require('./policy.cjs');

const terminal = new Set(['deployment_failed', 'deployment_perms_error', 'deployment_content_failed', 'deployment_cancelled']);
const pending = new Set(['queued', 'in_progress', 'updating', 'building', 'running', 'deployment_attempt_error',
  'deployment_queued', 'deployment_in_progress', 'deployment_pending']);

async function oidcToken(env, fetcher, environment) {
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  assert.ok(url.protocol === 'https:' && url.hostname.endsWith('.actions.githubusercontent.com') &&
    !url.username && !url.password && !url.hash && !url.port && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
  'OIDC endpoint unavailable');
  const response = await fetcher(url, {redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{authorization:'Bearer '+env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,accept:'application/json'}});
  assert.ok(response.ok, 'OIDC request failed');
  const {value} = await response.json();
  assert.match(value ?? '', /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, 'OIDC token response invalid');
  let claims;
  try {
    claims=JSON.parse(Buffer.from(value.split('.')[1],'base64url').toString('utf8'));
  } catch {
    throw Error('OIDC token claims invalid');
  }
  // This preflight detects configuration drift. GitHub validates the token on submission.
  assert.ok(claims?.environment===environment,'OIDC Environment does not match the Pages target');
  return value;
}

async function recheckArchive({read,env,binding,workflow,archive,approval,settings=config}) {
  assert.ok(archive && ['historical','signed'].includes(archive.type),'Missing predeploy archive binding');
  if(binding.kind==='publish'){
    const published=await read.published();
    const actual=await requireRecoveryReady(read,published,settings);
    assert.deepEqual(archive,actual,'Publication archive changed after predeploy');
    if(env.GITHUB_EVENT_NAME==='workflow_dispatch')await verifyApproval(read,approvalBinding({...binding,env,path:workflow}));
    else assert.equal(env.GITHUB_EVENT_NAME,'workflow_run','Unexpected publisher event');
    return confirmAssetIdentity(read,archive);
  }
  const incident=approval?.incident;
  assert.ok(Number.isSafeInteger(incident?.runId) && incident.runId>0 && incident.status==='succeed','Missing approved recovery incident');
  const target=await resolveRecoveryTarget({http:read,config:settings,id:incident.targetId,failedRunId:incident.runId});
  assert.deepEqual(recoveryAssetBinding(target),incident.asset,'Approved recovery Asset changed');
  assert.ok(same(target,binding.target) && target.receiptSha256===binding.receiptSha256 &&
    target.inventorySha256===binding.inventorySha256,'Approved recovery package changed');
  const actual=await recoveryArchiveGate(read,settings,target);
  assert.deepEqual(archive,actual,'Recovery archive changed after approval');
  const observed=await read.published();
  assert.ok(observed.runId===incident.runId && observed.release?.sourceSha===incident.sourceSha &&
    observed.receiptEntry?.sha256===incident.receiptSha256 && observed.release.filesManifestSha256===incident.inventorySha256 &&
    same(observed,incident),'Published recovery incident changed');
  const pages=await read.runEvidence(incident.runId,'sync-pages-request','pages-deployment.json');
  validatePagesEvidence(pages,{...incident,target:incident});
  assert.equal(pages.deploymentId,incident.deploymentId,'Failed deployment identity changed');
  assert.equal(await pagesStatus(read,incident.deploymentId),'succeed','Failed deployment state is unknown');
  const finalApproval=approvalBinding({...binding,env,path:workflow,incident});
  assert.deepEqual(approval,finalApproval,'Recovery approval binding changed');
  await verifyApproval(read,finalApproval);
  await confirmAssetIdentity(read,archive);
  await requireCurrentRecoveryIncident(read,incident.runId);
}

async function confirmAssetIdentity(http,archive){
  // Re-read identity after the potentially long ZIP scan and approval checks.
  if(archive.type==='historical')return verifyRecoveryOrigin({http,target:archive.target});
  const {identity}=await http.publicationArchive(archive.binding,{withIdentity:true});
  assert.deepEqual(identity,archive.identity,'Release or Asset changed during final Pages checks');
}

async function submitPages({env, binding:prepared, existing, save, fetcher=fetch,
  read,now=Date.now,sleep=wait,recheck=recheckArchive,onBlocked=()=>{}}) {
  requirePagesDeployment(env);
  const {archive,approval,...binding}=prepared;
  let deadline=Infinity;
  read??=client(config,{fetch:fetcher,token:env.GITHUB_TOKEN,retryGet:binding.kind==='publish',
    getDeadline:()=>binding.kind==='publish'?deadline:Infinity,
    record:entry=>{if(entry.status==='RETRY'||entry.status==='FAIL')console.warn('MUSDB_PAGES_GET '+JSON.stringify(entry));}});
  const workflow = binding.kind==='recovery' ? '.github/workflows/auto-sync-pages-migration.yml' : config.publishWorkflowPath;
  const environment = binding.kind==='recovery' ? 'github-pages' : 'musdb-sync-signing';
  assert.ok(['publish','recovery'].includes(binding.kind) && env.GITHUB_TOKEN && env.GITHUB_RUN_ATTEMPT==='1' &&
    env.GITHUB_REPOSITORY===config.repository && env.GITHUB_REPOSITORY_ID===config.signedReadiness.repositoryId &&
    env.GITHUB_REF==='refs/heads/'+config.branch && env.MUSDB_RUN_REF_PROTECTED==='true' &&
    env.GITHUB_WORKFLOW_REF===config.repository+'/'+workflow+'@'+env.GITHUB_REF &&
    String(binding.runId)===env.GITHUB_RUN_ID && binding.sourceSha===env.GITHUB_SHA, 'Unexpected Pages run');
  assert.ok(!existing(),'Pages submission already attempted');
  const artifactId=Number(env.MUSDB_PAGES_ARTIFACT_ID);
  assert.ok(Number.isSafeInteger(artifactId) && artifactId>0,'Pages archive missing');
  const artifact=(await read.gh('/actions/artifacts/'+artifactId)).json();
  assert.ok(artifact.id===artifactId && artifact.name==='github-pages' && artifact.expired===false &&
    Number.isSafeInteger(artifact.size_in_bytes) && artifact.size_in_bytes>0 && artifact.size_in_bytes<=1024**3 &&
    artifact.workflow_run?.id===binding.runId && artifact.workflow_run?.head_sha===binding.sourceSha,
  'Pages archive came from another run');
  const oidc=await oidcToken(env,fetcher,environment);
  assert.equal(await read.mainSha(),binding.sourceSha,'Main changed before Pages submission');
  try {
    await recheck({read,env,binding,workflow,archive,approval});
    assert.equal(await read.mainSha(),binding.sourceSha,'Main changed during final archive check');
  } catch(error) {
    onBlocked({schemaVersion:1,status:'ARCHIVE_RECHECK_BLOCKED_NO_REQUEST',runId:binding.runId,
      attempt:1,sourceSha:binding.sourceSha,kind:binding.kind,lock:'retained'});
    throw new Error('PAGES_ARCHIVE_RECHECK_BLOCKED_NO_REQUEST',{cause:error});
  }
  const journal={schemaVersion:1,...binding,attempt:1,artifactId,status:'REQUEST_UNCONFIRMED'};
  save(journal,true);
  const endpoint='https://api.github.com/repos/'+config.repository+'/pages/deployments';
  // An unknown POST result is terminal for this invocation. Keep the fence.
  const response=await fetcher(endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),
    headers:{authorization:'Bearer '+env.GITHUB_TOKEN,accept:'application/vnd.github+json','content-type':'application/json',
      'x-github-api-version':'2026-03-10'},
    body:JSON.stringify({artifact_id:artifactId,environment,pages_build_version:binding.sourceSha,oidc_token:oidc})});
  assert.ok(response.ok,'Pages submission failed or is unconfirmed');
  const {id}=await response.json();
  const evidence=validatePagesEvidence({...journal,deploymentId:String(id ?? ''),status:'SUBMITTED'},binding);
  save(evidence);
  deadline=now()+10*60_000;
  do {
    const status=await pagesStatus(read,evidence.deploymentId);
    if(status==='succeed'||terminal.has(status)){
      save({...evidence,status});
      assert.equal(status,'succeed','Pages reported a terminal failure');
      return;
    }
    assert.ok(pending.has(status),'Pages deployment status unconfirmed');
    await sleep(Math.min(10_000,Math.max(0,deadline-now())));
  } while(now()<deadline);
  throw Error('Pages deployment status unconfirmed at timeout');
}

module.exports={submitPages,recheckArchive};

if(require.main===module)Promise.resolve().then(()=>{
  const [input,output]=process.argv.slice(2);
  const blocked=require('node:path').join(require('node:path').dirname(output),'pages-preflight.json');
  return submitPages({env:process.env,binding:JSON.parse(fs.readFileSync(input,'utf8')),
    onBlocked:data=>fs.writeFileSync(blocked,JSON.stringify(data,null,2)+'\n',{flag:'wx'}),
    existing:()=>fs.existsSync(output),save:(data,create)=>fs.writeFileSync(output,JSON.stringify(data,null,2)+'\n',create?{flag:'wx'}:undefined)});
}).catch(error=>{
  console.error('PAGES_SUBMISSION_UNCONFIRMED_OR_FAILED',error.message==='PAGES_ARCHIVE_RECHECK_BLOCKED_NO_REQUEST'?error.message:
    error.name==='AssertionError'?error.message.split('\n')[0]:'TRANSPORT_OR_LOCAL_ERROR');
  process.exitCode=1;
});
