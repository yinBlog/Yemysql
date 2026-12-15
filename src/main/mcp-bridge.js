#!/usr/bin/env node
// MCP stdio 桥接：供只支持 stdio 方式的 AI 客户端（如 Claude Desktop）使用。
// 从 stdin 逐行读取 JSON-RPC 消息，转发到正在运行的 MySQL 客户端内置 MCP 服务（HTTP），再把响应写回 stdout。
// 运行方式：ELECTRON_RUN_AS_NODE=1 "<客户端 exe>" mcp-bridge.js，或直接 node mcp-bridge.js
// 环境变量：YEMYSQL_MCP_URL（默认 http://127.0.0.1:17666/mcp）、YEMYSQL_MCP_TOKEN（必填，在客户端「MCP 服务」里复制）
const http = require('http');
const readline = require('readline');

const url = new URL(process.env.YEMYSQL_MCP_URL || 'http://127.0.0.1:17666/mcp');
const token = process.env.YEMYSQL_MCP_TOKEN || '';
let sessionId = null;

const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const ids = (msg) => (Array.isArray(msg) ? msg : [msg]).filter((m) => m && m.method && m.id !== undefined).map((m) => m.id);

function post(body) {
  return new Promise((resolve, reject) => {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: 'Bearer ' + token,
      'Content-Length': Buffer.byteLength(body),
    };
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;
    const req = http.request({ hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers }, (res) => {
      if (res.headers['mcp-session-id']) sessionId = res.headers['mcp-session-id'];
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, type: String(res.headers['content-type'] || ''), text: Buffer.concat(chunks).toString('utf-8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function fail(msg, message) {
  for (const id of ids(msg)) write({ jsonrpc: '2.0', id, error: { code: -32000, message } });
}

async function forward(line) {
  let msg;
  try { msg = JSON.parse(line); } catch (_) { return write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  try {
    const r = await post(line);
    if (r.status === 202 || !r.text.trim()) return;
    if (r.type.includes('text/event-stream')) {
      for (const ev of r.text.split(/\r?\n\r?\n/)) {
        const data = ev.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
        if (data) process.stdout.write(data.replace(/\n/g, ' ') + '\n');
      }
      return;
    }
    let out;
    try { out = JSON.parse(r.text); } catch (_) { return fail(msg, `MCP 服务返回了无法解析的内容（HTTP ${r.status}）`); }
    if (r.status === 401) return fail(msg, '令牌无效：请在 MySQL 客户端「MCP 服务」中复制最新配置');
    for (const o of Array.isArray(out) ? out : [out]) if (o && o.jsonrpc) write(o);
  } catch (e) {
    fail(msg, `无法连接 MySQL 客户端的 MCP 服务（${url.href}）：请确认客户端已打开并启用了 MCP 服务。${e.code ? ' [' + e.code + ']' : ''}`);
  }
}

const rl = readline.createInterface({ input: process.stdin });
const pending = new Set();
rl.on('line', (line) => {
  if (!line.trim()) return;
  const p = forward(line).finally(() => pending.delete(p));
  pending.add(p);
});
rl.on('close', async () => { await Promise.all(pending); process.exit(0); });
