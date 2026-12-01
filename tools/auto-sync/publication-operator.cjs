'use strict';

const assert=require('node:assert/strict');
const fs=require('node:fs');
const config=require('./config.json');
const {client}=require('./http.cjs');
const policy=require('./policy.cjs');
const {callDirect}=require('./publication-fence.cjs');
const {selectRecoveryTarget,recoveryAssetBinding,verifyRecoveryArchive,verifyRecoveryOrigin,verifyRecoverySite}=require('./recovery-target.cjs');
const {pagesStatus,validatePagesEvidence}=require('./pages-evidence.cjs');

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
  const command=process.argv[2];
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
    const {archive,bundle,targetId,incident,serial,ticket,sourceSha}=payload;
    const target=selectRecoveryTarget(targetId);
    const asset=recoveryAssetBinding(target);
    assert.equal(typeof archive,'string','A local verified recovery ZIP is required');
    assert.equal(typeof bundle,'string','A local verified recovery bundle is required');
    verifyRecoveryArchive(target,fs.readFileSync(archive));
    verifyRecoverySite(target,bundle);
    const http=client(config,{token:process.env.MUSDB_RECOVERY_GITHUB_READER});
    assert.equal(await http.mainSha(),sourceSha,'Approval source is not latest main');
    await verifyRecoveryOrigin({http,target});
    payload={incident,serial,ticket,sourceSha,targetId,targetSha256:target.targetSha256,asset};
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
