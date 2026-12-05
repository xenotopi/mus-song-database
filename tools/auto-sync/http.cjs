'use strict';
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const {setTimeout:wait}=require('node:timers/promises');
const {sha,revisions}=require('./policy.cjs');
const {makeReadinessReader}=require('./readiness-client.cjs');
const {makeEvidenceReader,verifiedPredecessor,verifiedPublication,verifiedReviewedRestoration}=require('./pages-evidence.cjs');
const {archiveBinding,loadArchive,confirmArchiveHistory,maxZip}=require('./publication-archive.cjs');
const {readReleaseZip}=require('./archive-readback.cjs');
const retryDelays=[2000,4000,8000];
const transientCodes=new Set(['EAI_AGAIN','ECONNRESET','EPIPE','ETIMEDOUT','UND_ERR_SOCKET','UND_ERR_CONNECT_TIMEOUT',
 'UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT']);
const otherCodes=new Set(['ENOTFOUND','ECONNREFUSED','ENETUNREACH','EHOSTUNREACH','CERT_HAS_EXPIRED','SELF_SIGNED_CERT_IN_CHAIN',
 'DEPTH_ZERO_SELF_SIGNED_CERT','UNABLE_TO_VERIFY_LEAF_SIGNATURE','ERR_TLS_CERT_ALTNAME_INVALID','UND_ERR_INVALID_ARG',
 'UND_ERR_CONTENT_LENGTH_MISMATCH','ERR_STREAM_PREMATURE_CLOSE']);

function transportError(error){
 const cause=error?.cause??error;
 const codes=Array.isArray(cause?.errors)?cause.errors.map(item=>item?.code):[cause?.code];
 const temporary=codes.length>0&&codes.every(code=>transientCodes.has(code));
 const code=error?.name==='TimeoutError'?'TIMEOUT':error?.name==='AbortError'?'ABORTED':
  codes.map(value=>transientCodes.has(value)||otherCodes.has(value)?value:'UNKNOWN').filter((value,i,all)=>all.indexOf(value)===i).join(',')||'UNKNOWN';
 return Object.assign(new Error('GET transport failed ('+code+')'),{transportCode:code,temporary});
}

async function responseBytes(response,maxBytes){
 assert.ok(Number(response.headers.get('content-length')||0)<=maxBytes,'Oversized response');
 const chunks=[];
 let size=0;
 try{
  for await(const chunk of response.body){
   size+=chunk.length;
   assert.ok(size<=maxBytes,'Oversized response body');
   chunks.push(chunk);
  }
 }catch(error){
  if(error instanceof assert.AssertionError)throw error;
  throw transportError(error);
 }
 return Buffer.concat(chunks);
}

