'use strict';

const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {createHash}=require('node:crypto');
const {Transform}=require('node:stream');
const {pipeline}=require('node:stream/promises');
const {inspectZip}=require('./public-archive-zip.cjs');
const {repository}=require('./config.json');

async function readReleaseZip({repo,token,zip,inspect=inspectZip}) {
  assert.equal(repo,repository,'Unexpected Release repository');
  assert.ok(token && Number.isSafeInteger(zip.id) && zip.id>0 && Number.isSafeInteger(zip.size) &&
    zip.size>0 && zip.size<=1024**3 && /^[a-f0-9]{64}$/.test(zip.sha256),'Invalid ZIP readback binding');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'musdb-release-'));
  const filename=path.join(directory,'site.zip');
  const signal=AbortSignal.timeout(120000);
  const env={PATH:process.env.PATH,Path:process.env.Path,SystemRoot:process.env.SystemRoot,
    GH_HOST:'github.com',GH_TOKEN:token,GH_DEBUG:'',GH_PROMPT_DISABLED:'1',GH_NO_UPDATE_NOTIFIER:'1'};
  try {
    const child=spawn('gh',['api','--hostname','github.com','--method','GET',
      'repos/'+repo+'/releases/assets/'+zip.id,'-H','Accept: application/octet-stream'],
    {cwd:directory,env,signal,windowsHide:true,stdio:['ignore','pipe','ignore']});
    const closed=new Promise(resolve=>child.once('close',resolve));
    const complete=new Promise((resolve,reject)=>{
      child.once('error',()=>reject(new Error('ZIP readback transport failed')));
      child.once('close',code=>code===0?resolve():reject(new Error('ZIP readback failed')));
    });
    let size=0;
    const hash=createHash('sha256');
    const meter=new Transform({transform(bytes,_encoding,done){
      size+=bytes.length;
      if(size>zip.size)return done(new Error('Oversized ZIP readback'));
      hash.update(bytes);
      done(null,bytes);
    }});
    const written=pipeline(child.stdout,meter,fs.createWriteStream(filename,{flags:'wx'}),{signal});
    try {
      await Promise.all([complete,written]);
      assert.ok(size===zip.size && hash.digest('hex')===zip.sha256,'Release Asset SHA256 or size mismatch');
      return inspect(filename);
    } finally {
      if(child.exitCode===null)child.kill();
      // Windows keeps the temporary working directory open until gh exits.
      await Promise.allSettled([closed,written]);
    }
  } finally { fs.rmSync(directory,{recursive:true,force:true}); }
}

module.exports={readReleaseZip};
