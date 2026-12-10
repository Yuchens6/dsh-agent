import test from 'node:test';
import assert from 'node:assert/strict';
import {imageProvider, extractImageUsage} from '../dsh-agent-runtime-dsh/src/image-provider.js';
import type {ImageUsage} from '@dsh-agent/contracts';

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

test('MiniMax H3 & DashScope: captures structured image usage tokens and metadata without fabricating zeros', async () => {
  const captured: ImageUsage[] = [];
  const provider = imageProvider(
    env,
    async (_url, init) => {
      if (init?.method === 'POST') {
        return Response.json({
          data: [{ url: 'https://filecdn.minimax.chat/generated.png?sig=ok' }],
          usage: { input_tokens: 320, output_tokens: 1024, total_tokens: 1344 },
          metadata: { success_count: 1 },
        });
      }
      return new Response(new Uint8Array([9, 8, 7]));
    },
    usage => { captured.push(usage); },
  )!;

  assert.equal(await provider(input, new AbortController().signal, ['c3R5bGU=']), 'CQgH');
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.provider, 'minimax');
  assert.equal(captured[0]!.model, 'MiniMax-H3-Image');
  assert.equal(captured[0]!.endpoint, 'edits');
  assert.equal(captured[0]!.imagesGenerated, 1);
  assert.equal(captured[0]!.referenceImages, 1);
  assert.equal(captured[0]!.size, '2720x1536');
  assert.equal(captured[0]!.inputTokens, 320);
  assert.equal(captured[0]!.outputTokens, 1024);
  assert.equal(captured[0]!.totalTokens, 1344);
  assert.ok(captured[0]!.durationMs >= 0);

  // When provider omits usage tokens, fields stay undefined (never fabricated as 0).
  const noUsage = extractImageUsage(
    { data: [{ url: 'https://filecdn.minimax.chat/x.png' }] },
    { provider: 'minimax', model: 'MiniMax-H3-Image', endpoint: 'generations', referenceImages: 0, size: '2720x1536', durationMs: 120 },
  );
  assert.equal(noUsage.imagesGenerated, 1);
  assert.equal(noUsage.inputTokens, undefined);
  assert.equal(noUsage.outputTokens, undefined);
  assert.equal(noUsage.totalTokens, undefined);

  // DashScope image_count & usage callback errors must never fail or trigger regeneration.
  const dsUsage = extractImageUsage(
    { usage: { image_count: 1, input_tokens: 150, total_tokens: 150 } },
    { provider: 'dashscope', model: 'qwen-image-3.0', endpoint: 'multimodal', referenceImages: 2, size: '1792x1008', durationMs: 85 },
  );
  assert.equal(dsUsage.imagesGenerated, 1);
  assert.equal(dsUsage.inputTokens, 150);

  const resilient = imageProvider(
    env,
    async (_url, init) =>
      init?.method === 'POST'
        ? Response.json({ data: [{ url: 'https://filecdn.minimax.chat/ok.png' }] })
        : new Response(new Uint8Array([1, 2, 3])),
    () => { throw new Error('telemetry sink offline'); },
  )!;
  assert.equal(await resilient(input, new AbortController().signal), 'AQID');
});
