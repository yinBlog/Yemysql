// 危险语句识别：在查询编辑器执行前，找出可能造成大范围数据丢失的语句，交给主进程弹原生确认框
// 仅做轻量的词法判断（去掉字符串 / 引号标识符 / 注释后看关键字），宁可多问一次，不做完整 SQL 解析

// 把字符串、引号标识符、注释替换为空白，并按 ; 切分成多条语句
function strip(sql) {
  const s = String(sql || '');
  const n = s.length;
  let out = '', i = 0;
  while (i < n) {
    const c = s[i];
    if (c === "'" || c === '"' || c === '`') {
      const q = c; i++;
      while (i < n) {
        if (s[i] === '\\' && q !== '`') { i += 2; continue; }
        if (s[i] === q) { if (s[i + 1] === q) { i += 2; continue; } i++; break; }
        i++;
      }
      out += q === "'" ? "''" : ' _id_ ';
      continue;
    }
    if (c === '-' && s[i + 1] === '-') { while (i < n && s[i] !== '\n') i++; out += ' '; continue; }
    if (c === '#') { while (i < n && s[i] !== '\n') i++; out += ' '; continue; }
    if (c === '/' && s[i + 1] === '*') { i += 2; while (i < n && !(s[i] === '*' && s[i + 1] === '/')) i++; i += 2; out += ' '; continue; }
    out += c; i++;
  }
  return out.split(';').map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

// 取最外层文本与括号内容：where / 主语句关键字只认最外层的，子查询里的不算；groups 为第一层括号的内容
function splitParens(s) {
  let depth = 0, top = '', cur = '';
  const groups = [];
  for (const c of s) {
    if (c === '(') { if (depth++ === 0) { top += '('; cur = ''; continue; } }
    else if (c === ')' && depth > 0) { if (--depth === 0) { top += ')'; groups.push(cur.trim()); continue; } }
    if (depth === 0) top += c; else cur += c;
  }
  if (depth > 0) groups.push(cur.trim());
  return { top, groups };
}

const EXPLAIN_RE = /^(?:explain|describe|desc|analy[sz]e)\b(.*?)\b((?:with|select|insert|replace|update|delete|merge|create|execute|declare|table|values)\b.*)$/;
const NOT_EXECUTED = /\banaly[sz]e\s*=?\s*(?:false|off|0)\b/;

// 分析单条语句（已去掉字符串 / 注释、转小写），返回危险原因列表
function statementReasons(s) {
  // EXPLAIN ANALYZE（MySQL / PostgreSQL）与 ANALYZE <语句>（MariaDB）会真正执行后面的语句；普通 EXPLAIN 不会
  const ex = EXPLAIN_RE.exec(s);
  if (ex) {
    const runs = /^analy[sz]e\b/.test(s) || (/\banaly[sz]e\b/.test(ex[1]) && !NOT_EXECUTED.test(ex[1]));
    return runs ? statementReasons(ex[2]).map((r) => r + '（EXPLAIN ANALYZE 会真正执行该语句）') : [];
  }
  const { top, groups } = splitParens(s);
  if (/^with\b/.test(s)) {
    // 公共表表达式里也可以写数据（PostgreSQL：WITH d AS (DELETE …) SELECT …），逐个检查
    const out = groups.filter((g) => /^(with|delete|update)\b/.test(g)).flatMap(statementReasons);
    // 主语句：最外层第一个动词；后面紧跟 AS 的是恰好同名的公共表表达式
    const main = /\b(?:select|insert|replace|update|delete|merge)\b(?!\s*(?:\(\)\s*)?as\b).*$/.exec(top);
    return main ? out.concat(statementReasons(main[0])) : out;
  }
  const where = /\bwhere\b/.test(top);
  if (/^delete\b/.test(s) && !where) return ['DELETE 没有 WHERE 条件，将删除表中全部行'];
  if (/^update\b/.test(s) && !where) return ['UPDATE 没有 WHERE 条件，将修改表中全部行'];
  if (/^truncate\b/.test(s)) return ['TRUNCATE 会清空整张表'];
  if (/^drop\s+(database|schema)\b/.test(s)) return ['DROP DATABASE 会删除整个数据库'];
  if (/^drop\s+(table|view)\b/.test(s)) return ['DROP TABLE / VIEW 会删除对象及其数据'];
  if (/^alter\s+table\b.*\bdrop\s+(column\b|(?!index\b|key\b|primary\b|foreign\b|constraint\b|check\b|partition\b)[\w$]+)/.test(s)) return ['ALTER TABLE … DROP COLUMN 会删除字段及其数据'];
  return [];
}

// 返回危险原因列表（空数组表示安全）
function dangerReasons(sql) {
  return [...new Set(strip(sql).flatMap((st) => statementReasons(st.toLowerCase())))];
}

// 脚本是否会自行切换库（USE / PostgreSQL 的 search_path）：导入确认框据此提醒「不一定只作用于所选库」
function switchesDatabase(sql) {
  return strip(sql).some((st) => /^use\b/i.test(st) || /\bsearch_path\b/i.test(st));
}

module.exports = { dangerReasons, switchesDatabase };
