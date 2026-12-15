// MCP（Model Context Protocol）服务：让 Claude 等 AI 助手通过本客户端已保存的连接查看结构、执行查询。
// 传输：Streamable HTTP（仅监听 127.0.0.1，Bearer 令牌鉴权）；另附 stdio 桥接脚本 mcp-bridge.js 供只支持 stdio 的客户端使用。
// 权限按连接单独设置：off（不暴露）/ read（只读）/ write（可写，每次弹窗确认）/ write-auto（可写，不确认）。
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const SERVER_NAME = 'yemysql';
const SERVER_VERSION = '1.0.0';
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PORT = 17666;
const PERMS = ['off', 'read', 'write', 'write-auto'];
const IDLE_MS = 5 * 60 * 1000;      // MCP 自有连接空闲 5 分钟后断开
const MAX_ROWS_CAP = 1000;
const CELL_MAX = 2000;              // 单元格文本最长返回字符数
const LOG_MAX = 100;

// ====================== SQL 只读判定 ======================
// 去掉注释与字符串/引号标识符内容，便于做关键字扫描。
// opts.backslash：字符串里 \ 是否为转义符；opts.mysql：启用 # 行注释，且 /*! ... */ 可执行注释的内容按 SQL 保留
function stripSql(sql, opts = {}) {
  let out = '';
  const s = String(sql || '');
  let i = 0;
  while (i < s.length) {
    const c = s[i], n = s[i + 1];
    if (c === '-' && n === '-') { while (i < s.length && s[i] !== '\n') i++; out += ' '; continue; }
    if (c === '#' && opts.mysql) { while (i < s.length && s[i] !== '\n') i++; out += ' '; continue; }
    if (c === '/' && n === '*') {
      if (opts.mysql && (s[i + 2] === '!' || s[i + 2] === '+')) { i += 3; while (/\d/.test(s[i] || '')) i++; out += ' '; continue; } // 可执行注释：内容照常扫描
      const e = s.indexOf('*/', i + 2); i = e < 0 ? s.length : e + 2; out += ' '; continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      // PostgreSQL 的 E'...' 字符串总是支持反斜杠转义
      const eStr = c === "'" && /[eE]/.test(s[i - 1] || '') && !/[A-Za-z0-9_]/.test(s[i - 2] || '');
      const bs = c !== '`' && (opts.backslash || eStr);
      let j = i + 1;
      while (j < s.length) {
        if (bs && s[j] === '\\') { j += 2; continue; }
        if (s[j] === c) { if (s[j + 1] === c) { j += 2; continue; } break; }
        j++;
      }
      out += c === "'" ? "''" : '""'; i = j + 1; continue;
    }
    if (c === '$' && !opts.mysql) { // PostgreSQL 美元引号 $tag$...$tag$
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(s.slice(i));
      if (m && !/[A-Za-z0-9_]/.test(s[i - 1] || '')) { const e = s.indexOf(m[0], i + m[0].length); i = e < 0 ? s.length : e + m[0].length; out += "''"; continue; }
    }
    out += c; i++;
  }
  return out;
}

