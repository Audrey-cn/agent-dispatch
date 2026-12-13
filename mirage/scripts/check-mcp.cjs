// Exercise the exact stdio command from the desktop's copied MCP configuration.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { basename, join, isAbsolute } = require('node:path');

module.exports = async function verifyMcp({ command, args }, code) {
  assert.ok(isAbsolute(command));
  assert.equal(basename(command), process.platform === 'win32' ? 'mirage-dispatch.exe' : 'mirage-dispatch');
  assert.deepEqual(args, ['--mcp']);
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
        assert.ok(frame.result && !frame.result.isError);
        return frame.result;
      }
    }
  }
  try {
    await once(child,'spawn');
    send(1, 'initialize', {protocolVersion:'2025-06-18', capabilities:{}, clientInfo:{name:'mirage-smoke', version:'1'}});
    await read(1);
    send(undefined, 'notifications/initialized', {});
    send(2, 'tools/call', {name:'dispatch_verify', arguments:{code}});
    assert.equal((await read(2)).structuredContent.verified, true);
    child.stdin.end();
    const [status] = await once(child,'close');
    assert.equal(status, 0);
  } finally {
    if (child.exitCode === null) child.kill();
  }
};
