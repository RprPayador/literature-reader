# PDF Reader & Literature Manager — Antigravity 全功能本地文献库与 PDF 阅读批注插件

在 Antigravity 全屏插件页（`global`）、侧边栏（`aux_pane`）以及 `.pdf` 文件视图中提供**脱离 Zotero 的完整本地文献管理 + 交互式 PDF 阅读批注**体验，并与 AI 对话及 LaTeX 工作流无缝联动。

## 核心功能

- **独立本地 SQLite 文献库（Zotero 完整替代）**：
  - 默认存储在 `D:\Literature`（含 `library.sqlite` 与按 `年份_第一作者_标题.pdf` 归档的 `pdfs/`），支持随时更换与自动迁移；
  - 支持 **表格视图（多列排序）/ 卡片视图切换**、多选批量操作、拖拽条目直接归入合集树；
  - 支持 **多级合集树、标签、阅读状态、5 星评分、回收站（软删除/还原/清空）、重复文献检测与合并、智能保存搜索、多附件（PDF/补充文件/外链）、关联文献**；
  - 支持 **PDF 正文全文 FTS5 检索**（导入 PDF 或阅读时自动提取正文建索引）。
- **多种入库方式与 Zotero 一键迁移**：
  - 支持 **DOI / arXiv ID / 论文网址** 自动拉取 Crossref / OpenAlex / arXiv 元数据与开放获取 PDF；
  - 支持 **BibTeX / RIS** 批量解析、**直接拖入 PDF 自动识别首页 DOI/arXiv 联网补全元数据**；
  - 支持从本地 `zotero.sqlite` 只读一键迁移合集、条目、附件、笔记、关联文献及批注。
- **全能引用与导出**：
  - 支持一键复制或导出 **BibTeX（`.bib`）、GB/T 7714-2015、IEEE、APA、RIS、CSL-JSON、CSV、Markdown**，并可直接写入 `.tex` 论文项目路径。
- **侧边栏 PDF 阅读、批注与文献联动**：
  - 阅读库内 PDF 时顶部支持打开 **「文献信息与笔记」侧栏**，一键将当前 PDF 批注汇总写入文献笔记；
  - 完整支持 PDF 内外超链接、大纲目录、文本高亮/下划线/删除线/框选截图、评论回复线程及一键插入对话框。
