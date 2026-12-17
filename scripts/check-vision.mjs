// Inspect only loopback JSON. Run from the project root after npm run build:core.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createDispatchServer, DEFAULT_SANITIZER_FLAGS } from '../packages/core/dist/index.js';
const formats = {gem:'google-native', chat:'openai', resp:'openai-responses', claude:'anthropic'};
const protocol = {...formats, plain:'openai', omit:'openai', omitG:'google-native', eyes:'google-native', down:'google-native', flaky:'google-native', worker:'openai', backup:'openai', busy:'openai', probeEyes:'google-native'};
const root = await mkdtemp(join(tmpdir(),'vision-test-'));
const gateway = createDispatchServer({port:0, sandbox:true, watch:false, maxTransientRetries:0, retryBaseMs:0,
  dataDir:join(root,'data'),configPath:join(root,'config.json'),ccSwitchLiveStatePath:join(root,'state.json')});
const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const second=await readFile(new URL('../packages/ui/public/assets/dispatch.png',import.meta.url),'base64');
const image=(data=png)=>({inlineData:{mimeType:'image/png',data}});
const dataURL='data:image/png;base64,'+png;
const link='https://example.org/synthetic.png';
const file={fileData:{mimeType:'image/png',fileUri:link}};
const call={name:'inspect',id:'a'};
const model={role:'model',parts:[{functionCall:call}]};
const result=(...parts)=>({functionResponse:{...call,response:{ok:true},parts}});
const user=(...parts)=>({role:'user',parts});
const gen=(...contents)=>({contents});
const simple=(...parts)=>gen(user(...parts));
const target=upstreamId=>({upstreamId,model:upstreamId});
const vision=(id='eyes',visionScope='latest',visionMode='relay')=>({id:'see',kind:'vision',target:target(id),visionScope,visionMode});
const group=(primary,roles,backup)=>({primary,roles,backup,supports:true});
const marker='SYNTHETIC_HISTORY';
const focusA='focus-a',focusB='focus-b';
let seen=[];
function details(b){
 const text=JSON.stringify(b);
 // Count only transport-level image blocks. Tool JSON and arbitrary response.output strings are not image blocks.
 let media=0;
 for(const msg of b.messages ?? b.contents ?? b.input ?? []){
   // Responses uses an array of typed blocks on the tool output itself.
   const parts=msg.type==='function_call_output' ? msg.output : msg.parts ?? msg.content;
   if(!Array.isArray(parts)) continue;
   for(const p of parts){
     if(p.inlineData?.mimeType?.startsWith('image/') || p.fileData?.mimeType?.startsWith('image/') ||
        ['input_image','image','image_url'].includes(p.type)) media++;
     for(const sub of p.functionResponse?.parts ?? (p.type==='tool_result' && Array.isArray(p.content) ? p.content : [])){
       if(sub.inlineData?.mimeType?.startsWith('image/') || sub.fileData?.mimeType?.startsWith('image/') || sub.type==='image') media++;
     }
   }
 }
 return {media, ...(text.includes(png)||text.includes(link)?{sourcePresent:true}:{}), ...(text.includes(marker)?{history:true}:{}),
  ...(text.includes('Image omitted:')?{omitted:true}:{}),...(text.includes('VISUAL-A')?{firstFocusAnswer:true}:{}),
  ...(text.includes('VISUAL-B')?{secondFocusAnswer:true}:{}), ...(text.includes('described in Dispatch')?{described:(text.match(/described in Dispatch/g)||[]).length}:{}),
  ...(text.includes('Tool execution was cancelled')?{syntheticCancelled:true}:{}),
  ...(b.messages?.some(m=>m.role==='tool') ? {roles:b.messages.map(m=>m.role+(m.tool_call_id?'-'+m.tool_call_id:'')+(JSON.stringify(m).includes('cancelled by user')?'-cancelled':''))}:{}),
  ...(b.tools?.length?{tools:true}:{})};
}
const mock=createServer(async(req,res)=>{
 let raw=''; for await(const chunk of req)raw+=chunk;
 const b=JSON.parse(raw);
 const id=b.model ?? req.url.match(/models\/([^:]+)/)?.[1];
 const info=details(b);
 const attachments=(b.contents??[]).flatMap(c=>c.parts??[]).flatMap(p=>p.functionResponse?.parts??[]);
 if(attachments.some(part=>Object.keys(part).some(k=>!['inlineData','fileData'].includes(k)))) info.invalidAttachment=true;
 if(raw.includes('"$ref":"one.png"')&&!raw.includes('"displayName":"one.png"')) info.dangling=true;
 if(raw.includes('screenshot.png')) info.linkType=b.contents?.at(-1)?.parts?.[0]?.functionResponse?.parts?.[0]?.fileData?.mimeType;
 if(raw.includes('HALF-ANSWER')) info.truncated=true;
 if(raw.includes('ONLY-QUESTION')) info.question=true;
 if(raw.includes('image/png')) info.pngType=true;
 if(raw.includes('image/jpeg')) info.jpegType=true;
 const status=id==='down' || (id==='flaky' && !seen.length)?503:id==='busy'?429:id==='plain'&&info.media?400:200;
 seen.push({id,status,...info});
 res.setHeader('content-type','application/json');
 if(status!==200){res.writeHead(status).end(JSON.stringify({error:{message:status===400?'image input unsupported':'unavailable'}}));return;}
 const answer=raw.includes('TEST-LENGTH')?'HALF-ANSWER':raw.includes(focusA)?'VISUAL-A':raw.includes(focusB)?'VISUAL-B':'OK';
 const output={
  'google-native':{candidates:[{content:{role:'model',parts:[{text:answer}]},finishReason:answer==='HALF-ANSWER'?'MAX_TOKENS':'STOP'}]},
  'openai':{choices:[{message:{role:'assistant',content:answer},finish_reason:'stop'}]},
  'openai-responses':{status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:answer}]}]},
  'anthropic':{role:'assistant',content:[{type:'text',text:answer}],stop_reason:'end_turn'}
 };
 res.end(JSON.stringify(output[protocol[id]]));
});
const rows=[];
async function exercise(label,plan,body,path='/v1beta/models/demo:generateContent'){
 const {primary,roles,backup,supports}= typeof plan==='string'?{primary:plan,supports:true}:plan;
 gateway.store.setRoutes({version:1,defaultSlotId:'demo',slots:[{slotId:'demo',displayName:'Fixture',supportsImages:supports,
    targets:[target(primary),...(backup?[target(backup)]:[])],maxTokens:65536,maxOutputTokens:2048,
    ...(plan.fallback?{visionFallback:target(plan.fallback)}:{}),...(roles?{kind:'orchestrator',synergy:{enabled:true,auxiliaryRoles:roles}}:{})}]});
 seen=[]; gateway.inspector.clear();
 const admin=path.startsWith('/admin');
 const response=await fetch('http://127.0.0.1:'+gateway.port+path,{method:'POST',headers:{'content-type':'application/json',
    ...(admin?{authorization:'Bearer '+gateway.adminToken}:{'x-agy-bridge-token':gateway.bridgeToken})},
    body:JSON.stringify(body),signal:AbortSignal.timeout(12000)});
 const returned=await response.json();
 const record=gateway.inspector.list().at(-1);
 const deliveries=record?.sanitizations.flatMap(a=>a.delivery?[a.delivery]:[]);
 const row={label,cache:record?.sanitizations.filter(a=>a.rule==='vision_relayed').map(a=>a.cached),deliveries,status:response.status,seen,inspectorImages:record?.imageCount,rules:record?.sanitizations.map(a=>a.rule),
    billing:record?.billing?.map(a=>a.role),...admin?{visionStatus:returned.capabilities?.visionStatus,saved:[returned.persistedCapability?.model,returned.persistedCapability?.supportsImages]}:{}};
 if(response.status>=400 && !seen.length) row.error=returned.error?.message;
 rows.push(row); return row;
}
try{
 mock.listen(0,'127.0.0.1');await once(mock,'listening');
 gateway.store.setUpstreams({version:1,upstreams:Object.entries(protocol).map(([id,proto])=>({
  id,name:id,enabled:true,baseUrl:'http://127.0.0.1:'+mock.address().port,protocol:proto,networkMode:'direct',
  apiKey:'unit-test-model-key',defaultModel:id,sanitizer:{...DEFAULT_SANITIZER_FLAGS,downgradeImagesToText:id.startsWith('omit')},
 }))});
 await gateway.start();
 const ordinary={
 gem:url=>['/v1beta/models/demo:generateContent',simple({text:'read'},url===link?file:image())],
 chat:url=>['/v1/chat/completions',{model:'demo',messages:[{role:'user',content:[{type:'text',text:'read'},{type:'image_url',image_url:{url}}]}]}],
 resp:url=>['/v1/responses',{model:'demo',input:[{role:'user',content:[{type:'input_text',text:'read'},{type:'input_image',image_url:url}]}]}],
 claude:url=>['/v1/messages',{model:'demo',max_tokens:64,messages:[{role:'user',content:[{type:'text',text:'read'},{type:'image',source:url===link?{type:'url',url}:{type:'base64',media_type:'image/png',data:png}}]}]}]
 };
 const tools={
 gem:url=>['/v1beta/models/demo:generateContent',gen(model,user(result(url===link?file:image())))],
 resp:url=>['/v1/responses',{model:'demo',input:[{type:'function_call',call_id:'a',name:'inspect',arguments:'{}'},
 {type:'function_call_output',call_id:'a',output:[{type:'input_text',text:'see'},{type:'input_image',image_url:url}]}]}],
 claude:url=>['/v1/messages',{model:'demo',max_tokens:64,messages:[{role:'assistant',content:[{type:'tool_use',id:'a',name:'inspect',input:{}}]},
 {role:'user',content:[{type:'tool_result',tool_use_id:'a',content:[{type:'text',text:'see'},{type:'image',source:url===link?{type:'url',url}:{type:'base64',media_type:'image/png',data:png}}]}]}]}]
 };
 const matrix=[];
 for(const [kind,inlets] of Object.entries({ordinary,tools})){
  for(const [inlet,make] of Object.entries(inlets))for(const [rep,url] of [['base64',dataURL],['url',link]]){
   const [path,body]=make(url);
   for(const out of Object.keys(formats)){
    const trial=await exercise([kind,inlet,rep,out].join('/'),out,body,path);
    const first=trial.seen[0]; matrix.push({kind,inlet,rep,out,status:trial.status,media:first?.media,raw:first?.sourcePresent??false,count:trial.inspectorImages});
   }
  }
 }
 console.log('inlet / format -> gem chat resp claude (m=media, t=data only, -=missing), inspector');
 for(let i=0;i<matrix.length;i+=4){
  const s=matrix.slice(i,i+4);
  console.log(s[0].kind,s[0].inlet,s[0].rep,s.map(r=>r.status===200?r.media?'m':r.raw?'t':'-':r.status).join(' '),s[0].count);
 }
 const main=rows.length;
 const plain={primary:'plain',supports:false}, relay=group('plain',[vision()]);
 const test=simple({text:'Find an icon.'},image());
 await exercise('text-only control',plain,simple({text:'hello'}));
 const declared=await (await fetch('http://127.0.0.1:'+gateway.port+'/v1/codex/models',{headers:{'x-agy-bridge-token':gateway.bridgeToken}})).json();
 const eligibility={clientModalities:declared.models[0].input_modalities};
 console.log(eligibility);
 await exercise('text slot direct',plain,test);
 await exercise('omit on chat','omit',test);
 await exercise('omit on native','omitG',test);
 await exercise('relay inline',relay,test);
 await exercise('relay URL',relay,simple({text:'read'},file));
 await exercise('latest follow-up',relay,gen(user(image()),{role:'model',parts:[{text:'ok'}]},user({text:'what color?'})));
 await exercise('latest mixed',group('plain',[vision('gem')]),gen(user(image()),{role:'model',parts:[{text:'ok'}]},user(image(second))));
 await exercise('any 21',group('plain',[vision('eyes','any')]),gen(...Array.from({length:21},()=>user(image()))));
 const history=gen(user({text:marker}),{role:'model',parts:[{text:'ok'}]},user({text:'inspect'},image(second)));
 history.tools=[{functionDeclarations:[{name:'inspect',description:'fixture'}]}];
 await exercise('failed relay twice',group('plain',[vision('down')]),history);
 await exercise('failed relay once',group('plain',[vision('flaky')]),history);
 await exercise('direct vision',group('plain',[vision('eyes','latest','route')]),history);
 await exercise('executor first',group('plain',[{id:'run',kind:'executor',target:target('worker')},vision()]),gen(model,user(result(image()))));
 await exercise('focus A',relay,simple({text:focusA},image(second)));
 await exercise('focus B',relay,simple({text:focusB},image(second)));
 await exercise('relay plus backup',group('busy',[vision('eyes','any')],'backup'),simple({text:'read'},image(),image()));
 await exercise('probe relay',group('plain',[vision('probeEyes')]),{slotId:'demo',multimodal:true},'/admin/probe');
 await exercise('probe omit','omit',{slotId:'demo',multimodal:true},'/admin/probe');
 await exercise('pdf count','claude',simple({inlineData:{mimeType:'application/pdf',data:'JVBERi0='}}));
 await exercise('parallel tool','chat',gen({role:'model',parts:[{functionCall:call},{functionCall:{name:'check',id:'b'}}]},user(result(image())),user({functionResponse:{id:'b',name:'check',response:{ok:true}}})));
 await exercise('resp file id','resp',{model:'demo',input:[{role:'user',content:[{type:'input_image',file_id:'file-fixture',detail:'auto'}]}]},'/v1/responses');
 await exercise('relay group text only',relay,simple({text:'hello'}));
 await exercise('relay mixed URL + inline',relay,simple({text:'read'},file,image()));
 await exercise('relay tool screenshot',group('plain',[vision('chat')]),gen(model,user(result(image()))));
 await exercise('relay to omitting upstream',group('plain',[vision('omit')]),test);
 await exercise('plain with general backup',{...plain,backup:'backup'},history);
 await exercise('disabled vision role',group('plain',[vision('missing')]),test);
 await exercise('any follow-up',group('plain',[vision('eyes','any')]),gen(user(image()),{role:'model',parts:[{text:'ok'}]},user({text:'what color?'})));
 await exercise('resp tool with relay',relay,tools.resp(dataURL)[1],'/v1/responses');
 for(const row of rows.slice(main))console.log(JSON.stringify(row));
 assert.equal(matrix.length,56);
 assert.equal(matrix.filter(x=>x.status!==200).length,0);
 const routes=rows.slice(main);
 verify(eligibility,matrix,routes,rows);
 const boundaries=await checkBoundaries();
 await mkdir(new URL('../output/vision-audit/',import.meta.url),{recursive:true});
 await writeFile(new URL('../output/vision-audit/verified.json',import.meta.url),JSON.stringify({eligibility,matrix,routes,boundaries},null,2)+'\n');
}finally{
 await gateway.stop(); mock.closeAllConnections();mock.close();await rm(root,{recursive:true,force:true});
}

