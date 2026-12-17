// Optional macOS integration test. Only the disposable loopback gateway is reachable.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, realpathSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { AgentManager, createDispatchServer } from '@dispatch/core';

assert.equal(process.platform, 'darwin', 'Requires macOS sandbox-exec');
const command = name => execFileSync('/usr/bin/which', [name], { encoding:'utf8' }).trim();
const cli = command('codex');
const home = realpathSync(mkdtempSync(join(tmpdir(), 'dispatch-native-catalog-')));
const dataDir = join(home,'gateway');
const profile = join(home,'.codex');
const config = join(profile,'config.toml');
const original = 'cli_auth_credentials_store = "file"\ncheck_for_update_on_startup = false\n';
const gateway = createDispatchServer({port:0, dataDir, configPath:join(home,'config.json'), sandbox:true,
  ccSwitchLiveStatePath:join(home,'switch.json')});
const slot = id => ({slotId:id, displayName:id, maxTokens:65536, maxOutputTokens:8192,
  supportsImages:false, targets:[{upstreamId:'fixture',model:'fixture'}]});

async function discover(claude = false) {
  const policy = '(version 1)(allow default)(deny network-outbound)' +
    '(allow network-outbound (remote ip "localhost:' + gateway.port + '"))' +
    '(deny file-write*)(allow file-write* (subpath ' + JSON.stringify(home) + ') (literal "/dev/null") (literal "/dev/tty"))';
  const args = claude
    ? [command('claude'),'-p','--verbose','--input-format','stream-json','--output-format','stream-json',
       '--strict-mcp-config','--tools','','--setting-sources','user']
    : [cli,'app-server','--stdio','--strict-config'];
  const child = spawn('/usr/bin/sandbox-exec',['-p',policy,...args],{
    cwd:home, stdio:['pipe','pipe','ignore'], env:{
      HOME:home, CODEX_HOME:profile, TMPDIR:home, PATH:process.env.PATH, USER:'tester', LANG:'en_US.UTF-8',
      CLAUDE_CONFIG_DIR:join(home,'.claude'),CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1',
      HTTP_PROXY:'http://127.0.0.1:1', HTTPS_PROXY:'http://127.0.0.1:1',
      NO_PROXY:'127.0.0.1,localhost', no_proxy:'127.0.0.1,localhost',
    },
  });
  const exit = once(child,'exit');
  const timeout = setTimeout(()=>child.kill('SIGKILL'),12000);
  const send = request => child.stdin.write(JSON.stringify({jsonrpc:'2.0',...request})+'\n');
  const models = [];
  const cursors = new Set();
  let listId = 2;
  try {
    if (claude) {
      child.stdin.write(JSON.stringify({type:'control_request',request_id:'init',request:{subtype:'initialize',hooks:{}}})+'\n');
    } else send({id:1,method:'initialize',params:{clientInfo:{name:'dispatch_test',version:'0.1.0'},capabilities:{experimentalApi:true}}});
    for await (const line of createInterface({input:child.stdout})) {
      const event = JSON.parse(line);
      assert.ok(!event.error, 'Native model discovery failed');
      if (claude && event.type === 'control_response') {
        return event.response.response.models.map(row=>row.value).filter(id=>id!=='default');
      }
      if (event.id === 1) {
        send({method:'initialized'});
        send({id:2,method:'model/list',params:{limit:100}});
      }
      if (event.id === listId) {
        const {data, nextCursor} = event.result;
        models.push(...data);
        if (!nextCursor) return models;
        assert.ok(!cursors.has(nextCursor), 'Repeated pagination cursor');
        cursors.add(nextCursor);
        send({id:++listId,method:'model/list',params:{limit:100,cursor:nextCursor}});
      }
    }
    throw Error('Native model list unavailable');
  } finally {
    child.stdin.end();
    await exit;
    clearTimeout(timeout);
  }
}
try {
  mkdirSync(profile);
  writeFileSync(config, original);
  await gateway.start();
  const save = slots => gateway.store.setRoutes({version:1,slots,defaultSlotId:'normal'});
  const group = {...slot('group'),kind:'orchestrator',synergy:{enabled:true,auxiliaryRoles:[]}};
  save([group,slot('normal')]);
  const mgr = new AgentManager({home,dataDir,stateDir:join(home,'private'),port:gateway.port,
    slots:()=>gateway.store.getRoutes().slots});
  function apply(action, id = 'codex') {
    const plan = mgr.preview({ids:[id],action,model:'normal'});
    const result = mgr.apply(plan.id)[0];
    assert.ok(result.ok, JSON.stringify({id,action,plan:plan.items,result}));
  }
  apply('takeover');
  const first = await discover();
  assert.deepEqual(first.map(r=>r.id).sort(),['group','normal']);
  assert.equal(first.find(r=>r.isDefault)?.id,'normal');
  const previous = readFileSync(config,'utf8');
  save([slot('normal'),{...slot('vision'),supportsImages:true,effortVariants:[{effort:'high'}]}]);
  const latest = await discover();
  assert.deepEqual(latest.map(r=>r.id).sort(),['normal','vision@effort-high']);
  const large = [slot('normal'), ...Array.from({length:129}, (_,i)=>slot('model-'+i))];
  save(large);
  assert.deepEqual((await discover()).map(r=>r.id).sort(), large.map(r=>r.slotId).sort());
  assert.ok(readFileSync(config,'utf8') === previous, 'Refreshing must not require a config rewrite');
  assert.ok(!existsSync(join(profile,'auth.json')));
  apply('restore');
  assert.ok(readFileSync(config,'utf8') === original, 'Expected byte-exact restore');
  console.log('Codex model/list: group + normal → normal + vision@effort-high → 130 IDs, same key, original restored');
  if (process.argv.includes('--claude')) {
    save([group,slot('normal'),{...slot('vision'),effortVariants:[{effort:'high'}]}]);
    writeFileSync(join(home,'.claude.json'), '{}');
    apply('takeover','claude');
    assert.deepEqual((await discover(true)).sort(),['group','normal','vision@effort-high']);
    save(large);
    apply('takeover','claude');
    assert.deepEqual((await discover(true)).sort(), large.map(r=>r.slotId).sort());
    apply('restore','claude');
    assert.ok(!existsSync(join(home,'.claude/settings.json')));
    console.log('Claude Code picker: three public IDs → 130 after explicit sync, no duplicate aliases, settings restored');
  }
} finally {
  await gateway.stop();
  rmSync(home,{recursive:true,force:true});
}
