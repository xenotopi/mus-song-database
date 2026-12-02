'use strict';
const assert=require('node:assert/strict');
const {sha,revisions}=require('./policy.cjs');
const {makeReadinessReader}=require('./readiness-client.cjs');
const {makeEvidenceReader,verifiedPredecessor,verifiedPublication}=require('./pages-evidence.cjs');
function client(config,{fetch=global.fetch,record=()=>{},recordSigned=()=>{},token=process.env.GITHUB_TOKEN,env=process.env,signingKey,decodeEvidence}={}){
 const api=new URL(config.apiUrl),site=new URL(config.siteUrl);assert.equal(api.protocol,'https:');assert.equal(api.hostname,'script.google.com');assert.equal(site.origin,'https://mus-song-db.com');
 async function get(url,{allow404=false,maxBytes=4*1024*1024}={}){const u=new URL(url),gas=u.hostname==='script.google.com',github=u.origin==='https://api.github.com';assert.ok(u.protocol==='https:'&&!u.username&&!u.password);assert.ok(u.origin===site.origin||github||gas);if(gas){assert.equal(u.origin+u.pathname,api.origin+api.pathname);assert.equal(u.searchParams.get('action'),'revision');}if(github)assert.ok(u.pathname.startsWith('/repos/'+config.repository+'/'));const headers={accept:'application/json','cache-control':'no-cache'};if(github&&token)headers.authorization='Bearer '+token;
  const begin=Date.now();try{const r=await fetch(u,{method:'GET',headers,signal:AbortSignal.timeout(30000)});if(r.url){const final=new URL(r.url);assert.ok(gas?['script.google.com','script.googleusercontent.com'].includes(final.hostname):final.origin===u.origin,'Unexpected redirect');}if(allow404&&r.status===404){record({host:u.hostname,path:u.pathname,status:404,ms:Date.now()-begin});return null;}assert.equal(r.status,200,'Read HTTP '+r.status);assert.ok(Number(r.headers.get('content-length')||0)<=maxBytes,'Oversized response');const chunks=[];let size=0;for await(const chunk of r.body){size+=chunk.length;assert.ok(size<=maxBytes,'Oversized response body');chunks.push(chunk);}const bytes=Buffer.concat(chunks);record({host:u.hostname,path:u.pathname,status:200,bytes:bytes.length,sha256:sha(bytes),ms:Date.now()-begin});return{bytes,json:()=>JSON.parse(bytes.toString('utf8'))};}catch(e){record({host:u.hostname,path:u.pathname,status:'FAIL',error:e.message,ms:Date.now()-begin,retries:0});throw e;}}
 const gh=(path,options)=>get('https://api.github.com/repos/'+config.repository+path,options);
 const runEvidence=makeEvidenceReader({gh,config,token,decode:decodeEvidence});
 async function latest(){const u=new URL(api);u.searchParams.set('action','revision');const p=(await get(u,{maxBytes:16384})).json();assert.equal(p.success,true);const pair=revisions(p.data);return{...pair,readiness:null};}
 async function mainSha(){const p=(await gh('/commits/'+config.branch)).json();assert.match(p.sha,/^[a-f0-9]{40}$/);return p.sha;}
 async function published(){
  const currentResponse=await get(new URL('data/current.json',site),{maxBytes:16384});
  const current=currentResponse.json(),pair=revisions(current);
  assert.equal(current.revision,pair.outputRevision);
  assert.equal(current.manifest,'./'+pair.outputRevision+'/manifest.json');
  const manifestResponse=await get(new URL('data/snapshots/'+pair.outputRevision+'/manifest.json',site));
  const manifest=manifestResponse.json();
  assert.equal(manifest.revision||manifest.outputRevision,pair.outputRevision);
  assert.equal(manifest.dataRevision,pair.dataRevision);
  const markerResponse=await get(new URL('data/sync-release.json',site),{allow404:true,maxBytes:32768});
  if(!markerResponse)return{...pair,verified:false,bootstrap:true,fingerprint:null,snapshotManifestSha256:sha(manifestResponse.bytes)};
  const release=markerResponse.json();
  assert.equal(release.schemaVersion,1);
  assert.equal(release.currentSha256,sha(currentResponse.bytes));
  assert.equal(release.snapshotManifestSha256,sha(manifestResponse.bytes));
  assert.deepEqual(revisions(release),pair);
  assert.match(release.sourceSha,/^[a-f0-9]{40}$/);
  assert.match(release.fingerprint,/^[a-f0-9]{64}$/);
  assert.ok(Number.isSafeInteger(release.runId)&&release.runId>0);
  const [runResponse,inventory]=await Promise.all([gh('/actions/runs/'+release.runId),get(new URL('data/sync-files.json',site))]);
  const run=runResponse.json();
  assert.equal(sha(inventory.bytes),release.filesManifestSha256,'Public file inventory changed');
  const receiptSha256=sha(markerResponse.bytes);
  const verified=await verifiedPublication({http:{gh,runEvidence},release,receiptSha256,run,config});
  const lastVerified=await verifiedPredecessor({gh,runEvidence},release.previousVerified,run.id,config);
  return {...pair,fingerprint:release.fingerprint,runId:run.id,runNumber:run.run_number,runState:run.conclusion||run.status,
    verified,publishedAt:run.updated_at,release,lastVerified,snapshotManifest:manifest,
    receiptEntry:{path:'data/sync-release.json',bytes:markerResponse.bytes.length,sha256:receiptSha256}};
 }
 async function lastFailure(){const response=await get('https://api.github.com/repos/'+config.repository+'/actions/workflows/'+encodeURIComponent(config.publishWorkflowPath.split('/').at(-1))+'/runs?branch='+encodeURIComponent(config.branch)+'&status=failure&per_page=1',{allow404:true});return response?.json().workflow_runs?.[0]||null;}
 const readReadiness=makeReadinessReader({config,env,signingKey,fetch,record:recordSigned});
 return{get,gh,latest,mainSha,published,lastFailure,readReadiness,runEvidence};
}
module.exports={client};
