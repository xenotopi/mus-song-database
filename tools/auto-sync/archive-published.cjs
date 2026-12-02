'use strict';

const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const {sha}=require('./policy.cjs');
const {client}=require('./http.cjs');
const {inspectZip}=require('./public-archive-zip.cjs');
const {uploadAsset,fileDigest}=require('./archive-upload.cjs');
const {readReleaseZip}=require('./archive-readback.cjs');
const {archiveTag,archiveBinding,signArchive,verifyArchive,collectArchiveProof,archiveReleaseBody,assetMatches,assetBytesMatch,
  proofName,maxZip}=require('./publication-archive.cjs');

const draftBody='Verified public Pages recovery package and signed publication evidence.';
const json=value=>Buffer.from(JSON.stringify(value));
const memoryJournal=()=>{let value;return {read:()=>value,write:next=>{value=structuredClone(next);}};};

function siteBinding(site) {
  const files=new Map(site.rows.map(row=>[row.path,row.sha256]));
  assert.equal(files.size,site.rows.length,'Duplicate archive inventory path');
  const binding=archiveBinding(site.release,files.get('data/sync-release.json'));
  assert.equal(files.get('data/sync-files.json'),binding.inventorySha256);
  assert.equal(files.get('data/current.json'),binding.currentSha256);
  assert.equal(files.get('data/snapshots/'+binding.target.outputRevision+'/manifest.json'),binding.snapshotManifestSha256);
  return binding;
}

