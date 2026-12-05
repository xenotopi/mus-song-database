'use strict';
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),assert=require('node:assert/strict');const policy=require('./policy.cjs'),{client}=require('./http.cjs'),site=require('./site.cjs'),{validateMonitorRun,dataBindings}=require('./pipeline.cjs'),{monitor,authorizeBuild,confirmPlan}=require('./readiness-client.cjs');
const {completionNotice,validateAutomaticMonitorRun,authorizeAutomaticBuild}=require('./completion-event.cjs');
const {freezeSource}=require('./frozen-source.cjs');
const {publicationFence}=require('./publication-fence.cjs');
const {fileEntry,loadPublishedBaseline,comparePublication,trackedSourceMatches}=require('./publication-diff.cjs');
const {bindPublicationSource,confirmPublishedSnapshot,requirePagesDeployment,validatePublicationSource}=require('./publication-mode.cjs');
const {resolveRecoveryTarget,requireRecoveryIncident,requireRecoveryReady,recoveryArchiveGate,recoveryAssetBinding,verifyRecoveryOrigin,verifyRecoverySite}=require('./recovery-target.cjs');
const {fileDigest}=require('./archive-upload.cjs');
const {inspectZip}=require('./public-archive-zip.cjs');
const {assertOwnerDispatch,approvalBinding,approvalComment,verifyApproval}=require('./publication-approval.cjs');
const {pagesStatus,validatePagesEvidence}=require('./pages-evidence.cjs');
const {verifyRecoveryDiff,verifyRestoredSite}=require('./recovery-diff.cjs');
const root=path.resolve(__dirname,'../..'),config=require('./config.json'),command=process.argv[2],options=Object.fromEntries(process.argv.slice(3).map(a=>{assert.match(a,/^--[a-z-]+=.+$/);const i=a.indexOf('=');return[a.slice(2,i),a.slice(i+1)];}));
const out=path.resolve(options.out||process.env.RUNNER_TEMP&&path.join(process.env.RUNNER_TEMP,'musdb-sync')||path.join(root,'../sync-local-output'));fs.mkdirSync(out,{recursive:true});const records=[],signedChecks=[];
const signingKey=process.env.MUSDB_SYNC_SIGNING_KEY;
delete process.env.MUSDB_SYNC_SIGNING_KEY;
const sourceSigningKey=process.env.MUSDB_DIRECT_SOURCE_KEY;
delete process.env.MUSDB_DIRECT_SOURCE_KEY;
const freezeForBuild=plan=>freezeSource(plan,{fence:(_action,{payload})=>publicationFence('open-source',{
  payload,env:{...process.env,MUSDB_DIRECT_SOURCE_KEY:sourceSigningKey}
})});
// Recovery owns its separate full-site HTTP 503 retry policy.
const retryGet=['monitor','validate-monitor','validate-plan','authorize-plan','build','predeploy','verify'].includes(command);
const getDeadline=()=>command==='build'?Number(process.env.AUTO_SYNC_DEADLINE_MS)||Infinity:Infinity;
const http=client(config,{signingKey,retryGet,getDeadline,record:r=>records.push(r),recordSigned:r=>signedChecks.push(r)}),read=f=>JSON.parse(fs.readFileSync(f)),save=(n,v)=>fs.writeFileSync(path.join(out,n),JSON.stringify(v,null,2)+'\n');let state='checking';const status=extra=>{const row={schemaVersion:1,state,at:new Date().toISOString(),runUrl:process.env.GITHUB_RUN_ID?'https://github.com/'+config.repository+'/actions/runs/'+process.env.GITHUB_RUN_ID:null,...extra};save('state.json',row);fs.appendFileSync(path.join(out,'state-history.jsonl'),JSON.stringify(row)+'\n');};
function output(k,v){assert.match(k,/^[a-z_][a-z0-9_]*$/);assert.ok(!String(v).includes('\n'));if(process.env.GITHUB_OUTPUT)fs.appendFileSync(process.env.GITHUB_OUTPUT,k+'='+v+'\n');}
function git(...a){const r=cp.spawnSync('git',['--no-optional-locks','-C',root,...a],{encoding:'utf8',maxBuffer:64*1024*1024});assert.equal(r.status,0,r.stderr);return r.stdout.trim();}
const fingerprint=()=>policy.sourceFingerprint(root),plan=()=>read(path.resolve(options.plan||path.join(out,'plan.json'))),runInfo=()=>({repository:process.env.GITHUB_REPOSITORY,ref:process.env.GITHUB_REF,event:process.env.GITHUB_EVENT_NAME,sha:git('rev-parse','HEAD'),runId:Number(process.env.GITHUB_RUN_ID),runNumber:Number(process.env.GITHUB_RUN_NUMBER)});
const completionOptions={maxAgeSeconds:config.maximumReadinessAgeSeconds,stableSeconds:config.minimumStableSeconds};
function superseded(message){throw Object.assign(new Error(message),{code:'SUPERSEDED'});}
async function freshPlan(plan,phase){
 const observed=await confirmPlan({http,plan,phase,getFingerprint:fingerprint,context:runInfo(),completionOptions});
 if(phase!=='post-deploy')confirmPublishedSnapshot(plan,observed.published);
 return observed;
}
const automatic=()=>process.env.GITHUB_EVENT_NAME==='workflow_run';
const recoveryWorkflow='.github/workflows/auto-sync-pages-migration.yml';
const recoveryTarget=()=>resolveRecoveryTarget({http,config,id:options.target,failedRunId:Number(options['failed-run-id'])});
function requestBinding(kind,verified){
  const run=runInfo();
  return {kind,runId:run.runId,sourceSha:run.sha,target:policy.revisions(verified.release),
    receiptSha256:verified.rows.find(row=>row.path==='data/sync-release.json').sha256,
    inventorySha256:verified.release.filesManifestSha256};
}
function deployApproval(binding,incident){
  return approvalBinding({...binding,env:process.env,path:binding.kind==='recovery'?recoveryWorkflow:config.publishWorkflowPath,incident});
}
function issueApproval(approval){
  save('publication-approval.json',approval);
  if(process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    '## Pages approval\n\nReview the bound Run, source, Revisions and package digests below. Enter the exact comment in the approval environment.\n\n`'+
    approvalComment(approval)+'`\n\n```json\n'+JSON.stringify(approval,null,2)+'\n```\n');
}
async function recoveryPackage(checkBytes){
  requirePagesDeployment(process.env);
  const directory=path.resolve(options.site);
  for(const name of ['data/sync-release.json','data/sync-files.json']){
    assert.ok(fs.existsSync(path.join(directory,name)),'Recovery bundle has no verified publication receipt or inventory');
  }
  await requireRecoveryContext();
  const target=await recoveryTarget();
  if(target.id!=='previous-verified')await verifyRecoveryOrigin({http,target});
  const previous=verifyRecoverySite(target,directory);
  const failed=site.verifySite(path.resolve(options.failed));
  const diff=await verifyRecoveryDiff({http,config,previous,failed,failedRunId:Number(options['failed-run-id']),target,checkBytes});
  if(diff.status==='NO_OP')return {diff};
  const request=requestBinding('recovery',previous);
  const ticket=process.env.MUSDB_BASELINE_RECOVERY_TICKET;
  assert.match(ticket??'',/^[a-f0-9]{32}$/,'Missing one-time recovery ticket');
  const approval=deployApproval(request,{...diff.incident,targetId:target.id,
    asset:recoveryAssetBinding(target),diffSha256:policy.sha(JSON.stringify(diff.diff)),ticketSha256:policy.sha(ticket)});
  return {diff,request,approval,target};
}
function eventConfig(){return {...config,repositoryId:Number(config.signedReadiness.repositoryId),monitorWorkflowId:425885956,
  trustedDispatchActorId:Number(process.env.MUSDB_EVENT_ACTOR_ID)};}
