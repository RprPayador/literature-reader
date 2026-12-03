---
name: pdf-reader
description: >-
  Full-featured local literature library manager (Zotero replacement) and interactive
  side-panel PDF reader/annotator via `pdf-reader_viewer`. Use whenever the user asks to
  manage papers, search/add/organize literature, import from Zotero, export BibTeX/citations,
  write literature notes, or open, read, highlight, and annotate a PDF file.
---

# PDF Reader & Literature Manager

The **PDF Reader** plugin provides a complete local SQLite literature library (independent of Zotero, defaulting to `D:\Literature`), an interactive side-panel PDF viewer (`aux_pane`), a full-page workbench (`global`), and a native `.pdf` file viewer (`file`) backed by `pdf-reader_viewer`.

## Literature Library Tools (`pdf-reader_viewer`)

| Tool | Purpose |
| --- | --- |
| `lit_search` | Full-text search across title, authors, venue, abstract, DOI, citationKey, tags, notes, and indexed PDF body; filter by collection, tag, itemType, yearFrom/yearTo, hasPdf, minRating, savedSearchId, and sortBy/sortDir. |
| `lit_get_item` | Get full metadata, Markdown notes, attachments, related items, BibTeX/citations, PDF path, and linked PDF annotations for an item by ID or citationKey. |
| `lit_list_collections` | List the hierarchical collection tree, tags, library root path, and summary counts. |
| `lit_add_item` | Add papers by DOI, arXiv ID, URL, BibTeX/RIS text, local PDF path, or manual metadata; auto-fetches metadata & open-access PDFs. |
| `lit_update_item` | Update metadata, `readStatus` (`unread`/`reading`/`read`), `starred`, `rating`, `citationKey`, `isbn`/`issn`/`language`/`extra`, collections, tags, or attach a PDF. |
| `lit_delete_item` | Move an item to Trash (default), or permanently delete when `permanent=true`. |
| `lit_batch_update` | Batch update collections, tags, readStatus, starred, or move to/restore from Trash for multiple items. |
| `lit_trash` | List trashed items, restore items from Trash, or empty the Trash. |
| `lit_find_duplicates` | Detect duplicate items by matching DOI, arXiv ID, or normalized title. |
| `lit_merge_items` | Merge duplicate items into a single kept item (preserving collections, tags, notes, attachments, and relations). |
| `lit_manage_attachments` | List, add (local PDF/file or URL link), remove, or set primary PDF attachment on an item. |
| `lit_manage_relations` | List, link, or unlink related papers in the library. |
| `lit_manage_saved_search` | List, save, or delete saved smart searches. |
| `lit_set_fulltext` | Store extracted PDF body text into the FTS5 fulltext search index. |
| `lit_manage_collection` | Create, rename, move, or delete collections, or add/remove items. |
| `lit_manage_note` | Create, update, or delete Markdown literature notes on an item. |
| `lit_export_citations` | Export BibTeX, GB/T 7714, IEEE, APA, RIS, CSL-JSON, CSV, or Markdown; optionally write `.bib` directly to a LaTeX project via `saveToPath`. |
| `lit_import_zotero` | Read-only migration from local `zotero.sqlite` (collections, items, notes, copied/renamed PDFs, secondary attachments, relations, and Zotero annotations). |

## PDF Viewer & Annotation Tools (`pdf-reader_viewer`)

| Tool | Parameters | Purpose |
| --- | --- | --- |
| `open_pdf` | `path` or `itemId` (optional), `page` (optional), `search` (optional) | Opens the Literature Workbench & PDF Reader. Pass `path` or library `itemId`/`citationKey` to open a PDF directly. |
| `list_pdf_annotations` | `path` or `docId` (optional), `page` (optional), `status` (`open`/`resolved`/`outdated`/`all`) | Returns saved highlights, underlines, area boxes, sticky notes, quotes, and comment threads. |
| `add_pdf_annotation` | `path` or `docId`, `page`, `comment`, `quote`, `style`, `color` | Adds a persistent note/annotation from the agent to a PDF page. |
| `reply_pdf_annotation` | `docId`, `annotationId`, `text`, `resolve` (optional) | Replies to an annotation thread; set `resolve: true` to mark resolved. |
| `reply_pdf_qa` | `docId`, `annotationId`, `answer`, `threadTitle` (optional) | Syncs the AI assistant answer back into the highlight/area floating Q&A popover and unified SQLite Q&A database. |
| `list_pdf_qa` | `docId`/`path`/`annotationId`/`query` (optional) | Searches or retrieves multi-turn highlight/area AI Q&A threads from the unified Q&A SQLite database. |
| `resolve_pdf_annotation` | `path` or `docId`, `annotationId`, `status`, `reply` | Marks an annotation resolved/open/outdated. |
| `delete_pdf_annotation` | `docId`, `annotationId` | Removes a saved annotation by ID. |

## Standard Workflows

1. **Opening a PDF for the user (Main Conversation ONLY)**:
   - Call `open_pdf(path="<absolute or workspace path>", page=1)` **only from the top-level main conversation** — Antigravity automatically opens the PDF Reader in the side panel bound to that conversation.
   - **Never call `open_pdf` from inside a subagent**; otherwise Antigravity binds the PDF Reader panel to the subagent's conversation, causing the user's "插入对话框" / "直接发送" comments to land in the subagent instead of the main conversation. Subagents should return the PDF path to the main agent instead.
2. **Answering questions about user annotations or quotes**:
   - If the user attached quotes/comments via the PDF Reader's **「插入对话框」** button, they are already in your prompt context (and area crops may be attached as `pdf-reader://snip/...` image resources you can read via `read_resource`).
   - If the user asks about *all* their comments or says "看下我在这个 PDF 里标的批注", call `list_pdf_annotations` first so you have the exact up-to-date ground truth.
3. **Collaborating on annotations**:
   - When the user asks you to mark key points or reply to their comments, use `add_pdf_annotation` or `reply_pdf_annotation`, then optionally call `open_pdf(path=..., page=...)` to focus the side panel on that page.
