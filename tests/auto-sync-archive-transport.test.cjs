'use strict';

const assert=require('node:assert/strict');
const http=require('node:http');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {once}=require('node:events');
const {test}=require('node:test');
const {repository}=require('../tools/auto-sync/config.json');
const {sha}=require('../tools/auto-sync/policy.cjs');
const {fileDigest,uploadAsset}=require('../tools/auto-sync/archive-upload.cjs');
const {inspectPublicFile}=require('../tools/auto-sync/public-archive-zip.cjs');

const release={id:123,upload_url:'https://uploads.github.com/repos/'+repository+'/releases/123/assets{?name,label}'};
const zipBytes=Buffer.concat([Buffer.from([0,255,80,75,13,10,0]),Buffer.alloc(4092,169)]);
const asset={name:'site.zip',size:zipBytes.length,sha256:sha(zipBytes),bytes:zipBytes};

test('Release ZIP readback isolates gh state and removes its working directory on success or rejection',async t=>{
  const childProcess=require('node:child_process');
  const {spawn}=childProcess;
  const directories=[];
  const fixture=`const fs=require('node:fs');
    fs.mkdirSync('.local/state',{recursive:true});
    process.stdout.write(Buffer.from(process.argv[1],'hex'));
    if(process.argv[2]==='hold')setInterval(()=>{},1000);`;
  t.mock.method(childProcess,'spawn',(program,args,options)=>{
    assert.equal(program,'gh');
    assert.equal(args[args.indexOf('--method')+1],'GET');
    assert.equal(path.dirname(options.cwd),os.tmpdir());
    assert.notEqual(options.cwd,process.cwd());
    directories.push(options.cwd);
    const mode=directories.length===3?'hold':'exit';
    return spawn(process.execPath,['-e',fixture,zipBytes.toString('hex'),mode],options);
  });
  const {readReleaseZip}=require('../tools/auto-sync/archive-readback.cjs');
  const binding={repo:repository,token:'mock-token',zip:{id:84,size:asset.size,sha256:asset.sha256}};
  const readback=await readReleaseZip({...binding,inspect:filename=>{
    assert.equal(path.dirname(filename),directories[0]);
    assert.ok(fs.existsSync(path.join(directories[0],'.local','state')));
    return fs.readFileSync(filename);
  }});
  assert.deepEqual(readback,zipBytes);
  assert.equal(fs.existsSync(directories[0]),false);

  const rejectInspection=()=>assert.fail('Inspecting unverified bytes');
  await assert.rejects(readReleaseZip({...binding,inspect:rejectInspection,
    zip:{...binding.zip,sha256:'0'.repeat(64)}}),/SHA256 or size mismatch/);
  assert.equal(fs.existsSync(directories[1]),false);
  await assert.rejects(readReleaseZip({...binding,inspect:rejectInspection,
    zip:{...binding.zip,size:1024}}),/Oversized ZIP readback/);
  assert.equal(fs.existsSync(directories[2]),false);
});

async function loopback(t,reply){
  const calls=[];
  const server=http.createServer((request,response)=>{
    const chunks=[];
    request.on('data',chunk=>chunks.push(chunk));
    request.on('end',()=>{
      const bytes=Buffer.concat(chunks);
      const received={url:request.url,method:request.method,length:request.headers['content-length'],
        type:request.headers['content-type'],transfer:request.headers['transfer-encoding'],size:bytes.length,sha256:sha(bytes)};
      calls.push(received);
      reply(response,received);
    });
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const send=(changes={},timeoutMs=1000)=>uploadAsset({repo:repository,release,asset,token:'mock-token',timeoutMs,
    request:(url,options,done)=>{
      assert.equal(url.origin,'https://uploads.github.com');
      assert.equal(url.pathname,'/repos/'+repository+'/releases/123/assets');
      assert.equal(options.headers.Authorization,'Bearer mock-token');
      const endpoint=new URL(url.pathname+url.search,'http://127.0.0.1:'+server.address().port);
      return http.request(endpoint,options,done);
    },...changes});
  return {calls,send};
}

function acknowledge(response,{size,sha256},overrides={}){
  response.writeHead(201,{'Content-Type':'application/json'});
  response.end(JSON.stringify({id:321,name:'site.zip',state:'uploaded',size,digest:'sha256:'+sha256,...overrides}));
}

test('loopback receives exact Content-Length, binary SHA256 and media type from file stream',async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'musdb-upload-test-'));
  t.after(()=>fs.rmSync(directory,{force:true,recursive:true}));
  const filename=path.join(directory,'site.zip');
  fs.writeFileSync(filename,zipBytes);
  const f=await loopback(t,acknowledge);
  assert.equal((await f.send({asset:{filename,name:'site.zip',...await fileDigest(filename)}})).id,321);
  assert.deepEqual(f.calls,[{url:'/repos/'+repository+'/releases/123/assets?name=site.zip',method:'POST',length:'4099',
    type:'application/zip',transfer:undefined,size:4099,sha256:asset.sha256}]);
  t.diagnostic('Content-Length=4099; bytes=4099; SHA256='+asset.sha256+'; Content-Type=application/zip');
});

