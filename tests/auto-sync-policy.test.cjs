'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');const p=require('../tools/auto-sync/policy.cjs'),{client}=require('../tools/auto-sync/http.cjs'),f=require('./helpers/auto-sync-fixture.cjs');

const getSettings=require('../tools/auto-sync/config.json');
const getTarget=new URL('/data/snapshots/sha256-'+'1'.repeat(64)+'/releases/R0075.json',getSettings.siteUrl);

test('publication GET handles 503, a connection reset and an interrupted response within one shared deadline',async()=>{
  const reads=[],delays=[],requests=[];
  const signedPart='not-for-logs';
  const networkError=code=>new TypeError('fetch failed '+signedPart,{cause:{code}});
  const unavailable=new Response('unavailable',{status:503});
  const interrupted=new Response(new ReadableStream({start(stream){stream.error(networkError('UND_ERR_SOCKET'));}}));
  const clean=Response.json({safe:true});
  const responses=[unavailable,networkError('ECONNRESET'),interrupted,clean];
  const http=client(getSettings,{retryGet:true,record:row=>reads.push(row),retryWait:async ms=>{delays.push(ms);},
    fetch:async(url,options)=>{
      assert.equal(url.href,getTarget.href);
      assert.equal(options.method,'GET');
      assert.equal(options.body,undefined);
      assert.equal(options.headers.authorization,undefined);
      requests.push(options.signal);
      const response=responses.shift();
      if(response instanceof Error)throw response;
      return response;
    }});
  const result=await http.get(getTarget);
  assert.deepEqual(result.json(),{safe:true});
  assert.equal(p.sha(result.bytes),reads.at(-1).sha256);
  assert.equal(unavailable.bodyUsed,true);
  assert.deepEqual(delays,[2000,4000,8000]);
  assert.ok(requests.length===4&&requests.every(signal=>signal===requests[0]));
  assert.deepEqual(reads.map(row=>[row.status,row.retries,row.httpStatus??row.transportCode]),
    [['RETRY',1,503],['RETRY',2,'ECONNRESET'],['RETRY',3,'UND_ERR_SOCKET'],[200,3,undefined]]);
  assert.ok(!JSON.stringify(reads).includes(signedPart));
});

test('publication GET stops after three retries and does not schedule a retry past its caller deadline',async()=>{
  for(const bounded of [false,true]){
    let calls=0;
    const reads=[];
    const http=client(getSettings,{retryGet:true,getDeadline:()=>bounded?Date.now()+1500:Infinity,
      record:row=>reads.push(row),retryWait:async()=>{},fetch:async()=>{calls++;return new Response(null,{status:503});}});
    await assert.rejects(http.get(getTarget),/Read HTTP 503/);
    assert.equal(calls,bounded?1:4);
    assert.equal(reads.at(-1).status,'FAIL');
    assert.equal(reads.at(-1).retries,bounded?0:3);
  }
});

test('publication GET stops on invalid content, unexpected status, redirect, and non-transient transport errors',async()=>{
  const redirected=new Response(null,{status:503});
  Object.defineProperty(redirected,'url',{value:'https://elsewhere.invalid/redirect'});
  for(const [response,message] of [
    ...[401,403,404,410,429,502,504].map(code=>[new Response(null,{status:code}),new RegExp('Read HTTP '+code)]),
    [new Response('long',{headers:{'content-length':'10'}}),/Oversized response/],
    [new Response('long'),/Oversized response body/],
    [redirected,/Unexpected redirect/],
    [new TypeError('private URL or data',{cause:{code:'ERR_TLS_CERT_ALTNAME_INVALID'}}),/ERR_TLS_CERT_ALTNAME_INVALID/],
    [new TypeError('private URL or data'),/GET transport failed \(UNKNOWN\)/]
  ]){
    let calls=0;
    const reads=[];
    const http=client(getSettings,{retryGet:true,record:row=>reads.push(row),retryWait:()=>assert.fail('unexpected retry'),
      fetch:async()=>{calls++;if(response instanceof Error)throw response;return response;}});
    await assert.rejects(http.get(getTarget,{maxBytes:2}),message);
    assert.equal(calls,1);
    assert.equal(reads[0].retries,0);
    assert.ok(!JSON.stringify(reads).includes('private URL'));
  }
  const http=client(getSettings,{retryGet:true,retryWait:()=>assert.fail('unexpected retry'),
    fetch:async()=>new Response(null,{status:404})});
  assert.equal(await http.get(getTarget,{allow404:true}),null);
  await assert.rejects(http.get(new URL('https://elsewhere.invalid/a')),/u.origin/);
});

