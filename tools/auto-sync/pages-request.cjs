'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const {setTimeout: wait} = require('node:timers/promises');
const config = require('./config.json');
const {client} = require('./http.cjs');
const {requirePagesDeployment} = require('./publication-mode.cjs');
const {pagesStatus, validatePagesEvidence} = require('./pages-evidence.cjs');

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

async function submitPages({env, binding, existing, save, fetcher=fetch,
  read=client(config,{fetch:fetcher,token:env.GITHUB_TOKEN}), now=Date.now, sleep=wait}) {
  requirePagesDeployment(env);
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
  const deadline=now()+10*60_000;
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

module.exports={submitPages};

if(require.main===module)Promise.resolve().then(()=>{
  const [input,output]=process.argv.slice(2);
  return submitPages({env:process.env,binding:JSON.parse(fs.readFileSync(input,'utf8')),
    existing:()=>fs.existsSync(output),save:(data,create)=>fs.writeFileSync(output,JSON.stringify(data,null,2)+'\n',create?{flag:'wx'}:undefined)});
}).catch(error=>{
  console.error('PAGES_SUBMISSION_UNCONFIRMED_OR_FAILED',error.name==='AssertionError'?error.message.split('\n')[0]:'TRANSPORT_OR_LOCAL_ERROR');
  process.exitCode=1;
});
