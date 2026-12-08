import test from 'node:test';
import assert from 'node:assert/strict';
import {imageProvider} from '../dsh-agent-runtime-dsh/src/image-provider.js';

const env={IMAGE_GENERATION_ENABLED:'true',IMAGE_GENERATION_MODEL:'MiniMax-H3-Image',
  IMAGE_GENERATION_URL:'https://api.minimax.cn/v1/images/generations',IMAGE_GENERATION_API_KEY:'test-key',
  IMAGE_GENERATION_RESPONSE_FORMAT:'url',IMAGE_GENERATION_TIMEOUT_MS:'600000'};
const input={prompt:'text-free ink landscape',purpose:'slide-background' as const,outputPath:'background.png',expectedVersion:null};

test('MiniMax H3: generation and edits preserve reference order and download without credentials',async()=>{
  for(const refs of [[],['c3R5bGU=','bGF5b3V0']]){
    let posts=0,downloads=0;
    const provider=imageProvider(env,async(url,init)=>{
      if(init?.method==='POST'){
        posts++;
        assert.equal(String(url),'https://api.minimax.cn/v1/images/'+(refs.length?'edits':'generations'));
        assert.equal(new Headers(init.headers).get('authorization'),'Bearer test-key');
        const body=JSON.parse(String(init.body));
        assert.equal(body.model,'MiniMax-H3-Image');assert.equal(body.size,'2720x1536');
        assert.equal(body.response_format,'url');assert.equal(body.output_format,'png');assert.equal(body.n,1);
        assert.deepEqual(body.images,refs.length?refs.map(image=>({image_url:'data:image/png;base64,'+image})):undefined);
        return Response.json({data:[{url:'https://filecdn.minimax.chat/generated.png?signature=test'}]});
      }
      downloads++;assert.equal(init?.redirect,'error');assert.equal(new Headers(init?.headers).has('authorization'),false);
      return new Response(new Uint8Array([1,2,3]));
    })!;
    assert.equal(await provider(input,new AbortController().signal,refs),'AQID');
    assert.equal(posts,1);assert.equal(downloads,1);
  }
});

test('MiniMax H3: null image, error, HTTP failure and unknown outcome never automatically regenerate',async()=>{
  for(const mode of ['null','error','429','timeout']){
    let calls=0;
    const provider=imageProvider(env,async()=>{
      calls++;
      if(mode==='timeout')throw new Error('network outcome unknown');
      if(mode==='429')return new Response('',{status:429});
      return Response.json({data:[mode==='null'?{url:null}:{error:{code:'failed'}}]});
    })!;
    await assert.rejects(()=>provider(input,new AbortController().signal));assert.equal(calls,1);
  }
});

test('MiniMax H3: untrusted download hosts are rejected without download',async()=>{
  for(const url of ['http://filecdn.minimax.chat/a.png','https://127.0.0.1/a.png','https://minimax.chat.evil.test/a.png','https://user:secret@filecdn.minimax.chat/a.png']){
    let calls=0;
    const provider=imageProvider(env,async()=>{calls++;return Response.json({data:[{url}]});})!;
    await assert.rejects(()=>provider(input,new AbortController().signal),/Unexpected generated image host/);assert.equal(calls,1);
  }
});
