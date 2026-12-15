// ====================== MCP 服务设置界面 ======================
// 依赖 renderer.js 中的全局工具函数：$、$$、toast、escapeHtml
let mcpInfo = null;
let mcpClient = 'claude-code';
let mcpShowToken = false;

const MCP_PERM_LABELS = { off: '不开放', read: '只读', write: '可写（每次确认）', 'write-auto': '可写（不确认）' };
const MCP_TYPE_LABELS = { mysql: 'MySQL', mariadb: 'MariaDB', postgres: 'PostgreSQL', postgresql: 'PostgreSQL', sqlite: 'SQLite' };

function mcpMsg(text, kind = '') { $('#mcp-msg').textContent = text || ''; $('#mcp-msg').className = 'modal-msg ' + kind; }

// 侧边栏按钮上的状态小圆点
function mcpUpdateBadge() {
  const b = $('#btn-mcp'); if (!b || !mcpInfo) return;
  const st = mcpInfo.status;
  b.classList.toggle('mcp-on', !!st.running);
  b.classList.toggle('mcp-err', !st.running && !!st.error);
  b.title = st.running ? `MCP 服务运行中：${st.url}` : 'MCP 服务（让 AI 助手访问数据库）';
}

// 生成各 AI 客户端的接入配置；mask=true 时令牌打码（仅用于展示）
function mcpSnippet(client, info, mask) {
  const token = mask ? '•'.repeat(12) : info.config.token;
  const url = info.status.url;
  if (client === 'claude-code') {
    return `claude mcp add --scope user --transport http yemysql ${url} --header "Authorization: Bearer ${token}"`;
  }
  if (client === 'claude-desktop') {
    return JSON.stringify({ mcpServers: { yemysql: {
      command: info.bridge.command,
      args: [info.bridge.script],
      env: { ELECTRON_RUN_AS_NODE: '1', YEMYSQL_MCP_URL: url, YEMYSQL_MCP_TOKEN: token },
    } } }, null, 2);
  }
  return JSON.stringify({ mcpServers: { yemysql: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
}
const MCP_CLIENT_TIPS = {
  'claude-code': '在终端运行这条命令即可（--scope user 表示所有项目可用）。',
  'claude-desktop': '打开 Claude Desktop →「设置 → 开发者 → 编辑配置」，把下面内容合并进 claude_desktop_config.json 后重启 Claude Desktop。使用时需保持本客户端打开。',
  http: '适用于 Cursor、VS Code 等支持 Streamable HTTP 的客户端：把下面内容合并进其 MCP 配置文件（字段名以各客户端文档为准）。',
};

function renderMcp() {
  const info = mcpInfo; if (!info) return;
  const st = info.status;
  const state = $('#mcp-state');
  state.textContent = st.running ? '运行中' : st.error ? '启动失败' : '未启用';
  state.className = 'mcp-state ' + (st.running ? 'on' : st.error ? 'err' : '');
  $('#mcp-enabled').checked = !!info.config.enabled;
  if (document.activeElement !== $('#mcp-port')) $('#mcp-port').value = info.config.port;
  $('#mcp-url').textContent = st.url;
  $('#mcp-token').textContent = mcpShowToken ? info.config.token : '•'.repeat(16);
  $('#btn-mcp-token-show').textContent = mcpShowToken ? '隐藏' : '显示';
  if (st.error) mcpMsg(st.error, 'err');

  const conns = info.connections;
  $('#mcp-conns').innerHTML = conns.length ? conns.map((c) => {
    const perm = info.config.perms[c.id] || 'off';
    const opts = Object.entries(MCP_PERM_LABELS).map(([v, l]) => `<option value="${v}"${v === perm ? ' selected' : ''}>${l}</option>`).join('');
    return `<div class="mcp-conn"><span class="mc-name" title="${escapeHtml(c.name)}">${escapeHtml(c.name || c.id)}${c.group ? ` <span class="mc-type">· ${escapeHtml(c.group)}</span>` : ''}</span>`
      + `<span class="mc-type">${MCP_TYPE_LABELS[c.type] || escapeHtml(c.type)}</span>`
      + `<select class="db-select perm-${perm}" data-conn="${escapeHtml(c.id)}">${opts}</select></div>`;
  }).join('') : '<div class="mcp-hint">还没有保存的连接</div>';
  $$('#mcp-conns select').forEach((sel) => sel.onchange = () => mcpSetPerm(sel.dataset.conn, sel.value));

  $$('#mcp-client-seg .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.client === mcpClient));
  $('#mcp-client-tip').textContent = MCP_CLIENT_TIPS[mcpClient];
  $('#mcp-snippet').value = mcpSnippet(mcpClient, info, !mcpShowToken);
  mcpUpdateBadge();
}

function fmtMcpTime(ts) { const d = new Date(ts); return d.toTimeString().slice(0, 8); }
async function renderMcpLog() {
  const list = await window.api.mcpLog();
  $('#mcp-log').innerHTML = list.length ? list.map((x) => `<div class="ml-row">`
    + `<span class="ml-time">${fmtMcpTime(x.at)}</span><span class="ml-tool">${escapeHtml(x.tool || '')}</span>`
    + (x.conn ? `<span class="ml-conn">${escapeHtml(x.conn)}</span>` : '')
    + `<span class="ml-sql" title="${escapeHtml(x.sql || '')}">${escapeHtml(x.sql || '')}</span>`
    + `<span class="ml-msg ${x.ok ? 'ok' : 'err'}" title="${escapeHtml(x.msg || '')}">${escapeHtml(x.msg || '')}</span></div>`).join('')
    : '<div class="ml-empty">暂无调用记录</div>';
}

async function mcpApply(patch, okText) {
  mcpMsg('');
  const r = await window.api.mcpSet(patch);
  if (!r.ok) { mcpMsg(r.error, 'err'); return false; }
  mcpInfo = r; renderMcp();
  if (okText && !r.status.error) mcpMsg(okText, 'ok');
  return true;
}
function mcpSetPerm(connId, perm) {
  return mcpApply({ perms: { [connId]: perm } }, perm === 'write-auto' ? '注意：该连接的修改语句将不经确认直接执行' : '已保存');
}

async function openMcpModal() {
  mcpInfo = await window.api.mcpGet();
  mcpShowToken = false; mcpMsg('');
  renderMcp(); renderMcpLog();
  $('#mcp-modal').classList.remove('hidden');
}
const closeMcpModal = () => $('#mcp-modal').classList.add('hidden');

function bindMcpEvents() {
  $('#btn-mcp').onclick = openMcpModal;
  $('#btn-mcp-close').onclick = closeMcpModal;
  $('#mcp-modal').addEventListener('click', (e) => { if (e.target.id === 'mcp-modal') closeMcpModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMcpModal(); });

  $('#mcp-enabled').onchange = (e) => mcpApply({ enabled: e.target.checked }, e.target.checked ? 'MCP 服务已启动' : 'MCP 服务已停止');
  $('#btn-mcp-port').onclick = () => mcpApply({ port: $('#mcp-port').value }, '端口已更新，已接入的 AI 客户端需更新配置');
  $('#btn-mcp-token-show').onclick = () => { mcpShowToken = !mcpShowToken; renderMcp(); };
  $('#btn-mcp-token-regen').onclick = () => mcpApply({ regenToken: true }, '已生成新令牌，请更新 AI 客户端里的配置');
  $$('#mcp-client-seg .seg-btn').forEach((b) => b.onclick = () => { mcpClient = b.dataset.client; renderMcp(); });
  $('#btn-mcp-copy').onclick = async () => { await window.api.copy(mcpSnippet(mcpClient, mcpInfo, false)); toast('已复制配置（含令牌）', 'ok'); };
  $('#btn-mcp-log-refresh').onclick = renderMcpLog;

  // 主进程状态 / 调用记录变化时刷新
  window.api.onMcpChanged(async () => {
    mcpInfo = await window.api.mcpGet(); mcpUpdateBadge();
    if (!$('#mcp-modal').classList.contains('hidden')) { renderMcp(); renderMcpLog(); }
  });
}

bindMcpEvents();
window.api.mcpGet().then((r) => { mcpInfo = r; mcpUpdateBadge(); });