async function storeArchive({http,writer,config,zip,site,privateKey,journal=memoryJournal(),now=Date.now}){
  assert.ok(zip && zip.size>0 && zip.size<=maxZip && /^[a-f0-9]{64}$/.test(zip.sha256),'Invalid site archive');
  const binding=siteBinding(site);
  const published=await http.published();
  assert.ok(published.verified && published.release,'Current publication is unverified');
  assert.deepEqual(binding,archiveBinding(published.release,published.receiptEntry.sha256),'ZIP differs from current publication');
  const tag=archiveTag(binding.runId);
  const expected={tag,binding,size:zip.size,sha256:zip.sha256,paths:site.rows.length};
  let state=journal.read();
  if(state)assert.deepEqual(state.expected,expected,'Different Run or ZIP in archive checkpoint');
  const advance=(stage,fields={})=>{
    state={...state,...fields,expected,stage};
    journal.write(state);
  };
  let release=await writer.find(tag);
  const verified=async()=>{
    const saved=await http.publicationArchive(binding,{readZip:true});
    assert.ok(saved.releaseId===release.id && saved.zip.size===zip.size && saved.zip.sha256===zip.sha256 && saved.paths===expected.paths,
      'Published Release differs from input');
    if(state?.proof)assert.deepEqual(saved,state.proof.proof,'Published Release differs from checkpoint');
    advance('VERIFIED',{releaseId:release.id});
    return {runId:binding.runId,releaseId:release.id,assetId:saved.zip.id,sha256:zip.sha256};
  };
  if(release?.draft===false){
    if(state)assert.equal(release.id,state.releaseId,'Published Release ID changed');
    return verified();
  }
  const draftProof=await collectArchiveProof({http,config,binding,paths:expected.paths,releaseId:1,
    zip:{name:'site.zip',size:zip.size,sha256:zip.sha256,id:1},now});
  signArchive(draftProof,config,privateKey);
  const current=await http.published();
  assert.ok(current.verified && current.receiptEntry.sha256===binding.receiptSha256,'Publication changed during archive verification');
  if(!release){
    assert.ok(!state,'Missing or unconfirmed Release from prior attempt');
    await writer.assertTagUnused(tag);
    advance('CREATING');
    release=await writer.createDraft(tag,binding.sourceSha);
    assert.ok(Number.isSafeInteger(release?.id) && release.id>0 && release.tag_name===tag && release.draft===true &&
      release.prerelease===true && release.target_commitish===binding.sourceSha && release.body===draftBody &&
      release.assets?.length===0,'Unexpected created Release');
    advance('DRAFT',{releaseId:release.id});
  }
  assert.ok(state?.releaseId===release.id && release.draft===true && release.prerelease===true && release.tag_name===tag &&
    release.target_commitish===binding.sourceSha && release.body===draftBody && Array.isArray(release.assets) &&
    ['DRAFT','ZIP_PENDING','ZIP','PROOF_PENDING','PROOF','READBACK','PUBLISH_PENDING'].includes(state.stage),
  'Unconfirmed or changed archive draft');
  const names=release.assets.map(asset=>asset.name);
  assert.ok(new Set(names).size===names.length && names.every(name=>['site.zip',proofName].includes(name)) &&
    (!names.includes(proofName) || names.includes('site.zip')),'Unexpected draft Assets');
  async function ensureAsset(asset,pending,field,prior){
    let existing=release.assets.find(entry=>entry.name===asset.name);
    if(existing){
      assert.ok(state.stage!==prior && Number.isSafeInteger(existing.id) && existing.id>0,'Unapproved same-name Asset');
      if(state[field])assert.equal(existing.id,state[field],'Archive Asset ID changed');
    } else {
      assert.equal(state.stage,prior,'Asset missing after a prior upload attempt');
      advance(pending);
      existing=await writer.upload(release,asset);
    }
    const recorded={id:existing.id,name:asset.name,size:asset.size,sha256:asset.sha256};
    assetMatches(existing,recorded);
    return recorded;
  }
  const zipBinding=await ensureAsset({...zip,name:'site.zip'},'ZIP_PENDING','zipId','DRAFT');
  if(state.stage==='ZIP_PENDING')advance('ZIP',{zipId:zipBinding.id});
  const restored=await writer.readZip(zipBinding);
  assert.deepEqual(siteBinding(restored),binding,'Draft ZIP readback differs from publication');
  assert.equal(restored.rows.length,expected.paths,'Draft ZIP inventory differs');
  let envelope=state.proof;
  if(!envelope)envelope=signArchive({...draftProof,releaseId:release.id,zip:zipBinding},config,privateKey);
  const proof=verifyArchive(envelope,binding,config);
  assert.equal(proof.releaseId,release.id,'Archive proof belongs to a different draft');
  assert.deepEqual(proof.zip,zipBinding,'Archive proof binds a different ZIP');
  const bytes=json(envelope);
  // Retain the exact proof before any request that could leave a named Asset.
  if(state.stage==='ZIP')advance('ZIP',{proof:envelope});
  const proofBinding=await ensureAsset({name:proofName,size:bytes.length,sha256:sha(bytes),bytes},
    'PROOF_PENDING','proofId','ZIP');
  if(state.stage==='PROOF_PENDING')advance('PROOF',{proofId:proofBinding.id});
  assert.notEqual(proofBinding.id,zipBinding.id,'ZIP and proof share an Asset ID');
  assetBytesMatch(await writer.download(proofBinding.id,proofBinding.size),proofBinding);
  assert.notEqual(state.stage,'PUBLISH_PENDING','Previous publish response unconfirmed');
  const body=archiveReleaseBody(proof,proofBinding,config,privateKey);
  assert.equal(JSON.parse(body.slice(body.indexOf('\n\n')+2)).keyId,envelope.keyId,'Signer changed during incomplete archive');
  advance('READBACK');
  release=await writer.find(tag);
  assert.ok(release?.id===state.releaseId && release.draft===true && release.prerelease===true && release.body===draftBody &&
    release.tag_name===tag && release.target_commitish===binding.sourceSha && release.assets?.length===2,'Draft changed before publication');
  for(const asset of [zipBinding,proofBinding])assetMatches(release.assets.find(entry=>entry.id===asset.id),asset);
  advance('PUBLISH_PENDING');
  await writer.publish(release.id,body);
  advance('PUBLISHED');
  return verified();
}