function automaticContext(mainSha){return {config:eventConfig(),mainSha,enabled:process.env.MUSDB_EVENT_PUBLICATION_ENABLED==='true',
  invocation:{event:process.env.GITHUB_EVENT_NAME,protected:process.env.MUSDB_RUN_REF_PROTECTED==='true',
    repositoryId:Number(process.env.GITHUB_REPOSITORY_ID),ref:process.env.GITHUB_REF,sha:git('rev-parse','HEAD'),
    runAttempt:Number(process.env.GITHUB_RUN_ATTEMPT)}};}
function noticeInput(retryFailedRunId){
  const value=process.env.MUSDB_COMPLETION_NOTICE;
  if (!value) return null;
  const settings=eventConfig();
  assert.equal(process.env.MUSDB_EVENT_MONITOR_ENABLED,'true','Event monitoring disabled');
  assert.ok(Number.isSafeInteger(settings.trustedDispatchActorId)&&settings.trustedDispatchActorId>0,'Missing trusted actor');
  assert.equal(Number(process.env.GITHUB_ACTOR_ID),settings.trustedDispatchActorId,'Untrusted completion monitor actor');
  assert.equal(process.env.GITHUB_RUN_ATTEMPT,'1','Completion monitor reruns require manual handling');
  assert.equal(retryFailedRunId,null,'An automatic notice cannot acknowledge a failed publication');
  assert.ok(value.length<=512,'Invalid notice length');
  let notice;
  try { notice=JSON.parse(value); } catch { throw new Error('Invalid completion notice JSON'); }
  return completionNotice(notice);
}
async function validatePlan(p,{candidate=false}={}) {
  if(process.env.GITHUB_EVENT_NAME==='workflow_dispatch')assertOwnerDispatch(process.env,config.publishWorkflowPath);
  const {planId,...fields}=p;
  assert.equal(policy.sha(JSON.stringify(fields)),planId,'Plan hash mismatch');
  assert.equal(p.schemaVersion,1);
  assert.equal(p.repository,config.repository);
  assert.equal(p.enabled,true);
  assert.ok(Number.isSafeInteger(p.monitorRunId)&&p.monitorRunId>0);
  assert.match(p.sourceSha,/^[a-f0-9]{40}$/);
  assert.match(p.fingerprint,/^[a-f0-9]{64}$/);
  if (candidate) {
    assert.ok(['CHECK','NO_OP'].includes(p.decision));
    assert.ok(!Object.hasOwn(p,'completionSha256')&&!Object.hasOwn(p,'sourceImageSha256')&&!Object.hasOwn(p,'publishedSnapshot'));
    assert.ok(p.retryFailedRunId===null||/^[1-9]\d*$/.test(p.retryFailedRunId));
  } else {
    assert.equal(p.decision,'BUILD');
    assert.match(p.completionSha256,/^[a-f0-9]{64}$/);
    validatePublicationSource(p,process.env);
    assert.equal(p.authorizedRunId,runInfo().runId);
  }
  assert.ok(!Object.hasOwn(p,'completionId'));
  policy.revisions(p.target);
  if(p.sourceSha!==git('rev-parse','HEAD')||p.sourceSha!==await http.mainSha()||p.fingerprint!==fingerprint())superseded('Plan source is no longer latest main');
  return p;
}
function confirmDiffBaseline(published,expected){
  assert.ok(published?.verified && published.runId===expected.runId &&
    published.release.filesManifestSha256===expected.filesManifestSha256 &&
    published.receiptEntry.sha256===expected.receiptSha256,'Verified publication baseline changed');
}
async function requireRecoveryContext(){
  requirePagesDeployment(process.env);
  const env=process.env;
  assertOwnerDispatch(env,recoveryWorkflow);
  const sourceSha=git('rev-parse','HEAD');
  assert.equal(env.GITHUB_SHA,sourceSha,'Recovery workflow checkout changed');
  assert.equal(await http.mainSha(),sourceSha,'Recovery workflow source no longer latest main');
}
async function auditPublicationDiff({published,verified,directory,verifiedDerived}){
  let result;
  try {
    const baseline=await loadPublishedBaseline(published,{get:http.get,siteUrl:config.siteUrl});
    const snapshotManifest=read(path.join(directory,'data/snapshots',verified.release.outputRevision,'manifest.json'));
    const candidate={release:verified.release,rows:verified.rows,snapshotManifest,
      readFile:relative=>fs.readFileSync(path.join(directory,relative))};
    const rendererProofs=new Map();
    const rendererChanged=paths=>{
      const before=baseline.release.sourceSha,after=candidate.release.sourceSha;
      if(before===after)return false;
      const key=paths.join('|');
      if(!rendererProofs.has(key))rendererProofs.set(key,(async()=>{
        const readGit=async(file,ref)=>(await http.gh('/contents/'+file+'?ref='+ref)).json();
        for(const file of paths){
          const [oldItem,newItem]=await Promise.all([readGit(file,before),readGit(file,after)]);
          for(const item of [oldItem,newItem]){
            assert.equal(item.type,'file');assert.equal(item.path,file);assert.match(item.sha,/^[a-f0-9]{40}$/);
          }
          if(oldItem.sha!==newItem.sha)return true;
        }
        return false;
      })());
      return rendererProofs.get(key);
    };
    result=await comparePublication({baseline,candidate,verifiedDerived,rendererChanged,proveSource:async(relative,before,after)=>
      await trackedSourceMatches(http,relative,after,candidate.release.sourceSha) &&
      (!before||await trackedSourceMatches(http,relative,before,baseline.release.sourceSha))});
  } catch(error) {
    save('publication-diff.json',{status:'FAIL',reason:error.message});
    throw error;
  }
  save('publication-diff.json',result);
  assert.notEqual(result.status,'FAIL','Unexplained publication file differences');
  return result;
}
async function guard(p,checks,baseline){
  const fresh=await freshPlan(p,'pre-deploy');
  confirmDiffBaseline(fresh.published,baseline);
  return policy.deploymentGate({config,enabledVariable:process.env.MUSDB_AUTO_SYNC_ENABLED,plan:p,...fresh,checks});
}
function run(name,args,frozen){const {childEnvironment}=require('../ci/test-environment.cjs'),deadline=Number(process.env.AUTO_SYNC_DEADLINE_MS),env=childEnvironment(name,{outputDirectory:out,guardPath:path.join(root,'tools/ci/read-only-network.cjs')});delete env.AUTO_SYNC_CAPTURE_LOG;delete env.MUSDB_DIRECT_FENCE_KEY;delete env.MUSDB_FROZEN_SOURCE_TOKEN;delete env.MUSDB_FROZEN_SOURCE_STAMP;delete env.MUSDB_FROZEN_SOURCE_COMPLETION;if(frozen){env.MUSDB_FROZEN_SOURCE_TOKEN=frozen.token;env.MUSDB_FROZEN_SOURCE_STAMP=frozen.stamp;env.MUSDB_FROZEN_SOURCE_COMPLETION=frozen.completionSha256;}if(['snapshot','switch-local-current'].includes(name)){env.AUTO_SYNC_CAPTURE_LOG=path.join(out,'capture.jsonl');env.NODE_OPTIONS+=' --require '+path.join(root,'tools/ci/batch-trial-contract.cjs');}if(name==='related-tests'){env.AUTO_SYNC_NETWORK_MODE='offline';delete env.AUTO_SYNC_ALLOW_TIMEOUT_RETRY;}const a=fs.openSync(path.join(out,name+'.stdout.log'),'wx'),b=fs.openSync(path.join(out,name+'.stderr.log'),'wx'),begin=Date.now();let r;try{r=cp.spawnSync(process.execPath,args,{cwd:root,env,stdio:['ignore',a,b],timeout:Math.max(1,deadline-Date.now())});}finally{fs.closeSync(a);fs.closeSync(b);}const row={name,seconds:(Date.now()-begin)/1000,exit:r.status};fs.appendFileSync(path.join(out,'steps.jsonl'),JSON.stringify(row)+'\n');assert.ok(!r.error&&r.status===0,name+' failed; no unconditional retry');return fs.readFileSync(path.join(out,name+'.stdout.log'),'utf8');}
async function build(){const p=await validatePlan(plan());assert.equal(config.enabled,true,'Activation file remains disabled');assert.equal(process.env.MUSDB_AUTO_SYNC_ENABLED,'true');assert.equal(p.decision,'BUILD');const current=read(path.join(root,'data/current.json')),baseline=read(path.join(root,'data/snapshots',current.outputRevision,'manifest.json'));const initial=await freshPlan(p,'build-start');if(initial.published?.verified&&policy.same(initial.published,p.target)&&initial.published.fingerprint===p.fingerprint&&initial.published.release.sourceImageSha256===p.sourceImageSha256){state='published';status({decision:'NO_OP',reason:'Queued duplicate already verified'});output('validated','false');return;}assert.equal(initial.published?.verified,true,'A verified public release is required before generation');assert.equal(git('status','--porcelain=v2'),'');assert.equal(process.version,'v24.19.0');assert.equal(require('../../tests/node_modules/playwright/package.json').version,'1.62.1');const probe=await require('../../tests/node_modules/playwright').chromium.launch({channel:'chrome',headless:true});const chrome=probe.version();await probe.close();assert.equal(chrome,'158.0.8127.36');save('environment.json',{node:process.version,chrome,playwright:'1.62.1'});process.env.AUTO_SYNC_EXPECTED_DATA_REVISION=p.target.dataRevision;process.env.AUTO_SYNC_EXPECTED_OUTPUT_REVISION=p.target.outputRevision;process.env.AUTO_SYNC_DEADLINE_MS=String(Date.now()+config.buildBudgetMinutes*60000);
 const tests=['event-batch-client','capture-canonical','ci-canonical-comparison','ci-batch-trial','auto-sync-dry-run','ci-request-policy','snapshot-publication','detail-snapshot','static-html-validator','member-analytics-source-counts','capture-provenance','member-analytics-snapshot','gap-rankings','event-static-ui','event-related-releases-ui','auto-sync-publication-diff','auto-sync-policy','auto-sync-pipeline','auto-sync-signed-readiness','auto-sync-site','auto-sync-retention'].map(n=>'tests/'+n+'.test.cjs');state='validating-code';status();const testLog=run('related-tests',['--test','--test-concurrency=1','--test-reporter=tap',...tests]);assert.match(testLog,/^# fail 0$/m);assert.match(testLog,/^# cancelled 0$/m);
 state='generating';status();const contract=require('../ci/batch-trial-contract.cjs'),retained=await require('./retain-snapshots.cjs').retainSnapshots({root,published:initial.published,get:http.get,siteUrl:config.siteUrl,deadline:Number(process.env.AUTO_SYNC_DEADLINE_MS)});save('retained-snapshots.json',retained);await require('./capture-existing.cjs').generateVerifiedSnapshot({root,plan:p,published:initial.published,retained,generatorArgs:contract.generatorArgs,freezeSource:freezeForBuild,run,save});contract.verifyCaptures(contract.captureRows(path.join(out,'capture.jsonl')));const validate=name=>{const v=JSON.parse(run(name,['tools/validate-static-html.cjs','--revision',p.target.outputRevision]));assert.equal(v.status,'PASS');assert.equal(v.integrity,'PASS');assert.equal(v.provenance,'VERIFIED');return v;};state='validating';status();validate('validator-before-current');const manifests=['song','release'].map(t=>policy.sha(fs.readFileSync(path.join(root,t,'manifest.json'))));const sw=run('switch-local-current',['tools/generate-static-snapshot.cjs','--switch-current',p.target.outputRevision,'--reuse-verified-html']);assert.match(sw,/"reusedHtml":true/);assert.match(sw,/"capturePages":0/);assert.equal(contract.captureRows(path.join(out,'capture.jsonl')).length,231);assert.deepEqual(['song','release'].map(t=>policy.sha(fs.readFileSync(path.join(root,t,'manifest.json')))),manifests);
 for(const [name,args]of [['gap',['tools/generate-gap-rankings.cjs']],['gap-check',['tools/generate-gap-rankings.cjs','--check']],['share',['tools/generate-share-pages.cjs','--all']],['share-check',['tools/generate-share-pages.cjs','--all','--check']],['sitemap',['tools/generate-sitemap.cjs','--snapshot']],['sitemap-check',['tools/generate-sitemap.cjs','--snapshot','--check']]])run(name,args);
 const renderedSnapshot=read(path.join(root,'data/snapshots',p.target.outputRevision,'manifest.json'));
 const derivedPaths=['data/gap-rankings.json','sitemap.xml',...['song','event'].flatMap(type=>Object.keys(renderedSnapshot.hashes[type+'s']).map(id=>'share/'+type+'/'+id+'.html'))];
 const verifiedDerived=Object.fromEntries(derivedPaths.map(relative=>[relative,fileEntry(relative,fs.readFileSync(path.join(root,relative)))]));
 const validator=validate('validator-final'),bindings=dataBindings(root,p.target.outputRevision,initial.published.verified?read(path.join(root,'data/snapshots',initial.published.outputRevision,'manifest.json')):baseline),{inspect}=require('../ci/canonical-comparison.cjs');for(const type of ['song','release'])for(const id of Object.keys(read(path.join(root,type,'manifest.json')).pages))inspect(fs.readFileSync(path.join(root,type,id+'.html'),'utf8'),'https://mus-song-db.com/'+type+'/'+id+'.html',{final:true});
 const browser=await require('../ci/event-browser-qa.cjs').run({root,out});assert.equal(browser.pass,4);assert.equal(browser.fail,0);assert.equal(fingerprint(),p.fingerprint,'Unexpected source mutation');await freshPlan(p,'build-end');const checks={capture:'PASS',validator:'PASS',integrity:'PASS',provenance:'VERIFIED',bindings:'PASS',derived:'PASS',privacy:'PASS',regressions:'PASS',browser:'PASS'};const destination=path.join(out,'site');const packaged=site.buildSite({root,destination,plan:p,checks,...runInfo(),previousPublished:initial.published?.verified?initial.published:initial.published?.lastVerified});const verifiedSite=site.verifySite(destination);
 const publicationDiff=await auditPublicationDiff({published:initial.published,verified:verifiedSite,directory:destination,verifiedDerived});
 if(publicationDiff.status==='NO_OP'){state='published';status({decision:'NO_OP',reason:'NO_PUBLIC_PAYLOAD_DIFF'});output('validated','false');return;}
 save('build.json',{status:'PASS',plan:p,checks,bindings,validator,browser,capture:231,switchCapture:0,release:packaged.release,files:packaged.files.length,publicationDiff,verifiedDerived});
 if(!automatic()&&process.env.MUSDB_PAGES_DEPLOY_ENABLED==='true')issueApproval(deployApproval(requestBinding('publish',site.verifySite(destination))));
 state='validated';status();output('site',destination);output('validated','true');
}
(async()=>{status();
 if(['monitor','validate-monitor','validate-plan','authorize-plan','build','predeploy','verify'].includes(command)&&
    (!config.enabled||process.env.MUSDB_AUTO_SYNC_ENABLED!=='true')){
   state='blocked';status({reason:'ACTIVATION_DISABLED'});output('decision','BLOCKED');output('validated','false');output('allowed','false');return;
 }
 if(command==='monitor'){
   const sourceSha=git('rev-parse','HEAD'), retryFailedRunId=options['retry-failed-run']==='none'?null:options['retry-failed-run']||null;
   assert.ok(retryFailedRunId===null||/^[1-9]\d*$/.test(retryFailedRunId));
   const notice=noticeInput(retryFailedRunId);
   const d=await monitor({http,sourceSha,fingerprint:fingerprint()});
   if(notice&&!policy.same(notice,d.target)){
     state='blocked';status({decision:'BLOCKED',reason:'NOTICE_REVISION_SUPERSEDED'});output('decision','BLOCKED');return;
   }
   const p={schemaVersion:1,repository:config.repository,sourceSha,monitorRunId:runInfo().runId,createdAt:new Date().toISOString(),...d,enabled:config.enabled,retryFailedRunId,...(notice?{completionNotice:notice}:{})};
   p.planId=policy.sha(JSON.stringify(p));save('plan.json',p);
   state=p.decision==='NO_OP'?'published':'waiting';status({decision:p.decision,reason:p.reason});output('decision',p.decision);
 }
 else if(command==='validate-monitor'){
   if(process.env.GITHUB_EVENT_NAME==='workflow_dispatch')assertOwnerDispatch(process.env,config.publishWorkflowPath);
   const id=Number(options['run-id']);assert.ok(Number.isSafeInteger(id)&&id>0);
   const r=(await http.gh('/actions/runs/'+id)).json();assert.equal(r.id,id);validateMonitorRun(r,config);
   const mainSha=await http.mainSha();
   if(r.head_sha!==mainSha)superseded('Monitor superseded by a newer main');
   if(automatic()){
     validateAutomaticMonitorRun({run:r,...automaticContext(mainSha)});
     const response=(await http.gh('/actions/runs/'+id+'/artifacts?per_page=100')).json();
     assert.ok(Array.isArray(response.artifacts)&&response.total_count===response.artifacts.length,'Incomplete monitor artifact inventory');
     const artifacts=response.artifacts.filter(item=>item.name==='sync-monitor-plan'&&item.expired===false);
     if(artifacts.length===0){state='blocked';status({reason:'MONITOR_HAS_NO_CANDIDATE'});output('decision','BLOCKED');return;}
     assert.equal(artifacts.length,1,'Ambiguous monitor artifact');
   }
   save('monitor-run.json',{id:r.id,head:r.head_sha});output('run_id',r.id);
 }
 else if(command==='validate-plan'){
   const p=await validatePlan(plan(),{candidate:true}), m=read(path.join(out,'monitor-run.json'));
   assert.equal(p.monitorRunId,m.id);assert.equal(p.sourceSha,m.head);
   if(automatic()&&p.decision==='CHECK')completionNotice(p.completionNotice);
   output('decision',p.decision);save('candidate-plan.json',p);
 }
 else if(command==='authorize-plan'){
   const candidate=await validatePlan(plan(),{candidate:true});
    const result=automatic()
     ? await authorizeAutomaticBuild({http,candidate,run:(await http.gh('/actions/runs/'+candidate.monitorRunId)).json(),
         ...automaticContext(await http.mainSha()),completionOptions})
     : await authorizeBuild({http,candidate,completionOptions});
    const approvedNotice=candidate.completionNotice?completionNotice(candidate.completionNotice):null;
    if(approvedNotice&&result.decision==='BUILD'&&(approvedNotice.completionIdSha256!==result.completionSha256||
        approvedNotice.sourceImageSha256!==result.sourceImageSha256)){
     state='blocked';status({decision:'BLOCKED',reason:'NOTICE_GENERATION_SUPERSEDED'});output('decision','BLOCKED');return;
   }
    const published=result.decision==='BUILD'&&!Object.hasOwn(result,'sourceImageSha256')?await http.published():null;
    const authorized=bindPublicationSource(result,published,process.env);
    if(authorized.decision==='BUILD')validatePublicationSource(authorized,process.env);
   if(authorized.decision==='BUILD'){
     const {planId:observationId,...observed}=candidate;
     const accepted={...observed,...authorized,observationId,authorizedRunId:runInfo().runId};
     accepted.planId=policy.sha(JSON.stringify(accepted));save('accepted-plan.json',accepted);
   }
   state=authorized.decision==='BUILD'?'waiting':authorized.decision==='NO_OP'?'published':'blocked';
   status({decision:authorized.decision,reason:authorized.reason});output('decision',authorized.decision);
 }
 else if(command==='build')await build();
 else if(command==='recovery-select'){
  requirePagesDeployment(process.env);
  await requireRecoveryContext();
  assert.match(options['failed-run-id']??'',/^[1-9]\d*$/,'Missing failed publisher run');
  const target=await recoveryTarget();
  const binding=recoveryAssetBinding(target);
  if(target.id!=='previous-verified'){
    await verifyRecoveryOrigin({http,target});
    const run=(await http.gh('/actions/runs/'+options['failed-run-id'])).json();
    assert.ok(String(run.id)===options['failed-run-id']&&run.path===config.publishWorkflowPath&&run.workflow_id===config.publishWorkflowId&&
      run.head_branch===config.branch&&run.run_attempt===1&&run.status==='completed','Unconfirmed failed publisher run');
    await requireRecoveryIncident(http,config,run,target.id);
  }
  output('failed_run_id',options['failed-run-id']);
  output('asset_id',binding.assetId);
  output('release_id',binding.releaseId);
  output('target_sha256',target.targetSha256);
 }
 else if(command==='recovery-archive'){
  requirePagesDeployment(process.env);
  await requireRecoveryContext();
  const target=await recoveryTarget();
  const archive=path.resolve(options.archive);
  const bytes=await fileDigest(archive);
  assert.ok(bytes.size===target.archiveBytes && bytes.sha256===target.archiveSha256,'Recovery archive SHA256 or size mismatch');
  verifyRecoverySite(target,null,()=>inspectZip(archive));
 }
 else if(command==='recovery-diff'){
  const {diff,approval}=await recoveryPackage(false);
  if(diff.status==='NO_OP'){
    state='published';status({decision:'NO_OP',reason:'Selected recovery content is already verified'});
    output('allowed','false');return;
  }
  issueApproval(approval);
  save('recovery-diff.json',diff);
  output('allowed','true');
 }
 else if(command==='recheck-recovery'){
  const {diff,request,approval,target}=await recoveryPackage(true);
  assert.equal(diff.status,'PASS','Recovery target is already live');
  await verifyApproval(http,approval);
  const archive=await recoveryArchiveGate(http,config,target);
  save('pages-binding.json',{...request,archive,approval});
  save('recovery-diff.json',diff);
  if(target.id==='previous-verified')save('coordinator-binding.json',{target,failed:diff.incident});
  output('allowed','true');
 }
 else if(command==='recovery-verify'){
  await requireRecoveryContext();
  const target=await recoveryTarget(), previous=verifyRecoverySite(target,path.resolve(options.site));
  const deployment=validatePagesEvidence(read(path.resolve(options.deployment)),requestBinding('recovery',previous));
  assert.equal(deployment.status,'succeed','Recovery Pages submission not successful');
  assert.equal(await pagesStatus(http,deployment.deploymentId),'succeed','Recovery Pages status unknown');
  const recovery=read(path.join(out,'recovery-diff.json'));
  assert.equal(recovery.status,'PASS','Missing verified recovery difference');
  await verifyRestoredSite(http,config,previous,target,recovery.diff.removed);
  save('recovery-verification.json',{...deployment,verification:'VERIFIED',leaseRelease:'operator-review-required'});
 }
 else if(command==='predeploy'){
  requirePagesDeployment(process.env);
  assert.equal(process.env.MUSDB_PUBLICATION_FENCE_ENABLED,'true','Publication fence is required for Pages');
  const p=await validatePlan(plan()),v=site.verifySite(path.resolve(options.site)),b=read(path.resolve(options.build));assert.equal(b.status,'PASS');assert.equal(v.release.planId,p.planId);assert.equal(v.release.sourceImageSha256,p.sourceImageSha256);assert.equal(v.release.runId,Number(process.env.GITHUB_RUN_ID));assert.deepEqual(v.release,b.release);
  const settings=(await http.gh('/pages')).json();
  assert.ok(settings.build_type==='workflow' && settings.cname===new URL(config.siteUrl).hostname && settings.https_enforced===true,
    'Pages source, domain or HTTPS setting changed');
  assert.equal(b.publicationDiff?.status,'PASS','A build-time publication diff is required');
  const published=await http.published();
  confirmDiffBaseline(published,b.publicationDiff.baseline);
  const archive=await requireRecoveryReady(http,published,config);
  const publicationDiff=await auditPublicationDiff({published,verified:v,directory:path.resolve(options.site),verifiedDerived:b.verifiedDerived});
  assert.equal(publicationDiff.status,'PASS','No public payload change to deploy');
  assert.deepEqual(publicationDiff,b.publicationDiff,'Publication diff changed after the build');
  const request=requestBinding('publish',v);
  if(!automatic())await verifyApproval(http,deployApproval(request));
  await guard(p,b.checks,publicationDiff.baseline);
  save('pages-binding.json',{...request,archive});
  state='deploying';status();output('allowed','true');console.log('DEPLOY_GATE_PASS');}
 else if(command==='verify'){
  const p=await validatePlan(plan()),directory=path.resolve(options.site),local=site.verifySite(directory);
  const binding=requestBinding('publish',local);
  const evidence=validatePagesEvidence(read(path.resolve(options.deployment)),binding);
  assert.equal(evidence.status,'succeed','Pages submission was not verified by deploy');
  assert.equal(await pagesStatus(http,evidence.deploymentId),'succeed','Exact Pages deployment is not successful');
  const manifestPath='data/snapshots/'+p.target.outputRevision+'/manifest.json';
  const [releaseResponse,currentResponse,manifestResponse,filesResponse]=await Promise.all(
    ['data/sync-release.json','data/current.json',manifestPath,'data/sync-files.json'].map(name=>http.get(new URL(name,config.siteUrl))));
  const release=releaseResponse.json();
  assert.equal(policy.sha(releaseResponse.bytes),binding.receiptSha256,'Public receipt bytes mismatch');
  assert.equal(policy.sha(currentResponse.bytes),release.currentSha256,'Public current bytes mismatch');
  assert.equal(policy.sha(filesResponse.bytes),binding.inventorySha256,'Public inventory bytes mismatch');
  const rows=filesResponse.json().files;
  const paths=['index.html','event.html','member-analytics.html','song/S001.html','release/R0036.html','assets/js/common.js','data/song-youtube.json'];
  const events=Object.keys(read(path.join(directory,manifestPath)).hashes.events).slice(-2);
  paths.push(...events.map(id=>'data/snapshots/'+p.target.outputRevision+'/events/'+id+'.json'),...require('./public-card-tools.json'));
  for(const name of paths){
    const expected=rows.find(row=>row.path===name);assert.ok(expected,name);
    const {bytes}=await http.get(new URL(name,config.siteUrl),{maxBytes:16*1024*1024});
    assert.equal(bytes.length,expected.bytes);assert.equal(policy.sha(bytes),expected.sha256,'Public bytes mismatch '+name);
  }
  const fresh=await freshPlan(p,'post-deploy');
  const verified=policy.verifiedDeployment({plan:p,release,current:currentResponse.json(),manifestBytes:manifestResponse.bytes,
    expectedManifestSha:release.snapshotManifestSha256,deployConclusion:process.env.PAGES_DEPLOY_CONCLUSION,
    latest:fresh.latest,readiness:fresh.readiness,fingerprint:fresh.fingerprint});
  assert.equal(p.sourceSha,await http.mainSha());
  state='published';status({verification:verified});
  save('verification.json',{...evidence,verification:'VERIFIED',checks:paths.length+4,at:new Date().toISOString()});
  console.log('PAGES_AND_HTTP_VERIFIED');
 }
 else if(command==='evidence'){const target=path.resolve(options.destination),staging=target+'-input';assert.equal(fs.existsSync(staging),false);fs.mkdirSync(staging);for(const name of fs.readdirSync(out))if(name!=='site')fs.cpSync(path.join(out,name),path.join(staging,name),{recursive:true});require('../ci/batch-trial-contract.cjs').packageArtifact(staging,target);console.log('SANITIZED_EVIDENCE_READY');}
 else throw Error('Unknown command');
})().catch(e=>{if(policy.failureDisposition(command,e).exitCode===0){state='superseded';status({reason:e.message});output('validated','false');output('allowed','false');output('decision','BLOCKED');console.log('SUPERSEDED_NO_DEPLOY');}else{state='failed';status({error:e.message});console.error(e.stack);process.exitCode=1;}}).finally(()=>save('http-summary-'+command+'.json',{reads:records,signedChecks,contentWrites:0,rawHttpBodiesSaved:false,retries:records.filter(row=>row.status==='RETRY').length}));
