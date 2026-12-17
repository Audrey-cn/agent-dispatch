// From the repository root after npm ci and npm run build:core:
// node docs/examples/vision-fallback.mjs
// Real gateway, scripted responses. No provider keys or desktop profile needed.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDispatchServer, DEFAULT_SANITIZER_FLAGS } from '../../packages/core/dist/index.js';

const icon = await readFile(new URL('../../packages/ui/public/assets/dispatch.png', import.meta.url), 'base64');
const description = 'A folded cyan and blue ribbon forms a V on a white tile.';
const answer = 'Dispatch, a blue ribbon folded into a V.';
const calls = [];
const mock = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  calls.push({ path: req.url, messages: JSON.stringify(body.contents ?? body.messages) });
  res.setHeader('content-type', 'application/json');
  if (req.url === '/v1beta/models/vision:generateContent') {
    res.end(JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: description }] }, finishReason: 'STOP' }] }));
    return;
  }
  if (req.url === '/v1/messages') {
    res.writeHead(429, { 'retry-after': '60' });
    res.end(JSON.stringify({ error: { message: 'Rate limit reached' } }));
    return;
  }
  const content = answer;
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
});

const root = await mkdtemp(join(tmpdir(), 'dispatch-relay-'));
const gateway = createDispatchServer({
  sandbox: true, port: 0, dataDir: join(root, 'data'),
  configPath: join(root, 'config.json'), ccSwitchLiveStatePath: join(root, 'live-state.json'),
});
try {
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  const protocols = { vision: 'google-native', primary: 'anthropic', backup: 'openai' };
  const upstreams = Object.entries(protocols).map(([id, protocol]) => ({
    id, name: id, protocol, baseUrl: `http://127.0.0.1:${mock.address().port}`,
    apiKey: 'local-demo', enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
  }));
  gateway.store.setUpstreams({ version: 1, upstreams });
  const target = id => ({ upstreamId: id, model: id });
  gateway.store.setRoutes({
    version: 1, defaultSlotId: 'polaris',
    slots: [{
      slotId: 'polaris', displayName: 'Polaris', kind: 'orchestrator', maxTokens: 65536, maxOutputTokens: 4096,
      supportsImages: true, targets: [target('primary'), target('backup')],
      synergy: { enabled: true, auxiliaryRoles: [
        { id: 'eyes', kind: 'vision', target: target('vision'), visionMode: 'relay', visionScope: 'latest' },
      ] },
    }],
  });
  await gateway.start();
  const parts = [
    { text: 'Write a short alt text for this app icon.' },
    { inlineData: { mimeType: 'image/png', data: icon } },
  ];
  const response = await fetch(`http://127.0.0.1:${gateway.port}/v1beta/models/polaris:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agy-bridge-token': gateway.bridgeToken },
    body: JSON.stringify({ contents: [{ role: 'user', parts }] }),
    signal: AbortSignal.timeout(10000),
  });
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.candidates[0].content.parts[0].text, answer);
  assert.deepEqual(calls.map(c => c.path), [
    '/v1beta/models/vision:generateContent', '/v1/messages', '/v1/chat/completions',
  ]);
  assert.ok(calls[0].messages.includes(icon));
  for (const call of calls.slice(1)) {
    assert.ok(call.messages.includes(description));
    assert.ok(!call.messages.includes(icon));
  }
  const [record] = gateway.inspector.list();
  assert.equal(record.upstreamId, 'backup');
  assert.equal(record.failoverAttempts[0].statusCode, 429);
  assert.ok(record.sanitizations.some(a => a.rule === 'vision_relayed'));
  console.log('Polaris · Gemini (PNG) → Anthropic Messages (text, 429) → OpenAI Chat Completions (text, 200)');
  console.log(answer);
} finally {
  await gateway.stop();
  mock.close();
  await rm(root, { recursive: true, force: true });
}
