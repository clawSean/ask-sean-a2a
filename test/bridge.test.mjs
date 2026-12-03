import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { A2AClient, validateEndpoint, readToken } from '../src/a2a.mjs';

const token = 'synthetic-test-token-only';
function task(id = 'task-1', state = 'TASK_STATE_COMPLETED', text = 'hello') {
  return { id, contextId: 'context-1', status: { state }, ...(state === 'TASK_STATE_COMPLETED' ? { artifacts: [{ parts: [{ text }] }] } : {}) };
}
async function fixture(t, handler) {
  const dir = await mkdtemp(join(tmpdir(), 'ask-sean-test-'));
  const tokenFile = join(dir, 'synthetic.token');
  await writeFile(tokenFile, token, { mode: 0o600 });
  const requests = [];
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    requests.push({ body, headers: req.headers });
    await handler(body, res, requests);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }); });
  const endpoint = `http://127.0.0.1:${server.address().port}/a2a/v1`;
  const client = new A2AClient({ endpoint, tokenFile, pollMs: 5, requestTimeoutMs: 1000 });
  return { client, tokenFile, endpoint, requests };
}
function reply(res, body, result) { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result })); }

test('SendMessage exact wire, bearer/version headers, context continuity and retry identity', async t => {
  const f = await fixture(t, (body, res) => reply(res, body, { task: task() }));
  const args = { message: 'What did we decide?', context_id: 'prior-context', message_id: 'retry-key', wait_seconds: 0 };
  const first = await f.client.ask(args);
  const second = await f.client.ask(args);
  assert.equal(first.reply, 'hello'); assert.equal(first.context_id, 'context-1'); assert.equal(second.task_id, first.task_id);
  assert.deepEqual(f.requests[0].body.params, { message: { messageId: 'retry-key', role: 'ROLE_USER', parts: [{ text: args.message }], contextId: 'prior-context' }, configuration: { returnImmediately: true } });
  assert.equal(f.requests[0].headers.authorization, `Bearer ${token}`);
  assert.equal(f.requests[0].headers['a2a-version'], '1.0');
  assert.equal(f.requests[1].body.params.message.messageId, 'retry-key');
  assert.equal('taskId' in f.requests[0].body.params.message, false);
});

test('working task is polled with GetTask and answer is retrieved', async t => {
  const f = await fixture(t, (body, res) => reply(res, body, body.method === 'SendMessage' ? { task: task('task-1', 'TASK_STATE_WORKING') } : task()));
  const result = await f.client.ask({ message: 'test', wait_seconds: 1 });
  assert.equal(result.done, true); assert.equal(result.reply, 'hello');
  assert.deepEqual(f.requests.map(r => r.body.method), ['SendMessage', 'GetTask']);
  assert.deepEqual(f.requests[1].body.params, { id: 'task-1' });
});

test('bounded wait returns working IDs without duplicating sends', async t => {
  const f = await fixture(t, (body, res) => reply(res, body, { task: task('task-1', 'TASK_STATE_WORKING') }));
  const result = await f.client.ask({ message: 'test', wait_seconds: 0 });
  assert.equal(result.done, false); assert.equal(result.task_id, 'task-1'); assert.ok(result.message_id); assert.equal(f.requests.length, 1);
});

test('HTTP and JSON-RPC failures retain retry IDs and never expose remote error body', async t => {
  const f = await fixture(t, (body, res) => res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32001, message: token } })));
  const result = await f.client.ask({ message: 'test', message_id: 'stable-key' });
  assert.equal(result.delivery, 'unconfirmed'); assert.equal(result.message_id, 'stable-key');
  assert.match(result.error, /-32001/); assert.equal(JSON.stringify(result).includes(token), false); assert.equal(f.requests.length, 1);
});

test('polling failure preserves known task and does not resend', async t => {
  const f = await fixture(t, (body, res) => { if (body.method === 'SendMessage') reply(res, body, { task: task('task-1', 'TASK_STATE_WORKING') }); else { res.statusCode = 429; res.end('no'); } });
  const result = await f.client.ask({ message: 'test', wait_seconds: 1 });
  assert.equal(result.task_id, 'task-1'); assert.match(result.polling_error, /429/); assert.equal(f.requests.length, 2);
});

test('redirect refused, bearer never forwarded to new target', async t => {
  let targetHits = 0;
  const target = createServer((req, res) => { targetHits++; res.end(); });
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve));
  t.after(() => { target.closeAllConnections(); target.close(); });
  const f = await fixture(t, (body, res) => { res.writeHead(307, { Location: `http://127.0.0.1:${target.address().port}/steal` }); res.end(); });
  const result = await f.client.ask({ message: 'test' });
  assert.equal(result.delivery, 'unconfirmed'); assert.equal(targetHits, 0); assert.equal(f.requests.length, 1);
});

test('timeout does not cause blind resend and keeps idempotency key', async t => {
  const f = await fixture(t, () => {});
  f.client.requestTimeoutMs = 20;
  const result = await f.client.ask({ message: 'test', message_id: 'timeout-key' });
  assert.equal(result.message_id, 'timeout-key'); assert.equal(result.delivery, 'unconfirmed'); assert.equal(f.requests.length, 1);
});

test('wrong task identity and malformed response are rejected', async t => {
  const f = await fixture(t, (body, res) => reply(res, body, task('wrong-task')));
  await assert.rejects(f.client.get('expected-task'), /Mismatched/);
  const result = await f.client.ask({ message: 'test' });
  assert.match(result.error, /Invalid A2A task/);
});

test('endpoint, token permission, and argument validation fail closed', async t => {
  assert.throws(() => validateEndpoint('http://example.com/a2a/v1'), /HTTPS/);
  assert.throws(() => validateEndpoint('https://user:secret@example.com/a2a/v1'), /credentials/);
  const f = await fixture(t, (body, res) => reply(res, body, { task: task() }));
  await assert.rejects(f.client.ask({ message: 'x', context_id: '../unsafe' }), /context/);
  await assert.rejects(f.client.ask({ message: 'é'.repeat(40000) }), /UTF-8/);
  await assert.rejects(f.client.ask({ message: 'x', wait_seconds: 46 }), /45/);
  if (process.platform !== 'win32') { await chmod(f.tokenFile, 0o644); await assert.rejects(readToken(f.tokenFile), /private/); }
  assert.equal(f.requests.length, 0);
});

test('real stdio MCP initialize, tool listing, ask, and task retrieval', async t => {
  const f = await fixture(t, (body, res) => reply(res, body, body.method === 'SendMessage' ? { task: task() } : task()));
  const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], env: { ...process.env, ASK_SEAN_TOKEN_FILE: f.tokenFile, ASK_SEAN_ENDPOINT: f.endpoint }, stderr: 'pipe' });
  const client = new Client({ name: 'test-client', version: '1' });
  t.after(async () => { await client.close(); });
  await client.connect(transport);
  assert.deepEqual((await client.listTools()).tools.map(x => x.name), ['ask_sean', 'get_sean_task']);
  const answer = await client.callTool({ name: 'ask_sean', arguments: { message: 'Hello', wait_seconds: 0 } });
  assert.equal(answer.isError, false); assert.equal(JSON.parse(answer.content[0].text).reply, 'hello');
  const polled = await client.callTool({ name: 'get_sean_task', arguments: { task_id: 'task-1' } });
  assert.equal(JSON.parse(polled.content[0].text).task_id, 'task-1');
});
