import { readFile, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const TERMINAL = new Set(['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_REJECTED', 'TASK_STATE_CANCELED']);
const CONTEXT = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_RESPONSE = 1024 * 1024;
const execFileAsync = promisify(execFile);

export function validateEndpoint(value) {
  const url = new URL(value);
  if (url.username || url.password || url.hash || url.search) throw new Error('Endpoint must not contain credentials, query, or fragment');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw new Error('Use HTTPS except on loopback');
  return url.href;
}

export async function readToken(tokenFile) {
  if (!tokenFile) throw new Error('ASK_SEAN_TOKEN_FILE is required');
  const info = await stat(tokenFile);
  if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o077))) throw new Error('Token file must be a private regular file (chmod 600)');
  const token = (await readFile(tokenFile, 'utf8')).trim();
  if (!token || /\s/.test(token)) throw new Error('Token file must contain one nonempty bearer token');
  return token;
}

export async function readOpToken(opRef, opBin = 'op', env = process.env) {
  if (typeof opRef !== 'string' || !opRef.startsWith('op://') || /[\r\n\0]/.test(opRef)) throw new Error('Invalid 1Password secret reference');
  try {
    const { stdout } = await execFileAsync(opBin, ['read', opRef], { encoding: 'utf8', timeout: 10000, maxBuffer: 65536, windowsHide: true, env });
    const token = stdout.trim();
    if (!token || /\s/.test(token)) throw new Error('Invalid bearer token');
    return token;
  } catch {
    // execFile failures contain stdout/stderr and command details. Never propagate them.
    throw new Error('1Password token lookup failed; check CLI authentication and secret reference');
  }
}

export function summarize(task, messageId) {
  if (!task || typeof task.id !== 'string' || !task.id || typeof task.status?.state !== 'string') throw new Error('Invalid A2A task response');
  const texts = (task.artifacts ?? []).flatMap(a => a.parts ?? []).filter(p => typeof p.text === 'string').map(p => p.text);
  const statusText = (task.status.message?.parts ?? []).filter(p => typeof p.text === 'string').map(p => p.text).join('\n');
  return {
    task_id: task.id,
    context_id: task.contextId,
    ...(messageId ? { message_id: messageId } : {}),
    state: task.status.state,
    done: TERMINAL.has(task.status.state),
    reply: texts.join('\n\n'),
    ...(statusText ? { status_message: statusText } : {}),
    ...(!TERMINAL.has(task.status.state) ? { next_action: 'Poll get_sean_task with this task_id; do not resend as new work.' } : {})
  };
}

export class A2AClient {
  #opToken;
  constructor({ endpoint = 'http://127.0.0.1:18789/a2a/v1', tokenFile, tokenOpRef, opBin = 'op', pollMs = 3000, requestTimeoutMs = 10000 }) {
    if (Boolean(tokenFile) === Boolean(tokenOpRef)) throw new Error('Configure exactly one token source: ASK_SEAN_TOKEN_OP_REF or ASK_SEAN_TOKEN_FILE');
    this.endpoint = validateEndpoint(endpoint);
    this.tokenFile = tokenFile;
    this.tokenOpRef = tokenOpRef;
    this.opBin = opBin;
    this.pollMs = pollMs;
    this.requestTimeoutMs = requestTimeoutMs;
  }

  async initialize() {
    if (this.tokenOpRef) {
      this.#opToken ??= readOpToken(this.tokenOpRef, this.opBin);
      await this.#opToken;
    } else await readToken(this.tokenFile);
  }

  async rpc(method, params, timeoutMs = this.requestTimeoutMs) {
    await this.initialize();
    const token = this.tokenOpRef ? await this.#opToken : await readToken(this.tokenFile);
    const id = randomUUID();
    let response;
    try {
      response = await fetch(this.endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'A2A-Version': '1.0' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
      });
    } catch {
      throw new Error('A2A transport failed or timed out; no automatic retry was attempted');
    }
    if (!response.ok) { await response.body?.cancel(); throw new Error(`A2A HTTP ${response.status}`); }
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > MAX_RESPONSE) throw new Error('A2A response too large');
        chunks.push(chunk);
      }
    } catch {
      throw new Error('A2A response unreadable, timed out, or exceeded 1 MiB');
    }
    let data;
    try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('Invalid A2A JSON response'); }
    if (data.jsonrpc !== '2.0' || data.id !== id) throw new Error('Mismatched A2A response');
    if (data.error) throw new Error(`A2A JSON-RPC error ${Number.isInteger(data.error.code) ? data.error.code : 'unknown'}`);
    return data.result;
  }

  async get(taskId, timeoutMs) {
    if (typeof taskId !== 'string' || !taskId || taskId.length > 256) throw new Error('task_id must be a nonempty string up to 256 characters');
    const result = summarize(await this.rpc('GetTask', { id: taskId }, timeoutMs));
    if (result.task_id !== taskId) throw new Error('Mismatched A2A task');
    return result;
  }

  async ask({ message, context_id, message_id = randomUUID(), wait_seconds = 30 }) {
    if (typeof message !== 'string' || !message.trim() || Buffer.byteLength(message) > 65536) throw new Error('message must contain 1–65536 UTF-8 bytes');
    if (context_id !== undefined && (typeof context_id !== 'string' || !CONTEXT.test(context_id))) throw new Error('Invalid context_id');
    if (typeof message_id !== 'string' || !CONTEXT.test(message_id)) throw new Error('Invalid message_id');
    if (!Number.isFinite(wait_seconds) || wait_seconds < 0 || wait_seconds > 45) throw new Error('wait_seconds must be between 0 and 45');
    const deadline = Date.now() + wait_seconds * 1000;
    let result;
    try {
      const response = await this.rpc('SendMessage', {
        message: { messageId: message_id, role: 'ROLE_USER', parts: [{ text: message }], ...(context_id ? { contextId: context_id } : {}) },
        configuration: { returnImmediately: true }
      }, Math.min(this.requestTimeoutMs, Math.max(1, wait_seconds * 1000 || this.requestTimeoutMs)));
      result = summarize(response?.task, message_id);
    } catch (error) {
      return { error: error.message, message_id, ...(context_id ? { context_id } : {}), delivery: 'unconfirmed', next_action: 'If retrying, reuse this message_id with the exact same message and context_id. A timeout does not mean work stopped.' };
    }
    while (!result.done && Date.now() + this.pollMs < deadline) {
      await sleep(this.pollMs);
      try {
        const polled = await this.get(result.task_id, Math.min(this.requestTimeoutMs, deadline - Date.now()));
        if (polled.task_id !== result.task_id) throw new Error('Mismatched A2A task');
        result = { ...polled, message_id };
      } catch (error) {
        return { ...result, polling_error: error.message, next_action: 'Poll get_sean_task later using this task_id; do not start new work.' };
      }
    }
    return result;
  }
}
