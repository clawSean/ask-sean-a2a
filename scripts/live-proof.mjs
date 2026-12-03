// Run explicitly against an authorized, configured peer. Not part of unit tests.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const client = new Client({ name: 'ask-sean-live-proof', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('../src/server.mjs', import.meta.url))],
  env: Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)),
  stderr: 'inherit',
});
const receipts = [];
async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(Boolean(result.isError), false, 'MCP tool reported an error');
  return JSON.parse(result.content.find(p => p.type === 'text').text);
}
async function finish(task) {
  const deadline = Date.now() + 240000;
  while (!task.done && Date.now() < deadline) {
    await sleep(4000);
    task = await call('get_sean_task', { task_id: task.task_id });
  }
  assert.equal(task.state, 'TASK_STATE_COMPLETED');
  return task;
}
try {
  await client.connect(transport);
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(t => t.name).sort(), ['ask_sean', 'get_sean_task']);
  const marker = `lobster-${randomUUID()}`;
  const request = { message: `This is an authorized A2A connectivity test. Do not use tools or write files. Remember the exact test phrase ${marker} in this conversation only. Reply with that phrase only.`, message_id: randomUUID(), wait_seconds: 0 };
  const first = await call('ask_sean', request);
  assert.ok(first.task_id && first.context_id);
  receipts.push({ check: 'async_submission', task_id: first.task_id, state: first.state });
  const completed = await finish(first);
  assert.ok(completed.reply.includes(marker), 'Initial answer missing challenge');
  const duplicate = await call('ask_sean', request);
  assert.equal(duplicate.task_id, first.task_id, 'Duplicate started different task');
  receipts.push({ check: 'same_message_deduplicated', task_id: duplicate.task_id });
  await sleep(4000);
  const follow = await finish(await call('ask_sean', { message: 'Without using tools, repeat the exact test phrase I asked you to remember in the previous turn. Reply with the phrase only.', context_id: first.context_id, wait_seconds: 0 }));
  assert.ok(follow.reply.includes(marker), 'Context continuity failed');
  receipts.push({ check: 'followup_context', task_id: follow.task_id, context_id: follow.context_id });
  await sleep(4000);
  const reread = await call('get_sean_task', { task_id: first.task_id });
  assert.equal(reread.reply, completed.reply);
  receipts.push({ check: 'original_task_retrievable', task_id: reread.task_id });
  // Record synthetic proof only, never credentials or unrelated agent content.
  console.log(JSON.stringify({ ok: true, boundary: 'MCP stdio -> A2A -> real agent -> MCP result (not GUI proof)', receipts }, null, 2));
} finally {
  await client.close();
}
