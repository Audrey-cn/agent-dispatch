// Launch the actual installed bundle on a disposable port with no live provider or client.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { cp, mkdtemp, mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { DEFAULT_SANITIZER_FLAGS } from '@dispatch/core';
const executable = resolve(process.argv[2] || 'release/mac-arm64/Dispatch.app/Contents/MacOS/Dispatch');
const root = await mkdtemp(join(tmpdir(),'dispatch-app-'));
const config = join(root, 'config.json');
const data = join(root,'data');
let calls = 0;
const mock = createServer(async(req,res) => {
  for await (const chunk of req) void chunk;
  calls++;
  res.writeHead(200, {'content-type':'application/json'});
  res.end(JSON.stringify({model:'demo',choices:[{message:{role:'assistant',content:'OK'},finish_reason:'stop'}],
    usage:{prompt_tokens:10,completion_tokens:1,total_tokens:11}}));
});
let proc;
try {
  mock.listen(0, '127.0.0.1');
  await once(mock,'listening');
  const listener = createServer().listen(0,'127.0.0.1');
  await once(listener,'listening');
  const port = listener.address().port;
  listener.close();
  const url = 'http://127.0.0.1:'+port;
  const admin = randomBytes(32).toString('hex');
  await mkdir(data, {mode:0o700});
  const save = (file, value) => writeFile(join(data,file), JSON.stringify(value),{mode:0o600});
  await writeFile(config,'{}');
  await save('desktop-prefs.json',{autoCheckUpdates:false,autoDownload:false,autoLaunch:false});
  await save('upstreams.json',{version:1,upstreams:[{id:'test',name:'Fixture',protocol:'openai',enabled:true,apiKey:'test-only',
    baseUrl:'http://127.0.0.1:'+mock.address().port,sanitizer:{...DEFAULT_SANITIZER_FLAGS}}]});
  await save('routes.json',{version:1,defaultSlotId:'example',slots:[{slotId:'example',displayName:'Test',maxTokens:65536,
    maxOutputTokens:4096,supportsImages:false,targets:[{upstreamId:'test',model:'demo'}]}]});
  const args = ['--user-data-dir='+join(root,'profile'),'--hidden'];
  const missingUi = process.argv.includes('--update-missing-ui');
  let entry = executable, receipt;
  if (missingUi || process.argv.includes('--update-trial')) {
    // Run the post-swap handshake only in a disposable copy of the built app.
    assert.ok(['darwin', 'win32'].includes(process.platform));
    const mac = process.platform === 'darwin';
    const original = resolve(executable, mac ? '../../..' : '..');
    if (mac) assert.equal(basename(original), 'Dispatch.app');
    else assert.equal(basename(executable), 'Dispatch.exe');
    const trial = join(root, mac ? 'Dispatch.app' : 'Dispatch');
    await cp(original,trial,{recursive:true,verbatimSymlinks:true});
    entry = join(trial, mac ? 'Contents/MacOS/Dispatch' : 'Dispatch.exe');
    if (missingUi) await rm(join(trial, mac ? 'Contents/Resources/ui/index.html' : 'resources/ui/index.html'));
    const stage = await mkdtemp(join(root,'.dispatch-update-'));
    receipt = join(stage,'ready');
    args.push('--dispatch-update='+basename(stage));
  }
  proc=spawn(entry,args,{stdio:['ignore','ignore','inherit'],
    env:{...process.env,HOME:root,DISPATCH_CONFIG_PATH:config,DISPATCH_DATA_DIR:data,DISPATCH_PORT:String(port),
      DISPATCH_RESTART_DRY_RUN:'1',DISPATCH_ADMIN_TOKEN:admin,DISPATCH_UI_DEV_URL:''}});
  const stopped=once(proc,'exit');
  if (missingUi) {
    const result = await Promise.race([stopped, sleep(15000, undefined, {ref:false})]);
    assert.equal(result?.[0],1);
    await assert.rejects(readFile(receipt), {code:'ENOENT'});
    assert.equal(await readFile(config,'utf8'),'{}');
    assert.equal(calls,0);
    console.log('Missing UI rejected without a ready receipt, client write or model call.');
  } else {
    for(let i=0;i<(receipt?470:160);i++){
      assert.equal(proc.exitCode,null);
      if(receipt && await readFile(receipt,'utf8').catch(()=>null)!=='ok') {
        await sleep(100);
        continue;
      }
      if(await fetch(url+'/health').then(r=>r.ok).catch(()=>false))break;
      await sleep(100);
    }
    if(receipt) assert.equal(await readFile(receipt,'utf8'),'ok');
    assert.equal((await (await fetch(url+'/health')).json()).status,'ok');
    const path=url+'/v1beta/models/example:generateContent';
    const post=(key)=>fetch(path,{method:'POST',headers:{'content-type':'application/json','x-agy-bridge-token':key},
      body:JSON.stringify({contents:[{role:'user',parts:[{text:'OK'}]}]}),signal:AbortSignal.timeout(7000)});
    assert.ok([401,403].includes((await post('mdp_'+'a'.repeat(64))).status));
    assert.equal(calls,0);
    const token=async name=>(await readFile(join(data,name+'.token'),'utf8')).trim();
    const r=await post(await token('bridge'));
    assert.equal(r.status,200);
    assert.equal((await r.json()).candidates[0].content.parts[0].text,'OK');
    assert.equal(calls,1);
    const mcp = await fetch(url+'/mcp',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+await token('mcp')},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}})});
    assert.deepEqual((await mcp.json()).result.tools.map(t=>t.name),['dispatch_generate_image']);
    assert.equal((await fetch(url+'/admin/dispatch/routes',{headers:{'x-admin-token':admin}})).status,404);
    assert.equal((await readdir(data)).some(n=>/^(dispatch-project|client-grants|dispatch-pool)/.test(n)),false);
    assert.equal(await readFile(config,'utf8'),'{}');
    console.log('Installed app verified: one request, one reply, no extra calls, no legacy route, image MCP only.');
    proc.kill('SIGTERM');
    await Promise.race([stopped,sleep(3000,undefined,{ref:false})]);
  }
} finally {
  if(proc?.pid && proc.exitCode === null && proc.signalCode === null)proc.kill('SIGKILL');
  mock.closeAllConnections();
  mock.close();
  await rm(root,{recursive:true,force:true,maxRetries:5});
}