const READ_HEADS = ['SELECT', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'WITH', 'PRAGMA', 'VALUES', 'TABLE'];
// 嵌套在只读语句里也会写数据的关键字（pg 的 WITH ... INSERT、SELECT INTO、EXPLAIN ANALYZE 等）；后跟 "(" 视为函数调用不算
const WRITE_WORDS = /\b(INSERT|UPDATE|DELETE|MERGE|UPSERT|INTO|ANALYZE|ANALYSE|CREATE|DROP|ALTER|TRUNCATE|GRANT|REVOKE|LOCK|COMMIT|ROLLBACK)\b(?!\s*\()/i;

function classifyOnce(sql, opts) {
  const body = stripSql(sql, opts).trim().replace(/;\s*$/, '').trim();
  const multi = body.includes(';');
  const head = (body.match(/^[A-Za-z]+/) || [''])[0].toUpperCase();
  let readOnly = !multi && READ_HEADS.includes(head);
  if (readOnly && !['SHOW', 'DESCRIBE', 'DESC'].includes(head) && WRITE_WORDS.test(body)) readOnly = false;
  if (readOnly && head === 'PRAGMA' && body.includes('=')) readOnly = false;
  return { empty: !body, multi, head, readOnly, stripped: body };
}

// 判定 SQL 是否为单条只读语句。反斜杠是否转义取决于服务端设置（NO_BACKSLASH_ESCAPES / standard_conforming_strings），
// 因此两种解读都要判为只读才算只读，避免借字符串边界藏入第二条语句。
function classifySql(sql, type = 'mysql') {
  const mysql = type === 'mysql' || type === 'mariadb';
  const a = classifyOnce(sql, { mysql, backslash: true });
  const b = classifyOnce(sql, { mysql, backslash: false });
  return { ...b, multi: a.multi || b.multi, readOnly: a.readOnly && b.readOnly };
}

// 只读 SELECT/WITH 且未自带 LIMIT 时追加 LIMIT，避免把整张大表读进内存
function withLimit(sql, cls, n) {
  if (!['SELECT', 'WITH'].includes(cls.head)) return null;
  if (/\b(LIMIT|FETCH|OFFSET|FOR)\b/i.test(cls.stripped)) return null;
  return String(sql).trim().replace(/;\s*$/, '') + '\nLIMIT ' + n; // 换行追加，末尾若是 -- 注释也不受影响
}

// 只读查询：PostgreSQL 走扩展协议（服务端拒绝一次多条语句），其余走驱动的通用 query
async function readQuery(w, type, sql) {
  if (type === 'postgres' || type === 'postgresql') {
    const r = await w.raw.query({ text: sql, queryMode: 'extended' });
    if (r.fields && r.fields.length) return { kind: 'select', columns: r.fields.map((f) => f.name), rows: r.rows || [] };
    return { kind: 'modify', affectedRows: r.rowCount };
  }
  return w.driver.query(w.raw, sql);
}

// ====================== 结果序列化 ======================
function cell(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return v.toString();
  if (Buffer.isBuffer(v)) return v.length > 64 ? `<binary ${v.length} bytes>` : '0x' + v.toString('hex');
  if (v instanceof Uint8Array) return `<binary ${v.length} bytes>`;
  if (v instanceof Date) return isNaN(v) ? String(v) : v.toISOString();
  if (typeof v === 'object') { try { v = JSON.stringify(v); } catch (_) { v = String(v); } }
  if (typeof v === 'string' && v.length > CELL_MAX) return v.slice(0, CELL_MAX) + `…(共 ${v.length} 字符)`;
  return v;
}
const serializeRows = (rows, columns) => rows.map((r) => Object.fromEntries(columns.map((c) => [c, cell(r[c])])));
const textResult = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] });
const errorResult = (msg) => ({ content: [{ type: 'text', text: msg }], isError: true });

