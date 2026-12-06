# Literature Reader

本地优先的学术文献库与 PDF / Markdown 阅读批注工作台：一套本地 SQLite 文献库、PDF 批注与双语/原生 LaTeX 翻译数据，在 **Antigravity 插件**、**Orca 插件**、**Claude Code MCP** 与 **Windows 独立桌面应用** 之间无缝共享。

Repository: `https://github.com/RprPayador/literature-reader`

## 一键安装（Windows / macOS / Linux）

前置要求：**Node.js >= 22.5**（内置 `node:sqlite`，零原生编译、零额外运行时依赖）。

```bash
npx literature-reader install
```

默认会自动检测本机已安装的宿主环境（Antigravity / Orca / Claude Code）并安装对应插件与配置；也可以使用精确选项：

```bash
# 一次安装全部宿主（Antigravity + Orca + Claude Code MCP）
npx literature-reader install --all

# 按需指定目标（agy / orca / claude，支持逗号分隔）
npx literature-reader install --target agy,orca

# 预览将要写入的路径与动作（不修改文件）
npx literature-reader install --dry-run

# 查看当前安装状态与共享文献库路径
npx literature-reader status

# 卸载已安装插件（保留用户文献库 library.sqlite、PDF 与批注数据）
npx literature-reader uninstall
```

也可以全局安装后直接使用 `literature-reader` 命令：

```bash
npm install -g literature-reader
literature-reader install
```

## 四端使用方式

### 1. Antigravity 插件
- 安装路径：`~/.gemini/config/plugins/pdf-reader`
- 运行 `npx literature-reader install --target agy` 后重载或重启 Antigravity，即可在侧边栏和 `.pdf` 视图中使用完整文献库、批注与一键插入对话框。

### 2. Orca 插件
- 安装器会在 `~/.literature-reader/orca-plugin` 组装完整插件目录，并在检测到 `orca` CLI 时尝试执行 `orca plugin install`。
- 首次安装需按终端提示确认一次 `trusted-worker` 权限审批命令（`--approve <fingerprint>`），或在 Orca「设置 → 插件」中直接添加 `~/.literature-reader/orca-plugin`。

### 3. Claude Code MCP
- 安装器会将自包含的 MCP bundle 写入 `~/.literature-reader/claude-mcp/dist/server.cjs`，并幂等注册 `~/.claude.json` 中的 `mcpServers["pdf-reader"]`（不改动其他配置）。
- 重启 Claude Code 即可使用 `lit_*` 与 `*_pdf_annotation` 工具读写同一份文献库与批注。
- 其他兼容 stdio MCP 的客户端（Cursor / Windsurf / Codex 等）也可直接通过命令接入：
  ```bash
  npx -y literature-reader mcp --agent
  ```

### 4. Windows 独立桌面应用（免装 Node.js）
- 从 [GitHub Releases](https://github.com/RprPayador/literature-reader/releases/latest) 下载 `Literature Reader` 便携压缩包，解压运行 `Literature Reader.exe` 即可。
- 如需查看说明或本地构建命令，运行 `npx literature-reader desktop`。

## 核心能力

- **本地 SQLite 学术文献库（Zotero 替代）**：多级合集树、标签、评分、回收站、重复检测合并、FTS5 中英文全文检索、BibTeX / RIS / DOI / arXiv 自动抓取与 Zotero 一键只读迁移。
- **PDF & Markdown 精读与批注**：高亮、下划线、删除线、框选截图、评论线程、跨重编译重锚、多标签页与工作区文档树。
- **双语对照与原生 LaTeX 编译翻译**：支持段落级双语对照阅读，以及结合 PyMuPDF / XeLaTeX 的原生 `.tex` 翻译编译回链。
- **全能引用导出**：一键复制或导出 BibTeX、GB/T 7714-2015、IEEE、APA、RIS、CSL-JSON、CSV、Markdown。
- **多端并发共享**：Windows 上四端共用命名管道核心服务，macOS / Linux 采用 stdio 直连，共用同一份 `library.sqlite` 与批注存储，详见 [docs/port-orca-standalone.md](docs/port-orca-standalone.md)。

## 数据位置

- **文献库默认目录**：Windows 为 `D:\Literature`（无 D 盘时为 `~/Documents/Literature`），macOS / Linux 为 `~/Documents/Literature`，可在应用设置中随时切换。
- **批注、翻译与设置**：`~/.gemini/antigravity/plugin_data/pdf-reader`（可通过 `LITERATURE_READER_DATA_DIR` 覆盖）。

## 从源码构建与发布

```bash
git clone https://github.com/RprPayador/literature-reader.git
cd literature-reader
npm ci
npm run typecheck
npm run build:package
npm test
npm run test:claude
```

构建 Windows 独立便携包（需 Windows + Node.js 24+）：

```bash
npm run build:portable
```

## License

[MIT](LICENSE)
