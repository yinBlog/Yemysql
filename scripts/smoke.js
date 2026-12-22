// 临时冒烟测试：加载真实 index.html，捕获渲染进程报错并检查 DOM 是否正确渲染
process.env.MYSQL_SMOKE = '1';
const { app, BrowserWindow } = require('electron');
const path = require('path');
// 记录 SQL 导入时驱动的调用顺序（必须在 main.js 载入前包装）
const drivers = require('../src/main/drivers.js');
const realCreateDriver = drivers.createDriver;
const driverCalls = [];
let failUseDatabase = false, dropConn = false; // dropConn：模拟语句发出后连接断开
drivers.createDriver = (type) => {
  const d = realCreateDriver(type), { useDatabase, exec, query } = d;
  d.useDatabase = async (raw, db) => { driverCalls.push('use:' + db); if (failUseDatabase) throw new Error('unknown database'); return useDatabase.call(d, raw, db); };
  d.exec = async (raw, sql) => { driverCalls.push('exec'); return exec.call(d, raw, sql); };
  d.query = async (raw, sql) => {
    if (dropConn) { driverCalls.push('query'); throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); }
    return query.call(d, raw, sql);
  };
  return d;
};
require('../src/main/main.js'); // 注册真实的 IPC 处理器

const errors = [];
let result = null;

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'src', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) errors.push('[console.error] ' + message); // 2=warning,3=error
  });
  win.webContents.on('render-process-gone', (_e, d) => errors.push('[render-gone] ' + JSON.stringify(d)));
  win.webContents.on('preload-error', (_e, p, err) => errors.push('[preload-error] ' + err.message));

  // 清掉上次运行残留的 localStorage（查询标签持久化等），保证结果可复现
  await win.webContents.session.clearStorageData({ storages: ['localstorage'] });
  await win.loadFile(path.join(__dirname, '..', 'src', 'renderer', 'index.html'));
  await new Promise((r) => setTimeout(r, 1500));

  try {
    result = await win.webContents.executeJavaScript(`(async () => { const __conns = await window.api.listConnections(); return {
      treeHasContent: !!(document.querySelector('#tree') && document.querySelector('#tree').innerHTML.trim()),
      apiPresent: typeof window.api === 'object' && typeof window.api.updateCell === 'function' && typeof window.api.dbColumns === 'function',
      // 新建连接弹窗
      modalOpens: (() => { document.querySelector('#btn-new-conn').click(); const ok = !document.querySelector('#modal').classList.contains('hidden'); document.querySelector('#btn-cancel').click(); return ok; })(),
      // 查询标签页：默认应有 1 个 tab + 新建按钮
      qtabCount: document.querySelectorAll('#qtabs .qtab').length,
      qtabAddBtn: !!document.querySelector('#qtab-add'),
      // 新建第二个 tab，应变为 2 个
      qtabAddWorks: (() => { document.querySelector('#qtab-add').click(); return document.querySelectorAll('#qtabs .qtab').length; })(),
      // 自动补全容器、数据编辑按钮、新增行弹窗存在
      acEl: !!document.querySelector('#ac'),
      insertBtn: !!document.querySelector('#btn-insert-row'),
      deleteBtn: !!document.querySelector('#btn-delete-rows'),
      insertModal: !!document.querySelector('#insert-modal'),
      caretFnOk: (() => { try { const co = caretCoords(document.querySelector('#sql-editor'), 0); return typeof co.top === 'number'; } catch(e){ return 'ERR:'+e.message; } })(),
      // 主题切换：点击应切到 light，再点回 dark
      themeToggle: (() => { document.querySelector('#btn-theme').click(); const a = document.documentElement.getAttribute('data-theme'); document.querySelector('#btn-theme').click(); const b = document.documentElement.getAttribute('data-theme'); return a + '->' + (b||'dark'); })(),
      // SQL dump 弹窗 + API
      dumpModal: !!document.querySelector('#dump-modal'),
      dumpApi: typeof window.api.dump === 'function',
      // 密码安全：列表不应携带明文密码或密文字段
      noPlainPw: !__conns.some(c => 'password' in c || 'passwordEnc' in c),
      // 图表：用合成数据渲染柱状图与饼图
      chartSvg: (() => { try {
        openChartModal(['x','y'], [{x:'a',y:1},{x:'b',y:2},{x:'c',y:3}]);
        const bar = !!document.querySelector('#chart-area svg');
        document.querySelector('#chart-type').value = 'pie'; renderChart();
        const pie = !!document.querySelector('#chart-area svg path');
        document.querySelector('#btn-chart-close').click();
        return { bar, pie };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 分组/收藏：注入两个连接（一个分组、一个收藏），应出现 2 个分组头与 1 个 ★
      grouping: (() => { try {
        state.connections = [
          { id:'t1', name:'A', group:'G1', host:'h', user:'u', port:3306 },
          { id:'t2', name:'B', favorite:true, host:'h', user:'u', port:3306 },
        ];
        renderTree();
        return { headers: document.querySelectorAll('#tree .group-header').length, star: !!document.querySelector('#tree .node .star') };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 可编辑表结构：渲染字段列表，校验新增/编辑/删除按钮与字段弹窗
      colApi: typeof window.api.columnOp === 'function',
      structEdit: (() => { try {
        renderStructureColumns('db','t',[
          { name:'id', type:'int', nullable:'NO', key:'PRI', default:null, extra:'auto_increment', comment:'' },
          { name:'nm', type:'varchar(50)', nullable:'YES', key:'', default:null, extra:'', comment:'名称' },
        ]);
        const addBtn = !!document.querySelector('#btn-add-col');
        const editBtns = document.querySelectorAll('#structure-content button[data-act="edit"]').length;
        const dropBtns = document.querySelectorAll('#structure-content button[data-act="drop"]').length;
        document.querySelector('#btn-add-col').click();
        const modalOpen = !document.querySelector('#col-modal').classList.contains('hidden');
        const posShown = document.querySelector('#col-pos-row').style.display !== 'none';
        document.querySelector('#btn-col-cancel').click();
        return { addBtn, editBtns, dropBtns, modalOpen, posShown };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 可编辑索引：渲染 SHOW INDEX 分组，校验新增/删除按钮与主键名称禁用逻辑
      idxApi: typeof window.api.indexOp === 'function',
      indexEdit: (() => { try {
        renderStructureIndexes('db','t',[
          { Key_name:'PRIMARY', Non_unique:0, Seq_in_index:1, Column_name:'id', Index_type:'BTREE' },
          { Key_name:'idx_nm', Non_unique:1, Seq_in_index:1, Column_name:'nm', Index_type:'BTREE' },
        ]);
        const addBtn = !!document.querySelector('#btn-add-idx');
        const dropBtns = document.querySelectorAll('#structure-content button[data-act="drop"]').length;
        const pkShown = document.querySelector('#structure-content tbody').textContent.includes('主键');
        // 主键类型时索引名应禁用
        document.querySelector('#f-idx-type').value = 'PRIMARY'; updateIdxNameState();
        const nameDisabledForPk = document.querySelector('#f-idx-name').disabled;
        document.querySelector('#f-idx-type').value = 'INDEX'; updateIdxNameState();
        const nameEnabledForIdx = !document.querySelector('#f-idx-name').disabled;
        return { addBtn, dropBtns, pkShown, nameDisabledForPk, nameEnabledForIdx };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 多数据库类型：连接弹窗类型下拉（4 项含 SQLite）+ 字段类型改为下拉(datalist)
      typeSelect: document.querySelectorAll('#f-type option').length,
      colTypeDropdown: !!document.querySelector('#col-type-list') && document.querySelector('#f-col-type').getAttribute('list') === 'col-type-list',
      // SQLite：切到 sqlite 时显示文件字段、隐藏服务器字段
      sqliteUI: (() => { try {
        document.querySelector('#btn-new-conn').click();
        document.querySelector('#f-type').value = 'sqlite'; applyConnTypeUI();
        const fileShown = !document.querySelector('#sqlite-fields').classList.contains('hidden');
        const serverHidden = document.querySelector('#server-fields').classList.contains('hidden');
        document.querySelector('#btn-cancel').click();
        return { fileShown, serverHidden };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 数据导入：弹窗 + API + 字段映射构建 + 进度条
      importApi: typeof window.api.importData === 'function' && typeof window.api.importPreview === 'function' && typeof window.api.openFile === 'function',
      importBtn: !!document.querySelector('#btn-import-data'),
      importMapping: (() => { try {
        buildImportMapping([{name:'id',type:'int',key:'PRI'},{name:'name',type:'varchar',key:''}], ['ID','name','extra']);
        const selects = document.querySelectorAll('#import-mapping select[data-target]').length;
        // 自动匹配：name 列应被选中 name
        const nameSel = [...document.querySelectorAll('#import-mapping select[data-target]')].find(s=>s.dataset.target==='name');
        return { selects, autoMatch: nameSel && nameSel.value === 'name', hasBar: !!document.querySelector('#import-fill') };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 外键：渲染 + 新增按钮 + seg 段
      fkApi: typeof window.api.fkOp === 'function',
      fkSeg: !!document.querySelector('.seg-btn[data-struct="fk"]'),
      fkEdit: (() => { try {
        renderStructureForeignKeys('db','t',[{ name:'fk_uid', col:'uid', refTable:'users', refCol:'id', pos:1, onUpdate:'CASCADE', onDelete:'SET NULL' }]);
        return { addBtn: !!document.querySelector('#btn-add-fk'), dropBtns: document.querySelectorAll('#structure-content button[data-act="drop"]').length, refShown: document.querySelector('#structure-content tbody').textContent.includes('users') };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 行预览面板：数据视图渲染后点击某行，预览面板应显示该行内容
      previewPane: (() => { try {
        dataView.setData(['id','nm'], [{ id:1, nm:'alice' }, { id:2, nm:'bob' }], {});
        const hasPane = !!document.querySelector('#data-result .preview-pane');
        const cell = document.querySelector('#data-result tbody tr[data-i="1"] td:not(.rownum)');
        cell.click();
        const pane = document.querySelector('#data-result .preview-pane');
        const shows = pane && pane.textContent.includes('bob');
        const rowHl = !!document.querySelector('#data-result tr.row-preview');
        // 宽度可调：存在拖拽条，且设置 previewWidth 后重渲染生效
        const hasResizer = !!document.querySelector('#data-result .pv-resizer');
        dataView.previewWidth = 420; dataView.render();
        const widthApplied = document.querySelector('#data-result .preview-pane').style.width === '420px';
        return { hasPane, shows: !!shows, rowHl, hasResizer, widthApplied };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 结构对比：API + 弹窗 + diff 算法
      cmpApi: typeof window.api.schemaSnapshot === 'function',
      cmpModal: !!document.querySelector('#cmp-modal'),
      diffCalc: (() => { try {
        const src = { a:[{name:'id',type:'bigint',nullable:'NO',default:null,extra:''},{name:'nm',type:'varchar(50)',nullable:'YES',default:null,extra:''}], onlySrc:[{name:'x',type:'int',nullable:'YES',default:null,extra:''}] };
        const tgt = { a:[{name:'id',type:'int',nullable:'NO',default:null,extra:''}], onlyTgt:[{name:'y',type:'int',nullable:'YES',default:null,extra:''}] };
        const d = diffSchema(src, tgt);
        return { add: d.tablesAdd, drop: d.tablesDrop, changes: d.tableChanges.length, colDef: snapColDef(src.a[1]).includes('varchar(50)') };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 智能查询：多语句切分（忽略字符串/注释中的分号）、光标定位语句
      stmtSplit: (() => { try {
        const twoInString = splitStatements("SELECT ';'; SELECT 2").length; // 字符串里的 ; 不算
        const one = splitStatements("SELECT 1 -- a; b\\n").length;          // 注释里的 ; 不算
        const at = statementAt('SELECT 1; SELECT 2;', 12).text.trim();      // 光标在第二条
        return { twoInString, one, at };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 智能查询：子句上下文推断 + 别名解析
      ctxInfer: (() => { try {
        const data = { tables:['users','orders'], columns:['id','name'], byTable:{ users:['id','name'], orders:['id','amount'] } };
        return {
          afterFrom: clauseContext('SELECT * FROM '),                        // table
          afterWhere: clauseContext('SELECT * FROM users WHERE '),           // column
          afterSelect: clauseContext('SELECT '),                             // column
          aliasResolve: resolveAlias('u', 'SELECT * FROM users u WHERE u.', data), // users
          directTable: resolveAlias('orders', 'SELECT * FROM orders', data), // orders
        };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 智能查询：候选项按上下文排序（column 上下文里字段应排在关键字前）
      acRank: (() => { try {
        const items = [{text:'name',kind:'列'},{text:'NULL',kind:'关键字'}];
        return rankItems(items, 'n', 'column')[0].kind === '列';
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 结果分页：可分页判定 + 子查询包裹 + 计数
      paging: (() => { try {
        return {
          ok: isPaginatable('SELECT * FROM t'), noLimit: !isPaginatable('SELECT * FROM t LIMIT 5'),
          notSelect: !isPaginatable('UPDATE t SET x=1'), multi: !isPaginatable('SELECT 1; SELECT 2'),
          withSelect: isPaginatable('WITH a AS (SELECT 1) SELECT * FROM a'), withDelete: !isPaginatable('WITH a AS (SELECT 1) DELETE FROM t'), withCteDelete: !isPaginatable('WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d'),
          wrap: /SELECT \\* FROM \\(/.test(wrapPaged('SELECT * FROM t', 20, 40)) && /LIMIT 20 OFFSET 40/.test(wrapPaged('SELECT * FROM t', 20, 40)),
          count: /COUNT\\(\\*\\)/.test(wrapCount('SELECT * FROM t')),
        };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 结果分页：翻页器 UI 渲染 + 页码信息
      pagerUI: (() => { try {
        queryView.pager = { offset: 0, pageSize: 20, total: 57, onPage: () => {} };
        queryView.setData(['id'], [{id:1},{id:2}]);
        const host = document.querySelector('#query-result');
        const hasPager = !!host.querySelector('.rt-pager');
        const info = host.querySelector('.pg-info') ? host.querySelector('.pg-info').textContent : '';
        queryView.pager = null; queryView.fetchAll = null;
        return { hasPager, info };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 导出全部：toCSV/toTSV 可接收显式列与行（用于导出完整结果集）
      exportAll: (() => { try {
        const v = new ResultView(document.querySelector('#query-result'), { name:'t' });
        v.setData(['id'], [{id:1}]);
        const csv = v.toCSV(['id'], [{id:1},{id:2},{id:3}]);
        const tsv = v.toTSV(['id'], [{id:1},{id:2}]);
        return { csvLines: csv.split('\\n').length, tsvLines: tsv.split('\\n').length };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 常驻结构树：渲染表/字段、🔑 主键、单击插入
      schemaPanel: (() => { try {
        schema.db = 'db'; schema.tables = ['users','orders']; schema.cols = {}; schema.expanded = new Set();
        document.querySelector('#schema-search').value = '';
        renderSchemaTree();
        const tables = document.querySelectorAll('#schema-tree .sc-table').length;
        schema.expanded.add('users'); schema.cols['users'] = [{name:'id',type:'int',key:'PRI'},{name:'name',type:'varchar(50)',key:''}];
        renderSchemaTree();
        const cols = document.querySelectorAll('#schema-tree .sc-col').length;
        const pk = document.querySelector('#schema-tree .sc-col').textContent.includes('🔑');
        const el = document.querySelector('#sql-editor'); el.value = ''; el.setSelectionRange(0, 0);
        insertText('users');
        return { tables, cols, pk, inserted: el.value === 'users' };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // Tab 在占位符间跳转
      phNav: (() => { try {
        const el = document.querySelector('#sql-editor');
        el.value = 'SELECT «a», «b» FROM t'; el.setSelectionRange(0, 0);
        const f1 = jumpToPlaceholder(false); const sel1 = el.value.slice(el.selectionStart, el.selectionEnd);
        const f2 = jumpToPlaceholder(false); const sel2 = el.value.slice(el.selectionStart, el.selectionEnd);
        return { f1, sel1, f2, sel2 };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 自动补全：候选项带类型/主键信息（注入缓存后 acPool 应带 hint）
      acHint: (() => { try {
        acCache.set(acKey(), { tables:['users'], columns:['id'], byTable:{users:['id']}, meta:{users:{id:{type:'int',key:'PRI'}}}, typeByName:{id:'int'} });
        const item = acPool().find(p => p.text === 'id' && p.kind === '列');
        return { hint: item && item.hint === 'int' };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 智能查询：Ctrl+/ 行注释切换（注释 → 取消注释应还原）
      commentToggle: (() => { try {
        const el = document.querySelector('#sql-editor');
        el.value = 'SELECT 1'; el.setSelectionRange(0, el.value.length);
        toggleComment(); const commented = el.value;
        el.setSelectionRange(0, el.value.length); toggleComment(); const restored = el.value;
        return { commented, restored };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 片段库：渲染出 chip，点击/调用 insertSnippet 后应插入并选中第一个占位符
      snippets: (() => { try {
        renderSnippetBar();
        const chips = document.querySelectorAll('#snippet-bar .snip-chip').length;
        const el = document.querySelector('#sql-editor'); el.value = ''; el.setSelectionRange(0, 0);
        insertSnippet('SELECT * FROM «表»;');
        const inserted = el.value.includes('SELECT * FROM');
        const selPlaceholder = el.value.slice(el.selectionStart, el.selectionEnd) === '«表»';
        return { chips: chips > 0, inserted, selPlaceholder };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 右键表模板：INSERT 跳过自增列、UPDATE 用主键做 WHERE
      genTmpl: (() => { try {
        const cols = [{name:'id',type:'int',key:'PRI',extra:'auto_increment'},{name:'name',type:'varchar(50)',key:'',extra:''}];
        const ins = buildRowTemplate('insert','users',cols,null);
        const upd = buildRowTemplate('update','users',cols,null);
        return {
          insSkipsAuto: !/\`id\`/.test(ins.split('VALUES')[0]) && /\`name\`/.test(ins),
          updWherePk: /WHERE \`id\` = «值»/.test(upd), updSetsName: /\`name\` = «varchar\\(50\\)»/.test(upd),
        };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 可视化构建器：勾字段 + 条件 + 排序 + 限制 → 生成 SQL
      // MCP 服务弹窗：打开后渲染连接权限下拉与接入配置
      mcpUI: await (async () => { try {
        await openMcpModal();
        const open = !document.querySelector('#mcp-modal').classList.contains('hidden');
        const snippetUrl = document.querySelector('#mcp-snippet').value.includes('/mcp');
        const tokenMasked = !document.querySelector('#mcp-snippet').value.includes(mcpInfo.config.token);
        mcpClient = 'claude-desktop'; renderMcp();
        const desktop = JSON.parse(document.querySelector('#mcp-snippet').value).mcpServers.yemysql.env.ELECTRON_RUN_AS_NODE === '1';
        closeMcpModal();
        return { open, snippetUrl, tokenMasked, desktop, api: typeof window.api.mcpSet === 'function' };
      } catch(e){ return 'ERR:'+e.message; } })(),
      qbApi: typeof openQueryBuilder === 'function' && !!document.querySelector('#qb-modal'),
      qbBuild: (() => { try {
        qb.table = 'users'; qb.cols = [{name:'id',type:'int'},{name:'name',type:'varchar'}];
        document.querySelector('#qb-col-list').innerHTML =
          '<label><input type="checkbox" value="id" checked></label><label><input type="checkbox" value="name" checked></label>';
        document.querySelector('#qb-cond-list').innerHTML = '';
        qbAddCond();
        const row = document.querySelector('.qb-cond-row');
        row.querySelector('.qb-c-col').value = 'id'; row.querySelector('.qb-c-op').value = '>'; row.querySelector('.qb-c-val').value = '10';
        document.querySelector('#qb-order').innerHTML = '<option value="id">id</option>'; document.querySelector('#qb-order').value = 'id';
        document.querySelector('#qb-order-dir').value = 'DESC'; document.querySelector('#qb-limit').value = '50';
        const sql = qbBuildSql();
        return {
          cols: /SELECT \`id\`, \`name\`/.test(sql), where: /WHERE \`id\` > 10/.test(sql),
          order: /ORDER BY \`id\` DESC/.test(sql), limit: /LIMIT 50;/.test(sql),
        };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 编辑单元格：值未改动时失焦不应提交（NULL 不能被悄悄改成空字符串）
      editNoop: await (async () => { try {
        let commits = 0;
        const v = new ResultView(document.querySelector('#query-result'), { name:'t', onCommitCell: async () => { commits++; return true; } });
        v.editable = true; v.setData(['id','nm'], [{ id:1, nm:null }]);
        const td = document.querySelector('#query-result tbody td[data-col="nm"]');
        v.startEdit(td, v.rows[0], 'nm');
        document.querySelector('#query-result .cell-input').blur();
        await new Promise((r) => setTimeout(r, 0));
        return commits === 0;
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 连接表单校验：SQLite 只需文件；服务器类型需主机与用户名
      connValidate: (() => { try {
        return {
          sqliteOk: validateConnForm({ type:'sqlite', database:'/tmp/a.db', host:'', user:'' }) === '',
          sqliteNoFile: validateConnForm({ type:'sqlite', database:'' }) !== '',
          mysqlNoHost: validateConnForm({ type:'mysql', host:'', user:'root' }) !== '',
          sqliteAddr: connAddr({ type:'sqlite', database:'/data/x/app.db' }),
        };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 载入 SQL 到编辑器：当前标签有内容时新开标签，不覆盖；空标签则直接填入
      openInEditor: (() => { try {
        const el = document.querySelector('#sql-editor');
        el.value = 'SELECT 1'; saveActiveQTab();
        const before = state.queryTabs.length;
        openInEditor('SELECT 2');
        const afterNew = state.queryTabs.length, kept = state.queryTabs.some(t => t.sql === 'SELECT 1'), now = el.value;
        el.value = ''; saveActiveQTab();
        openInEditor('SELECT 3');
        return { newTab: afterNew === before + 1, kept, now, reuseEmpty: state.queryTabs.length === afterNew && el.value === 'SELECT 3' };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 查询标签：从 localStorage 恢复 + 重命名
      qtabRestore: (() => { try {
        localStorage.setItem('queryTabs', JSON.stringify({ active:'qt7', tabs:[{id:'qt3',name:'A',sql:'SELECT 1',db:''},{id:'qt7',name:'B',sql:'SELECT 2',db:''}] }));
        restoreQTabs();
        const r = { count: state.queryTabs.length, active: state.activeQTab, editor: document.querySelector('#sql-editor').value };
        renameQTab('qt7');
        const input = document.querySelector('#qtabs .qt-rename');
        input.value = '订单统计'; input.dispatchEvent(new KeyboardEvent('keydown', { key:'Enter' }));
        r.renamed = state.queryTabs.find(t => t.id === 'qt7').name;
        newQTab(); r.nextId = state.activeQTab; // 编号应接着已恢复的最大编号
        closeQTab(r.nextId);
        return r;
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 侧栏过滤：只显示命中的表
      treeFilter: (() => { try {
        state.connections = [{ id:'f1', name:'本地', host:'h', user:'u', port:3306 }, { id:'f2', name:'其它', host:'h', user:'u', port:3306 }];
        state.tree.set('f1', { expanded:true, connected:true, dbsLoaded:true, version:'', dbs: new Map([['shop', { expanded:true, tables:[{name:'orders'},{name:'users'},{name:'order_items'}] }]]) });
        document.querySelector('#tree-filter').value = 'order';
        renderTree();
        const tables = [...document.querySelectorAll('#tree .lvl-table .label')].map(x => x.textContent);
        const conns = document.querySelectorAll('#tree .lvl-conn').length;
        document.querySelector('#tree-filter').value = ''; renderTree();
        return { tables, conns, allBack: document.querySelectorAll('#tree .lvl-table').length };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // Esc 只关闭最上层弹窗
      escTopOnly: (() => { try {
        document.querySelector('#modal').classList.remove('hidden');
        document.querySelector('#row-modal').classList.remove('hidden');
        handleEscape();
        const connStill = !document.querySelector('#modal').classList.contains('hidden');
        const rowClosed = document.querySelector('#row-modal').classList.contains('hidden');
        handleEscape();
        return { connStill, rowClosed, allClosed: !topModal() };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // Enter 提交映射的按钮都存在
      enterSubmit: Object.values(MODAL_SUBMIT).every(id => !!document.getElementById(id)),
      // 数据分页器：首页/末页 + 每页行数下拉
      dataPager: (() => { try {
        state.data = { ...state.data, offset: 50, limit: 50, total: 120 };
        renderPager();
        const host = document.querySelector('#data-pager');
        return { info: host.querySelector('.pg-info').textContent, hasLast: !!host.querySelector('[data-dp="last"]'), size: host.querySelector('#data-page-size').value };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 执行计划：按方言加 EXPLAIN 前缀，已带 EXPLAIN 的不重复加；停止 / 执行计划按钮存在且停止默认隐藏
      explain: (() => { try {
        return {
          sqlite: explainSql('SELECT * FROM t;', 'EXPLAIN QUERY PLAN') === 'EXPLAIN QUERY PLAN SELECT * FROM t',
          keep: explainSql('explain select 1', 'EXPLAIN') === 'explain select 1',
          btn: !!document.querySelector('#btn-explain'),
          stopHidden: document.querySelector('#btn-stop').classList.contains('hidden'),
        };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 结果「更多」：复制为 INSERT / Markdown、猜表名、字面量转义、菜单渲染
      resultMore: (() => { try {
        const v = new ResultView(document.querySelector('#query-result'), { name:'t' });
        v.setData(['id','nm'], [{ id:1, nm:"O'Brien" }, { id:2, nm:null }]);
        const ins = v.toInsertSQL(v.columns, v.rows, 'users', null);
        const md = v.toMarkdown(['a'], [{ a:'x|y\\nz' }]);
        document.querySelector('#query-result [data-act="more"]').click();
        const menu = document.querySelector('#ctx-menu');
        const items = menu.classList.contains('hidden') ? 0 : menu.querySelectorAll('.ci').length;
        menu.classList.add('hidden');
        return {
          insert: ins.startsWith('INSERT INTO \`users\` (\`id\`, \`nm\`) VALUES') && ins.includes("(1, 'O''Brien')") && ins.includes('(2, NULL)'),
          markdown: md.split('\\n').length === 3 && md.includes('x\\\\|y<br>z'),
          guess: [guessTableFromSql('SELECT * FROM \`shop\`.\`orders\` WHERE id>1'), guessTableFromSql('select * from a join b on 1')],
          backslash: sqlLiteral('a\\\\b', null) === "'a\\\\\\\\b'",
          menuItems: items,
        };
      } catch(e){ return 'ERR:'+e.message; } })(),
      // 界面逻辑审核：美化不破坏字符串/注释、切换连接清空数据页、后台标签结果、恢复关闭的标签
      uiAudit: await (async () => { try {
        const f = formatSqlText("select a from t where nm = 'x from y' -- where old\\nand b=1");
        const fmt = { str: f.includes("'x from y'"), cmt: f.includes('-- where old\\n'), kw: /\\nFROM t\\nWHERE/.test(f) };
        // 切换连接：数据页 / 结构页的旧表必须清掉，避免编辑发到新连接
        state.data = { ...state.data, db: 'shop', table: 'users', pk: ['id'] };
        dataView.editable = true;
        clearConnViews();
        const cleared = state.data.table === null && !dataView.editable && document.querySelector('#structure-content').innerHTML === '';
        // 后台标签：结果写进原标签，不画到当前标签上
        const t0 = { id: 'bg1', name: 'bg', sql: 'x', result: null };
        storeBgResult(t0, { ok: true, type: 'select', columns: ['a'], rows: [{ a: 1 }], rowCount: 1, elapsed: 3 });
        const bg = t0.result && t0.result.mode === 'data' && t0.statusText.startsWith('1 行');
        // 关闭带内容的标签后可恢复
        saveActiveQTab(); newQTab('SELECT 42');
        const id = state.activeQTab, before = state.queryTabs.length;
        closeQTab(id);
        const closedOk = state.queryTabs.length === before - 1;
        reopenQTab();
        const reopened = state.queryTabs.length === before && document.querySelector('#sql-editor').value === 'SELECT 42';
        closeQTab(state.activeQTab);
        return { fmt, cleared, bg, closedOk, reopened };
      } catch(e){ return 'ERR:'+e.message; } })(),
    }; })()`);
  } catch (e) {
    errors.push('[executeJavaScript] ' + e.message);
  }

  // 主进程侧：SQLite 驱动（多语句落盘、0 行 SELECT 列名、空表浏览列名、清空表）
  try {
    const fs = require('fs'), os = require('os');
    const { createDriver } = require('../src/main/drivers.js');
    const file = path.join(os.tmpdir(), 'mysqlclient_smoke_' + Date.now() + '.db');
    const d = createDriver('sqlite');
    let raw = await d.connect({ database: file });
    await d.query(raw, 'CREATE TABLE t (id INTEGER PRIMARY KEY, nm TEXT)');
    const emptySelect = await d.query(raw, 'SELECT * FROM t');
    const emptyBrowse = await d.browse(raw, { table: 't', limit: 10, offset: 0 });
    const multi = await d.query(raw, "INSERT INTO t (nm) VALUES ('a'); SELECT * FROM t");
    await d.end(raw); raw = await d.connect({ database: file });
    const persisted = (await d.query(raw, 'SELECT COUNT(*) n FROM t')).rows[0].n;
    await d.truncate(raw, 'main', 't');
    const truncated = (await d.query(raw, 'SELECT COUNT(*) n FROM t')).rows[0].n;
    // 编辑器里手动开事务：事务中的写入不能触发导出报错，COMMIT 后才落盘
    await d.query(raw, 'BEGIN'); await d.query(raw, "INSERT INTO t (nm) VALUES ('tx')");
    const midTxnAlive = d.alive(raw);
    await d.query(raw, 'COMMIT');
    const other = await d.connect({ database: file });
    const txnPersisted = (await d.query(other, 'SELECT COUNT(*) n FROM t')).rows[0].n === 1;
    // 文件被其他副本（如 MCP 服务）改写后，本副本应判为失效，以便重新载入而不是用旧数据覆盖
    const aliveBefore = d.alive(raw);
    await new Promise((r) => setTimeout(r, 20));
    await d.query(other, "INSERT INTO t (nm) VALUES ('ext')"); await d.end(other);
    const staleDetected = !d.alive(raw);
    await d.end(raw); try { fs.unlinkSync(file); } catch (_) {}
    if (result) result.sqliteDriver = {
      emptySelectCols: emptySelect.kind === 'select' && emptySelect.columns.length === 2,
      emptyBrowseCols: emptyBrowse.columns.length === 2,
      multiSelect: multi.kind === 'select' && multi.rows.length === 1,
      persisted: persisted === 1, truncated: truncated === 0,
      txn: midTxnAlive && txnPersisted, staleDetected: aliveBefore && staleDetected,
    };
  } catch (e) { errors.push('[sqliteDriver] ' + e.message); }

  // 危险语句识别 + Excel 导出 + SQLite 执行计划
  try {
    const fs = require('fs'), os = require('os');
    const { dangerReasons, switchesDatabase } = require('../src/main/sqlguard.js');
    const { writeXlsx } = require('../src/main/main.js');
    const XLSX = require('xlsx');
    const { createDriver } = require('../src/main/drivers.js');
    const n = (sql) => dangerReasons(sql).length;
    const xf = path.join(os.tmpdir(), 'mysqlclient_smoke_' + Date.now() + '.xlsx');
    writeXlsx(xf, { columns: ['id', 'nm'], rows: [[1, 'a'], [2, null]] });
    const back = XLSX.utils.sheet_to_json(XLSX.readFile(xf).Sheets.Sheet1, { header: 1, defval: null });
    try { fs.unlinkSync(xf); } catch (_) {}
    const d = createDriver('sqlite'); const raw = await d.connect({ database: '' });
    await d.query(raw, 'CREATE TABLE t (id INTEGER PRIMARY KEY, nm TEXT)');
    const plan = await d.query(raw, 'EXPLAIN QUERY PLAN SELECT * FROM t WHERE id = 1');
    await d.end(raw);
    if (result) result.guard = {
      deleteAll: n('DELETE FROM t') === 1, deleteWhere: n('DELETE FROM t WHERE id = 1') === 0,
      updateAll: n('update t set a = 1;') === 1, updateWhere: n('UPDATE t SET a = 1 WHERE id = 2') === 0,
      whereInString: n("UPDATE t SET a = 'where'") === 1, whereInComment: n('DELETE FROM t -- where id=1') === 1,
      drop: n('DROP TABLE t') === 1, truncate: n('TRUNCATE t') === 1, dropCol: n('ALTER TABLE t DROP COLUMN c') === 1,
      dropIndexOk: n('ALTER TABLE t DROP INDEX i') === 0, selectOk: n("SELECT * FROM t WHERE a = 'DROP TABLE x'") === 0,
      multi: n('SELECT 1; DELETE FROM t') === 1,
      withDelete: n('WITH a AS (SELECT id FROM t WHERE x = 1) DELETE FROM t') === 1,
      withDeleteWhere: n('WITH a AS (SELECT id FROM t) DELETE FROM t WHERE id IN (SELECT id FROM a)') === 0,
      withUpdate: n('WITH RECURSIVE a (n) AS (SELECT 1), b AS (SELECT 2) UPDATE t SET x = 1') === 1,
      withCteDelete: n('WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d WHERE id = 1') === 1,
      withSelectOk: n("WITH a AS (SELECT 'delete from t') SELECT * FROM a FOR UPDATE") === 0,
      withCteNamedUpdate: n('WITH update AS (SELECT 1) SELECT * FROM update') === 0,
      explainAnalyze: n('EXPLAIN ANALYZE DELETE FROM t') === 1 && n('explain (analyze, buffers) update t set a = 1') === 1 && n('DESC ANALYZE DELETE FROM t') === 1,
      explainAnalyzeWith: n('EXPLAIN ANALYZE WITH a AS (SELECT 1) DELETE FROM t') === 1,
      mariadbAnalyze: n('ANALYZE FORMAT=JSON DELETE FROM t') === 1 && n('ANALYZE TABLE t') === 0,
      explainOk: n('EXPLAIN DELETE FROM t') === 0 && n('EXPLAIN (ANALYZE false) DELETE FROM t') === 0 && n('EXPLAIN ANALYZE DELETE FROM t WHERE id = 1') === 0,
      subqueryWhere: n('UPDATE t SET a = (SELECT b FROM c WHERE c.id = 1)') === 1,
      useDb: switchesDatabase('SELECT 1; USE `x`;') && switchesDatabase('SET search_path TO x') && !switchesDatabase("SELECT 'use x'; -- use y"),
      xlsx: back.length === 3 && back[0][1] === 'nm' && back[2][1] === null,
      sqlitePlan: plan.kind === 'select' && plan.rows.length > 0,
      caps: createDriver('mysql').caps.cancel === true && createDriver('sqlite').caps.cancel === false,
    };
  } catch (e) { errors.push('[guard] ' + e.stack); }

  // SQL 脚本导入：先确认、再切到所选库、最后执行；取消或切库失败都不能执行。执行计划按钮也要过确认
  try { if (result) result.sqlImport = await sqlImportSmoke(win); } catch (e) { errors.push('[sqlImport] ' + e.stack); }

  // MCP 服务端到端：临时 SQLite 库 + 真实 HTTP 服务 + stdio 桥接
  try { if (result) result.mcp = await mcpSmoke(); } catch (e) { errors.push('[mcp] ' + e.stack); }

  console.log('SMOKE_RESULT=' + JSON.stringify({ result, errors }));
  app.quit();
});