test('default HTTP client leaves recovery 503 handling to the existing PR #25 loop',async()=>{
  let calls=0;
  const http=client(getSettings,{retryWait:()=>assert.fail('double retry'),
    fetch:async()=>{calls++;return new Response(null,{status:503});}});
  await assert.rejects(http.get(getTarget),error=>error.code==='ERR_ASSERTION'&&error.actual===503&&error.expected===200&&
    error.message.split('\n',1)[0]==='Read HTTP 503');
  assert.equal(calls,1);
});
const observed=()=>({latest:f.target,published:{...f.old,fingerprint:f.fingerprint,verified:true},fingerprint:f.fingerprint,readiness:f.readiness()});
test('unchanged verified revision and source is NO_OP even without new completion receipt',()=>{const x=observed();x.published={...f.target,verified:true,fingerprint:f.fingerprint};x.readiness=null;assert.equal(p.decide(x).decision,'NO_OP');});
test('a new data revision requests a build while source-only changes also rebuild',()=>{assert.equal(p.decide(observed()).reason,'DATA_CHANGED');const x=observed();x.published={...f.target,verified:true,fingerprint:'f'.repeat(64)};assert.equal(p.decide(x).reason,'SOURCE_CHANGED');});
for(const state of ['running','failed','unknown'])test('GAS '+state+' never authorizes generation',()=>{const x=observed();x.readiness={schemaVersion:1,state};assert.equal(p.decide(x).decision,'BLOCKED');});
test('stable valid revision samples alone never prove GAS completion',()=>{const x=observed();x.readiness=null;assert.equal(p.decide(x).reason,'COMPLETION_UNKNOWN');assert.throws(()=>p.decide({...x,readiness:{...f.readiness(),authority:'two-stable-samples'}}));});
for(const [name,change]of [['unfinished log',{updateLogWritten:false}],['step failure',{allStepsSucceeded:false}],['active update',{activeUpdate:true}],['wrong revision',{dataRevision:f.old.dataRevision}],['stale proof',{observedAt:'2020-01-01T00:00:00Z'}],['recent completion',{completedAt:new Date(Date.now()).toISOString()}]])test('readiness rejects '+name,()=>assert.throws(()=>p.decide({...observed(),readiness:{...f.readiness(),...change}})));
test('failure is not retried every poll; exact failed run requires explicit acknowledgement',()=>{const x={...observed(),sourceSha:f.sourceSha,lastFailure:{id:9,head_sha:f.sourceSha,updated_at:new Date().toISOString()}};assert.equal(p.decide(x).reason,'PREVIOUS_FAILURE_REQUIRES_ACK');assert.equal(p.decide({...x,retryFailedRunId:'9'}).decision,'BUILD');assert.equal(p.decide({...x,retryFailedRunId:'8'}).decision,'BLOCKED');});
test('skipped or delayed monitor still detects an unpublished target on the next tick',()=>{const x=observed(),a=p.decide(x),later=Date.now()+900000;const b=p.decide({...x,now:later,readiness:f.readiness(f.target,later)});assert.equal(a.decision,'BUILD');assert.equal(b.decision,'BUILD');assert.deepEqual(a.target,b.target);});
test('superseded before deploy is deferred; the same condition after deploy must fail verification',()=>{for(const command of ['validate-monitor','validate-plan','build','predeploy'])assert.deepEqual(p.failureDisposition(command,{code:'SUPERSEDED'}),{state:'superseded',exitCode:0});assert.deepEqual(p.failureDisposition('verify',{code:'SUPERSEDED'}),{state:'failed',exitCode:1});for(const command of ['monitor','build','verify'])assert.equal(p.failureDisposition(command,{code:'API_FAILURE'}).exitCode,1);const cli=fs.readFileSync(path.resolve(__dirname,'../tools/auto-sync/cli.cjs'),'utf8');assert.match(cli,/policy\.failureDisposition\(command,e\)/);});
test('revision shape and missing partial payload are rejected',()=>{for(const x of [{},{dataRevision:'123',outputRevision:f.target.outputRevision},{dataRevision:f.target.dataRevision}])assert.throws(()=>p.revisions(x));});
test('source fingerprint includes renderer/Web sources but ignores generated snapshot and current pointer',t=>{const root=f.folder(t);for(const d of ['assets','tools','data/snapshots/x','.github'])fs.mkdirSync(path.join(root,d),{recursive:true});fs.writeFileSync(path.join(root,'index.html'),'source\r\n');fs.writeFileSync(path.join(root,'data/current.json'),'old');const before=p.sourceFingerprint(root);fs.writeFileSync(path.join(root,'data/current.json'),'new');fs.writeFileSync(path.join(root,'data/snapshots/x/S001.json'),'new');assert.equal(p.sourceFingerprint(root),before);fs.writeFileSync(path.join(root,'index.html'),'source\n');assert.equal(p.sourceFingerprint(root),before);fs.writeFileSync(path.join(root,'assets/renderer.js'),'changed');assert.notEqual(p.sourceFingerprint(root),before);});
test('public state separates GAS readiness, incomplete Pages publication and last verified publication',()=>{const state=p.publicState({latest:f.target,published:{...f.old,verified:true,publishedAt:'2026-11-01T00:00:00Z'},run:{status:'in_progress',phase:'validating',url:'https://github.com/example'}});assert.equal(state.state,'validating');assert.deepEqual(state.lastPublished,f.old);assert.equal(state.apiReadyDoesNotMeanPagesPublished,true);assert.equal(p.publicState({latest:f.target,run:{conclusion:'failure'}}).state,'failed');});
test('a failed current release keeps the independently verified previous revision visible',()=>{const state=p.publicState({latest:f.target,published:{...f.target,verified:false,runState:'failure',lastVerified:{...f.old,verified:true,publishedAt:'2026-11-01T00:00:00Z'}}});assert.equal(state.state,'failed');assert.deepEqual(state.lastPublished,f.old);assert.equal(state.publishedAt,'2026-11-01T00:00:00Z');});
function response(value,status=200){return new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json'}});}
test('a successful monitor observation sends exactly one anonymous revision GET',async()=>{let calls=0;const c=client(f.config,{retryGet:true,fetch:async(url,init)=>{calls++;assert.equal(new URL(url).searchParams.get('action'),'revision');assert.equal(init.method,'GET');assert.equal(init.headers.authorization,undefined);return response({success:true,data:f.target});},token:'secret-for-github-only'});assert.deepEqual(await c.latest(),{...f.target,readiness:null});assert.equal(calls,1);});
for(const status of [403,429,500])test('HTTP '+status+' blocks monitoring without automatic retry',async()=>{let calls=0;const c=client(f.config,{retryGet:true,fetch:async()=>{calls++;return response({},status);}});await assert.rejects(c.latest(),/Read HTTP/);assert.equal(calls,1);});
test('incomplete API envelope and timeout reject without extra requests',async()=>{for(const kind of ['partial','timeout']){let calls=0;const c=client(f.config,{retryGet:true,fetch:async()=>{calls++;if(kind==='timeout')throw new DOMException('timed out','TimeoutError');return response({success:true,data:{dataRevision:f.target.dataRevision}});}});await assert.rejects(c.latest());assert.equal(calls,1);}});
test('HTTP adapter refuses unknown hosts, actions and cross-project readiness',async()=>{let calls=0;const c=client(f.config,{fetch:async()=>{calls++;return response({});}});for(const u of ['https://evil.invalid/a','http://mus-song-db.com/','https://script.google.com/macros/s/other/exec?action=revision','https://script.google.com/macros/s/public-fixture/exec?action=updateAll'])await assert.rejects(c.get(u));assert.equal(calls,0);});
const productionConfig=require('../tools/auto-sync/config.json');
function publicationFixture({runId=2,sourceSha=f.sourceSha,fingerprint=f.fingerprint,runConclusion='success',
  deploy='success',verify='success',pages='succeed'}={}) {
  const target=f.target,repository={id:Number(productionConfig.signedReadiness.repositoryId)};
  const current={...target,revision:target.outputRevision,manifest:'./'+target.outputRevision+'/manifest.json'};
  const manifest={...target,revision:target.outputRevision},inventory={schemaVersion:1,files:[]};
  const release={schemaVersion:1,...target,sourceSha,fingerprint,runId,
    currentSha256:p.sha(JSON.stringify(current)),snapshotManifestSha256:p.sha(JSON.stringify(manifest)),
    filesManifestSha256:p.sha(JSON.stringify(inventory))};
  const run={id:runId,head_sha:sourceSha,head_branch:'main',path:productionConfig.publishWorkflowPath,
    workflow_id:productionConfig.publishWorkflowId,repository,head_repository:repository,event:'workflow_run',run_attempt:1,
    run_number:1,status:runConclusion==='in_progress'?'in_progress':'completed',conclusion:runConclusion};
  const jobs=['build','deploy','verify'].map((name,index)=>({name,run_id:runId,head_sha:sourceSha,status:'completed',
    conclusion:['success',deploy,verify][index]}));
  const artifacts=['sync-pages-request','sync-pages-verification'].map((name,index)=>({name,id:index+100,expired:false,workflow_run:{id:runId}}));
  const evidence={schemaVersion:1,runId,sourceSha,attempt:1,target,receiptSha256:p.sha(JSON.stringify(release)),
    inventorySha256:release.filesManifestSha256,deploymentId:'test-deployment',artifactId:202};
  return {replies:[
    ['/data/current.json',current],['/data/snapshots/'+target.outputRevision+'/manifest.json',manifest],
    ['/data/sync-release.json',release],['/actions/runs/'+runId,run],['/data/sync-files.json',inventory],
    ['/actions/runs/'+runId+'/attempts/1/jobs',{total_count:jobs.length,jobs}],
    ['/actions/runs/'+runId+'/artifacts',{total_count:artifacts.length,artifacts}],
    ['/pages/deployments/test-deployment',{status:pages}],
  ],evidence};
}

test('public marker requires exact Pages success, successful deploy and HTTP verification for this run',async()=>{
  for(const scenario of [
    {expected:true},{runId:46702410375,deploy:'skipped',verify:'skipped'},{deploy:'failure'},{verify:'skipped'},{verify:'failure'},
    {runConclusion:'failure'},{runConclusion:'in_progress'},{pages:'deployment_failed'},
    {mismatch:'deploymentId'},{mismatch:'receiptSha256'},{mismatch:'sourceSha'},{publicInventoryChanged:true},
  ]){
    const {replies,evidence}=publicationFixture(scenario);
    const c=client(productionConfig,{token:'fixture-reader',fetch:async(url,init)=>{
      const u=new URL(url),pathname=u.pathname.replace('/repos/'+productionConfig.repository,'');
      if(u.hostname==='api.github.com')assert.equal(init.headers.authorization,'Bearer fixture-reader');
      const value=replies.find(([path])=>path===pathname)?.[1];
      assert.ok(value,'Unexpected public read');
      return response(scenario.publicInventoryChanged&&pathname==='/data/sync-files.json'?{files:['changed']}:value);
    },decodeEvidence:({artifact})=>artifact.name==='sync-pages-request'?evidence:{
      ...evidence,verification:'VERIFIED',...(scenario.mismatch?{[scenario.mismatch]:'wrong'}:{})}});
    if(scenario.publicInventoryChanged)await assert.rejects(c.published(),/Public file inventory changed/);
    else assert.equal((await c.published()).verified,scenario.expected===true,JSON.stringify(scenario));
  }
});
test('CLI output keys can be emitted and match the Workflow steps that consume them',t=>{
  const root=path.resolve(__dirname,'..');
  const cli=fs.readFileSync(path.join(root,'tools/auto-sync/cli.cjs'),'utf8');
  const outputKeys=source=>[...source.matchAll(/\boutput\(\s*'([^']+)'\s*,/g)].map(match=>match[1]);
  const keys=[...new Set(outputKeys(cli))].sort();
  assert.equal(outputKeys(cli).length,[...cli.matchAll(/\boutput\(/g)].length-1,'Every output key must be checked');
  const file=path.join(f.folder(t),'github-output.txt');
  const helper=cli.match(/^function output\(.*$/m)?.[0];
  assert.ok(helper,'Missing CLI output writer');
  const write=require('node:vm').runInNewContext('('+helper+')',{assert,fs,process:{env:{GITHUB_OUTPUT:file}}});
  const digest='a'.repeat(64);
  for(const key of keys)write(key,digest);
  for(const key of ['1bad','bad.key','bad\nkey',''])assert.throws(()=>write(key,digest));
  assert.throws(()=>write('target_sha256','first\nsecond'));
  assert.equal(fs.readFileSync(file,'utf8'),keys.map(key=>key+'='+digest+'\n').join(''));

  const main=cli.indexOf('\n(async()=>{status();');
  const end=cli.indexOf('\n})().catch(',main);
  assert.ok(main>0&&end>main,'Missing command dispatch');
  const dispatch=cli.slice(main,end);
  const branches=[...dispatch.matchAll(/^ +(?:else )?if\(command==='([a-z-]+)'\)/gm)];
  const outputsByCommand=new Map(branches.map((branch,i)=>[
    branch[1],new Set(outputKeys(dispatch.slice(branch.index,branches[i+1]?.index)))
  ]));
  const buildStart=cli.indexOf('\nasync function build(){');
  assert.ok(buildStart>0&&buildStart<main,'Missing build command');
  outputsByCommand.set('build',new Set(outputKeys(cli.slice(buildStart,main))));

  const {yaml}=require(path.join(path.dirname(require.resolve('playwright/package.json')),'../playwright-core/lib/utilsBundle.js'));
  const referenced=new Set();
  for(const directory of ['workflows','workflow-templates']){
    const folder=path.join(root,'.github',directory);
    for(const name of fs.readdirSync(folder).filter(name=>/\.ya?ml$/.test(name))){
      const document=yaml.parseDocument(fs.readFileSync(path.join(folder,name),'utf8'));
      assert.deepEqual(document.errors,[]);
      const {jobs}=document.toJS();
      for(const [jobName,job] of Object.entries(jobs)){
        const cliOutputs=new Map();
        for(const step of job.steps??[]){
          const commands=[...(step.run??'').matchAll(/\bnode tools\/auto-sync\/cli\.cjs ([a-z-]+)\b/g)];
          if(commands.length&&step.id){
            const produced=new Set();
            for(const [,command] of commands){
              assert.ok(outputsByCommand.has(command),'Unknown CLI command '+command);
              for(const output of outputsByCommand.get(command))produced.add(output);
            }
            cliOutputs.set(step.id,produced);
          }
        }
        for(const [,context,producer,key] of JSON.stringify(job).matchAll(/\b(steps|needs)\.([\w-]+)\.outputs\.([\w-]+)/g)){
          const label=directory+'/'+name+' '+jobName+' references '+producer+'.'+key;
          if(context==='needs')assert.ok(Object.hasOwn(jobs[producer]?.outputs??{},key),label);
          if(context==='steps'&&cliOutputs.has(producer)){
            assert.ok(cliOutputs.get(producer).has(key),label);
            referenced.add(key);
          }
        }
      }
    }
  }
  assert.ok(referenced.has('target_sha256'),'Recovery must consume the CLI target SHA256');
});

test('manual and completion-event workflows preserve the reviewed permission boundaries',()=>{
  const {yaml}=require(path.join(path.dirname(require.resolve('playwright/package.json')),'../playwright-core/lib/utilsBundle.js'));
  const github=path.resolve(__dirname,'../.github');
  function load(directory,name) {
    const document=yaml.parseDocument(fs.readFileSync(path.join(github,directory,name),'utf8'));
    assert.deepEqual(document.errors,[]);
    return document.toJS();
  }

  const monitorName='auto-sync-revision-monitor.yml';
  const expectedMonitor=load('workflow-templates',monitorName);
  assert.deepEqual(expectedMonitor.on.schedule,[{cron:'7,22,37,52 * * * *'}]);
  delete expectedMonitor.on.schedule;
  expectedMonitor.jobs.monitor.if=expectedMonitor.jobs.monitor.if.replace(
    "github.ref == 'refs/heads/main'",
    "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'"
  );
  expectedMonitor.jobs.monitor.steps.push({
    name:'Save blocked or failed monitor evidence',
    if:"${{ !cancelled() && (steps.observe.outcome == 'failure' || steps.observe.outputs.decision == 'BLOCKED') }}",
    uses:'actions/upload-artifact@330a01c490aca151604b8cf639adc76d48f6c5d4',
    with:{
      name:'sync-monitor-evidence',
      path:'${{ runner.temp }}/musdb-sync/state.json\n${{ runner.temp }}/musdb-sync/http-summary-monitor.json\n',
      'retention-days':14,
      'if-no-files-found':'warn'
    }
  });
  const monitor=load('workflows',monitorName);
  assert.deepEqual(Object.keys(monitor.on),['workflow_dispatch']);
  assert.deepEqual(monitor.permissions,{contents:'read',actions:'read',pages:'read'});
  delete monitor.permissions.pages;
  assert.equal(monitor.concurrency.queue,'max');
  delete monitor.concurrency.queue;
  assert.deepEqual(monitor.on.workflow_dispatch.inputs.completion_notice,{
    description:'Completion generation and both revisions from the authorized management script',
    type:'string',required:false,default:''
  });
  delete monitor.on.workflow_dispatch.inputs.completion_notice;
  const monitorEnv=monitor.jobs.monitor.steps.find(step=>step.id==='observe').env;
  for(const [key,value] of Object.entries({
    MUSDB_EVENT_MONITOR_ENABLED:'${{ vars.MUSDB_EVENT_MONITOR_ENABLED }}',
    MUSDB_EVENT_ACTOR_ID:'${{ vars.MUSDB_EVENT_ACTOR_ID }}',
    MUSDB_COMPLETION_NOTICE:'${{ inputs.completion_notice }}'
  })) {
    assert.equal(monitorEnv[key],value);
    delete monitorEnv[key];
  }
  assert.deepEqual(monitor,expectedMonitor);

  const publishName='auto-sync-publish.yml';
  const expectedPublisher=load('workflow-templates',publishName);
  assert.deepEqual(expectedPublisher.on.workflow_run,{
    workflows:['MUSDB revision monitor'],types:['completed'],branches:['main']
  });
  expectedPublisher.on.workflow_dispatch.inputs.publish={
    description:'Authorize deployment only if all publication gates pass',
    type:'boolean',required:true,default:false
  };
  const publisher=load('workflows',publishName);
  assert.deepEqual(Object.keys(publisher.on),['workflow_run','workflow_dispatch']);
  assert.deepEqual(publisher.concurrency,{group:'musdb-pages-production','cancel-in-progress':false,queue:'max'});
  assert.deepEqual(publisher.permissions,{contents:'read',actions:'read',pages:'read'});
  delete publisher.permissions.pages;
  assert.deepEqual(publisher.jobs.deploy.permissions,{
    contents:'read',actions:'read',pages:'write','id-token':'write'
  });
  assert.equal(publisher.jobs.deploy.environment.name,'musdb-sync-signing');
  const approval=publisher.jobs.manual_approval;
  assert.deepEqual(approval.permissions,{});
  assert.equal(approval.environment,'musdb-pages-approval');
  assert.equal(approval.if.replace(/\s+/g,' ').trim(),[
    "github.event_name == 'workflow_dispatch' && needs.build.outputs.validated == 'true' &&",
    "vars.MUSDB_PAGES_DEPLOY_ENABLED == 'true' && vars.MUSDB_PUBLICATION_FENCE_ENABLED == 'true'"
  ].join(' '));
  delete publisher.jobs.manual_approval;
  assert.deepEqual(publisher.jobs.verify.permissions,{actions:'read',contents:'read',pages:'read'});
  delete publisher.jobs.verify.permissions;
  for (const [name,job] of Object.entries(publisher.jobs)) {
    if (name!=='deploy') assert.equal(job.permissions,undefined);
    assert.match(job.steps[0].uses,/^actions\/checkout@[a-f0-9]{40}$/);
    assert.equal(job.steps[0].with['persist-credentials'],false);
  }
  const config=require('../tools/auto-sync/config.json');
  assert.equal(typeof config.enabled,'boolean');
  assert.equal(typeof config.signedReadiness.enabled,'boolean');
  assert.ok(config.readinessUrl===null||new URL(config.readinessUrl).hostname==='script.google.com');
  const text=fs.readFileSync(path.join(github,'workflows',publishName),'utf8');
  assert.doesNotMatch(text,/pull_request_target|git push|contents: write|enablement: true/);
  assert.match(text,/PAGES_DEPLOY_CONCLUSION/);

  // Validate each authorized addition before comparing the unchanged baseline, step by step.
  const newGuard=[
    "((github.event_name == 'workflow_dispatch' && inputs.publish == true && github.run_attempt == 1 &&",
    "  vars.MUSDB_EVENT_ACTOR_ID != '' && format('{0}', github.actor_id) == vars.MUSDB_EVENT_ACTOR_ID) ||",
    " (github.event_name == 'workflow_run' && vars.MUSDB_EVENT_PUBLICATION_ENABLED == 'true' &&",
    "  vars.MUSDB_PUBLICATION_FENCE_ENABLED == 'true' && vars.MUSDB_EVENT_ACTOR_ID != '' &&",
    "  github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.run_attempt == 1 &&",
    "  format('{0}', github.event.workflow_run.actor.id) == vars.MUSDB_EVENT_ACTOR_ID))"
  ].join(' ');
  assert.ok(publisher.jobs.plan.if.replace(/\s+/g,' ').includes(newGuard.replace(/\s+/g,' ')));
  const expectedGuard=expectedPublisher.jobs.plan.if;
  assert.ok(publisher.jobs.plan.if.startsWith(expectedGuard.slice(0,expectedGuard.indexOf("(github.event_name"))));
  publisher.jobs.plan.if=expectedGuard;
  for(const [key,value] of Object.entries({
    MUSDB_EVENT_MONITOR_ENABLED:'${{ vars.MUSDB_EVENT_MONITOR_ENABLED }}',
    MUSDB_EVENT_PUBLICATION_ENABLED:'${{ vars.MUSDB_EVENT_PUBLICATION_ENABLED }}',
    MUSDB_EVENT_ACTOR_ID:'${{ vars.MUSDB_EVENT_ACTOR_ID }}',
    MUSDB_RUN_REF_PROTECTED:'${{ github.ref_protected }}',
    MUSDB_PUBLICATION_FENCE_ENABLED:'${{ vars.MUSDB_PUBLICATION_FENCE_ENABLED }}',
    MUSDB_LEGACY_MANUAL_ENABLED:'${{ vars.MUSDB_LEGACY_MANUAL_ENABLED }}',
    MUSDB_PAGES_DEPLOY_ENABLED:'${{ vars.MUSDB_PAGES_DEPLOY_ENABLED }}'
  })) {
    assert.equal(publisher.env[key],value);
    delete publisher.env[key];
  }
  const build=publisher.jobs.build;
  const authorize=build.steps.findIndex(step=>step.id==='authorize');
  assert.ok(authorize>0);
  assert.deepEqual(build.steps.splice(authorize-1,1)[0],{
    name:'Require durable confirmation of the automatic monitor run',
    if:"github.event_name == 'workflow_run'",
    env:{MUSDB_DIRECT_FENCE_KEY:'${{ secrets.MUSDB_DIRECT_AUTO_KEY }}'},
    run:'node tools/auto-sync/publication-fence.cjs check'
  });
  const fenceEnv={MUSDB_DIRECT_FENCE_KEY:"${{ github.event_name == 'workflow_run' && secrets.MUSDB_DIRECT_AUTO_KEY || github.event_name == 'workflow_dispatch' && secrets.MUSDB_DIRECT_MANUAL_KEY || '' }}"};
  const buildEnv=build.steps.find(step=>step.id==='build').env;
  assert.equal(Object.hasOwn(buildEnv,'MUSDB_DIRECT_FENCE_KEY'),false);
  assert.equal(buildEnv.MUSDB_DIRECT_SOURCE_KEY,"${{ github.event_name == 'workflow_run' && secrets.MUSDB_DIRECT_AUTO_SOURCE_KEY || github.event_name == 'workflow_dispatch' && secrets.MUSDB_DIRECT_MANUAL_SOURCE_KEY || '' }}");
  delete buildEnv.MUSDB_DIRECT_SOURCE_KEY;
  const deploy=publisher.jobs.deploy, baseline=expectedPublisher.jobs.deploy;
  const normalizeCondition=condition=>condition.replace(/\s+/g,' ');
  assert.deepEqual(deploy.needs,['plan','build','manual_approval']);
  deploy.needs=baseline.needs;
  assert.equal(normalizeCondition(deploy.if),normalizeCondition([
    "!cancelled() && needs.build.result == 'success' && needs.build.outputs.validated == 'true' &&",
    "((github.event_name == 'workflow_run' && needs.manual_approval.result == 'skipped') ||",
    " (github.event_name == 'workflow_dispatch' && needs.manual_approval.result == 'success')) &&",
    "vars.MUSDB_AUTO_SYNC_ENABLED == 'true' && vars.MUSDB_PAGES_DEPLOY_ENABLED == 'true' &&",
    "vars.MUSDB_PUBLICATION_FENCE_ENABLED == 'true'"].join(' ')));
  deploy.if=baseline.if;
  assert.equal(deploy.environment.name,'musdb-sync-signing');
  assert.equal(Object.hasOwn(deploy.environment,'url'),false);
  deploy.environment.url=baseline.environment.url;
  assert.equal(deploy.outputs.fenced,'${{ steps.begin.outputs.allowed }}');
  delete deploy.outputs.fenced;
  const upload=deploy.steps.find(step=>step.uses?.startsWith('actions/upload-pages-artifact@'));
  assert.equal(upload.if,"vars.MUSDB_PAGES_DEPLOY_ENABLED == 'true' && steps.gate.outputs.allowed == 'true'");
  assert.equal(upload.id,'pages_archive');
  delete upload.id;
  upload.if=baseline.steps.find(step=>step.uses?.startsWith('actions/upload-pages-artifact@')).if;
  const freshness=deploy.steps.find(step=>step.id==='freshness');
  const oldFreshness=baseline.steps.find(step=>step.id==='freshness');
  assert.equal(freshness.if,"steps.gate.outputs.allowed == 'true' && steps.fence.outputs.acquired == 'true'");
  assert.equal(freshness.name,'Recheck the approved package and completion after upload');
  freshness.if=oldFreshness.if;
  freshness.name=oldFreshness.name;
  const pages=deploy.steps.find(step=>step.id==='pages');
  assert.equal(pages.env.MUSDB_PAGES_ARTIFACT_ID,'${{ steps.pages_archive.outputs.artifact_id }}');
  assert.match(pages.run,/node tools\/auto-sync\/pages-request\.cjs /);
  assert.equal(pages.env.GITHUB_TOKEN,'${{ github.token }}');
  delete pages.run;
  delete pages.env;
  pages.uses=baseline.steps.find(step=>step.id==='pages').uses;
  const requestArtifact=deploy.steps.findIndex(step=>step.with?.name==='sync-pages-request');
  assert.ok(requestArtifact>deploy.steps.indexOf(pages));
  const [requestUpload]=deploy.steps.splice(requestArtifact,1);
  assert.equal(requestUpload.if,'always()');
  assert.match(requestUpload.with.path,/\/pages-deployment\.json$/);
  assert.equal(normalizeCondition(pages.if),normalizeCondition(["vars.MUSDB_PAGES_DEPLOY_ENABLED == 'true' && steps.freshness.outputs.allowed == 'true' &&",
    "steps.fence.outputs.acquired == 'true' && steps.begin.outputs.allowed == 'true'"].join(' ')));
  pages.if=baseline.steps.find(step=>step.id==='pages').if;
  const at=deploy.steps.indexOf(freshness);
  assert.match(deploy.steps[at-2].uses,/^actions\/upload-pages-artifact@/);
  assert.deepEqual(deploy.steps.splice(at-1,1)[0],{
    id:'fence',name:'Acquire the publication fence shared with management updates',
    if:"steps.gate.outputs.allowed == 'true'",env:fenceEnv,run:'node tools/auto-sync/publication-fence.cjs acquire'
  });
  assert.deepEqual(deploy.steps.splice(at,1)[0],{
    id:'begin',name:'Persist that a Pages request may be issued',
    if:"steps.freshness.outputs.allowed == 'true' && steps.fence.outputs.acquired == 'true'",env:fenceEnv,run:'node tools/auto-sync/publication-fence.cjs begin'
  });
  assert.deepEqual(deploy.steps.splice(at+1,1)[0],{
    name:'Release only if the Pages request could not have been issued',
    if:"${{ !cancelled() && steps.fence.outputs.acquired == 'true' && steps.begin.outcome == 'skipped' && steps.pages.outcome == 'skipped' }}",
    env:fenceEnv,run:'node tools/auto-sync/publication-fence.cjs abandon'
  });
  const verify=publisher.jobs.verify;
  assert.equal(normalizeCondition(verify.if),
    "!cancelled() && needs.deploy.result == 'success' && needs.deploy.outputs.deployed == 'success'");
  verify.if=expectedPublisher.jobs.verify.if;
  const requestDownload=verify.steps.findIndex(step=>step.with?.name==='sync-pages-request');
  assert.ok(requestDownload>0);
  assert.equal(verify.steps[requestDownload].with.path,'${{ runner.temp }}/pages');
  verify.steps.splice(requestDownload,1);
  const verification=verify.steps.findIndex(step=>/ cli\.cjs verify |\/cli\.cjs verify /.test(step.run||''));
  assert.ok(verification>=0);
  assert.match(verify.steps[verification].run,/--deployment="\$RUNNER_TEMP\/pages\/pages-deployment\.json"/);
  verify.steps[verification].run=verify.steps[verification].run.replace(' --deployment="$RUNNER_TEMP/pages/pages-deployment.json"','');
  const verificationArtifact=verify.steps.splice(verification+1,1)[0];
  assert.equal(verificationArtifact.with.name,'sync-pages-verification');
  assert.equal(verificationArtifact.with['if-no-files-found'],'error');
  assert.deepEqual(verify.steps.splice(verification+1,1)[0],{
    name:'Release the publication fence after successful production verification',
    if:"needs.deploy.outputs.fenced == 'true'",
    env:fenceEnv,run:'node tools/auto-sync/publication-fence.cjs verified'
  });
  delete publisher.concurrency.queue;
  assert.deepEqual(publisher,expectedPublisher);
});
test('a single explicit Pages switch stops manual, automatic and recovery requests before contacting GAS',async()=>{
  const {publicationFence}=require('../tools/auto-sync/publication-fence.cjs');
  const {selectRecoveryTarget,recoveryAssetBinding}=require('../tools/auto-sync/recovery-target.cjs');
  const config=require('../tools/auto-sync/config.json');
  const fs=require('node:fs'),path=require('node:path');
  const root=path.resolve(__dirname,'..'),load=name=>fs.readFileSync(path.join(root,'.github/workflows',name),'utf8');
  const recovery=load('auto-sync-pages-migration.yml'),publisher=load('auto-sync-publish.yml');
  const switchCheck=/vars\.MUSDB_PAGES_DEPLOY_ENABLED == 'true'/;
  assert.match(recovery.slice(recovery.indexOf('  deploy:')),switchCheck);
  assert.match(recovery.slice(recovery.indexOf('  deploy:')),/inputs\.recovery_ticket != ''/);
  assert.match(recovery,/if: vars\.MUSDB_PAGES_DEPLOY_ENABLED == 'true' && steps\.baseline\.outputs\.allowed == 'true' && steps\.recovery\.outputs\.allowed == 'true'/);
  assert.match(publisher.slice(publisher.indexOf('  deploy:')),switchCheck);
  assert.match(publisher,/vars\.MUSDB_PAGES_DEPLOY_ENABLED == 'true' && steps\.freshness\.outputs\.allowed == 'true' &&\s+steps\.fence\.outputs\.acquired == 'true' && steps\.begin\.outputs\.allowed == 'true'/);
  const env={MUSDB_PUBLICATION_FENCE_ENABLED:'true',MUSDB_EVENT_PUBLICATION_ENABLED:'true',MUSDB_RUN_REF_PROTECTED:'true',
    GITHUB_REPOSITORY:config.repository,GITHUB_REPOSITORY_ID:config.signedReadiness.repositoryId,GITHUB_REF:'refs/heads/main',
    GITHUB_ACTOR_ID:'101',MUSDB_EVENT_ACTOR_ID:'101',
    GITHUB_RUN_ID:'1',GITHUB_RUN_ATTEMPT:'1',GITHUB_SHA:'1'.repeat(40),MUSDB_DIRECT_FENCE_KEY:'2'.repeat(64)};
  let calls=0;
  const fetch=async()=>{calls++;throw new Error('sentinel');};
  for (const [event,workflow,action] of [
    ['workflow_dispatch',config.publishWorkflowPath,'acquire'],
    ['workflow_dispatch',config.publishWorkflowPath,'begin'],
    ['workflow_run',config.publishWorkflowPath,'acquire'],
    ['workflow_run',config.publishWorkflowPath,'begin'],
    ['workflow_dispatch','.github/workflows/auto-sync-pages-migration.yml','baseline-begin']
  ]) {
    const context={...env,GITHUB_EVENT_NAME:event,GITHUB_WORKFLOW_REF:config.repository+'/'+workflow+'@refs/heads/main'};
    const target=selectRecoveryTarget('pages-44928928159');
    const payload=action==='baseline-begin'?{ticket:'3'.repeat(32),targetId:target.id,targetSha256:target.targetSha256,
      asset:recoveryAssetBinding(target)}:{};
    for(const value of [undefined,'false','TRUE'])await assert.rejects(publicationFence(action, {
      env:{...context,MUSDB_PAGES_DEPLOY_ENABLED:value},fetch,payload
    }),/Pages deployment disabled/);
    assert.equal(calls,0);
    await assert.rejects(publicationFence(action,{env:{...context,MUSDB_PAGES_DEPLOY_ENABLED:'true'},fetch,payload}),
      /PUBLICATION_FENCE_UNCONFIRMED/);
    assert.equal(calls,1);
    calls=0;
  }
});
test('post-upload freshness check precedes deployment and trial remains read-only',()=>{const root=path.resolve(__dirname,'..'),text=fs.readFileSync(path.join(root,'.github/workflow-templates/auto-sync-publish.yml'),'utf8'),trial=fs.readFileSync(path.join(root,'.github/workflow-templates/auto-sync-safety-trial.yml'),'utf8'),{yaml}=require(path.join(path.dirname(require.resolve('playwright/package.json')),'../playwright-core/lib/utilsBundle.js')),t=yaml.parse(trial);assert.ok(text.indexOf('id: freshness')>text.indexOf('actions/upload-pages-artifact@'));assert.match(text,/if: steps\.freshness\.outputs\.allowed == 'true'/);assert.match(trial,/contents: read/);assert.doesNotMatch(trial,/pages: write|id-token: write|actions: write|pull_request_target/);assert.ok(Object.hasOwn(t.on,'workflow_dispatch'));assert.deepEqual(t.on.pull_request.branches,['main']);assert.match(t.jobs.contracts.if,/head.repo.full_name == github.repository/);assert.match(t.jobs.contracts.if,/auto-sync-19-production-integration-20261121/);const active=path.join(root,'.github/workflows/auto-sync-safety-trial.yml');if(fs.existsSync(active))assert.equal(fs.readFileSync(active,'utf8').replace(/\r\n/g,'\n'),trial.replace(/\r\n/g,'\n'),'Approved trial promotion must preserve exact permissions and behavior');});

for (const outcome of ['NO_OP','CHECK','BLOCKED','FAIL']) test('monitor CLI records '+outcome+' using only unsigned reads',t=>{
  const cp=require('node:child_process');
  const root=path.resolve(__dirname,'..'),dir=f.folder(t);
  const configFile=path.join(root,'tools/auto-sync/config.json');
  const settings=require(configFile),localFingerprint=p.sourceFingerprint(root);
  const sourceSha=cp.execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
  const site=new URL(settings.siteUrl);
  const fixture=publicationFixture({runId:99,sourceSha,
    fingerprint:outcome==='CHECK'?(localFingerprint==='1'.repeat(64)?'2':'1').repeat(64):localFingerprint});
  const revisionUrl=new URL(settings.apiUrl);
  revisionUrl.searchParams.set('action','revision');
  const repo='https://api.github.com/repos/'+settings.repository;
  const replies=[
    ...Array.from({length:outcome==='FAIL'?4:1},()=>[revisionUrl.href,outcome==='FAIL'?503:200,{success:true,data:f.target}]),
    ...fixture.replies.map(([route,payload])=>{
      if(route.startsWith('/data/'))return [new URL(route,site).href,200,payload];
      const query=route.endsWith('/jobs')||route.endsWith('/artifacts')?'?per_page=100':'';
      return [repo+route+query,200,payload];
    }),
    [repo+'/actions/runs/99/artifacts?per_page=100',200,fixture.replies.find(([route])=>route.endsWith('/artifacts'))[1]],
    [repo+'/commits/main',200,{sha:sourceSha}]
  ];
  const preload=path.join(dir,'mock-fetch.cjs'),outputs=path.join(dir,'github-output');
  fs.writeFileSync(preload,`
    const assert=require('node:assert/strict');
    require(${JSON.stringify(configFile)}).enabled=true;
    const moduleUnderTest=require(${JSON.stringify(path.join(root,'tools/auto-sync/http.cjs'))});
    const original=moduleUnderTest.client,evidence=${JSON.stringify(fixture.evidence)};
    moduleUnderTest.client=(config,options)=>original(config,{...options,token:'fixture-reader',retryWait:async()=>{},
      decodeEvidence:({artifact})=>artifact.name==='sync-pages-request'?evidence:{...evidence,verification:'VERIFIED'}});
    const replies=${JSON.stringify(replies)};
    global.fetch=async (url,init)=>{
      assert.equal(init.method,'GET');
      assert.equal(init.body,undefined);
      const index=replies.findIndex(item=>item[0]===String(url));
      assert.ok(index>=0,'Unexpected extra network request');
      const [next]=replies.splice(index,1);
      return new Response(JSON.stringify(next[2]),{status:next[1]});
    };
  `);
  const env={...process.env,GITHUB_OUTPUT:outputs,GITHUB_RUN_ID:'100',GITHUB_RUN_NUMBER:'2',
    MUSDB_AUTO_SYNC_ENABLED:outcome==='BLOCKED'?'false':'true'};
  delete env.GITHUB_TOKEN;
  delete env.MUSDB_SYNC_SIGNING_KEY;
  const run=cp.spawnSync(process.execPath,['--require',preload,'tools/auto-sync/cli.cjs','monitor','--out='+dir],
    {cwd:root,env,encoding:'utf8',timeout:15000});
  assert.ifError(run.error);
  assert.equal(run.status,outcome==='FAIL'?1:0,run.stderr);
  const state=JSON.parse(fs.readFileSync(path.join(dir,'state.json')));
  const network=JSON.parse(fs.readFileSync(path.join(dir,'http-summary-monitor.json')));
  assert.deepEqual(network.signedChecks,[]);
  assert.equal(network.retries,outcome==='FAIL'?3:0);
  assert.equal(network.contentWrites,0);
  assert.equal(network.rawHttpBodiesSaved,false);
  assert.equal(network.reads.length,outcome==='BLOCKED'?0:outcome==='FAIL'?4:replies.length);
  const planFile=path.join(dir,'plan.json');
  if (outcome==='FAIL') {
    assert.equal(state.state,'failed');
    assert.match(state.error,/Read HTTP 503/);
    assert.deepEqual(network.reads.slice(0,3).map(row=>[row.status,row.httpStatus,row.delayMs]),
      [['RETRY',503,2000],['RETRY',503,4000],['RETRY',503,8000]]);
    assert.equal(network.reads.at(-1).status,'FAIL');
    assert.equal(fs.existsSync(planFile),false);
    assert.equal(fs.existsSync(outputs),false);
    return;
  }
  const actionsOutput=fs.readFileSync(outputs,'utf8');
  assert.match(actionsOutput,new RegExp('^decision='+outcome+'$','m'));
  if (outcome==='BLOCKED') {
    assert.equal(state.state,'blocked');
    assert.equal(state.reason,'ACTIVATION_DISABLED');
    assert.equal(fs.existsSync(planFile),false);
    return;
  }
  assert.equal(state.state,outcome==='NO_OP'?'published':'waiting');
  assert.equal(state.decision,outcome);
  const {planId,...plan}=JSON.parse(fs.readFileSync(planFile));
  assert.equal(planId,p.sha(JSON.stringify(plan)));
  assert.deepEqual(plan.target,f.target);
  assert.equal(plan.decision,outcome);
  assert.equal(plan.monitorRunId,100);
  assert.equal(Object.hasOwn(plan,'completionSha256'),false);
});

const {runTrial}=require('../.github/scripts/approval-only-trial.cjs');
const trialRepo='xenotopi/mus-song-database';
const trialWorkflow='.github/workflows/auto-sync-approval-only-trial.yml';
const trialEnvironment='musdb-pages-approval';
const trialOwner=311514545;
const trialSha='a'.repeat(40);
const trialEnv={
  GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_REPOSITORY:trialRepo,GITHUB_REPOSITORY_ID:'1318600615',
  GITHUB_REF:'refs/heads/main',GITHUB_REF_PROTECTED:'true',GITHUB_ACTOR_ID:String(trialOwner),
  GITHUB_RUN_ATTEMPT:'1',GITHUB_RUN_ID:'123456',GITHUB_SHA:trialSha,
  GITHUB_WORKFLOW_REF:trialRepo+'/'+trialWorkflow+'@refs/heads/main',GITHUB_TOKEN:'offline-test-token'
};
const trialRun='/actions/runs/'+trialEnv.GITHUB_RUN_ID;
const trialApprovals=trialRun+'/approvals';
const trialSettings='/environments/'+trialEnvironment;
const trialPolicies=trialSettings+'/deployment-branch-policies?per_page=100';
function trialFixture(){
  const repository={id:1318600615,full_name:trialRepo}, actor={id:trialOwner};
  const bodies={
    '/branches/main':{protected:true,commit:{sha:trialSha}},
    [trialSettings]:{name:trialEnvironment,id:17,can_admins_bypass:false,
      deployment_branch_policy:{custom_branch_policies:true,protected_branches:false},
      protection_rules:[{type:'required_reviewers',prevent_self_review:false,reviewers:[{type:'User',reviewer:actor}]}]},
    [trialPolicies]:{total_count:1,branch_policies:[{name:'main',type:'branch'}]},
    [trialRun]:{id:123456,run_attempt:1,head_sha:trialSha,head_branch:'main',event:'workflow_dispatch',
      path:trialWorkflow,repository,head_repository:repository,actor,triggering_actor:actor}
  };
  const requests=[], overrides=new Map();
  const fetcher=async(url,request)=>{
    assert.equal(request.method,'GET');
    assert.equal(request.redirect,'error');
    assert.equal(request.headers.authorization,'Bearer '+trialEnv.GITHUB_TOKEN);
    const base='https://api.github.com/repos/'+trialRepo;
    assert.ok(url.startsWith(base+'/'));
    const endpoint=url.slice(base.length);
    requests.push(endpoint);
    if(overrides.has(endpoint))return overrides.get(endpoint);
    assert.ok(Object.hasOwn(bodies,endpoint),'Unexpected test request');
    return Response.json(bodies[endpoint]);
  };
  return {bodies,requests,overrides,options:{env:trialEnv,fetcher}};
}

test('approval-only trial workflow is manual, sequential, and has no write permissions',()=>{
  const {yaml}=require(path.join(path.dirname(require.resolve('playwright/package.json')),'../playwright-core/lib/utilsBundle.js'));
  const doc=yaml.parse(fs.readFileSync(path.resolve(__dirname,'..',trialWorkflow),'utf8'));
  assert.equal(doc.name,'MUSDB approval-only safety trial');
  assert.deepEqual(doc.on,{workflow_dispatch:null});
  assert.deepEqual(doc.permissions,{});
  assert.deepEqual(Object.keys(doc.jobs),['prepare','approve','verify']);
  const {prepare,approve,verify}=doc.jobs;
  assert.equal(prepare.if,[
    "github.event_name == 'workflow_dispatch' &&",
    "github.repository == 'xenotopi/mus-song-database' && github.repository_id == '1318600615' &&",
    "github.ref == 'refs/heads/main' && github.ref_protected &&",
    "github.actor_id == '311514545' && github.run_attempt == '1'"
  ].join(' '));
  assert.deepEqual(approve,{
    needs:'prepare','runs-on':'ubuntu-24.04','timeout-minutes':5,environment:trialEnvironment,
    permissions:{},steps:[{run:'echo "Approval-only trial; no Pages request."'}]
  });
  assert.deepEqual(verify.needs,['prepare','approve']);
  assert.equal(verify.if,undefined);
  for(const [phase,job] of Object.entries({prepare,verify})){
    assert.deepEqual(job.permissions,{actions:'read',contents:'read'});
    assert.equal(job.environment,undefined);
    assert.equal(job.steps.length,2);
    assert.deepEqual(job.steps[0],{
      uses:'actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803',
      with:{'persist-credentials':false,'sparse-checkout':'.github/scripts/approval-only-trial.cjs',
        'sparse-checkout-cone-mode':false}
    });
    assert.deepEqual(job.steps[1].env,{GITHUB_TOKEN:'${{ github.token }}'});
    assert.equal(job.steps[1].run,'node .github/scripts/approval-only-trial.cjs '+phase);
  }
});

test('approval-only trial binds a distinct comment and reads only this protected-main Run',async()=>{
  const {bodies,requests,options}=trialFixture();
  const prepared=await runTrial('prepare',options);
  assert.equal(prepared.runId,trialEnv.GITHUB_RUN_ID);
  assert.match(prepared.comment,/^MUSDB approval-only trial [a-f0-9]{64}$/);
  assert.ok(!requests.some(x=>x.startsWith('/actions/runs/')));
  for(const vars of [{GITHUB_RUN_ID:'123457'},{GITHUB_SHA:'b'.repeat(40)}]){
    bodies['/branches/main'].commit.sha=vars.GITHUB_SHA||trialSha;
    const changed=await runTrial('prepare',{...options,env:{...trialEnv,...vars}});
    assert.notEqual(changed.comment,prepared.comment);
  }
  bodies['/branches/main'].commit.sha=trialSha;
  bodies[trialApprovals]=[{environments:[{name:trialEnvironment,id:17}],state:'approved',
    user:{id:trialOwner},comment:prepared.comment}];
  requests.length=0;
  assert.deepEqual(await runTrial('verify',options),{runId:trialEnv.GITHUB_RUN_ID,approval:'PASS'});
  assert.deepEqual([...requests].sort(),Object.keys(bodies).sort());
});

test('approval-only trial blocks unmatched workflow context before HTTP',async()=>{
  const {options,requests}=trialFixture();
  for(const [key,value] of Object.entries({
    GITHUB_EVENT_NAME:'push',GITHUB_REPOSITORY:'outside/repo',GITHUB_REPOSITORY_ID:'1',GITHUB_REF:'refs/tags/main',
    GITHUB_REF_PROTECTED:'false',GITHUB_ACTOR_ID:'1',GITHUB_RUN_ATTEMPT:'2',GITHUB_WORKFLOW_REF:'outside/other.yml',
    GITHUB_RUN_ID:'12/other',GITHUB_SHA:'invalid'
  })){
    await assert.rejects(runTrial('prepare',{...options,env:{...trialEnv,[key]:value}}),/TRIAL_CONTEXT_MISMATCH/);
  }
  assert.equal(requests.length,0);
});

test('approval-only trial stops on missing protections, changed main and unconfirmed API responses',async()=>{
  for(const phase of ['prepare','verify']){
    for(const [endpoint,response,pattern] of [
      [trialSettings,new Response(null,{status:404}),/ENVIRONMENT_HTTP_404/],
      [trialSettings,Response.json({id:17,name:trialEnvironment,protection_rules:[]}),/ENVIRONMENT_PROTECTION_MISMATCH/],
      ['/branches/main',Response.json({protected:true,commit:{sha:'b'.repeat(40)}}),/MAIN_CHANGED_OR_UNPROTECTED/],
      [trialPolicies,Response.json({total_count:2}),/ENVIRONMENT_BRANCH_POLICY_MISMATCH/]
    ]){
      const {options,overrides,requests}=trialFixture();
      overrides.set(endpoint,response);
      await assert.rejects(runTrial(phase,options),pattern);
      assert.ok(!requests.some(x=>x.startsWith('/actions/runs/')));
    }
  }
  for(const [response,pattern] of [
    [new Response(null,{status:403}),/APPROVAL_HISTORY_HTTP_403/],
    [new Response(null,{status:204}),/APPROVAL_HISTORY_HTTP_204/],
    [new Response('broken'),/APPROVAL_HISTORY_INVALID_JSON/],
    [Response.json({}),/APPROVAL_HISTORY_INVALID/]
  ]){
    const {overrides,options}=trialFixture();
    overrides.set(trialApprovals,response);
    await assert.rejects(runTrial('verify',options),pattern);
  }
});

test('approval-only trial rejects wrong Run identity, missing approvals and approval reuse',async()=>{
  const {bodies,options}=trialFixture();
  const {comment}=await runTrial('prepare',options);
  const review={environments:[{name:trialEnvironment,id:17}],state:'approved',user:{id:trialOwner},comment};
  for(const [history,pattern] of [
    [[],/EXPECTED_ONE_TRIAL_APPROVAL/],
    [[review,review],/EXPECTED_ONE_TRIAL_APPROVAL/],
    [[{...review,environments:[{name:'github-pages',id:17}]}],/EXPECTED_ONE_TRIAL_APPROVAL/],
    [[{...review,environments:[{name:trialEnvironment,id:18}]}],/TRIAL_APPROVAL_MISMATCH/],
    [[{...review,state:'rejected'}],/TRIAL_APPROVAL_MISMATCH/],
    [[{...review,user:{id:1}}],/TRIAL_APPROVAL_MISMATCH/],
    [[{...review,comment:comment+' '}],/TRIAL_APPROVAL_MISMATCH/],
    [[{...review,comment:'MUSDB publish '+comment.split(' ').at(-1)}],/TRIAL_APPROVAL_MISMATCH/]
  ]){
    bodies[trialApprovals]=history;
    await assert.rejects(runTrial('verify',options),pattern);
  }
  bodies[trialApprovals]=[review];
  const original=bodies[trialRun];
  for(const altered of [{id:123457},{head_sha:'b'.repeat(40)},{run_attempt:2},{actor:{id:1}},
    {triggering_actor:{id:1}},{repository:{id:1}},{head_branch:'other'},{path:'.github/workflows/other.yml'}]){
    bodies[trialRun]={...original,...altered};
    await assert.rejects(runTrial('verify',options),/RUN_IDENTITY_MISMATCH/);
  }
});

test('approval-only trial CLI fails with a fixed error and no approval output',()=>{
  const {spawnSync}=require('node:child_process');
  const file=path.resolve(__dirname,'../.github/scripts/approval-only-trial.cjs');
  const result=spawnSync(process.execPath,[file,'unknown'],{encoding:'utf8',timeout:10000});
  assert.equal(result.status,1);
  assert.equal(result.stdout,'');
  assert.equal(result.stderr.trim(),'APPROVAL_ONLY_TRIAL_FAIL TRIAL_PHASE_INVALID');
});
