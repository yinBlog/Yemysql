const { app, BrowserWindow, ipcMain, dialog, clipboard, Menu, safeStorage, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const { createDriver } = require('./drivers');
let xlsx = null; try { xlsx = require('xlsx'); } catch (_) {}
const { dangerReasons, switchesDatabase } = require('./sqlguard');
const { createMcpService, classifySql, bridgePath } = require('./mcp');

const isDev = process.argv.includes('--dev');

// ---------- 配置 / 历史持久化 ----------
const STORE_FILE = path.join(app.getPath('userData'), 'connections.json');
const HISTORY_FILE = path.join(app.getPath('userData'), 'sql_history.json');

function readJson(file, fallback) {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (e) { console.error('读取失败', file, e); }
  return fallback;
}
function writeJson(file, data) {
  try { fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf-8'); return true; }
  catch (e) { console.error('保存失败', file, e); return false; }
}

const loadConnections = () => readJson(STORE_FILE, []);
const saveConnections = (list) => writeJson(STORE_FILE, list);

// ---------- 活动连接 ----------
const pools = new Map(); // connId -> { type, raw, driver }

// 监听连接意外断开：标记为 lost，下次使用时自动重连
function watchLost(w) {
  const raw = w.raw;
  try { w.driver.onLost(raw, () => { if (w.raw === raw) w.lost = true; }); } catch (_) {}
}
async function getConn(connId) {
  const w = pools.get(connId);
  if (!w) throw new Error('未连接或连接已断开，请重新连接');
  if (w.lost || !w.driver.alive(w.raw)) {
    // 断线自动重连（服务器重启、空闲超时等）
    await closeWrap(w);
    const raw = await w.driver.connect(withStoredPassword(connId));
    w.raw = raw; w.lost = false;
    watchLost(w);
  }
  return w;
}
// 是否为「连接已断开」类错误
function isConnError(e) {
  if (!e) return false;
  if (e.fatal) return true;
  if (['PROTOCOL_CONNECTION_LOST', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ERR_STREAM_DESTROYED', 'ENOTCONN'].includes(e.code)) return true;
  if (typeof e.code === 'string' && /^(08|57P0)/.test(e.code)) return true; // PostgreSQL：连接异常 / 服务端终止会话
  return /closed state|Connection terminated|not queryable|connection error|Connection lost|socket hang up/i.test(e.message || '');
}
// 请求尚未发出就被拒绝（连接已关闭）：重试不会造成重复执行
const notSent = (e) => /closed state|not queryable/i.test((e && e.message) || '');
// 只读语句：断线后重试是安全的。与 MCP 只读模式共用判定：WITH … DELETE、EXPLAIN ANALYZE 等可能写数据的一律不重试
const isReadOnlySql = (connId, sql) => classifySql(sql, (pools.get(connId) || {}).type).readOnly;
// 取连接执行 fn；遇到断线错误时自动重连，并在安全时（只读 / 请求未发出）透明重试一次
async function withConn(connId, fn, { readOnly = false } = {}) {
  const w = await getConn(connId);
  try { return await fn(w); }
  catch (e) {
    if (!isConnError(e) || !pools.has(connId)) throw e;
    w.lost = true;
    if (!readOnly && !notSent(e)) {
      try { await getConn(connId); } catch (_) {}
      throw new Error('数据库连接已断开（' + e.message + '）。已自动重新连接，但该语句可能未执行或已部分执行，请确认后重试');
    }
    return await fn(await getConn(connId));
  }
}
async function closeWrap(w) { try { await w.driver.end(w.raw); } catch (_) {} }

const ident = (s) => '`' + String(s).replace(/`/g, '``') + '`'; // 仅用于 MySQL 专有的 DDL/dump

// ---------- 密码加密（safeStorage / Windows DPAPI） ----------
function encEnabled() {
  try { return safeStorage && safeStorage.isEncryptionAvailable(); } catch (_) { return false; }
}
// 返回写入存储用的密码字段
function encryptPassword(plain) {
  if (plain && encEnabled()) {
    return { pwEncrypted: true, passwordEnc: safeStorage.encryptString(plain).toString('base64'), password: undefined };
  }
  return { pwEncrypted: false, passwordEnc: '', password: plain || '' };
}
// 从存储记录中取出明文密码
function decryptPassword(rec) {
  if (rec && rec.pwEncrypted && rec.passwordEnc) {
    try { return safeStorage.decryptString(Buffer.from(rec.passwordEnc, 'base64')); }
    catch (_) { throw new Error('已保存的密码无法解密（可能更换了系统账户或电脑），请编辑连接重新输入密码'); }
  }
  return (rec && rec.password) || '';
}
// 下发给渲染进程前，去除任何密码字段
function sanitize(rec) {
  const { password, passwordEnc, pwEncrypted, ...rest } = rec;
  return { ...rest, hasPassword: !!(passwordEnc || password) };
}
// 用存储中的明文密码补全配置（用于建立连接）
function withStoredPassword(cfgOrId) {
  const id = typeof cfgOrId === 'string' ? cfgOrId : cfgOrId.id;
  const stored = loadConnections().find((c) => c.id === id);
  if (stored) return { ...stored, password: decryptPassword(stored) };
  return cfgOrId; // 未保存的（理论上不会发生）
}

// SQL 值转义（用于 dump）
function sqlEscape(v) {
  if (v === null || v === undefined) return 'NULL';
  if (Buffer.isBuffer(v)) return '0x' + v.toString('hex');
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'object') v = JSON.stringify(v); // mysql2 会把 JSON 列解析成对象，直接 String() 会变成 [object Object]
  return "'" + String(v)
    .replace(/\\/g, '\\\\').replace(/'/g, "\\'")
    .replace(/\n/g, '\\n').replace(/\r/g, '\\r')
    .replace(/\x00/g, '\\0').replace(/\x1a/g, '\\Z') + "'";
}

// ---------- 窗口 ----------
let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    title: 'MySQL 客户端',
    backgroundColor: '#1e1e2e',
    icon: path.join(__dirname, '..', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  Menu.setApplicationMenu(null);
  if (isDev) mainWindow.webContents.openDevTools({ mode: 'detach' });
  mainWindow.on('closed', () => { mainWindow = null; });
}

// 冒烟测试时由测试脚本自行创建窗口，这里跳过，只保留 IPC 处理器注册
if (process.env.MYSQL_SMOKE !== '1') {
  app.whenReady().then(() => {
    createWindow();
    // 系统休眠唤醒后，旧的 TCP 连接大多已失效：全部标记为断开，下次使用时自动重连
    powerMonitor.on('resume', () => { for (const w of pools.values()) if (w.driver.ping) w.lost = true; });
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
}

// 心跳保活：每 60 秒 ping 一次，避免空闲超时（如 MySQL wait_timeout）断开；ping 失败则标记断开，下次使用时自动重连
const HEARTBEAT_MS = 60 * 1000;
const heartbeat = setInterval(() => {
  for (const w of pools.values()) {
    if (!w.driver.ping || w.lost || w.pinging) continue;
    w.pinging = true;
    const raw = w.raw;
    Promise.race([w.driver.ping(raw), new Promise((_, rej) => setTimeout(() => rej(new Error('ping timeout')), 15000))])
      .catch(() => { if (w.raw === raw) w.lost = true; })
      .finally(() => { w.pinging = false; });
  }
}, HEARTBEAT_MS);
if (heartbeat.unref) heartbeat.unref();

app.on('window-all-closed', async () => {
  for (const w of pools.values()) { await closeWrap(w); }
  pools.clear();
  if (process.platform !== 'darwin') app.quit();
});

// ====================== 连接配置 CRUD ======================
ipcMain.handle('conn:list', () => loadConnections().map(sanitize));

ipcMain.handle('conn:save', (_e, cfg) => {
  const list = loadConnections();
  let record;
  if (cfg.id) {
    const idx = list.findIndex((c) => c.id === cfg.id);
    const prev = idx >= 0 ? list[idx] : {};
    record = { ...prev, ...cfg };
    if (cfg.password) {
      Object.assign(record, encryptPassword(cfg.password)); // 用户输入了新密码 → 重新加密
    } else {
      // 留空 → 保留原密码；旧版明文密码顺便迁移为加密存储
      record.pwEncrypted = prev.pwEncrypted; record.passwordEnc = prev.passwordEnc; record.password = prev.password;
      if (!prev.pwEncrypted && prev.password && encEnabled()) Object.assign(record, encryptPassword(prev.password));
    }
    if (record.pwEncrypted) delete record.password;
    if (idx >= 0) list[idx] = record; else list.push(record);
  } else {
    cfg.id = 'conn_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
    record = { ...cfg, ...encryptPassword(cfg.password) };
    if (record.pwEncrypted) delete record.password;
    list.push(record);
  }
  delete record.hasPassword; // 渲染层附带的只读字段，不入库
  saveConnections(list);
  if (cfg.id) mcp.forgetConn(cfg.id).catch(() => {}); // 连接配置变了：MCP 自有连接按新配置重连
  return sanitize(record);
});

ipcMain.handle('conn:delete', async (_e, id) => {
  try {
    const list = loadConnections();
    const target = list.find((c) => c.id === id);
    if (!target) return { ok: false, error: '连接不存在' };
    // 删除连接配置前在主进程确认
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning', buttons: ['取消', '删除'], defaultId: 0, cancelId: 0,
      title: '删除连接', message: `确定要删除连接「${target.name || target.host}」吗？`,
      detail: '仅删除本地保存的连接配置（含已保存的密码），不会影响数据库本身。',
    });
    if (response !== 1) return { ok: false, canceled: true };
    saveConnections(list.filter((c) => c.id !== id));
    if (pools.has(id)) { await closeWrap(pools.get(id)); pools.delete(id); }
    await mcp.forgetConn(id, { remove: true }).catch(() => {});
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ====================== 连接控制 ======================
ipcMain.handle('db:connect', async (_e, arg) => {
  try {
    const cfg = withStoredPassword(arg); // 用存储中的明文密码补全（密码不经过渲染进程）
    const type = cfg.type || 'mysql';
    const driver = createDriver(type);
    if (pools.has(cfg.id)) { await closeWrap(pools.get(cfg.id)); pools.delete(cfg.id); }
    const raw = await driver.connect(cfg);
    const w = { type, raw, driver };
    pools.set(cfg.id, w);
    watchLost(w);
    let version = '';
    try { version = await driver.version(raw); } catch (_) {}
    return { ok: true, version, type, caps: driver.caps };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('db:test', async (_e, cfg) => {
  let w = null;
  try {
    const c = { ...cfg };
    if (cfg.id && !cfg.password) {
      const stored = loadConnections().find((x) => x.id === cfg.id);
      if (stored) c.password = decryptPassword(stored);
    }
    const driver = createDriver(c.type || 'mysql');
    const raw = await driver.connect(c);
    let version = '';
    try { version = await driver.version(raw); } catch (_) {}
    try { await driver.end(raw); } catch (_) {}
    return { ok: true, version };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('db:disconnect', async (_e, connId) => {
  if (pools.has(connId)) { await closeWrap(pools.get(connId)); pools.delete(connId); }
  return { ok: true };
});

ipcMain.handle('db:status', (_e, connId) => ({ connected: pools.has(connId) }));

// ====================== 元数据 ======================
ipcMain.handle('db:databases', async (_e, connId) => {
  try { return { ok: true, data: await withConn(connId, (w) => w.driver.databases(w.raw), { readOnly: true }) }; }
  catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('db:tables', async (_e, { connId, database }) => {
  try { return { ok: true, data: await withConn(connId, (w) => w.driver.tables(w.raw, database), { readOnly: true }) }; }
  catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('db:columns', async (_e, { connId, database, table }) => {
  try { return { ok: true, data: await withConn(connId, (w) => w.driver.columns(w.raw, database, table), { readOnly: true }) }; }
  catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('db:indexes', async (_e, { connId, database, table }) => {
  try { return { ok: true, data: await withConn(connId, (w) => w.driver.indexesRaw(w.raw, database, table), { readOnly: true }) }; }
  catch (e) { return { ok: false, error: e.message }; }
});

// ====================== 查询 ======================
ipcMain.handle('db:query', async (_e, { connId, database, sql, confirmDanger }) => {
  const start = Date.now();
  try {
    // 编辑器手动执行：无 WHERE 的 UPDATE/DELETE、DROP、TRUNCATE 等先弹原生确认框
    if (confirmDanger) {
      const reasons = dangerReasons(sql);
      if (reasons.length) {
        const text = String(sql).trim();
        const { response } = await dialog.showMessageBox(mainWindow, {
          type: 'warning', buttons: ['取消', '仍然执行'], defaultId: 0, cancelId: 0,
          title: '危险操作确认', message: reasons.join('\n'),
          detail: (text.length > 600 ? text.slice(0, 600) + '…' : text) + '\n\n此操作可能无法撤销，确定要执行吗？',
        });
        if (response !== 1) return { ok: false, canceled: true, elapsed: Date.now() - start };
      }
    }
    const r = await withConn(connId, async (w) => {
      if (database) { try { await w.driver.useDatabase(w.raw, database); } catch (e) { if (isConnError(e)) throw e; } }
      return w.driver.query(w.raw, sql);
    }, { readOnly: isReadOnlySql(connId, sql) });
    const elapsed = Date.now() - start;
    if (r.kind === 'select') return { ok: true, type: 'select', columns: r.columns, rows: r.rows, rowCount: r.rows.length, elapsed };
    return { ok: true, type: 'modify', affectedRows: r.affectedRows, insertId: r.insertId, elapsed };
  } catch (e) {
    return { ok: false, error: e.message, elapsed: Date.now() - start };
  }
});

// 停止正在执行的查询：另开一条连接发送取消请求（MySQL KILL QUERY / PostgreSQL pg_cancel_backend）
ipcMain.handle('db:cancel', async (_e, connId) => {
  try {
    const w = pools.get(connId);
    if (!w) throw new Error('未连接');
    if (!w.driver.caps.cancel || !w.driver.cancel) throw new Error('该数据库类型不支持中途停止查询');
    await w.driver.cancel(w.raw, withStoredPassword(connId));
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('db:browse', async (_e, { connId, database, table, limit = 200, offset = 0, orderBy, orderDir, where }) => {
  const start = Date.now();
  try {
    const r = await withConn(connId, (w) => w.driver.browse(w.raw, { db: database, table, limit, offset, orderBy, orderDir, where }), { readOnly: true });
    return { ok: true, columns: r.columns, rows: r.rows, total: r.total, limit: Number(limit), offset: Number(offset), elapsed: Date.now() - start };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('db:ddl', async (_e, { connId, database, table }) => {
  try { return { ok: true, ddl: await withConn(connId, (w) => w.driver.ddl(w.raw, database, table), { readOnly: true }) }; }
  catch (e) { return { ok: false, error: e.message }; }
});

// 字段（列）增 / 改 / 删（MySQL/MariaDB）
function buildColumnDef(def) {
  if (!def.name) throw new Error('字段名不能为空');
  if (!def.type) throw new Error('字段类型不能为空');
  let s = ident(def.name) + ' ' + def.type;
  s += def.nullable ? ' NULL' : ' NOT NULL';
  if (def.defaultProvided) {
    // CURRENT_TIMESTAMP / NULL 等表达式不能加引号，否则 DATETIME 列会报错
    const isExpr = def.defaultRaw || /^(current_timestamp|localtimestamp|current_date|current_time)\s*(\(\s*\d*\s*\))?$|^now\s*\(\s*\d*\s*\)$|^null$/i.test(String(def.defaultValue).trim());
    s += ' DEFAULT ' + (isExpr ? def.defaultValue : sqlEscape(def.defaultValue));
  }
  if (def.extra) {
    // CHANGE 会整体重定义列：保留原有的 AUTO_INCREMENT / ON UPDATE，避免编辑字段时被悄悄去掉
    if (/auto_increment/i.test(def.extra)) s += ' AUTO_INCREMENT';
    const m = /on update (current_timestamp(\(\d*\))?)/i.exec(def.extra);
    if (m) s += ' ON UPDATE ' + m[1];
  }
  if (def.comment) s += ' COMMENT ' + sqlEscape(def.comment);
  return s;
}
ipcMain.handle('db:columnOp', async (_e, { connId, database, table, op, def }) => {
  try {
    const w = await getConn(connId);
    if (!w.driver.caps.alter) throw new Error('该数据库类型暂不支持可视化改字段，请用 SQL');
    const conn = w.raw;
    const tbl = `${ident(database)}.${ident(table)}`;
    let sql;
    if (op === 'add') {
      let pos = '';
      if (def.first) pos = ' FIRST';
      else if (def.after) pos = ' AFTER ' + ident(def.after);
      sql = `ALTER TABLE ${tbl} ADD COLUMN ${buildColumnDef({ ...def, extra: '' })}${pos}`;
    } else if (op === 'modify') {
      const oldName = def.oldName || def.name;
      const [cur] = await conn.query(
        'SELECT EXTRA extra FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?', [database, table, oldName]);
      sql = `ALTER TABLE ${tbl} CHANGE ${ident(oldName)} ${buildColumnDef({ ...def, extra: cur[0] ? cur[0].extra : '' })}`;
    } else if (op === 'drop') {
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'warning', buttons: ['取消', '删除'], defaultId: 0, cancelId: 0,
        title: '删除字段', message: `确定要从 ${database}.${table} 删除字段 ${def.name} 吗？`,
        detail: '该列及其所有数据将被永久删除，不可恢复！',
      });
      if (response !== 1) return { ok: false, canceled: true };
      sql = `ALTER TABLE ${tbl} DROP COLUMN ${ident(def.name)}`;
    } else throw new Error('未知操作');
    await conn.query(sql);
    return { ok: true, sql };
  } catch (e) { return { ok: false, error: e.message }; }
});

// 索引增 / 删（含主键）
ipcMain.handle('db:indexOp', async (_e, { connId, database, table, op, def }) => {
  try {
    const w = await getConn(connId);
    if (!w.driver.caps.index) throw new Error('该数据库类型暂不支持可视化索引管理，请用 SQL');
    const conn = w.raw;
    const tbl = `${ident(database)}.${ident(table)}`;
    let sql;
    if (op === 'add') {
      if (!def.columns || !def.columns.length) throw new Error('请至少选择一个字段');
      const cols = def.columns.map(ident).join(', ');
      if (def.type === 'PRIMARY') {
        sql = `ALTER TABLE ${tbl} ADD PRIMARY KEY (${cols})`;
      } else {
        if (!def.name) throw new Error('索引名不能为空');
        const kind = def.type === 'UNIQUE' ? 'UNIQUE INDEX' : def.type === 'FULLTEXT' ? 'FULLTEXT INDEX' : 'INDEX';
        sql = `ALTER TABLE ${tbl} ADD ${kind} ${ident(def.name)} (${cols})`;
      }
    } else if (op === 'drop') {
      const isPk = def.name === 'PRIMARY';
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'warning', buttons: ['取消', '删除'], defaultId: 0, cancelId: 0,
        title: isPk ? '删除主键' : '删除索引',
        message: isPk ? `确定要删除 ${database}.${table} 的主键吗？` : `确定要删除索引 ${def.name} 吗？`,
        detail: isPk ? '删除主键后该表将失去主键（数据浏览将变为只读）。' : '该索引将被删除。',
      });
      if (response !== 1) return { ok: false, canceled: true };
      sql = isPk ? `ALTER TABLE ${tbl} DROP PRIMARY KEY` : `ALTER TABLE ${tbl} DROP INDEX ${ident(def.name)}`;
    } else throw new Error('未知操作');
    await conn.query(sql);
    return { ok: true, sql };
  } catch (e) { return { ok: false, error: e.message }; }
});

// 外键查询 / 增删
ipcMain.handle('db:foreignKeys', async (_e, { connId, database, table }) => {
  try {
    const w = await getConn(connId);
    if (!w.driver.caps.fk) return { ok: true, data: [], unsupported: true };
    const conn = w.raw;
    const [rows] = await conn.query(`
      SELECT kcu.CONSTRAINT_NAME as name, kcu.COLUMN_NAME as col,
             kcu.REFERENCED_TABLE_NAME as refTable, kcu.REFERENCED_COLUMN_NAME as refCol,
             kcu.ORDINAL_POSITION as pos, rc.UPDATE_RULE as onUpdate, rc.DELETE_RULE as onDelete
      FROM information_schema.KEY_COLUMN_USAGE kcu
      JOIN information_schema.REFERENTIAL_CONSTRAINTS rc
        ON rc.CONSTRAINT_SCHEMA = kcu.CONSTRAINT_SCHEMA AND rc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME AND rc.TABLE_NAME = kcu.TABLE_NAME
      WHERE kcu.TABLE_SCHEMA = ? AND kcu.TABLE_NAME = ? AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
      ORDER BY kcu.CONSTRAINT_NAME, kcu.ORDINAL_POSITION`, [database, table]);
    return { ok: true, data: rows };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('db:fkOp', async (_e, { connId, database, table, op, def }) => {
  try {
    const w = await getConn(connId);
    if (!w.driver.caps.fk) throw new Error('该数据库类型暂不支持可视化外键管理，请用 SQL');
    const conn = w.raw;
    const tbl = `${ident(database)}.${ident(table)}`;
    let sql;
    if (op === 'add') {
      if (!def.column || !def.refTable || !def.refColumn) throw new Error('请填写本表字段、引用表与引用字段');
      const name = def.name ? `CONSTRAINT ${ident(def.name)} ` : '';
      sql = `ALTER TABLE ${tbl} ADD ${name}FOREIGN KEY (${ident(def.column)}) REFERENCES ${ident(database)}.${ident(def.refTable)} (${ident(def.refColumn)})`;
      const rules = ['CASCADE', 'SET NULL', 'RESTRICT', 'NO ACTION'];
      if (def.onDelete && rules.includes(def.onDelete)) sql += ` ON DELETE ${def.onDelete}`;
      if (def.onUpdate && rules.includes(def.onUpdate)) sql += ` ON UPDATE ${def.onUpdate}`;
    } else if (op === 'drop') {
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'warning', buttons: ['取消', '删除'], defaultId: 0, cancelId: 0,
        title: '删除外键', message: `确定要删除外键 ${def.name} 吗？`, detail: '外键约束将被移除。',
      });
      if (response !== 1) return { ok: false, canceled: true };
      sql = `ALTER TABLE ${tbl} DROP FOREIGN KEY ${ident(def.name)}`;
    } else throw new Error('未知操作');
    await conn.query(sql);
    return { ok: true, sql };
  } catch (e) { return { ok: false, error: e.message }; }
});

// 整库结构快照（用于对比）
ipcMain.handle('db:schemaSnapshot', async (_e, { connId, database }) => {
  try { return { ok: true, tables: await withConn(connId, (w) => w.driver.schemaSnapshot(w.raw, database), { readOnly: true }) }; }
  catch (e) { return { ok: false, error: e.message }; }
});

// 危险操作：清空 / 删除（带原生确认框）
ipcMain.handle('db:dangerOp', async (_e, { connId, database, table, op }) => {
  const verb = op === 'truncate' ? '清空' : '删除';
  try {
    const w = await getConn(connId);
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning', buttons: ['取消', verb], defaultId: 0, cancelId: 0,
      title: `${verb}表`,
      message: `确定要${verb}表 ${database}.${table} 吗？`,
      detail: op === 'drop' ? '该表及其所有数据将被永久删除，此操作不可恢复！' : '表中所有数据将被清空，此操作不可恢复！',
    });
    if (response !== 1) return { ok: false, canceled: true };
    const q = w.driver.q;
    if (op === 'truncate') await w.driver.truncate(w.raw, database, table); // SQLite 无 TRUNCATE，由驱动各自实现
    else await w.driver.exec(w.raw, `DROP TABLE ${q(database)}.${q(table)}`);
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ====================== 数据编辑 ======================
// 全库列信息（用于自动补全）
ipcMain.handle('db:dbColumns', async (_e, { connId, database }) => {
  try { return { ok: true, data: await withConn(connId, (w) => w.driver.dbColumns(w.raw, database), { readOnly: true }) }; }
  catch (e) { return { ok: false, error: e.message }; }
});

// 更新单个单元格
ipcMain.handle('db:update', async (_e, { connId, database, table, column, value, where }) => {
  try {
    const w = await getConn(connId);
    if (!Object.keys(where || {}).length) throw new Error('缺少定位条件（该表无主键，无法安全更新）');
    const n = await w.driver.updateCell(w.raw, { db: database, table, column, value, where });
    return { ok: true, affectedRows: n };
  } catch (e) { return { ok: false, error: e.message }; }
});

// 插入新行
ipcMain.handle('db:insert', async (_e, { connId, database, table, values }) => {
  try {
    const w = await getConn(connId);
    if (!Object.keys(values || {}).length) throw new Error('没有要插入的字段');
    const r = await w.driver.insert(w.raw, { db: database, table, values });
    return { ok: true, insertId: r.insertId, affectedRows: r.affectedRows };
  } catch (e) { return { ok: false, error: e.message }; }
});

// 删除选中行（带原生确认）
ipcMain.handle('db:delete', async (_e, { connId, database, table, wheres }) => {
  try {
    if (!wheres || !wheres.length) return { ok: false, error: '没有选中行' };
    const w = await getConn(connId);
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning', buttons: ['取消', '删除'], defaultId: 0, cancelId: 0,
      title: '删除行', message: `确定要从 ${database}.${table} 删除选中的 ${wheres.length} 行吗？`,
      detail: '此操作不可恢复！',
    });
    if (response !== 1) return { ok: false, canceled: true };
    const affected = await w.driver.del(w.raw, { db: database, table, wheres });
    return { ok: true, affectedRows: affected };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ====================== SQL Dump 导出（MySQL/MariaDB）======================
ipcMain.handle('db:dump', async (_e, { connId, database, tables, structure = true, data = true, drop = true }) => {
  try {
    const w = await getConn(connId);
    if (!w.driver.caps.dump) throw new Error('该数据库类型暂不支持 SQL 导出');
    const conn = w.raw;
    let list = tables;
    if (!list || !list.length) {
      const [tr] = await conn.query(
        `SELECT TABLE_NAME n FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME`, [database]);
      list = tr.map((r) => r.n);
    }
    const [vr] = await conn.query(`SELECT TABLE_NAME n FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'VIEW'`, [database]);
    const views = new Set(vr.map((r) => r.n));
    let out = `-- MySQL dump · 由 MySQL客户端 导出\n-- 数据库: ${database}\n-- 导出时间: ${new Date().toLocaleString()}\n`;
    out += `-- 表数量: ${list.length}\n\nSET NAMES utf8mb4;\nSET FOREIGN_KEY_CHECKS = 0;\n\n`;

    for (const table of list) {
      out += `-- ----------------------------\n-- 表结构 / 数据: ${table}\n-- ----------------------------\n`;
      const isView = views.has(table);
      if (drop) out += `DROP ${isView ? 'VIEW' : 'TABLE'} IF EXISTS ${ident(table)};\n`;
      if (structure) {
        const [cr] = await conn.query(`SHOW CREATE TABLE ${ident(database)}.${ident(table)}`);
        out += (cr[0]['Create Table'] || cr[0]['Create View']) + ';\n\n';
      }
      if (data && !isView) { // 视图没有自己的数据，不能 INSERT
        const [rows, fields] = await conn.query(`SELECT * FROM ${ident(database)}.${ident(table)}`);
        if (rows.length) {
          const cols = fields.map((f) => f.name);
          const colList = cols.map(ident).join(', ');
          const CHUNK = 500;
          for (let i = 0; i < rows.length; i += CHUNK) {
            const vals = rows.slice(i, i + CHUNK)
              .map((r) => '(' + cols.map((c) => sqlEscape(r[c])).join(', ') + ')').join(',\n');
            out += `INSERT INTO ${ident(table)} (${colList}) VALUES\n${vals};\n`;
          }
          out += '\n';
        }
      }
    }
    out += 'SET FOREIGN_KEY_CHECKS = 1;\n';

    const defaultName = (list.length === 1 ? list[0] : database) + '.sql';
    const { filePath, canceled } = await dialog.showSaveDialog(mainWindow, {
      defaultPath: defaultName, filters: [{ name: 'SQL', extensions: ['sql'] }],
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    fs.writeFileSync(filePath, out, 'utf-8');
    return { ok: true, filePath, tableCount: list.length };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ====================== 数据导入 ======================
function parseCSV(text) {
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1); // 去掉 UTF-8 BOM（Excel 导出的 CSV 常带），否则首列名对不上
  const rows = []; let field = '', row = [], inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
      else field += c;
    } else {
      if (c === '"') inQ = true;
      else if (c === ',') { row.push(field); field = ''; }
      else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
      else if (c === '\r') { /* skip */ }
      else field += c;
    }
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  if (!rows.length) return [];
  const header = rows[0];
  return rows.slice(1).filter((r) => !(r.length === 1 && r[0] === '')).map((r) => {
    const o = {}; header.forEach((h, i) => { o[h] = r[i] !== undefined ? r[i] : null; }); return o;
  });
}
function parseImportFile(filePath, format) {
  const ext = path.extname(filePath).toLowerCase();
  const fmt = (format && format !== 'auto') ? format
    : ext === '.json' ? 'json' : (ext === '.xlsx' || ext === '.xls') ? 'excel' : ext === '.sql' ? 'sql' : 'csv';
  if (fmt === 'sql') return { format: 'sql', sql: fs.readFileSync(filePath, 'utf-8') };
  let rows = [];
  if (fmt === 'json') { const d = JSON.parse(fs.readFileSync(filePath, 'utf-8')); rows = Array.isArray(d) ? d : [d]; }
  else if (fmt === 'excel') {
    if (!xlsx) throw new Error('未安装 Excel 解析库 (xlsx)');
    const wb = xlsx.readFile(filePath); const ws = wb.Sheets[wb.SheetNames[0]];
    rows = xlsx.utils.sheet_to_json(ws, { defval: null, raw: false });
  } else rows = parseCSV(fs.readFileSync(filePath, 'utf-8'));
  const cols = [], seen = new Set();
  rows.forEach((r) => Object.keys(r).forEach((k) => { if (!seen.has(k)) { seen.add(k); cols.push(k); } }));
  return { format: fmt, columns: cols, rows };
}
let importCache = null;

ipcMain.handle('dialog:openFile', async (_e, { filters, title } = {}) => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, { title, properties: ['openFile'], filters: filters || [] });
  if (canceled || !filePaths.length) return { ok: false, canceled: true };
  return { ok: true, path: filePaths[0] };
});

ipcMain.handle('db:importPreview', async (_e, { filePath, format }) => {
  try {
    const parsed = parseImportFile(filePath, format);
    importCache = { filePath, parsed };
    if (parsed.format === 'sql') return { ok: true, format: 'sql', length: parsed.sql.length };
    return { ok: true, format: parsed.format, columns: parsed.columns, total: parsed.rows.length, sample: parsed.rows.slice(0, 5) };
  } catch (e) { return { ok: false, error: e.message }; }
});

// SQL 脚本导入前的原生确认框：写明目标连接 / 库，并列出脚本里的危险语句
async function confirmSqlImport({ connId, database, filePath, sql }) {
  const conn = loadConnections().find((c) => c.id === connId) || {};
  const warns = dangerReasons(sql);
  if (switchesDatabase(sql)) warns.push('脚本里含有切换库的语句（USE / search_path），后续语句会在脚本指定的库上执行');
  const text = sql.trim();
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'warning', buttons: ['取消', '执行脚本'], defaultId: 0, cancelId: 0, noLink: true,
    title: '导入 SQL 脚本', message: `确定要在库「${database}」上执行这个 SQL 脚本吗？`,
    detail: `连接：${conn.name || conn.host || connId}\n文件：${filePath}\n`
      + (warns.length ? '\n注意：\n' + warns.map((x) => '· ' + x).join('\n') + '\n' : '')
      + '\n' + (text.length > 600 ? text.slice(0, 600) + '…' : text)
      + '\n\n脚本会直接执行，可能无法撤销。',
  });
  return response === 1;
}

ipcMain.handle('db:import', async (e, { connId, database, table, format, filePath, mapping, mode }) => {
  try {
    const parsed = (importCache && importCache.filePath === filePath) ? importCache.parsed : parseImportFile(filePath, format);
    if (parsed.format === 'sql') {
      if (!database) return { ok: false, error: '未指定要导入的目标库' };
      if (!(await confirmSqlImport({ connId, database, filePath, sql: parsed.sql }))) return { ok: false, canceled: true };
      const w = await getConn(connId); // 确认框可能停留很久，之后再取连接（断线会自动重连）
      await w.driver.useDatabase(w.raw, database); // 切库失败必须中止，不能在别的库上执行
      await w.driver.exec(w.raw, parsed.sql);
      return { ok: true, executed: true };
    }
    const w = await getConn(connId);
    const srcRows = parsed.rows;
    if (!srcRows.length) return { ok: false, error: '没有可导入的数据行' };
    const maps = (mapping || []).filter((m) => m.source);
    if (!maps.length) return { ok: false, error: '请至少映射一个字段' };
    const targetCols = maps.map((m) => m.target);
    let conflictCols = [];
    try { const cols = await w.driver.columns(w.raw, database, table); conflictCols = cols.filter((c) => c.key === 'PRI').map((c) => c.name); } catch (_) {}
    const sql = w.driver.importSql({ db: database, table, columns: targetCols, mode, conflictCols });

    await w.driver.begin(w.raw);
    let inserted = 0;
    try {
      for (let i = 0; i < srcRows.length; i++) {
        const r = srcRows[i];
        const params = maps.map((m) => { const v = r[m.source]; return v === undefined || v === '' ? null : v; });
        await w.driver.run(w.raw, sql, params);
        inserted++;
        if (i % 50 === 0 && mainWindow) mainWindow.webContents.send('import:progress', { done: i + 1, total: srcRows.length });
      }
      await w.driver.commit(w.raw);
    } catch (err) {
      try { await w.driver.rollback(w.raw); } catch (_) {}
      return { ok: false, error: `第 ${inserted + 1} 行导入失败：${err.message}（已回滚，未写入任何数据）` };
    }
    if (mainWindow) mainWindow.webContents.send('import:progress', { done: srcRows.length, total: srcRows.length });
    return { ok: true, inserted, total: srcRows.length };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ====================== 导出 / 剪贴板 ======================
ipcMain.handle('export:save', async (_e, { defaultName, content, format }) => {
  try {
    const filters = format === 'json'
      ? [{ name: 'JSON', extensions: ['json'] }]
      : format === 'sql'
        ? [{ name: 'SQL', extensions: ['sql'] }]
        : format === 'xlsx'
          ? [{ name: 'Excel', extensions: ['xlsx'] }]
          : [{ name: 'CSV', extensions: ['csv'] }];
    const { filePath, canceled } = await dialog.showSaveDialog(mainWindow, { defaultPath: defaultName, filters });
    if (canceled || !filePath) return { ok: false, canceled: true };
    if (format === 'xlsx') { writeXlsx(filePath, content); return { ok: true, filePath }; }
    // CSV 加 UTF-8 BOM，避免 Excel 中文乱码
    const data = format === 'csv' ? '﻿' + content : content;
    fs.writeFileSync(filePath, data, 'utf-8');
    return { ok: true, filePath };
  } catch (e) { return { ok: false, error: e.message }; }
});

// 写 Excel：content = { columns, rows }，rows 为按列顺序的二维数组
function writeXlsx(filePath, content) {
  if (!xlsx) throw new Error('未安装 Excel 库 (xlsx)');
  const { columns = [], rows = [] } = content || {};
  // Excel 单元格上限 32767 字符，超出截断，避免整个文件写入失败
  const cell = (v) => (v === null || v === undefined) ? null : (typeof v === 'string' && v.length > 32767 ? v.slice(0, 32767) : v);
  const ws = xlsx.utils.aoa_to_sheet([columns, ...rows.map((r) => r.map(cell))]);
  const wb = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(wb, ws, 'Sheet1');
  xlsx.writeFile(wb, filePath);
}

ipcMain.handle('clipboard:write', (_e, text) => { clipboard.writeText(String(text ?? '')); return true; });

// ====================== SQL 历史 ======================
ipcMain.handle('history:list', () => readJson(HISTORY_FILE, []));

ipcMain.handle('history:add', (_e, entry) => {
  let list = readJson(HISTORY_FILE, []);
  const sql = (entry.sql || '').trim();
  if (!sql) return list;
  list = list.filter((h) => h.sql !== sql);              // 去重，最近的置顶
  list.unshift({ sql, at: entry.at || 0, conn: entry.conn || '' });
  if (list.length > 200) list = list.slice(0, 200);
  writeJson(HISTORY_FILE, list);
  return list;
});

ipcMain.handle('history:clear', async () => {
  const n = readJson(HISTORY_FILE, []).length;
  if (!n) return [];
  if (mainWindow) {
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning', buttons: ['取消', '清空'], defaultId: 0, cancelId: 0,
      title: '清空历史', message: `确定要清空全部 ${n} 条 SQL 历史吗？`, detail: '清空后无法恢复。',
    });
    if (response !== 1) return { ok: false, canceled: true };
  }
  writeJson(HISTORY_FILE, []);
  return [];
});

// ====================== MCP 服务（供 Claude 等 AI 助手使用） ======================
const mcp = createMcpService({
  configFile: path.join(app.getPath('userData'), 'mcp.json'),
  loadConnections,
  withStoredPassword,
  createDriver,
  // 可写连接执行修改语句前，在主进程弹原生确认框
  async confirmWrite({ conn, database, sql }) {
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
    if (win) { if (win.isMinimized()) win.restore(); win.flashFrame(true); }
    const text = sql.length > 1500 ? sql.slice(0, 1500) + '\n…' : sql;
    const opts = {
      type: 'warning', buttons: ['拒绝', '执行'], defaultId: 0, cancelId: 0, noLink: true,
      title: 'MCP 写操作确认', message: 'AI 助手请求通过 MCP 执行修改语句',
      detail: `连接：${conn.name || conn.id}${database ? '\n数据库：' + database : ''}\n\n${text}`,
    };
    const { response } = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
    if (win) win.flashFrame(false);
    return response === 1;
  },
  onChange() { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('mcp:changed'); },
});
if (process.env.MYSQL_SMOKE !== '1') app.whenReady().then(() => mcp.init());
app.on('before-quit', () => { mcp.stop(); });

function mcpInfo() {
  return {
    ok: true,
    config: mcp.getConfig(),
    status: mcp.getStatus(),
    connections: loadConnections().map((c) => ({ id: c.id, name: c.name || '', type: c.type || 'mysql', group: c.group || '' })),
    // stdio 桥接：用本程序（以 Node 模式）运行 mcp-bridge.js
    bridge: { command: process.execPath, script: bridgePath(app.getAppPath()) },
  };
}
ipcMain.handle('mcp:get', () => mcpInfo());
ipcMain.handle('mcp:set', async (_e, patch) => {
  try { await mcp.setConfig(patch); return mcpInfo(); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('mcp:log', () => mcp.getLog());
module.exports = { writeXlsx }; // 供冒烟测试直接调用