// HTTP success alone does not establish correct media handling.
function verify(eligibility,matrix,routes,rows) {
  assert.deepEqual(eligibility,{clientModalities:['text']});
  assert.equal(matrix.length,56);
  for(const row of matrix) {
    assert.deepEqual([row.status,row.media,row.raw,row.count],[200,1,true,1],JSON.stringify(row));
  }
  for(const row of rows) {
    if(row.inspectorImages && row.seen.length) {
      assert.deepEqual(row.deliveries.map(d=>[d.upstreamId,d.sent]),row.seen.map(s=>[s.id,s.media]),row.label);
    }
  }
  // Each row is an independent expectation for the original 29 routing fixtures.
  const expected=[
    [200,'plain/0'],[400,''],[200,'omit/0'],[200,'omitG/0'],
    [200,'eyes/1 plain/0'],[200,'eyes/1 plain/0'],[200,'plain/0'],[200,'gem/1 plain/0'],
    [200,'eyes/4 plain/0'],[503,'down/1'],[503,'flaky/1'],[200,'eyes/1'],
    [200,'eyes/1 plain/0'],[200,'eyes/1 plain/0'],[200,'eyes/1 plain/0'],
    [200,'eyes/2 busy/0 backup/0'],[200,'probeEyes/1 plain/0'],[200,'omit/0'],
    [200,'claude/0'],[200,'chat/1'],[400,''],[200,'plain/0'],
    [200,'eyes/2 plain/0'],[200,'chat/1 plain/0'],[400,''],[400,''],[400,''],
    [200,'eyes/1 plain/0'],[200,'eyes/1 plain/0'],
  ];
  assert.equal(routes.length,expected.length);
  for(const [i,row] of routes.entries()){
    assert.deepEqual([row.status,row.seen.map(s=>s.id+'/'+s.media).join(' ')],expected[i],row.label);
    for(const sent of row.seen){
      if(!sent.media) assert.ok(!sent.sourcePresent,row.label);
      if(i!==11 && sent.media && row.label!=='parallel tool') assert.ok(!sent.tools && !sent.history,row.label);
      assert.ok(!sent.syntheticCancelled,row.label);
    }
  }
  const at=n=>routes[n-1];
  for(const n of [2,25,26,27]) assert.ok(at(n).rules.includes('image_blocked'));
  for(const n of [3,4,18]) assert.equal(at(n).seen[0].omitted,true);
  for(const n of [7,8]) assert.ok(at(n).rules.includes('history_images_omitted'));
  assert.equal(at(8).seen[1].described,1);
  assert.equal(at(9).inspectorImages,21);
  assert.ok(at(9).rules.includes('history_images_pruned'));
  assert.equal(at(9).seen[1].described,4);
  for(const n of [10,11]){
    assert.ok(at(n).rules.includes('vision_relay_failed'));
    assert.deepEqual(at(n).billing,['vision:see']);
  }
  assert.ok(at(12).seen[0].history && at(12).seen[0].tools);
  assert.ok(at(14).seen[1].firstFocusAnswer);
  assert.ok(at(15).seen[1].secondFocusAnswer && !at(15).seen[1].firstFocusAnswer);
  assert.deepEqual(at(16).billing,['vision:see','primary','backup']);
  assert.equal(at(16).seen[1].status,429);
  assert.deepEqual(at(17).saved,['plain',false]);
  assert.deepEqual(at(18).saved,['omit',false]);
  assert.equal(at(17).visionStatus,'inconclusive');
  assert.equal(at(18).visionStatus,'omitted');
  assert.equal(at(19).inspectorImages,0);
  assert.deepEqual(at(20).seen[0].roles,['assistant','tool-a','tool-b','user']);
  assert.match(at(21).error,/file_id/);
  console.log('PASS 85/85 (32 ordinary images, 24 tool images, 29 routes) and separate vision eligibility check');
}


