# Claude Code 侧 MCP 服务器（与 AGY `pdf-reader` 插件共用一份数据）

本目录是 Antigravity `pdf-reader` 插件在 **Claude Code** 中的"数据侧"入口。
它**不拥有任何自己的数据**，而是直接打开 AGY 插件已经在用的同一组文件：

| 数据 | 位置（与 AGY 插件完全一致） |
| --- | --- |
| 阅读进度 / 批注 / 截图 / 缩略图 | `~/.gemini/antigravity/plugin_data/pdf-reader/{index.json,annotations/,snips/,previews/}` |
| 高亮问答库 | `~/.gemini/antigravity/plugin_data/pdf-reader/qa-history.sqlite` |
| 文献库配置 | `~/.gemini/antigravity/plugin_data/pdf-reader/library-config.json` |
| 文献库数据库 + PDF 归档 | `library-config.json` 里的 `libraryRoot`（当前 `D:\Literature`）下的 `library.sqlite` 与 `pdfs/` |

因此：在 Claude Code 里 `lit_add_item` 入库的论文会立刻出现在 AGY 文献面板；
在 AGY 阅读器里画的高亮，`list_pdf_annotations` 立刻能读到——**没有任何同步逻辑**，因为就是同一份文件。

## 不包含什么（有意为之）

- 没有 `open_pdf` / `view_pdf_file` / 任何 `app_*` 工具：它们是 Antigravity MCP App 的侧边栏与 `.pdf` 文件视图入口，
  Claude Code 无法承载该 UI。**阅读器本身仍然只在 Antigravity 中使用。**

## 并发安全

- `library.sqlite` / `qa-history.sqlite` 均为 WAL 模式，SQLite 本身支持多进程读写。
- 本目录的构建脚本通过 esbuild 插件**仅对 Claude 侧 bundle** 注入 `new DatabaseSync(path, { timeout: 10_000 })`
  （10 秒 busy-timeout），使两侧同时持有数据库时写方等待而非报 `SQLITE_BUSY`。
  AGY 插件自身的 `dist/server.cjs` **一个字节都不改**。
- `index.json` / 批注 JSON 采用 tmp+rename 原子写（源码自带）。

## 启动守卫

若找不到共享文献库（无 `library-config.json`、无 `library.sqlite`），服务器**拒绝启动**而不是悄悄新建一个平行空库
（见 `sharedPaths.ts` 的 `assertSharedLibraryReachable`）。

## 构建与注册

```bash
cd C:\agy改造\pdf-reader\claude-mcp && node build.mjs
```

```bash
cd C:\agy改造\pdf-reader\claude-mcp && node register.mjs
```

`register.mjs` 只改写 `~/.claude.json` 中 `mcpServers["pdf-reader"]` 这一个条目，幂等。
注册后需**重启 Claude Code**（或新开会话）才会加载该 MCP 服务器。

## 源码复用方式

`src/` 直接从插件源码树 `import`（`LibraryStore` / `PdfStore` / `QaStore` / 元数据抓取 / 引用格式化 / Zotero 导入），
所以两侧**只有一套实现**。AGY 侧若升级这些模块，重新 `node build.mjs` 即可同步到 Claude 侧。

## 测试

```bash
cd C:\agy改造\pdf-reader && node --test claude-mcp/server.test.mjs
```

覆盖：启动守卫不建平行库；AGY 建库 → Claude 读写 → AGY 能看到 Claude 的条目/笔记/批注/问答/合集（双向）；
两侧同时持库交错写入 10 条无 `SQLITE_BUSY`。