function releaseWriter(config,token) {
  const base='repos/'+config.repository;
  const env={PATH:process.env.PATH,Path:process.env.Path,SystemRoot:process.env.SystemRoot,GH_HOST:'github.com',
    GH_TOKEN:token,GH_DEBUG:'',GH_PROMPT_DISABLED:'1',GH_NO_UPDATE_NOTIFIER:'1'};
  function gh(endpoint,method='GET',input,headers=[],maxBuffer=4*1024*1024,flags=[]){
    const request=['api','--hostname','github.com','--method',method,endpoint,...flags,...headers.flatMap(header=>['-H',header])];
    if(input)request.push('--input','-');
    return execFileSync('gh',request,{input,env,maxBuffer,timeout:120_000,windowsHide:true,stdio:['pipe','pipe','ignore']});
  }
  function request(endpoint,method,payload){
    return JSON.parse(gh(base+endpoint,method,payload&&json(payload)));
  }
  return {
    find(tag){
      const pages=JSON.parse(gh(base+'/releases?per_page=100','GET',null,[],20*1024*1024,['--paginate','--slurp']));
      assert.ok(Array.isArray(pages) && pages.every(Array.isArray),'Release inventory incomplete');
      const matches=pages.flat().filter(release=>release.tag_name===tag);
      assert.ok(matches.length<=1,'Ambiguous Release identity');
      return matches[0];
    },
    assertTagUnused(tag){
      const refs=request('/git/matching-refs/tags/'+tag,'GET');
      assert.ok(Array.isArray(refs) && !refs.some(ref=>ref.ref==='refs/tags/'+tag),'Archive tag already exists');
    },
    createDraft:(tag,sourceSha)=>request('/releases','POST',{tag_name:tag,target_commitish:sourceSha,name:tag,
      body:draftBody,draft:true,prerelease:true}),
    upload:(release,asset)=>uploadAsset({repo:config.repository,release,asset,token}),
    download:(id,limit)=>gh(base+'/releases/assets/'+id,'GET',null,['Accept: application/octet-stream'],limit+1),
    readZip:zip=>readReleaseZip({repo:config.repository,token,zip}),
    publish:(id,body)=>request('/releases/'+id,'PATCH',{draft:false,prerelease:true,make_latest:'false',body})
  };
}

async function main(){
  const [mode,filename,checkpoint]=process.argv.slice(2);
  assert.ok(process.argv.length===5 && mode==='--store-verified-publication' && filename && checkpoint,'Explicit archive mode and checkpoint required');
  const config=require('./config.json');
  const keyPath=process.env.MUSDB_ARCHIVE_SIGNING_KEY_FILE,token=process.env.MUSDB_ARCHIVE_WRITER_TOKEN;
  assert.ok(process.env.GITHUB_TOKEN && keyPath && token,'Dedicated reader and writer credentials are required');
  delete process.env.MUSDB_ARCHIVE_WRITER_TOKEN;
  delete process.env.MUSDB_ARCHIVE_SIGNING_KEY_FILE;
  const statePath=path.resolve(checkpoint);
  assert.notEqual(statePath,path.resolve(filename),'Archive and checkpoint must be distinct');
  assert.notEqual(statePath,path.resolve(keyPath),'Key and checkpoint must be distinct');
  const lockPath=statePath+'.lock';
  const lock=fs.openSync(lockPath,'wx',0o600);
  try {
    const journal={
      read:()=>fs.existsSync(statePath)?JSON.parse(fs.readFileSync(statePath,'utf8')):null,
      write:value=>{
        const next=statePath+'.next';
        fs.writeFileSync(next,json(value),{flag:'wx',mode:0o600});
        fs.renameSync(next,statePath);
      }
    };
    const directory=fs.mkdtempSync(path.join(os.tmpdir(),'musdb-archive-input-'));
    try {
      const stat=fs.lstatSync(filename);
      assert.ok(stat.isFile() && stat.size>0 && stat.size<=maxZip,'Invalid archive input size');
      const archive=path.join(directory,'site.zip');
      fs.copyFileSync(filename,archive,fs.constants.COPYFILE_EXCL);
      const zip={...(await fileDigest(archive)),filename:archive};
      const result=await storeArchive({config,site:inspectZip(archive),zip,http:client(config),journal,
        writer:releaseWriter(config,token),privateKey:fs.readFileSync(keyPath)});
      console.log(JSON.stringify({status:'PASS',...result}));
    } finally { fs.rmSync(directory,{recursive:true,force:true}); }
  } finally {
    fs.closeSync(lock);
    fs.unlinkSync(lockPath);
  }
}

if(require.main===module)main().catch(error=>{
  const status=/^Asset upload HTTP (\d{3})$/.exec(error.message)?.[1];
  console.error('BLOCKED: archive not independently verified'+(status?' (Asset HTTP '+status+')':''));
  process.exitCode=1;
});
module.exports={storeArchive,inspectZip,memoryJournal};
