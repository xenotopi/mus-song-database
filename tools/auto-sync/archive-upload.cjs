'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const https = require('node:https');
const {createHash} = require('node:crypto');
const {Readable, Transform, Writable} = require('node:stream');
const {pipeline} = require('node:stream/promises');
const {repository} = require('./config.json');

const maxZip = 1024 ** 3;
const types = {'site.zip':'application/zip','publication-proof.json':'application/json'};
const maxProof = 256 * 1024;

async function fileDigest(filename, limit=maxZip) {
  const stat = fs.lstatSync(filename);
  assert.ok(stat.isFile() && stat.size > 0 && stat.size <= limit, 'Invalid archive file');
  const hash = createHash('sha256');
  let size = 0;
  await pipeline(fs.createReadStream(filename),new Writable({write(chunk,_encoding,done) {
    size += chunk.length;
    if(size > stat.size)return done(new Error('Archive changed during hashing'));
    hash.update(chunk);
    done();
  }}));
  assert.equal(size,stat.size,'Archive changed during hashing');
  return {size,sha256:hash.digest('hex')};
}

function uploadEndpoint(repo, release, name) {
  assert.equal(repo,repository,'Unexpected archive repository');
  assert.ok(Number.isSafeInteger(release?.id) && release.id > 0 && Object.hasOwn(types,name),'Invalid upload identity');
  const expected = 'https://uploads.github.com/repos/'+repository+'/releases/'+release.id+'/assets';
  assert.equal(release.upload_url,expected+'{?name,label}','Release upload endpoint changed');
  const url = new URL(expected);
  url.searchParams.set('name',name);
  return url;
}

async function uploadAsset({repo,release,asset,token,request=https.request,timeoutMs=120000}) {
  const {name,size,sha256,filename,bytes}=asset;
  const url=uploadEndpoint(repo,release,name);
  assert.ok(typeof token==='string' && /^[!-~]+$/.test(token),'Release writer credential unavailable');
  assert.ok(Number.isSafeInteger(size) && size>0 && size<=(name==='site.zip'?maxZip:maxProof) &&
    /^[a-f0-9]{64}$/.test(sha256),'Invalid shipment size or digest');
  assert.ok(filename ? !bytes && fs.lstatSync(filename).isFile() && fs.statSync(filename).size===size :
    Buffer.isBuffer(bytes) && bytes.length===size,'Asset Content-Length mismatch');
  const signal=AbortSignal.timeout(timeoutMs);
  const hash=createHash('sha256');
  let sent=0;
  const meter=new Transform({transform(chunk,_encoding,done){
    sent+=chunk.length;
    if(sent>size)return done(new Error('Asset exceeded Content-Length'));
    hash.update(chunk);
    done(null,chunk);
  },flush(done) {
    if(sent!==size || hash.digest('hex')!==sha256)return done(new Error('Asset bytes changed during upload'));
    done();
  }});
  let req;
  const result=new Promise((resolve,reject)=>{
    req=request(url,{method:'POST',signal,headers:{'Content-Length':size,'Content-Type':types[name],
      Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2026-03-10',
      'User-Agent':'MUSDB-publication-archive'}},async response=>{
      try {
        assert.equal(response.statusCode,201,'Asset upload HTTP '+response.statusCode);
        let size=0;
        const chunks=[];
        for await(const chunk of response){
          size+=chunk.length;
          assert.ok(size<=maxProof,'Oversized Asset receipt');
          chunks.push(chunk);
        }
        const receipt=JSON.parse(Buffer.concat(chunks).toString('utf8'));
        assert.ok(Number.isSafeInteger(receipt.id) && receipt.id>0 && receipt.name===name && receipt.state==='uploaded' &&
          receipt.size===asset.size && receipt.digest==='sha256:'+sha256,'Asset upload receipt mismatch');
        resolve(receipt);
      } catch(error) { response.destroy(); reject(error); }
    });
    req.on('error',reject);
  });
  try {
    const input=filename?fs.createReadStream(filename):Readable.from([bytes]);
    const [receipt]=await Promise.all([result,pipeline(input,meter,req,{signal})]);
    return receipt;
  } finally { req?.destroy(); }
}

module.exports={fileDigest,uploadAsset};