test('proof JSON transport sets JSON media type and preserves exact bytes',async t=>{
  const bytes=Buffer.from('{"test":"fixture"}');
  const f=await loopback(t,(res,receipt)=>acknowledge(res,receipt,{name:'publication-proof.json'}));
  await f.send({asset:{name:'publication-proof.json',size:bytes.length,sha256:sha(bytes),bytes}});
  assert.equal(f.calls[0].type,'application/json');
  assert.equal(f.calls[0].length,String(bytes.length));
  assert.equal(f.calls[0].sha256,sha(bytes));
});

test('length mismatch, wrong repository, Release ID or external upload URL stop before opening a connection',async t=>{
  const f=await loopback(t,acknowledge);
  for(const [changes,message] of [
    [{asset:{...asset,size:asset.size-1}},/Content-Length mismatch/],
    [{repo:'example/foreign'},/archive repository/],
    [{release:{...release,id:124}},/endpoint changed/],
    [{release:{...release,upload_url:release.upload_url.replace('uploads.github.com','example.invalid')}},/endpoint changed/]
  ])await assert.rejects(f.send(changes),message);
  assert.equal(f.calls.length,0);
});

for(const status of [301,307,401,403,404,422,429,502]){
  test('Asset HTTP '+status+' stops without redirect or retransmission',async t=>{
    const f=await loopback(t,res=>{res.writeHead(status,{Location:'http://127.0.0.1:1/redirect'});res.end();});
    await assert.rejects(f.send(),new RegExp('Asset upload HTTP '+status));
    assert.equal(f.calls.length,1);
  });
}

test('starter receipt and changed acknowledgement are rejected',async t=>{
  for(const override of [{state:'starter'},{size:1},{digest:'sha256:'+'0'.repeat(64)}]){
    const f=await loopback(t,(res,receipt)=>acknowledge(res,receipt,override));
    await assert.rejects(f.send(),/upload receipt mismatch/);
    assert.equal(f.calls.length,1);
  }
});

test('complete upload with lost response and read timeout are never retransmitted',async t=>{
  const lost=await loopback(t,res=>res.destroy());
  await assert.rejects(lost.send());
  assert.equal(lost.calls.length,1);
  assert.equal(lost.calls[0].sha256,asset.sha256);
  const timed=await loopback(t,()=>{});
  await assert.rejects(timed.send({},150));
  assert.equal(timed.calls.length,1);
});

test('mid-stream connection reset stops and does not retransmit',async t=>{
  let requests=0;
  const server=http.createServer(request=>{
    requests++;
    request.once('data',()=>request.socket.destroy());
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const bytes=Buffer.alloc(1024*1024,170);
  await assert.rejects(uploadAsset({repo:repository,release,asset:{name:'site.zip',bytes,size:bytes.length,sha256:sha(bytes)},
    token:'mock-token',timeoutMs:1000,request:(_url,options,done)=>http.request('http://127.0.0.1:'+server.address().port,options,done)}));
  assert.equal(requests,1);
});

test('archive file boundary and text scanner reject private data and mismatched formats',()=>{
  const valid='<!doctype html><html><body><a href="https://mus-song-db.com/song/S001.html">公開曲</a></body></html>';
  inspectPublicFile('song/S001.html',Buffer.from(valid));
  for(const [relative,contents] of [
    ['data/private.csv','test,value'],['data/private.xlsx','binary'],['data/ops.log','log'],['song/S001.html.bak',valid],
    ['data/.env','TEST=1'],['index.html',valid.replace('公開曲','qa-person@example.invalid')],
    ['index.html',valid.replace('公開曲','C:\\Users\\Fixture\\private.txt')],
    ['index.html',valid.replace('公開曲','file:///tmp/fixture')],
    ['index.html',valid.replace('公開曲','-----BEGIN PRIVATE KEY-----')],
    ['index.html',valid.replace('公開曲','HTTP/1.1 200 OK')],
    ['index.html',valid.replace('公開曲','MUSDB_DIRECT_STATE_V1')],
    ['data/current.json','{"unexpected":true}'],['data/current.json','{"revision":0,"revision":0}'],
    ['data/song-credits.json','{"data":{"private_key":"synthetic"}}'],
    ['data/song-credits.json','{"payload":{"rawResponse":"fixture"}}'],
    ['assets/css/style.css','{"text":"value"}'],['assets/icons/favicon-32.png',valid],
    ['assets/js/common.js','const = 1;']
  ])assert.throws(()=>inspectPublicFile(relative,Buffer.from(contents)),undefined,relative);
});