// ====================== 工具定义 ======================
const connArg = { type: 'string', description: '连接 ID 或连接名称（见 list_connections）' };
const dbArg = { type: 'string', description: 'MySQL/MariaDB：数据库名；PostgreSQL：schema 名（默认 public）；SQLite：可省略' };
const TOOLS = [
  {
    name: 'list_connections',
    description: '列出 MySQL 客户端中已开放给 MCP 的数据库连接（含类型与权限：read=只读，write=可写需用户确认，write-auto=可写）。',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_databases',
    description: '列出连接下的数据库（PostgreSQL 为当前库的 schema；SQLite 固定为 main）。',
    inputSchema: { type: 'object', properties: { connection: connArg }, required: ['connection'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_tables',
    description: '列出数据库中的表与视图（含估算行数、注释）。',
    inputSchema: { type: 'object', properties: { connection: connArg, database: dbArg }, required: ['connection'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'describe_table',
    description: '查看表结构：字段、索引与建表语句（DDL）。',
    inputSchema: { type: 'object', properties: { connection: connArg, database: dbArg, table: { type: 'string', description: '表名' } }, required: ['connection', 'table'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'run_query',
    description: '执行一条 SQL。只读连接仅允许 SELECT/SHOW/DESCRIBE/EXPLAIN/WITH 等查询，并在只读事务中执行；可写连接执行修改语句前会请用户在客户端里确认（除非设为免确认）。SELECT 结果最多返回 max_rows 行。',
    inputSchema: {
      type: 'object',
      properties: {
        connection: connArg,
        database: dbArg,
        sql: { type: 'string', description: '要执行的 SQL（只读模式下仅限单条语句）' },
        max_rows: { type: 'integer', description: `最多返回的行数，默认 200，上限 ${MAX_ROWS_CAP}`, minimum: 1, maximum: MAX_ROWS_CAP },
      },
      required: ['connection', 'sql'],
    },
    annotations: { destructiveHint: true },
  },
];

// ====================== 服务 ======================
/**
 * deps: {
 *   configFile, loadConnections() → 原始连接记录, withStoredPassword(id) → 含明文密码的配置,
 *   createDriver(type), confirmWrite({ conn, database, sql }) → Promise<boolean>, onChange()
 * }
 */
function createMcpService(deps) {
  const log = [];
  const pools = new Map(); // connId → { w, idle, lock }
  let server = null;
  let status = { running: false, port: null, error: '' };

  // ---------- 配置 ----------
  function readConfig() {
    let c = {};
    try { if (fs.existsSync(deps.configFile)) c = JSON.parse(fs.readFileSync(deps.configFile, 'utf-8')); } catch (_) {}
    let changed = false;
    if (!c.token) { c.token = crypto.randomBytes(24).toString('hex'); changed = true; }
    if (!Number.isInteger(c.port)) { c.port = DEFAULT_PORT; changed = true; }
    if (typeof c.enabled !== 'boolean') { c.enabled = false; changed = true; }
    if (!c.perms || typeof c.perms !== 'object') { c.perms = {}; changed = true; }
    if (changed) writeConfig(c);
    return c;
  }
  function writeConfig(c) {
    try { fs.writeFileSync(deps.configFile, JSON.stringify(c, null, 2), 'utf-8'); } catch (e) { console.error('保存 MCP 配置失败', e); }
  }
  let config = readConfig();

  function addLog(entry) {
    log.unshift({ at: Date.now(), ...entry });
    if (log.length > LOG_MAX) log.length = LOG_MAX;
    deps.onChange && deps.onChange();
  }

  // ---------- 连接 ----------
  function exposed() {
    return deps.loadConnections()
      .map((c) => ({ c, perm: config.perms[c.id] || 'off' }))
      .filter((x) => PERMS.includes(x.perm) && x.perm !== 'off');
  }
  function findConn(ref) {
    if (!ref) throw new Error('缺少参数 connection');
    const list = exposed();
    const hit = list.find((x) => x.c.id === ref) || list.find((x) => x.c.name === ref)
      || list.find((x) => String(x.c.name || '').toLowerCase() === String(ref).toLowerCase());
    if (!hit) throw new Error(`找不到已开放给 MCP 的连接「${ref}」。请先调用 list_connections，或在客户端「MCP 服务」里为该连接开启权限。`);
    return hit;
  }
  function defaultDb(c, type, database) {
    if (database) return database;
    if (type === 'sqlite') return 'main';
    if (type === 'postgres' || type === 'postgresql') return 'public';
    if (c.database) return c.database;
    throw new Error('请指定 database 参数');
  }

  async function closeEntry(e) { try { await e.w.driver.end(e.w.raw); } catch (_) {} }
  async function dropPool(id) { const e = pools.get(id); if (e) { pools.delete(id); clearTimeout(e.idle); await closeEntry(e); } }
  async function closeAll() { for (const id of [...pools.keys()]) await dropPool(id); }

  // 在连接上串行执行 fn(w)。SQLite 每次重新从文件加载（避免与界面里打开的内存副本互相覆盖）；其余类型复用 MCP 自有连接。
  async function withConn(c, fn) {
    const type = c.type || 'mysql';
    if (type === 'sqlite') {
      const driver = deps.createDriver(type);
      const raw = await driver.connect(deps.withStoredPassword(c.id));
      try { return await fn({ type, raw, driver }); } finally { try { await driver.end(raw); } catch (_) {} }
    }
    let e = pools.get(c.id);
    if (!e) {
      const driver = deps.createDriver(type);
      const raw = await driver.connect(deps.withStoredPassword(c.id));
      if (raw && typeof raw.on === 'function') raw.on('error', () => dropPool(c.id)); // 连接被服务端断开
      e = { w: { type, raw, driver }, idle: null, lock: Promise.resolve() };
      pools.set(c.id, e);
    }
    const run = e.lock.then(() => fn(e.w));
    e.lock = run.catch(() => {});
    clearTimeout(e.idle);
    e.idle = setTimeout(() => dropPool(c.id), IDLE_MS);
    try { return await run; } catch (err) {
      if (/closed|terminated|ECONNRESET|connection lost|not queryable|EPIPE/i.test(err.message) || err.fatal) await dropPool(c.id);
      throw err;
    }
  }

  // ---------- 工具实现 ----------
  async function callTool(name, args = {}) {
    if (name === 'list_connections') {
      return textResult(exposed().map(({ c, perm }) => ({
        id: c.id, name: c.name || '', type: c.type || 'mysql', group: c.group || '',
        host: c.type === 'sqlite' ? undefined : `${c.host || '127.0.0.1'}:${c.port || ''}`,
        database: c.database || '', permission: perm,
      })));
    }
    const { c, perm } = findConn(args.connection);
    const type = c.type || 'mysql';

    if (name === 'list_databases') {
      return textResult(await withConn(c, (w) => w.driver.databases(w.raw)));
    }
    if (name === 'list_tables') {
      const db = defaultDb(c, type, args.database);
      const rows = await withConn(c, (w) => w.driver.tables(w.raw, db));
      return textResult(rows.map((r) => ({ name: r.name, type: r.type, rows: r.rows == null ? undefined : Number(r.rows), comment: r.comment || undefined })));
    }
    if (name === 'describe_table') {
      if (!args.table) throw new Error('缺少参数 table');
      const db = defaultDb(c, type, args.database);
      const out = await withConn(c, async (w) => {
        const columns = await w.driver.columns(w.raw, db, args.table);
        if (!columns.length) throw new Error(`表「${args.table}」不存在或没有字段`);
        let indexes = [], ddl = '';
        try { indexes = await w.driver.indexesRaw(w.raw, db, args.table); } catch (_) {}
        try { ddl = await w.driver.ddl(w.raw, db, args.table); } catch (_) {}
        const idx = {};
        for (const r of indexes) { (idx[r.Key_name] = idx[r.Key_name] || { name: r.Key_name, unique: !Number(r.Non_unique), columns: [] }).columns.push(r.Column_name); }
        return { table: args.table, database: db, columns: columns.map((x) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, cell(v)]))), indexes: Object.values(idx), ddl };
      });
      return textResult(out);
    }
    if (name === 'run_query') {
      const sql = String(args.sql || '');
      const cls = classifySql(sql, type);
      if (cls.empty) throw new Error('SQL 为空');
      const maxRows = Math.min(Math.max(parseInt(args.max_rows, 10) || 200, 1), MAX_ROWS_CAP);
      const isPg = type === 'postgres' || type === 'postgresql';
      // PostgreSQL 的 database 参数是 schema；未指定时恢复默认 search_path（连接是复用的）
      const database = args.database || (type === 'sqlite' || isPg ? '' : c.database || '');
      if (!cls.readOnly) {
        if (perm === 'read') {
          throw new Error(cls.multi
            ? '该连接在 MCP 中为只读：一次只能执行一条查询语句。'
            : `该连接在 MCP 中为只读，不允许执行 ${cls.head || '此'} 语句。如需修改数据，请在客户端「MCP 服务」里将权限改为可写。`);
        }
        if (perm === 'write') {
          const ok = await deps.confirmWrite({ conn: c, database, sql });
          if (!ok) { addLog({ tool: name, conn: c.name || c.id, sql, ok: false, msg: '用户拒绝' }); return errorResult('用户在客户端中拒绝执行该语句。'); }
        }
      }
      const start = Date.now();
      const r = await withConn(c, async (w) => {
        if (database) await w.driver.useDatabase(w.raw, database);
        else if (isPg) await w.driver.exec(w.raw, 'RESET search_path');
        if (!cls.readOnly) return w.driver.query(w.raw, sql);
        // 只读：MySQL/PG 放进只读事务；SQLite 是临时载入的副本，禁止回写文件
        const txn = type !== 'sqlite';
        if (type === 'sqlite') w.raw.file = '';
        else await w.driver.exec(w.raw, isPg ? 'BEGIN READ ONLY' : 'START TRANSACTION READ ONLY');
        try {
          const limited = withLimit(sql, cls, maxRows + 1);
          if (limited) {
            try { return await readQuery(w, type, limited); } catch (_) {
              if (txn) { await w.driver.rollback(w.raw); await w.driver.exec(w.raw, isPg ? 'BEGIN READ ONLY' : 'START TRANSACTION READ ONLY'); }
            }
          }
          return await readQuery(w, type, sql);
        } finally { if (txn) { try { await w.driver.rollback(w.raw); } catch (_) {} } }
      });
      const elapsed = Date.now() - start;
      if (r.kind === 'select') {
        const truncated = r.rows.length > maxRows;
        const rows = serializeRows(truncated ? r.rows.slice(0, maxRows) : r.rows, r.columns);
        addLog({ tool: name, conn: c.name || c.id, sql, ok: true, msg: `${rows.length} 行${truncated ? '（已截断）' : ''}` });
        return textResult({ columns: r.columns, rowCount: rows.length, truncated, elapsedMs: elapsed, rows });
      }
      addLog({ tool: name, conn: c.name || c.id, sql, ok: true, msg: `影响 ${r.affectedRows ?? 0} 行` });
      return textResult({ affectedRows: r.affectedRows ?? 0, insertId: r.insertId || undefined, elapsedMs: elapsed });
    }
    throw new Error('未知工具：' + name);
  }

  // ---------- JSON-RPC ----------
  async function handleMessage(msg) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      if (msg && msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) return null; // 客户端的响应，忽略
      return { jsonrpc: '2.0', id: msg && msg.id !== undefined ? msg.id : null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const isNotification = msg.id === undefined;
    const reply = (result) => (isNotification ? null : { jsonrpc: '2.0', id: msg.id, result });
    const fail = (code, message) => (isNotification ? null : { jsonrpc: '2.0', id: msg.id, error: { code, message } });
    const p = msg.params || {};
    switch (msg.method) {
      case 'initialize': {
        const v = PROTOCOLS.includes(p.protocolVersion) ? p.protocolVersion : PROTOCOLS[0];
        addLog({ tool: 'initialize', conn: '', ok: true, msg: (p.clientInfo && p.clientInfo.name) || '客户端' });
        return reply({
          protocolVersion: v,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, title: 'MySQL 客户端', version: SERVER_VERSION },
          instructions: '通过用户在「MySQL 客户端」中保存的连接访问数据库。先调用 list_connections 查看可用连接与权限，再用 list_tables / describe_table 了解结构，最后用 run_query 查询。',
        });
      }
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: TOOLS });
      case 'tools/call': {
        try { return reply(await callTool(p.name, p.arguments || {})); } catch (e) {
          addLog({ tool: p.name, conn: (p.arguments && p.arguments.connection) || '', sql: p.arguments && p.arguments.sql, ok: false, msg: e.message });
          return reply(errorResult(e.message));
        }
      }
      case 'resources/list': return reply({ resources: [] });
      case 'prompts/list': return reply({ prompts: [] });
      default:
        if (msg.method.startsWith('notifications/')) return null;
        return fail(-32601, 'Method not found: ' + msg.method);
    }
  }

  // ---------- HTTP ----------
  function send(res, code, body, headers = {}) {
    res.writeHead(code, { 'Content-Type': 'application/json', ...headers });
    res.end(body === undefined ? '' : JSON.stringify(body));
  }
  function onRequest(req, res) {
    const url = (req.url || '').split('?')[0];
    if (url !== '/mcp') return send(res, 404, { error: 'Not found，MCP 地址为 /mcp' });
    // 防 DNS rebinding：浏览器发起的跨站请求必须来自本机
    const origin = req.headers.origin;
    if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin)) return send(res, 403, { error: 'Forbidden origin' });
    const auth = String(req.headers.authorization || '');
    const given = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const a = Buffer.from(given), b = Buffer.from(config.token);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return send(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized：令牌无效' } }, { 'WWW-Authenticate': 'Bearer' });
    }
    if (req.method === 'DELETE') return send(res, 200, {});
    if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
    let size = 0; const chunks = [];
    req.on('data', (d) => { size += d.length; if (size > 4 * 1024 * 1024) req.destroy(); else chunks.push(d); });
    req.on('end', async () => {
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf-8')); } catch (_) {
        return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      const batch = Array.isArray(body);
      const outs = (await Promise.all((batch ? body : [body]).map(handleMessage))).filter(Boolean);
      if (!outs.length) { res.writeHead(202); return res.end(); }
      send(res, 200, batch ? outs : outs[0]);
    });
  }

  function start() {
    return new Promise((resolve) => {
      if (server) return resolve(getStatus());
      const s = http.createServer(onRequest);
      s.on('error', (e) => {
        status = { running: false, port: null, error: e.code === 'EADDRINUSE' ? `端口 ${config.port} 已被占用，请换一个端口` : e.message };
        server = null; deps.onChange && deps.onChange(); resolve(getStatus());
      });
      s.listen(config.port, '127.0.0.1', () => {
        server = s;
        status = { running: true, port: s.address().port, error: '' };
        deps.onChange && deps.onChange(); resolve(getStatus());
      });
    });
  }
  async function stop() {
    if (server) { const s = server; server = null; await new Promise((r) => { s.close(() => r()); if (s.closeAllConnections) s.closeAllConnections(); }); }
    await closeAll();
    status = { running: false, port: null, error: '' };
    deps.onChange && deps.onChange();
    return getStatus();
  }

  function getStatus() {
    const port = status.port || config.port;
    return { ...status, enabled: config.enabled, url: `http://127.0.0.1:${port}/mcp` };
  }
  function getConfig() { return { enabled: config.enabled, port: config.port, token: config.token, perms: { ...config.perms } }; }

  async function setConfig(patch = {}) {
    const prevPort = config.port;
    if (patch.port !== undefined) {
      const p = parseInt(patch.port, 10);
      if (!(p >= 0 && p <= 65535)) throw new Error('端口无效');
      config.port = p;
    }
    if (patch.perms) {
      for (const [id, v] of Object.entries(patch.perms)) {
        if (!PERMS.includes(v)) throw new Error('无效权限：' + v);
        if (v === 'off') delete config.perms[id]; else config.perms[id] = v;
        await dropPool(id);
      }
    }
    if (patch.regenToken) config.token = crypto.randomBytes(24).toString('hex');
    if (typeof patch.enabled === 'boolean') config.enabled = patch.enabled;
    writeConfig(config);
    if (!config.enabled) await stop();
    else if (!server || config.port !== prevPort) { await stop(); await start(); }
    return { config: getConfig(), status: getStatus() };
  }

  return {
    init: () => (config.enabled ? start() : Promise.resolve(getStatus())),
    start, stop, setConfig, getConfig, getStatus,
    // 连接被编辑（地址 / 密码可能已变）后断开 MCP 自有连接，下次调用按新配置重连；remove=true 时（连接被删除）同时清掉权限
    async forgetConn(id, { remove = false } = {}) {
      await dropPool(id);
      if (remove && config.perms[id]) { delete config.perms[id]; writeConfig(config); }
    },
    getLog: () => log.slice(),
    handleMessage, callTool,
  };
}

// stdio 桥接脚本的实际路径（打包后位于 app.asar.unpacked 下，便于以 ELECTRON_RUN_AS_NODE 方式执行）
function bridgePath(appPath) {
  return path.join(appPath.replace(/app\.asar$/, 'app.asar.unpacked'), 'src', 'main', 'mcp-bridge.js');
}

module.exports = { createMcpService, classifySql, stripSql, withLimit, bridgePath, TOOLS, DEFAULT_PORT };
