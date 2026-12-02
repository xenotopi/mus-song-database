'use strict';

const assert=require('node:assert/strict');
const fs=require('node:fs');
const config=require('./config.json');
const {client}=require('./http.cjs');
const policy=require('./policy.cjs');
const {callDirect}=require('./publication-fence.cjs');
const {resolveRecoveryTarget,recoveryAssetBinding,verifyRecoveryOrigin,verifyRecoverySite}=require('./recovery-target.cjs');
const {fileDigest}=require('./archive-upload.cjs');
const {inspectZip}=require('./public-archive-zip.cjs');
const {pagesStatus,validatePagesEvidence}=require('./pages-evidence.cjs');
const {verifyRecoveryDiff}=require('./recovery-diff.cjs');
const {verifySite}=require('./site.cjs');

const commands=new Set(['status','enter','enroll','reconcile','approve-baseline','cancel-baseline','close']);
const pagesStates={succeed:'succeeded',deployment_failed:'failed',deployment_perms_error:'failed',
  deployment_content_failed:'failed',deployment_cancelled:'cancelled',cancelled:'cancelled'};

async function refreshRecoveryEvidence({entered,state,http,now=Date.now}){
  const evidence={...entered};
  // The operator records idle writers, Sheets checks, the historical expected bundle and deploy-log ID.
  const expected=evidence.expectedPublic;
  const latest=await http.latest();
  assert.ok(policy.same(latest,evidence.latest),'API revision changed since review');
  const current=await http.get(new URL('data/current.json',config.siteUrl));
  const publicRevision=policy.revisions(current.json());
  const marker=expected.path==='data/current.json'?current:
    await http.get(new URL('data/sync-release.json',config.siteUrl));
  assert.ok(['data/current.json','data/sync-release.json'].includes(expected.path));
  if(expected.path==='data/sync-release.json') assert.ok(policy.same(marker.json(),publicRevision));
  const sha256=policy.sha(marker.bytes);
  assert.ok(policy.same(expected,publicRevision)&&expected.sha256===sha256);
  evidence.publicSite={...publicRevision,sha256};
  const lease=state.lease;
  if(lease?.kind==='baseline'&&lease.inventorySha256){
    assert.equal(expected.path,'data/sync-release.json','Recovery requires the published release receipt');
    const inventory=await http.get(new URL('data/sync-files.json',config.siteUrl));
    const inventorySha256=policy.sha(inventory.bytes);
    assert.equal(inventorySha256,marker.json().filesManifestSha256,'Recovery inventory disagrees with published release');
    evidence.publicSite.inventorySha256=inventorySha256;
  }
  if(lease&&lease.kind!=='update'){
    const actual=(await http.gh('/actions/runs/'+lease.run.runId)).json();
    assert.equal(String(actual.id),lease.run.runId);
    assert.equal(actual.head_sha,lease.run.sourceSha);
    assert.equal(actual.head_branch,config.branch);
    assert.equal(actual.run_attempt,lease.run.attempt);
    const workflow=lease.kind==='baseline'?'.github/workflows/auto-sync-pages-migration.yml':config.publishWorkflowPath;
    assert.equal(actual.path,workflow);
    assert.equal(actual.status,'completed');
    evidence.run={...lease.run,status:actual.status};
    if(lease.phase==='DEPLOYING'){
      const pages=evidence.pages;
      assert.match(pages.deploymentId,/^[A-Za-z0-9_-]{1,128}$/);
      const artifact=lease.kind==='baseline'?'sync-recovery-evidence':'sync-pages-request';
      const record=await http.runEvidence(actual.id,artifact,'pages-deployment.json');
      validatePagesEvidence(record,{runId:actual.id,sourceSha:actual.head_sha,target:lease.target,
        receiptSha256:lease.releaseSha256,inventorySha256:lease.inventorySha256??record.inventorySha256});
      assert.equal(record.deploymentId,pages.deploymentId,'Pages ID is not the recorded deployment for this run');
      const actualStatus=await pagesStatus(http,record.deploymentId);
      assert.ok(Object.hasOwn(pagesStates,actualStatus),'Pages state is still unconfirmed');
      assert.equal(pagesStates[actualStatus],pages.status,'Pages state is still unconfirmed');
      if(pages.status!=='succeeded'){
        const observed=await http.published();
        assert.ok(observed.verified && policy.same(observed,publicRevision) && observed.receiptEntry.sha256===sha256,
          'Previous public bundle is not verified; keep the lease');
        evidence.previousBundleVerified=true;
      }
    }
  }
  return {...evidence,observedAt:now()};
}

