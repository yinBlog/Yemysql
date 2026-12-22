# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

Electron desktop database client (dark/light, Chinese UI). Despite the name "MySQL Client", it supports **MySQL / MariaDB / PostgreSQL / SQLite** through a driver abstraction layer. All DB drivers are pure JS (mysql2, pg, sql.js/WASM) — no native compilation. Comments, UI strings, and commit-facing text are in Chinese; match that when editing.

## Commands

```bash
npm install       # first-time deps (downloads Electron)
npm start         # run the app
npm run dev       # run with DevTools open (adds --dev)
npm run smoke     # headless smoke test — the only automated test
npm run icon      # regenerate build/icon.ico, build/icon.png, src/icon.png (pure JS)
npm run pack      # unpacked build → release/win-unpacked/
npm run dist      # NSIS installer → release/MySQLClient-Setup-<version>.exe
```

There is no lint step and no unit-test framework. **`npm run smoke` is the test.** It loads the real `index.html` in a hidden Electron window, exercises renderer functions and IPC against synthetic data, and prints one `SMOKE_RESULT={ result, errors }` line. It does not set a failing exit code, so read the output: `errors` must be empty (console warnings/errors, preload errors, render-process crashes, thrown checks) and the checks in `result` must hold their expected values. When you add or change renderer behavior, add an assertion to the object returned inside `scripts/smoke.js` — it drives many internal functions directly (e.g. `renderTree`, `diffSchema`, `openChartModal`), so those must stay reachable as globals.

## Architecture

Standard Electron three-process split under `src/`:

- **`main/main.js`** — main process. Owns all IPC handlers, active connections (`pools` Map: `connId → { type, raw, driver, lost? }`), config/history persistence, native dialogs, SQL dump, and import parsing.
- **`main/drivers.js`** — the key abstraction. `createDriver(type)` returns a uniform driver object; see below.
- **`main/sqlguard.js`** — `dangerReasons(sql)`, the lexical check behind the dangerous-statement confirm (editor and SQL script import). It looks inside `WITH` (main statement and CTE bodies) and `EXPLAIN ANALYZE` / MariaDB `ANALYZE <stmt>`, and only counts a top-level `WHERE`. Also exports `switchesDatabase(sql)` (`USE` / `search_path`), used by the import confirm.
- **`main/mcp.js`**, **`main/mcp-bridge.js`** — the built-in MCP server and its stdio bridge; see below.
- **`preload/preload.js`** — contextIsolation bridge. Exposes `window.api.*`, each method a thin `ipcRenderer.invoke(channel, ...)`. Every new IPC channel must be wired here to be callable from the renderer.
- **`renderer/`** — `index.html` + `styles.css` + `renderer.js` + `mcp.js` (MCP settings dialog). Vanilla JS, no framework, no build step. One global `state` object, a `ResultView` class for the reusable result grid, and many top-level functions.

### Driver abstraction (the load-bearing pattern)

`main.js` is mostly DB-agnostic: handlers call `w.driver.<method>(w.raw, ...)` and never assume a dialect. Each driver (`mysqlDriver`, `pgDriver`, `sqliteDriver`) implements the same interface — `connect/end/onLost/alive/version/useDatabase/databases/tables/columns/dbColumns/indexesRaw/query/browse/ddl/updateCell/insert/del/truncate/schemaSnapshot/importSql/begin/commit/rollback/run/exec` (server drivers also have `ping` and `cancel`; SQLite has neither) — plus:

