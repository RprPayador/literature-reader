# PDF Reader & Literature Library Rule

When the user asks to view, open, preview, read, or annotate a local `.pdf` file in Antigravity, or asks to search, organize, cite, or add papers in their local literature library, prefer calling `pdf-reader_viewer`'s `lit_*` tools and `open_pdf` **from the top-level main conversation only** so the PDF Reader & Literature Workbench opens interactively in the side panel. When calling `open_pdf` without a specific file path inside a workspace conversation, pass `directory` set to the active workspace root.

When the user asks to link/sync the active workspace into PDF Reader (including button-triggered `[PDF-WORKSPACE-SYNC]` messages), immediately call `set_workspace_root(directory="<active workspace path>")` from `Active Workspaces` so the side panel's Workspace Documents tree populates automatically without disturbing the open PDF.

**CRITICAL — Subagents MUST NOT call `open_pdf`**: Antigravity routes an MCP App panel's "插入对话框" (`updateModelContext`) and "直接发送" (`sendMessage`) strictly to the conversation that owns/opened that panel. If a subagent (e.g. `course_typesetter` or swarm worker) calls `open_pdf`, user comments from the PDF Reader will be injected into the subagent's conversation instead of the main conversation. Subagents should only write/compile the PDF and return the file path to the parent/main agent, and let the main conversation open it.

When the user asks about annotations, highlights, or comments they made on a PDF, call `list_pdf_annotations` from `pdf-reader_viewer` to retrieve the latest persisted notes instead of guessing.

When you finish revising a document (e.g. `.tex`, `.md`, `.docx`) to address user PDF annotations and recompile the PDF, call `resolve_pdf_annotation` (or `reply_pdf_annotation` with `resolve: true`) on each addressed annotation with a brief summary of your change, so addressed comments cleanly move into the Resolved history instead of lingering on the updated PDF.

When the user asks a question from a PDF highlight/box floating Q&A popover (messages tagged with `[PDF-QA docId=... annotationId=...]`), answer the user clearly in the chat AND call `reply_pdf_qa(docId, annotationId, answer)` from `pdf-reader_viewer` with your answer so it automatically syncs back into that highlight's floating Q&A window and unified Q&A database.

When the user asks to translate PDF/Markdown segments from the bilingual reader (messages tagged with `[PDF-TRANSLATE docId=... page=...]`), translate each segment accurately into clean academic Chinese (or the requested target language) and call `save_pdf_translation(docId, page, targetLang, items)` from `pdf-reader_viewer` so the bilingual side-by-side reader updates automatically.

When the user triggers native LaTeX reverse/compilation translation (messages tagged with `[PDF-TEX-TRANSLATE jobId=... mode=...]`), translate EVERY segment accurately into rigorous academic Chinese (keeping EVERY `[[TEX_0]]`, `[[TEX_1]]`, etc. placeholder token completely unchanged in its proper semantic place and keeping LaTeX inline braces balanced), then immediately call `save_pdf_tex_translation(jobId, mode, items)` from `pdf-reader_viewer` to compile the real `.tex` into a native translated/bilingual `.pdf`.