async function main(){
  let command=process.argv[2];
  assert.ok(commands.has(command));
  const key=process.env.MUSDB_DIRECT_OPERATOR_KEY;
  delete process.env.MUSDB_DIRECT_OPERATOR_KEY;
  const send=(name,payload)=>callDirect({role:'operator',route:'maintenance/'+name,payload,key});
  if(command==='status'){
    console.log(JSON.stringify((await send('status',{})).view,null,2));
    return;
  }
  let payload=JSON.parse(fs.readFileSync(process.argv[3],'utf8'));
  if(command==='approve-baseline'){
    const {archive,bundle,targetId,incident,serial,ticket,sourceSha,failedBundle,failedRunId,recoveryRunId}=payload;
    const http=client(config,{token:process.env.MUSDB_RECOVERY_GITHUB_READER});
    const target=await resolveRecoveryTarget({http,config,id:targetId,failedRunId});
    const asset=recoveryAssetBinding(target);
    assert.equal(typeof archive,'string','A local verified recovery ZIP is required');
    assert.equal(typeof bundle,'string','A local verified recovery bundle is required');
    const bytes=await fileDigest(archive);
    assert.ok(bytes.size===target.archiveBytes && bytes.sha256===target.archiveSha256,'Recovery archive SHA256 or size mismatch');
    verifyRecoverySite(target,null,()=>inspectZip(archive));
    const previous=verifyRecoverySite(target,bundle);
    assert.equal(await http.mainSha(),sourceSha,'Approval source is not latest main');
    payload={incident,serial,ticket,sourceSha,targetId,targetSha256:target.targetSha256,asset};
    if(targetId==='previous-verified'){
      assert.ok(Number.isSafeInteger(recoveryRunId) && recoveryRunId>failedRunId,'Approval requires the exact recovery Run ID');
      const run=(await http.gh('/actions/runs/'+recoveryRunId)).json();
      assert.ok(run.id===recoveryRunId && run.head_sha===sourceSha && run.head_branch===config.branch &&
        run.path==='.github/workflows/auto-sync-pages-migration.yml' && run.run_attempt===1 && run.event==='workflow_dispatch' &&
        run.repository?.id===Number(config.signedReadiness.repositoryId) && run.head_repository?.id===run.repository.id &&
        run.status!=='completed' && String(run.actor?.id)===process.env.MUSDB_EVENT_ACTOR_ID,
      'Approval does not bind an active approved recovery execution');
      const diff=await verifyRecoveryDiff({http,config,previous,failed:verifySite(failedBundle),failedRunId,target,checkBytes:true});
      assert.equal(diff.status,'PASS','Public state does not require recovery');
      command='approve-predecessor';
      Object.assign(payload,{predecessor:target,failed:diff.incident,recoveryRunId:String(recoveryRunId)});
    } else await verifyRecoveryOrigin({http,target});
  }
  if(command==='reconcile'||command==='close'){
    const state=(await send('status',{})).view;
    assert.equal(payload.serial,state.serial);
    const http=client(config,{token:process.env.MUSDB_RECOVERY_GITHUB_READER});
    payload.proof=await refreshRecoveryEvidence({entered:payload.proof,state,http});
  }
  const result=await send(command,payload);
  console.log(result.status);
}

module.exports={refreshRecoveryEvidence};
if(require.main===module)main().catch(()=>{
  console.error('PUBLICATION_MAINTENANCE_UNCONFIRMED');
  process.exitCode=1;
});
