'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const {freezeSource,frozenTransport}=require('../tools/auto-sync/frozen-source.cjs');
const {callDirect}=require('../tools/auto-sync/publication-fence.cjs');
const {sha}=require('../tools/auto-sync/policy.cjs');
const {validateRequest}=require('../tools/ci/read-only-network.cjs');
const config=require('../tools/auto-sync/config.json');

const token='1'.repeat(64), stamp='2'.repeat(64), completion='3'.repeat(64);
const target={dataRevision:'sha256-'+'6'.repeat(64),outputRevision:'sha256-'+'7'.repeat(64)};
const url=new URL(config.apiUrl+'?action=song&id=S001');

test('only an authorized completed image opens the source, using a random value held by the generator',async()=>{
  const plan={target,sourceImageSha256:stamp,completionSha256:completion,monitorRunId:25};
  let binding;
  const fence=async(action,options)=>{assert.equal(action,'open-source');binding=options.payload;};
  const frozen=await freezeSource(plan,{fence});
  assert.match(frozen.token,/^[a-f0-9]{64}$/);
  assert.equal(frozen.stamp,stamp);
  assert.equal(frozen.completionSha256,completion);
  assert.deepEqual(binding,{target,sourceImageSha256:stamp,completionSha256:completion,sourceSha:undefined,
    monitorRunId:'25',notice:undefined,tokenSha256:sha(frozen.token)});
  assert.ok(!JSON.stringify(binding).includes(frozen.token));
  await assert.rejects(freezeSource({...plan,sourceImageSha256:undefined},{fence}));
});

test('fixed input transport checks source hash and uses a token-free redirect GET',async()=>{
  const calls=[];
  const fetch=async(input,options)=>{
    calls.push({url:input.toString(),...options});
    return calls.length===1?new Response(null,{status:302,headers:{
      location:'https://script.googleusercontent.com/macros/echo?temporary=1'
    }}):Response.json({success:true,sourceImageSha256:stamp,sourceCompletionSha256:completion,data:{title:'Completed event'}});
  };
  const result=await frozenTransport({token,stamp,completionSha256:completion,fetch})(url);
  assert.equal((await result.json()).data.title,'Completed event');
  assert.deepEqual(calls.map(i=>i.method),['POST','GET']);
  assert.equal(calls[0].url,config.apiUrl);
  assert.deepEqual(JSON.parse(calls[0].body),[token,stamp,'song',{id:'S001'}]);
  assert.ok(!JSON.stringify(calls[1]).includes(token));
  assert.equal(result.url,'');
  assert.throws(()=>validateRequest(config.apiUrl,{method:'POST'}),/WRITE_REQUEST_REJECTED/);
});

for(const [reason,response] of [
  ['wrong source hash',()=>Response.json({success:true,sourceImageSha256:'0'.repeat(64)})],
  ['missing source hash',()=>Response.json({success:true})],
  ['wrong completion',()=>Response.json({success:true,sourceImageSha256:stamp,sourceCompletionSha256:'0'.repeat(64)})],
  ['missing completion',()=>Response.json({success:true,sourceImageSha256:stamp})],
  ['evicted source',()=>Response.json({success:false})],
  ['unexpected redirect',()=>new Response(null,{status:302,headers:{location:'https://example.org/'}})]
]){
  test(reason+' never falls back to a live Sheets projection',async()=>{
    let requests=0;
    const fetch=async()=>{requests++;return response();};
    await assert.rejects(frozenTransport({token,stamp,completionSha256:completion,fetch})(url),/FROZEN_SOURCE_UNAVAILABLE/);
    assert.equal(requests,1);
  });
}

const direct={role:'source_manual',route:'source/open',payload:{mode:'manual',marker:'sensitive-request'},key:'a'.repeat(64)};
const redirect=()=>new Response(null,{status:302,headers:{
  location:'https://script.googleusercontent.com/macros/echo?sensitive-redirect=1'
}});