- **`q`** — the identifier-quoting function for that dialect (backticks for MySQL, double-quotes for pg/SQLite). Use `w.driver.q(...)`, not a hardcoded quote, in generic code.
- **`caps`** — `{ alter, dump, fk, index, ddlNative, cancel, explain }` capability flags (`explain` is the dialect's EXPLAIN prefix string; `cancel` means the driver implements `cancel(raw, cfg)`, which opens a side connection to `KILL QUERY` / `pg_cancel_backend`). Advanced visual DDL (ALTER column, index/FK editing, SQL dump) is **MySQL/MariaDB only**; those handlers check `w.driver.caps.<x>` and throw a "用 SQL" message otherwise. The renderer hides the corresponding UI via `connCaps()`. When adding a dialect-specific feature, gate it on a cap, don't branch on `type`.
- **`importSql({...})`** — each driver builds its own conflict clause (`INSERT IGNORE`/`ON DUPLICATE KEY`, `ON CONFLICT`, `INSERT OR IGNORE/REPLACE`).

The exception: MySQL-specific DDL and dump code in `main.js` (column/index/FK ops, `db:dump`) uses the module-level `ident()` (backtick quoting) directly rather than the driver's `q`, because those paths are guarded by caps and only ever run for MySQL/MariaDB.

**Reconnect:** handlers get a connection through `getConn(connId)`, which reconnects when `w.lost` is set or `driver.alive(raw)` is false. `lost` is set by `onLost` events, the 60 s heartbeat `ping`, and system resume. Reads go through `withConn(connId, fn, { readOnly: true })`, which also retries once after a connection error; non-read-only statements are not replayed unless the request was never sent, and the user is told to check and retry instead.

**SQLite specifics:** sql.js loads the whole DB into memory (`raw = { db, file }`). Write operations must call `persist(raw)` to write the in-memory image back to the file. `persist` is skipped while a transaction is open (sql.js can't export mid-transaction; COMMIT persists). `alive(raw)` returns false when the file's mtime/size no longer matches the last load/persist (e.g. the MCP service wrote to it), so `getConn` reloads instead of overwriting those changes. There is one logical database (`main`); `needsFile: true` drives the file-picker UI instead of host/port fields.

**PostgreSQL specifics:** one connection = one database; the tree's "database" level maps to **schemas** within that database (`useDatabase` sets `search_path`).

### MCP server

`main/mcp.js` exports `createMcpService(deps)`; `main.js` creates one instance at the bottom of the file and wires `mcp:get/set/log` IPC plus a `mcp:changed` push event. It serves MCP over Streamable HTTP (plain JSON responses, no SSE) on `127.0.0.1:<port>/mcp` with a Bearer token; settings (enabled, port, token, per-connection `perms`) live in `userData/mcp.json`. `main/mcp-bridge.js` is a dependency-free stdio↔HTTP bridge for stdio-only clients, run via `ELECTRON_RUN_AS_NODE=1 <exe>`; it is in `asarUnpack`.

- MCP uses **its own** connections (not the UI's `pools`), serialized per connection and closed after 5 min idle. SQLite is reloaded from file on every call so it never clobbers the UI's in-memory copy.
- Permissions per connection: `off` (default) / `read` / `write` (native confirm dialog per modifying statement) / `write-auto`. Read mode relies on `classifySql()` (single statement, whitelisted head keyword, checked under both backslash-escape interpretations) **and** a read-only transaction (pg also uses the extended protocol, which rejects multi-statement strings).
- The renderer side is `renderer/mcp.js`, loaded after `renderer.js` and using its globals. The smoke test runs an end-to-end MCP check (`mcpSmoke()` in `scripts/smoke.js`) against a temp SQLite DB, including the stdio bridge.

### IPC conventions

- Handlers are `ipcMain.handle` and return either `{ ok: true, ... }` or `{ ok: false, error: e.message }` (or `{ ok: false, canceled: true }` when a native confirm is declined). Renderer code branches on `r.ok`. Follow this shape for new handlers. (A few older ones return raw values: `conn:list`, `conn:save`, `history:*`, `mcp:log`, `clipboard:write`.)
- Destructive actions (drop/truncate table, drop column/index/FK, delete rows) show a **native `dialog.showMessageBox` confirm in the main process**. Editor SQL goes through `db:query` with `confirmDanger: true`, which runs `dangerReasons()` from `main/sqlguard.js` (UPDATE/DELETE without WHERE, DROP, TRUNCATE, DROP COLUMN) and confirms the same way. SQL script import (`db:import`) always confirms, then calls `useDatabase` before running the script. Internal queries (paging, counts, export) don't pass the flag. All of these return `{ canceled: true }` if declined — confirmation lives in main, not the renderer.

### Password security

Saved passwords are never sent to the renderer, and are encrypted on disk whenever `safeStorage` is available (`encryptPassword` falls back to plaintext when it is not):
- Stored via Electron `safeStorage` (Windows DPAPI, bound to the OS account) — `encryptPassword`/`decryptPassword` in `main.js`.
- `sanitize()` strips all password fields before any record goes to the renderer, replacing them with a boolean `hasPassword`.
- On connect/test, `withStoredPassword()` re-injects the decrypted password in the main process only. An empty password field on edit means "keep existing" (`conn:save` preserves the prior encrypted value).
- Legacy plaintext configs are migrated to encrypted form on next save.

### Persistence

Plain JSON in Electron's `userData` dir: `connections.json` (connections), `sql_history.json` (deduped, capped at 200) and `mcp.json` (MCP settings). Renderer UI state lives in `localStorage`: `theme`, `collapsedGroups`, `previewWidth`, `schemaWidth`, `schemaHidden`, `queryLimit`, `dataPageSize`, and `queryTabs` (tab name / SQL / database, no results).

## Packaging notes

electron-builder config lives in `package.json`'s `build` block:
- `electronDist` points at the local unpacked Electron to avoid re-download.
- `win.signAndEditExecutable: false` is intentional — resource editing needs `winCodeSign`, whose archive contains macOS symlinks that won't extract on Windows without Developer Mode. Consequence: the exe/shortcut use the default Electron icon (installer icon is still custom via NSIS). Remove this flag only if signing/Developer Mode is set up.
- `sql-wasm.wasm` is in `asarUnpack` so sql.js can read it at runtime.
- First `dist` downloads NSIS (~2 MB) into `.eb-cache/` and reuses it.