function client(config,{fetch=global.fetch,record=()=>{},recordSigned=()=>{},token=process.env.GITHUB_TOKEN,env=process.env,
 signingKey,decodeEvidence,downloadReleaseAsset,retryGet=false,getDeadline=()=>Infinity,retryWait=wait}={}){
 const api=new URL(config.apiUrl),site=new URL(config.siteUrl);assert.equal(api.protocol,'https:');assert.equal(api.hostname,'script.google.com');assert.equal(site.origin,'https://mus-song-db.com');
 async function get(url,{allow404=false,allow410=false,maxBytes=4*1024*1024}={}){
  const u=new URL(url),gas=u.hostname==='script.google.com',github=u.origin==='https://api.github.com';
  assert.ok(u.protocol==='https:'&&!u.username&&!u.password);
  assert.ok(u.origin===site.origin||github||gas);
  if(gas){assert.equal(u.origin+u.pathname,api.origin+api.pathname);assert.equal(u.searchParams.get('action'),'revision');}
  if(github)assert.ok(u.pathname.startsWith('/repos/'+config.repository+'/'));
  const headers={accept:'application/json','cache-control':'no-cache'};
  if(github&&token)headers.authorization='Bearer '+token;
  const begin=Date.now(),deadline=Math.min(begin+30_000,getDeadline());
  const location={host:u.hostname,path:u.pathname};
  const signal=AbortSignal.timeout(Math.max(0,deadline-begin));
  let retries=0;
  const report=(status,details={})=>record({...location,status,...details,ms:Date.now()-begin,retries});
  async function readOnce(){
   let response;
   try{
    try{response=await fetch(u,{method:'GET',headers,signal});}catch(error){throw transportError(error);}
    if(response.url){
     const final=new URL(response.url);
     assert.ok(gas?['script.google.com','script.googleusercontent.com'].includes(final.hostname):final.origin===u.origin,'Unexpected redirect');
    }
    if((allow404&&response.status===404)||(allow410&&response.status===410)){
     report(response.status);
     return null;
    }
    assert.equal(response.status,200,'Read HTTP '+response.status);
    const bytes=await responseBytes(response,maxBytes);
    report(200,{bytes:bytes.length,sha256:sha(bytes)});
    return{bytes,json:()=>JSON.parse(bytes.toString('utf8'))};
   }finally{
    if(response?.body&&!response.bodyUsed)await response.body.cancel().catch(()=>{});
   }
  }
  try{
   while(!signal.aborted&&Date.now()<deadline){
    try{return await readOnce();}catch(error){
     const http503=error instanceof assert.AssertionError&&error.actual===503&&error.expected===200&&
      error.message.split('\n',1)[0]==='Read HTTP 503';
     const delayMs=retryDelays[retries];
     if(!retryGet||!(http503||error.temporary)||delayMs===undefined||signal.aborted||Date.now()+delayMs>=deadline)throw error;
     await retryWait(delayMs,undefined,{signal});
     if(signal.aborted||Date.now()>=deadline)throw error;
     retries++;
     report('RETRY',{delayMs,...(http503?{httpStatus:503}:{transportCode:error.transportCode})});
    }
   }
   throw new Error('GET deadline exceeded');
  }catch(error){
   report('FAIL',{error:error.message.split('\n',1)[0],...(error.transportCode?{transportCode:error.transportCode}:{})});
   throw error;
  }
 }
 const gh=(path,options)=>get('https://api.github.com/repos/'+config.repository+path,options);
 const runEvidence=makeEvidenceReader({gh,config,token,decode:decodeEvidence});
 async function releaseAsset(id,limit){
  assert.ok(token && Number.isSafeInteger(id) && id>0 && Number.isSafeInteger(limit) && limit>0 && limit<=maxZip,
    'Invalid Release Asset download');
  if(downloadReleaseAsset)return downloadReleaseAsset(id,limit);
  return execFileSync('gh',['api','--method','GET','/repos/'+config.repository+'/releases/assets/'+id,
   '-H','Accept: application/octet-stream'],{maxBuffer:limit+1,timeout:120_000,windowsHide:true,
   env:{...process.env,GH_TOKEN:token,GH_DEBUG:'',GH_PROMPT_DISABLED:'1'}});
 }
 async function verifyArchiveZip(zip,proof){
  if(downloadReleaseAsset){
   const bytes=await releaseAsset(zip.id,zip.size);
   assert.ok(bytes.length===zip.size && sha(bytes)===zip.sha256,'Release Asset SHA256 or size mismatch');
   return;
  }
  const site=await readReleaseZip({repo:config.repository,token,zip});
  const rows=new Map(site.rows.map(row=>[row.path,row.sha256]));
  if(proof){
   const binding=archiveBinding(site.release,rows.get('data/sync-release.json'));
   assert.deepEqual(binding,proof.binding,'ZIP release binding changed');
   assert.equal(rows.size,proof.paths,'ZIP inventory count changed');
   assert.equal(rows.get('data/current.json'),binding.currentSha256,'ZIP current SHA256 changed');
   assert.equal(rows.get('data/snapshots/'+binding.target.outputRevision+'/manifest.json'),binding.snapshotManifestSha256,'ZIP manifest SHA256 changed');
  }
  return site;
 }
 async function publicationArchive(expected,{readZip=false,withIdentity=false}={}){
  const http={gh,runEvidence,releaseAsset,verifyArchiveZip};
  const result=await loadArchive({http,config,expected,readZip,withIdentity});
  const historicalPagesStatus=await confirmArchiveHistory(http,withIdentity?result.proof:result,config);
  return withIdentity?{...result,historicalPagesStatus}:result;
 }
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
  const [runResponse,inventory]=await Promise.all([gh('/actions/runs/'+release.runId,{allow404:true,allow410:true}),get(new URL('data/sync-files.json',site))]);
  let run=runResponse?.json();
  assert.equal(sha(inventory.bytes),release.filesManifestSha256,'Public file inventory changed');
  const receiptSha256=sha(markerResponse.bytes);
  let verified=Boolean(run && await verifiedPublication({http:{gh,runEvidence},release,receiptSha256,run,config}));
  let restoredAt;
  if(!verified && (config.publicationArchivePublicKey || config.publicationArchiveKeys) && run?.conclusion==='success') {
   try {
    const {proof,historicalPagesStatus}=await publicationArchive(archiveBinding(release,receiptSha256),{readZip:true,withIdentity:true});
    if(historicalPagesStatus==='')restoredAt=await verifiedReviewedRestoration({gh,runEvidence},proof,config);
    if(historicalPagesStatus==='succeed' || restoredAt){
     run=proof.run;
     verified=true;
    }
   } catch {
    // A missing or conflicting archive cannot turn an unverified run into a baseline.
   }
  }
  const previous=release.previousVerified;
  let lastVerified=await verifiedPredecessor({gh,runEvidence},previous,release.runId,config);
  if(!lastVerified && (config.publicationArchivePublicKey || config.publicationArchiveKeys) && Number.isSafeInteger(previous?.runId) && previous.runId<release.runId){
   try {
    const proof=await publicationArchive({runId:previous.runId,sourceSha:previous.sourceSha,target:revisions(previous)});
    assert.equal(proof.binding.fingerprint,previous.fingerprint);
    lastVerified={...previous,verified:true};
   } catch {
    // Keep this predecessor unavailable.
   }
  }
  return {...pair,fingerprint:release.fingerprint,runId:release.runId,runNumber:run?.run_number,runState:run?.conclusion||run?.status,
    verified,publishedAt:restoredAt||run?.updated_at,release,lastVerified,snapshotManifest:manifest,
    receiptEntry:{path:'data/sync-release.json',bytes:markerResponse.bytes.length,sha256:receiptSha256}};
 }
 async function lastFailure(){const response=await get('https://api.github.com/repos/'+config.repository+'/actions/workflows/'+encodeURIComponent(config.publishWorkflowPath.split('/').at(-1))+'/runs?branch='+encodeURIComponent(config.branch)+'&status=failure&per_page=1',{allow404:true});return response?.json().workflow_runs?.[0]||null;}
 const readReadiness=makeReadinessReader({config,env,signingKey,fetch,record:recordSigned});
 return{get,gh,latest,mainSha,published,lastFailure,readReadiness,runEvidence,releaseAsset,publicationArchive,verifyArchiveZip};
}
module.exports={client};
