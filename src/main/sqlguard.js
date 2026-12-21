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

// 返回危险原因列表（空数组表示安全）
function dangerReasons(sql) {
  const reasons = [];
  for (const st of strip(sql)) {
    const s = st.toLowerCase();
    // 去掉开头的 WITH … 公共表表达式不好可靠识别，这里只看语句本身的首关键字
    if (/^delete\b/.test(s) && !/\bwhere\b/.test(s)) reasons.push('DELETE 没有 WHERE 条件，将删除表中全部行');
    else if (/^update\b/.test(s) && !/\bwhere\b/.test(s)) reasons.push('UPDATE 没有 WHERE 条件，将修改表中全部行');
    else if (/^truncate\b/.test(s)) reasons.push('TRUNCATE 会清空整张表');
    else if (/^drop\s+(database|schema)\b/.test(s)) reasons.push('DROP DATABASE 会删除整个数据库');
    else if (/^drop\s+(table|view)\b/.test(s)) reasons.push('DROP TABLE / VIEW 会删除对象及其数据');
    else if (/^alter\s+table\b.*\bdrop\s+(column\b|(?!index\b|key\b|primary\b|foreign\b|constraint\b|check\b|partition\b)[\w$]+)/.test(s)) reasons.push('ALTER TABLE … DROP COLUMN 会删除字段及其数据');
  }
  return [...new Set(reasons)];
}

module.exports = { dangerReasons };