// These exercise whole requests against the loopback receiver, including what was
// actually serialized, in addition to the original 85 compatibility cases.
async function checkBoundaries(){
 const first=rows.length;
 const txt={primary:'plain',supports:false}, relay={...txt,fallback:'eyes'}, resp='/v1/responses';
 const ask=t=>({text:t}), prior={role:'model',parts:[ask('ok')]}, five=[image(),image(second),image(),image(),image()];
 await exercise('five-native','gem',simple(ask('Compare #1 with #5'),...five));
 await exercise('five-relay',relay,simple(ask('Compare #1 with #5'),...five));
 await exercise('ref-prune','gem',gen(model,user({functionResponse:{...call,response:{file:{$ref:'one.png'}},parts:[{inlineData:{...image().inlineData,displayName:'one.png'}}]}}),prior,user(ask('compare'),...five.slice(1))));
 await exercise('extra-tool-field','gem',gen(model,user(result({...image(),thought:true,text:'label'}))));
 await exercise('model-then-user','resp',gen(user(ask('draw')), {role:'model',parts:[image()]},user(ask('compare'),image(second))));
 await exercise('url-mime','gem',{model:'demo',input:[{type:'function_call',call_id:'a',name:'inspect',arguments:'{}'},{type:'function_call_output',call_id:'a',output:[{type:'input_image',image_url:'https://example.org/screenshot.png'}]}]},resp);
 const last=user(ask('TEST-LENGTH'),image());
 await exercise('short-read',relay,gen(last));
 await exercise('short-read-followup',relay,gen(last,prior,user(ask('again'))));
 await exercise('split-tool-message',relay,gen(model,user(result(image())),user(ask('ONLY-QUESTION split-tool-message'))));
 await exercise('tool-context',relay,gen(user(ask('ONLY-QUESTION')),model,user(result(image(second)))));
 const directText={...txt,roles:[vision('eyes','latest','route')]};
 await exercise('direct-first',directText,simple(ask('before'),image()));
 await exercise('direct-follow-up',directText,gen(user(ask('before'),image()),prior,user(ask('follow-up'))));
 await exercise('direct-follow-up-any',{...txt,roles:[vision('eyes','any','route')]},gen(user(ask('before'),image()),prior,user(ask('follow-up'))));
 await exercise('same-content',relay,gen(model,user(result(image()),ask('ONLY-QUESTION same-content'))));
 for(const id of ['gem','resp','claude','chat']){
   await exercise('wrong-label-'+id,id,gen(model,user(result({inlineData:{mimeType:'image/jpeg',data:png}}))));
 }
 await exercise('split-any',{...txt,roles:[vision('eyes','any')]},gen(model,user(result(image())),user(ask('ONLY-QUESTION split-any'))));
 await exercise('same-5-then-ask-again',relay,gen(user(ask('Compare #1 with #5'),...five),prior,user(ask('what is the first?'))));
 await exercise('split-client',relay,{model:'demo',input:[{type:'function_call',call_id:'a',name:'inspect',arguments:'{}'},{type:'function_call_output',call_id:'a',output:[{type:'input_image',image_url:dataURL}]},{role:'user',content:'ONLY-QUESTION split-client'}]},resp);

 const cases=rows.slice(first);
 const byLabel=new Map(cases.map(row=>[row.label,row]));
 const check=(label,expected,status=200)=>{
   const row=byLabel.get(label);
   assert.ok(row,label);
   assert.deepEqual([row.status,row.seen.map(s=>s.id+'/'+s.media).join(' ')],[status,expected],label);
   assert.deepEqual(row.deliveries.map(d=>[d.upstreamId,d.sent]),row.seen.map(s=>[s.id,s.media]),label);
   for(const entry of row.seen)if(!entry.media)assert.ok(!entry.sourcePresent && !entry.truncated,label);
   byLabel.delete(label);
   return row;
 };
 check('five-native','gem/5');
 check('five-relay','eyes/5 plain/0');
 const reference=check('ref-prune','gem/4');
 assert.ok(reference.rules.includes('history_images_pruned') && !reference.seen[0].dangling);
 assert.ok(!check('extra-tool-field','gem/1').seen[0].invalidAttachment);
 check('model-then-user','resp/2');
 assert.equal(check('url-mime','gem/1').seen[0].linkType,'image/png');
 const truncated=check('short-read','eyes/1',502);
 assert.ok(truncated.rules.includes('vision_relay_failed'));
 const follow=check('short-read-followup','plain/0');
 assert.ok(!follow.cache.length && follow.rules.includes('history_images_omitted'));
 for(const label of ['split-tool-message','split-client','same-content','split-any']){
   assert.ok(check(label,'eyes/1 plain/0').seen[0].question,label);
 }
 assert.ok(!check('tool-context','eyes/1 plain/0').seen[0].question);
 check('direct-first','eyes/1');
 assert.ok(check('direct-follow-up','plain/0').rules.includes('history_images_omitted'));
 check('direct-follow-up-any','eyes/1');
 for(const id of ['gem','resp','claude','chat']){
   const observed=check('wrong-label-'+id,id+'/1').seen[0];
   assert.ok(observed.pngType && !observed.jpegType,id);
 }
 assert.deepEqual(check('same-5-then-ask-again','plain/0').cache,[true]);
 assert.equal(byLabel.size,0);
 assert.equal(cases.length,21);
 console.log('PASS 21/21 image boundary checks');
 return cases;
}