test('signed source/open still follows the allowed redirect with a body-free GET and a shared timeout',async()=>{
  let posted, signal;
  const result=await callDirect({...direct,fetch:async(url,options)=>{
    if(options.method==='POST'){
      assert.equal(String(url),config.apiUrl);
      assert.equal(options.redirect,'manual');
      posted=JSON.parse(options.body);
      signal=options.signal;
      return redirect();
    }
    assert.equal(options.method,'GET');
    assert.equal(url.origin,'https://script.googleusercontent.com');
    assert.equal(url.pathname,'/macros/echo');
    assert.equal(options.body,undefined);
    assert.equal(options.referrerPolicy,'no-referrer');
    assert.equal(options.signal,signal);
    return Response.json({success:true,data:{success:true,nonce:posted[4],status:'FROZEN'}});
  }});
  assert.equal(result.status,'FROZEN');
});

const failureCases=[
  ['KEY_INVALID',[], {key:'sensitive-invalid-key'}],
  ['POST_TRANSPORT',[()=>{throw new Error('sensitive-request');}]],
  ['REDIRECT_INVALID',[()=>new Response(null,{status:302,headers:{location:'https://example.org/?sensitive-redirect=1'}})],{status:302}],
  ['GET_TRANSPORT',[redirect,()=>{throw new Error('sensitive-redirect');}],{method:'GET'}],
  ['HTTP_STATUS',[redirect,()=>new Response('sensitive-response',{status:403})],{method:'GET',status:403}],
  ['CONTENT_TYPE',[()=>new Response('<p>sensitive-response</p>')],{status:200}],
  ['BODY_READ',[()=>new Response(new ReadableStream({start(stream){stream.error(new Error('sensitive-response'));}}),
    {headers:{'content-type':'application/json'}})],{status:200}],
  ['BODY_TOO_LARGE',[()=>Response.json('x'.repeat(16385))],{status:200}],
  ['JSON_INVALID',[()=>new Response('sensitive-response',{headers:{'content-type':'application/json'}})],{status:200}],
  ['RESPONSE_SCHEMA',[()=>Response.json(null)],{status:200}],
  ['GAS_REJECTED',[()=>Response.json({success:true,data:{success:false,status:'BLOCKED'}})],{status:200}],
  ['GAS_REJECTED',[()=>Response.json({success:false,message:'sensitive-response'})],{status:200}],
  ['NONCE_MISMATCH',[()=>Response.json({success:true,data:{success:true,nonce:'sensitive-nonce'}})],{status:200}]
];

for(const [code,responses,{key=direct.key,method='POST',status}={}] of failureCases){
  test('signed source/open reports '+code+' without exposing transport details',async()=>{
    let calls=0, signature;
    await assert.rejects(callDirect({...direct,key,fetch:async(_url,options)=>{
      if(options.body)signature=JSON.parse(options.body).at(-1);
      return responses[calls++]();
    }}),error=>{
      assert.equal(error.code,code);
      assert.ok(Number.isInteger(error.elapsedMs)&&error.elapsedMs>=0);
      const expected='PUBLICATION_FENCE_UNCONFIRMED '+code+' elapsedMs='+error.elapsedMs+
        (responses.length?' method='+method:'')+(status?' httpStatus='+status:'');
      assert.equal(error.message,expected);
      assert.equal(error.cause,undefined);
      assert.doesNotMatch(error.stack,/sensitive-|https?:\/\//);
      assert.ok(!error.stack.includes(direct.key));
      if(signature)assert.ok(!error.stack.includes(signature));
      return true;
    });
    assert.equal(calls,responses.length);
  });
}

test('signed source/open marks a timeout at the interrupted GET without retrying',async t=>{
  const controller=new AbortController();
  const timeout=t.mock.method(AbortSignal,'timeout',ms=>{
    assert.equal(ms,30000);
    return controller.signal;
  });
  let calls=0;
  await assert.rejects(callDirect({...direct,fetch:async(_url,options)=>{
    assert.equal(options.signal,controller.signal);
    if(++calls===1)return redirect();
    controller.abort();
    options.signal.throwIfAborted();
  }}),/GET_TRANSPORT elapsedMs=\d+ method=GET timeout=true/);
  assert.equal(calls,2);
  assert.equal(timeout.mock.callCount(),1);
});
