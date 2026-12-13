// Exercise the exact stdio command from the desktop's copied MCP configuration.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { basename, join, isAbsolute } = require('node:path');

module.exports = async function verifyMcp({ command, args }, code) {
  assert.ok(isAbsolute(command));
  assert.equal(basename(command), process.platform === 'win32' ? 'mirage-dispatch.exe' : 'mirage-dispatch');
  const project = args.length > 1;
  if (project) {
    assert.deepEqual(args.slice(0,2), ['--mcp','--project']);
    assert.ok(isAbsolute(args[2]));
    assert.equal(args[3], '--pin');
    assert.match(args[4], /^[0-9a-f]{64}$/);
  } else assert.deepEqual(args, ['--mcp']);
  const dir = process.env.MIRAGE_DATA_DIR;
  assert.ok(dir && isAbsolute(dir));
  const child = spawn(command, args, {
    cwd: join(dir, '..'),
    env: { HOME: dir, USERPROFILE: dir, MIRAGE_DATA_DIR: dir,
      SYSTEMROOT:process.env.SYSTEMROOT, TEMP:process.env.TEMP, TMP:process.env.TMP, TMPDIR:process.env.TMPDIR },
    timeout:15000, windowsHide:true, stdio:['pipe','pipe','inherit'],
  });
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const send = (id, method, params) => child.stdin.write(JSON.stringify({jsonrpc:'2.0', id, method, params}) + '\n');
  async function read(id) {
    for (;;) {
      const line = await lines.next();
      assert.ok(!line.done, 'MCP server closed before receipt');
      const frame = JSON.parse(line.value);
      if (frame.id === id) {
        assert.ok(frame.result && !frame.result.isError,
          'MCP call ' + id + ' failed: ' + (frame.error?.message || frame.result?.content?.[0]?.text || 'no response'));
        return frame.result;
      }
    }
  }
  let jobId;
  try {
    await once(child,'spawn');
    send(1, 'initialize', {protocolVersion:'2025-06-18', capabilities:{}, clientInfo:{name:'mirage-smoke', version:'1'}});
    await read(1);
    send(undefined, 'notifications/initialized', {});
    send(2, 'tools/call', {name:'dispatch_verify', arguments:{code}});
    const receipt = (await read(2)).structuredContent;
    assert.equal(receipt.verified, true);
    if (project) {
      assert.equal(receipt.project, args[4]);
      const call = async (id,name,inputs) => {
        send(id, 'tools/call', {name, arguments:inputs});
        return (await read(id)).structuredContent;
      };
      const info = await call(3,'dispatch_info',{});
      assert.ok(info.capabilities.includes('unique-lines'));
      const task = await call(4,'submit_task',{key:'smoke-1',capability:'unique-lines',text:'one\ntwo\none'});
      assert.equal(task.state,'pending');
      const ref = {task_id:task.task_id};
      jobId = task.task_id;
      assert.equal((await call(5,'run_task',ref)).state,'accepted');
      const result = await call(6,'inspect_task',{...ref,include_artifact:true});
      assert.equal(result.untrusted_artifact, 'one\ntwo');
    }
    child.stdin.end();
    const [status] = await once(child,'close');
    assert.equal(status, 0);
    return jobId;
  } finally {
    if (child.exitCode === null) child.kill();
  }
};
