import test from 'node:test';
import assert from 'node:assert/strict';
import {chatEndpoint,parsePlan,imageBody,chat} from './preview.mjs';
test('direct endpoints and malformed configuration',()=>{
  assert.equal(chatEndpoint('https://api.deepseek.com'),'https://api.deepseek.com/chat/completions');
  assert.equal(chatEndpoint('https://api.deepseek.com/anthropic'),'https://api.deepseek.com/chat/completions');
  assert.equal(chatEndpoint('https://example.com/v1'),'https://example.com/v1/chat/completions');
  assert.throws(()=>chatEndpoint('https://user:secret@example.com'));
});
test('page count and actual reference pixels are preserved',()=>{
  assert.throws(()=>parsePlan('{"style":"paper","pages":[]}',10));
  const body=imageBody({model:'qwen-image-3.0',endpoint:'https://example.com/services/aigc/multimodal-generation/generation'},'exact text',[Buffer.from('real-pixels')]);
  assert.equal(body.input.messages[0].content[0].image,'data:image/png;base64,cmVhbC1waXhlbHM=');
  assert.equal(body.input.messages[0].content[1].text,'exact text');
  assert.equal(body.parameters.n,1);
});
test('vision and text use the same configured model without fallback',async()=>{
  const model={model:'same-text-model',key:'fixture',endpoint:'https://example.com/chat/completions'};
  const result=await chat(model,[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,cGl4ZWxz'}}]}],async(url,options)=>{
    assert.equal(url,model.endpoint);assert.equal(JSON.parse(options.body).model,model.model);
    return new Response(JSON.stringify({model:'same-text-model',choices:[{message:{content:'seen'}}]}));
  });assert.equal(result.text,'seen');assert.equal(result.model,'same-text-model');
});
