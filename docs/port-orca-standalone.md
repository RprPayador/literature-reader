# 文献库 · Windows 桌面与 Orca

## 启动方式

- 独立应用入口是 `dist-portable/Literature Reader/Literature Reader.exe`。便携版包含 Electron 和 Node.js，移动时复制整个 `Literature Reader` 文件夹。通过文献库、`Ctrl+O` 或命令行文件路径打开 PDF 或 Markdown。
- Orca 插件位于 `dist-orca`。在 Orca 设置的「插件」里添加该开发目录，并审阅 Orca 提示的执行权限。插件提供右侧的「文献库」和 `.pdf` 自定义编辑器。侧栏可阅读 Markdown。Orca 原生编辑器只向插件提供 PDF 字节，所以通过编辑器首次打开的未索引 PDF 以内容哈希命名。经文献库或工作区打开后，共享库中的文件名和路径即可用于重新打开。
- Antigravity 从现有 `pdf-reader` 插件启动。`npm run build:plugin` 会更新本机安装目录，随后重新加载该插件的 MCP server。
- Orca 内现有的 Claude Code `pdf-reader` MCP 配置继续使用 `claude-mcp/dist/server.cjs`。运行 `node claude-mcp/build.mjs` 可重建该适配器。Windows 版连接共享核心，继续提供文献、批注和问答工具。

## 数据位置与切换

当前版本沿用 `library-config.json` 指定的文献库根目录。默认是 `D:\Literature`，其中存 `library.sqlite` 和 PDF 附件。批注、问答、翻译和设置继续使用 `~/.gemini/antigravity/plugin_data/pdf-reader`。三端读取同一份已有数据，桌面和 Orca 各自保存标签页列表。测试新库时，可给两种新宿主设置相同的 `LITERATURE_READER_DATA_DIR`，并给 MCP 入口传入同一路径的 `--data-dir`。

三个宿主和 Claude MCP 适配器在 Windows 上连接同一个本地 Node 服务。服务通过按用户和数据目录区分的 Windows 命名管道接入，启动时先绑定管道，再打开存储。不同宿主维持各自的 MCP 会话。服务持有数据库及批注存储，连接空闲五分钟后退出。测试中的 `--stdio-direct` 仅用于各自拥有独立数据目录的用例。

升级正式库时，先结束旧版直接访问文献库的 MCP 进程，再重载 AGY 插件和 Claude MCP 连接，然后打开另外两端。用文献条目和批注验证读写一致。Windows 版共享服务兼容原文件格式，切换时无需移动、复制或重新导入数据库。macOS 和 Linux 仍采用原有 MCP 入口，本次便携包面向 Windows。

## 当前宿主能力

AGY 继续使用 MCP App 插入对话。Orca 和独立桌面版通过复制引用与批注衔接到其他应用。Orca 的原生聊天输入框尚无经验证的插件写入接口，当前插件权限只覆盖工作区读取。原生 TeX 翻译仍沿用原有 Python、PyMuPDF、XeLaTeX 和翻译服务配置。

## 本地构建与验证

```powershell
npm ci
npm run typecheck
npm run build:portable
npm test
node claude-mcp/build.mjs
node --test claude-mcp/server.test.mjs
orca plugin check .\dist-orca --json
```

`npm run build:hosts` 生成 Orca 插件和独立应用的开发产物，也生成可安装的 AGY 插件包。`npm run start:desktop` 使用项目内的 Electron 运行开发产物。便携包构建需要 Windows 和 Node.js 24。原有 AGY 安装由 `npm run build:plugin` 单独更新。