async function sqlImportSmoke(win) {
  const fs = require('fs'), os = require('os');
  const { dialog } = require('electron');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-smoke-'));
  const file = path.join(dir, 's.sql');
  fs.writeFileSync(file, 'CREATE TABLE imp (id INTEGER); DROP TABLE IF EXISTS old;');
  const realBox = dialog.showMessageBox;
  let answer = 0; const boxes = [];
  dialog.showMessageBox = async (...a) => { boxes.push(a[a.length - 1]); driverCalls.push('confirm'); return { response: answer }; };
  const js = (code) => win.webContents.executeJavaScript(`(async () => { ${code} })()`);
  // 走真实的导入弹窗逻辑，返回弹窗提示文字与是否已关闭
  const run = async () => {
    driverCalls.length = 0;
    const ui = await js(`openImportModal('smoke_imp', 'shop', 'users'); state.import.file = ${JSON.stringify(file)}; await importPreview(); const meta = $('#import-meta').textContent; await runImport();
      const r = { meta, msg: $('#import-msg').textContent, closed: $('#import-modal').classList.contains('hidden') }; $('#import-modal').classList.add('hidden'); return r;`);
    return { ...ui, calls: driverCalls.join(',') };
  };
  try {
    await js(`return window.api.connect({ id: 'smoke_imp', type: 'sqlite', database: ${JSON.stringify(path.join(dir, 't.db'))} });`);
    const canceled = await run();
    answer = 1; failUseDatabase = true;
    const useFailed = await run();
    failUseDatabase = false;
    const done = await run();
    // 「执行计划」里自己写的 EXPLAIN ANALYZE 会真正执行：取消时不得发给数据库
    answer = 0; const before = boxes.length;
    const plan = await js(`state.activeConn = 'smoke_imp'; $('#sql-editor').value = 'EXPLAIN ANALYZE DELETE FROM imp'; await explainQuery(); const r = $('#query-status').textContent; $('#sql-editor').value = ''; state.activeConn = null; return r;`);
    // 断线重试：只读语句重试一次；可能写数据的语句只能发送一次
    const sends = async (sql) => {
      driverCalls.length = 0; dropConn = true;
      try { await js(`return window.api.query('smoke_imp', null, ${JSON.stringify(sql)});`); } finally { dropConn = false; }
      return driverCalls.filter((c) => c === 'query').length;
    };
    const retryRead = await sends('SELECT 1') === 2 && await sends("WITH a AS (SELECT 'delete') SELECT * FROM a;") === 2;
    let noRetryWrite = true;
    for (const q of ['UPDATE t SET a = 1', 'WITH a AS (SELECT 1) DELETE FROM t WHERE id = 1', 'WITH d AS (INSERT INTO t VALUES (1) RETURNING *) SELECT * FROM d', 'EXPLAIN ANALYZE UPDATE t SET n = n + 1 WHERE id = 1', 'SELECT 1; DELETE FROM t']) {
      if (await sends(q) !== 1) noRetryWrite = false;
    }
    return {
      retryRead, noRetryWrite,
      canceled: canceled.calls === 'confirm' && canceled.msg.includes('已取消') && !canceled.closed,
      useFailed: useFailed.calls === 'confirm,use:shop' && useFailed.msg.includes('导入失败'),
      done: done.calls === 'confirm,use:shop,exec' && done.closed,
      target: done.meta.includes('「shop」') && boxes[0].message.includes('「shop」') && boxes[0].detail.includes('DROP TABLE') && boxes[0].defaultId === 0,
      planConfirm: boxes.length === before + 1 && plan === '已取消',
    };
  } finally {
    dialog.showMessageBox = realBox;
    await js(`return window.api.disconnect('smoke_imp');`);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
}

async function mcpSmoke() {
  const os = require('os');
  const fs = require('fs');
  const { spawn } = require('child_process');
  const { createMcpService, bridgePath } = require('../src/main/mcp.js');
  const { createDriver } = require('../src/main/drivers.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-smoke-'));
  const dbFile = path.join(dir, 't.db');
  const conns = [
    { id: 'c1', name: '本地库', type: 'sqlite', database: dbFile },
    { id: 'c2', name: '未开放', type: 'sqlite', database: dbFile },
  ];
  // 准备数据
  const d = createDriver('sqlite'); const raw = await d.connect(conns[0]);
  await d.exec(raw, "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO users (name) VALUES ('a'),('b'),('c');"); await d.end(raw);

  let confirmAnswer = false, confirmCalls = 0;
  const svc = createMcpService({
    configFile: path.join(dir, 'mcp.json'), loadConnections: () => conns,
    withStoredPassword: (id) => conns.find((c) => c.id === id), createDriver,
    confirmWrite: async () => { confirmCalls++; return confirmAnswer; },
  });
  const r0 = await svc.setConfig({ port: 0, enabled: true, perms: { c1: 'read' } });
  const url = r0.status.url, token = svc.getConfig().token;
  let rid = 0;
  const rpc = async (method, params, tok = token) => {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + tok }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rid, method, params }) });
    return { status: res.status, body: res.status === 202 ? null : await res.json() };
  };
  const call = async (name, args) => { const r = await rpc('tools/call', { name, arguments: args }); const x = r.body.result; return { err: !!x.isError, text: x.content[0].text }; };
  const json = (x) => JSON.parse(x.text);

  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
  const notif = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
  const tools = (await rpc('tools/list')).body.result.tools.map((t) => t.name);
  const unauth = (await rpc('tools/list', {}, 'bad')).status;
  const listConns = json(await call('list_connections', {}));
  const tables = json(await call('list_tables', { connection: '本地库' }));
  const desc = json(await call('describe_table', { connection: 'c1', table: 'users' }));
  const sel = json(await call('run_query', { connection: 'c1', sql: 'SELECT * FROM users ORDER BY id', max_rows: 2 }));
  const hidden = await call('list_tables', { connection: 'c2' });
  const roWrite = await call('run_query', { connection: 'c1', sql: "DELETE FROM users" });
  const roMulti = await call('run_query', { connection: 'c1', sql: "SELECT 1; DELETE FROM users" });
  await svc.setConfig({ perms: { c1: 'write' } });
  confirmAnswer = false;
  const denied = await call('run_query', { connection: 'c1', sql: "INSERT INTO users (name) VALUES ('d')" });
  confirmAnswer = true;
  const ins = json(await call('run_query', { connection: 'c1', sql: "INSERT INTO users (name) VALUES ('d')" }));
  const after = json(await call('run_query', { connection: 'c1', sql: 'SELECT COUNT(*) AS n FROM users' }));

  // stdio 桥接：以 ELECTRON_RUN_AS_NODE 方式运行，发送 initialize + tools/list
  const bridge = await new Promise((resolve) => {
    const p = spawn(process.execPath, [bridgePath(path.join(__dirname, '..'))], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', YEMYSQL_MCP_URL: url, YEMYSQL_MCP_TOKEN: token } });
    let out = '';
    p.stdout.on('data', (b) => { out += b; });
    p.on('close', () => { const lines = out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); resolve({ lines: lines.length, init: !!(lines[0] && lines[0].result && lines[0].result.serverInfo), tools: lines[1] && lines[1].result ? lines[1].result.tools.length : 0 }); });
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'b', version: '1' } } }) + '\n');
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    setTimeout(() => { p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n'); p.stdin.end(); }, 200);
  });
  // 连接被删除：MCP 权限一并清除
  await svc.forgetConn('c1', { remove: true });
  const forgot = !('c1' in svc.getConfig().perms);
  await svc.stop();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}

  return {
    initOk: init.body.result.protocolVersion === '2025-06-18' && init.body.result.capabilities.tools !== undefined,
    notif202: notif.status === 202,
    tools: tools.length === 5,
    unauth401: unauth === 401,
    listConns: listConns.length === 1 && listConns[0].permission === 'read' && !('password' in listConns[0]),
    tables: tables.some((t) => t.name === 'users'),
    desc: desc.columns.length === 2 && desc.ddl.includes('CREATE TABLE'),
    selLimit: sel.rowCount === 2 && sel.truncated === true,
    hiddenRejected: hidden.err,
    readOnlyBlocksWrite: roWrite.err && roMulti.err,
    writeDenied: denied.err,
    writeOk: ins.affectedRows === 1 && after.rows[0].n === 4 && confirmCalls === 2,
    log: svc.getLog().length > 0,
    forgot,
    bridge,
  };
}
