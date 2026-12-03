import argparse
import gzip
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import unicodedata
import urllib.request
from pathlib import Path

try:
    import fitz  # PyMuPDF
except Exception:
    fitz = None


ARXIV_RE = re.compile(r"arXiv:\s*(\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Za-z-]+)?/\d{7}(?:v\d+)?)", re.I)


def find_xelatex():
    exe = shutil.which("xelatex")
    if exe:
        return exe
    for candidate in [
        r"C:\texlive\2026\bin\windows\xelatex.exe",
        r"C:\texlive\2025\bin\windows\xelatex.exe",
        r"C:\texlive\2024\bin\windows\xelatex.exe",
    ]:
        if os.path.exists(candidate):
            return candidate
    return None


def safe_extract_tar(tf, dest_dir):
    dest_abs = os.path.abspath(dest_dir)
    for member in tf.getmembers():
        member_path = os.path.abspath(os.path.join(dest_abs, member.name))
        if not (member_path == dest_abs or member_path.startswith(dest_abs + os.sep)):
            continue
        if member.issym() or member.islnk():
            continue
        tf.extract(member, dest_abs)


def detect_pdf_info(pdf_path, explicit_arxiv_id=None):
    pdf_p = Path(pdf_path).resolve()
    local_tex = None
    is_generated_translation = pdf_p.stem.endswith((".zh", ".bilingual", ".en")) or pdf_p.stem.startswith("translated_")
    # Check beside PDF or inside .tex/ sibling folder (skip already-translated compiled artifacts)
    if not is_generated_translation:
        same_stem = pdf_p.with_suffix(".tex")
        if same_stem.exists() and same_stem.is_file():
            local_tex = str(same_stem)
        else:
            dot_tex_main = pdf_p.parent / ".tex" / "main.tex"
            if dot_tex_main.exists():
                local_tex = str(dot_tex_main)

    detected_arxiv = explicit_arxiv_id.strip() if explicit_arxiv_id else None
    total_pages = 0
    is_two_column = False
    title = pdf_p.stem

    if fitz is not None and pdf_p.exists():
        doc = None
        try:
            doc = fitz.open(str(pdf_p))
            total_pages = len(doc)
            meta = doc.metadata or {}
            if meta.get("title") and meta["title"].strip():
                title = meta["title"].strip()
            if not detected_arxiv:
                meta_blob = " ".join(str(v) for v in meta.values() if v)
                m_meta = ARXIV_RE.search(meta_blob)
                if m_meta:
                    detected_arxiv = m_meta.group(1)
            if total_pages > 0:
                p0 = doc[0]
                text0 = p0.get_text("text") or ""
                if not detected_arxiv:
                    m_txt = ARXIV_RE.search(text0)
                    if m_txt:
                        detected_arxiv = m_txt.group(1)
                # Also check filename like 2401.12345.pdf (valid arXiv YYMM month 01-12)
                if not detected_arxiv:
                    m_fn = re.search(r"(?:^|[^0-9.])((?:0[7-9]|[1-3]\d)(?:0[1-9]|1[0-2])\.\d{4,5}(?:v\d+)?)(?:[^0-9]|$)", pdf_p.name)
                    if m_fn:
                        detected_arxiv = m_fn.group(1)
                # Detect two-column layout across pages 1..min(4, total_pages-1) (fallback to page 0 for 1-page PDF)
                is_two_column = detect_doc_two_column(doc)
        except Exception:
            pass
        finally:
            if doc is not None:
                doc.close()

    if local_tex:
        source_type = "local_tex"
    elif detected_arxiv:
        source_type = "arxiv_source"
    else:
        source_type = "pdf_reverse_tex"

    return {
        "pdfPath": str(pdf_p),
        "title": title,
        "totalPages": total_pages,
        "isTwoColumn": is_two_column,
        "sourceType": source_type,
        "arxivId": detected_arxiv,
        "localTexPath": local_tex,
        "xelatexAvailable": bool(find_xelatex()),
        "pymupdfAvailable": fitz is not None,
    }


def detect_page_two_column(page):
    pw = page.rect.width or 612.0
    ph = page.rect.height or 792.0
    left = 0
    right = 0
    d = page.get_text("dict") or {}
    for b in d.get("blocks", []):
        if b.get("type") != 0:
            continue
        for ln in b.get("lines", []):
            lb = ln.get("bbox")
            if not lb:
                continue
            x0, y0, x1, y1 = lb
            if y0 < ph * 0.08 or y1 > ph * 0.92:
                continue
            if (x1 - x0) < pw * 0.16:
                continue
            if x1 <= pw * 0.515:
                left += 1
            elif x0 >= pw * 0.485:
                right += 1
    return left >= 6 and right >= 6


def detect_doc_two_column(doc):
    total_pages = len(doc)
    if total_pages <= 0:
        return False
    if total_pages == 1:
        return detect_page_two_column(doc[0])
    twocol_votes = 0
    end_idx = min(5, total_pages)
    for pi in range(1, end_idx):
        if detect_page_two_column(doc[pi]):
            twocol_votes += 1
    return twocol_votes >= 1


def download_arxiv_source(arxiv_id, src_dir, cache_archive):
    os.makedirs(src_dir, exist_ok=True)
    if not os.path.exists(cache_archive) or os.path.getsize(cache_archive) == 0:
        url = f"https://arxiv.org/e-print/{arxiv_id}"
        req = urllib.request.Request(url, headers={"User-Agent": "antigravity-pdf-reader/1.0"})
        with urllib.request.urlopen(req, timeout=35) as resp:
            data = resp.read()
        with open(cache_archive, "wb") as f:
            f.write(data)

    # Check if tarball vs single gzipped tex vs plain pdf
    try:
        with tarfile.open(cache_archive, "r:*") as tf:
            safe_extract_tar(tf, src_dir)
        return "tar"
    except tarfile.TarError:
        pass

    with open(cache_archive, "rb") as f:
        head = f.read(8)
    if head.startswith(b"%PDF"):
        raise RuntimeError(f"arXiv {arxiv_id} 仅提供了 PDF 文件，未上传原始 .tex 源码")
    if head[:2] == b"\x1f\x8b":
        raw = gzip.decompress(Path(cache_archive).read_bytes())
        if raw.startswith(b"%PDF"):
            raise RuntimeError(f"arXiv {arxiv_id} 仅提供了 PDF 文件，未上传原始 .tex 源码")
        Path(src_dir, "main.tex").write_bytes(raw)
        return "single_tex"
    text_probe = Path(cache_archive).read_bytes()
    if b"\\documentclass" in text_probe or b"\\begin{document}" in text_probe:
        Path(src_dir, "main.tex").write_bytes(text_probe)
        return "single_tex"
    raise RuntimeError(f"无法解包 arXiv {arxiv_id} 的 e-print 源码归档")


def find_main_tex(src_dir):
    candidates = []
    for p in Path(src_dir).rglob("*.tex"):
        if p.name.startswith("translated_"):
            continue
        try:
            txt = p.read_text(encoding="utf-8", errors="ignore")
        except Exception:
            continue
        if "\\begin{document}" in txt and ("\\documentclass" in txt or "\\documentstyle" in txt):
            rel_depth = len(p.relative_to(src_dir).parts)
            score = 100 - rel_depth * 10
            if p.name.lower() in ("main.tex", "paper.tex", "ms.tex", "article.tex"):
                score += 40
            score += min(30, len(txt) // 1000)
            candidates.append((score, p))
    if not candidates:
        return None
    candidates.sort(key=lambda x: x[0], reverse=True)
    return candidates[0][1]


def strip_line_comments_keep_newline(text):
    out_lines = []
    for line in text.splitlines(keepends=True):
        # Find unescaped % outside verbatim; if a line is purely a comment, drop the whole line
        # so we do NOT turn TeX comment lines inside equations/sections into blank (\par) lines.
        idx = 0
        cut = len(line)
        while idx < len(line):
            ch = line[idx]
            if ch == "\\":
                idx += 2
                continue
            if ch == "%":
                cut = idx
                break
            idx += 1
        if cut < len(line):
            prefix = line[:cut]
            if not prefix.strip():
                continue
            eol = "\n" if line.endswith("\n") else ""
            out_lines.append(prefix + eol)
        else:
            out_lines.append(line)
    return "".join(out_lines)


def flatten_tex_includes(tex_path, root_dir, depth=0, active_stack=None):
    if active_stack is None:
        active_stack = set()
    resolved = tex_path.resolve()
    if depth > 6 or resolved in active_stack or not resolved.exists():
        return ""
    active_stack.add(resolved)
    try:
        raw = strip_line_comments_keep_newline(resolved.read_text(encoding="utf-8", errors="ignore"))

        def resolve_and_read(cmd, target):
            target = target.strip().strip('"').strip("'")
            if not target.endswith(".tex"):
                target_cand = resolved.parent / (target + ".tex")
                if not target_cand.exists():
                    target_cand = Path(root_dir) / (target + ".tex")
            else:
                target_cand = resolved.parent / target
                if not target_cand.exists():
                    target_cand = Path(root_dir) / target
            if target_cand.exists():
                inner = flatten_tex_includes(target_cand, root_dir, depth + 1, active_stack)
                if cmd == "subfile":
                    m_doc = re.search(r"\\begin\{document\}([\s\S]*?)\\end\{document\}", inner)
                    if m_doc:
                        inner = m_doc.group(1)
                if cmd == "include":
                    return "\n\\clearpage\n" + inner + "\n\\clearpage\n"
                return "\n" + inner + "\n"
            return None

        def repl_braced(match):
            res = resolve_and_read(match.group(1), match.group(2))
            return res if res is not None else match.group(0)

        out = re.sub(r"\\(input|include|subfile)\s*\{([^}]+)\}", repl_braced, raw)

        # Also handle unbraced `\input filename` (e.g. NeurIPS/older CVPR)
        def repl_unbraced(match):
            res = resolve_and_read("input", match.group(1))
            return res if res is not None else match.group(0)

        out = re.sub(r"\\input[ \t]+([^\s\\{}\r\n%]+)", repl_unbraced, out)
        return out
    finally:
        active_stack.discard(resolved)


def normalize_preamble_for_xelatex(tex_str):
    # Remove/comment pdfTeX-only primitives & glyphs scripts that crash xelatex
    pdftex_line_pats = [
        (r"\\pdfoutput\s*=\s*\d+", "% removed pdfoutput for xelatex"),
        (r"\\pdfgentounicode\s*=\s*\d+", "% removed pdfgentounicode for xelatex"),
        (r"\\pdfcompresslevel\s*=\s*\d+", "% removed pdfcompresslevel for xelatex"),
        (r"\\pdfobjcompresslevel\s*=\s*\d+", "% removed pdfobjcompresslevel for xelatex"),
        (r"\\pdfminorversion\s*=\s*\d+", "% removed pdfminorversion for xelatex"),
        (r"\\pdfoptionpdfminorversion\s*=\s*\d+", "% removed pdfoptionpdfminorversion for xelatex"),
        (r"\\pdfimageresolution\s*=\s*\d+", "% removed pdfimageresolution for xelatex"),
        (r"\\input\s*(?:\{\s*glyphtounicode(?:\.tex)?\s*\}|glyphtounicode(?:\.tex)?)", "% removed glyphtounicode for xelatex"),
        (r"\\DeclareUnicodeCharacter\s*\{[^}]*\}\s*\{[^}]*\}", "% removed DeclareUnicodeCharacter for xelatex"),
    ]
    for pat, repl in pdftex_line_pats:
        tex_str = re.sub(pat, repl, tex_str)

    # Remove pdfTeX-incompatible packages (both standalone and comma-separated lists like \usepackage[utf8]{inputenc,fontenc})
    incompatible_pkgs = {"axessibility", "cmap", "mmap", "inputenc", "fontenc", "epstopdf"}

    def filter_usepackage(m):
        opts = m.group(1) or ""
        pkg_list = [p.strip() for p in m.group(2).split(",") if p.strip()]
        kept = [p for p in pkg_list if p not in incompatible_pkgs]
        if not kept:
            return f"% removed incompatible package(s) ({', '.join(pkg_list)}) for xelatex"
        if len(kept) == len(pkg_list):
            return m.group(0)
        return f"\\usepackage{opts}{{{', '.join(kept)}}}"

    tex_str = re.sub(r"\\usepackage(\s*(?:\[[^\]]*\])?)\s*\{([^}]+)\}", filter_usepackage, tex_str)

    # Strip `pdftex` driver option from \documentclass[...]{...} / \usepackage[...]{...}
    def strip_option(opts_str, bad_opt):
        parts = [o.strip() for o in opts_str.split(",") if o.strip()]
        filtered = [o for o in parts if o != bad_opt]
        return ",".join(filtered)

    tex_str = re.sub(
        r"(\\(?:documentclass|usepackage)\s*\[)([^\]]*)(\]\s*\{[^}]+\})",
        lambda m: (
            f"{m.group(1)}{strip_option(m.group(2), 'pdftex')}{m.group(3)}"
            if re.search(r"(?:^|,)\s*pdftex\s*(?:,|$)", m.group(2))
            else m.group(0)
        ),
        tex_str,
    )
    # Strip empty `[]` left after stripping pdftex
    tex_str = re.sub(r"(\\(?:documentclass|usepackage))\s*\[\s*\](\s*\{[^}]+\})", r"\1\2", tex_str)

    # Strip removed `keeplastbox` option from \usepackage[keeplastbox]{flushend} on TeX Live 2026
    tex_str = re.sub(
        r"(\\usepackage\s*\[)([^\]]*)(\]\s*\{\s*flushend\s*\})",
        lambda m: (
            f"\\usepackage{{{m.group(3).split('{', 1)[1]}"
            if not strip_option(m.group(2), "keeplastbox")
            else f"{m.group(1)}{strip_option(m.group(2), 'keeplastbox')}{m.group(3)}"
        ),
        tex_str,
    )

    # Preserve original Times / Palatino serif metrics so loading xeCJK/fontspec does not revert text to wider LMRoman
    preamble_end = tex_str.find("\\begin{document}")
    preamble_part = tex_str[:preamble_end] if preamble_end != -1 else tex_str
    mainfont_line = ""
    if "\\setmainfont" not in preamble_part and not re.search(r"\\documentclass(?:\[[^\]]*\])?\{\s*acmart\s*\}", preamble_part):
        if (
            re.search(
                r"\\usepackage(?:\[[^\]]*\])?\{(?:[^{}]*,\s*)?(?:times|mathptmx|txfonts|newtxtext|ptmx|stix|stix2)(?:\s*,[^{}]*)?\}",
                preamble_part,
            )
            or re.search(r"\\documentclass(?:\[[^\]]*\])?\{\s*(?:IEEEtran|ieeeconf|cvpr|iccv|wacv)\s*\}", preamble_part)
            or re.search(r"\\renewcommand\s*\{\s*\\rmdefault\s*\}\s*\{\s*ptm\s*\}", preamble_part)
        ):
            mainfont_line = (
                "\\IfFontExistsTF{TeX Gyre Termes}{\\setmainfont{TeX Gyre Termes}}"
                "{\\IfFontExistsTF{Times New Roman}{\\setmainfont{Times New Roman}}{}}\n"
            )
        elif re.search(
            r"\\usepackage(?:\[[^\]]*\])?\{(?:[^{}]*,\s*)?(?:palatino|mathpazo|newpxtext|pxfonts)(?:\s*,[^{}]*)?\}",
            preamble_part,
        ):
            mainfont_line = "\\IfFontExistsTF{TeX Gyre Pagella}{\\setmainfont{TeX Gyre Pagella}}{}\n"

    pass_fontspec = (
        "\\PassOptionsToPackage{no-math}{fontspec}\n"
        if not re.search(r"\\usepackage(?:\[[^\]]*\])?\{\s*fontspec\s*\}", preamble_part)
        else ""
    )

    # Inject xeCJK + guarded xcolor + metric-preserving mainfont right before \begin{document}
    cjk_block = (
        "\n% --- Antigravity PDF Reader xeCJK Injection ---\n"
        "\\makeatletter\\@ifpackageloaded{xcolor}{}{\\usepackage{xcolor}}\\makeatother\n"
        f"{pass_fontspec}"
        "\\usepackage{xeCJK}\n"
        f"{mainfont_line}"
        "\\setCJKmainfont[AutoFakeBold=true,AutoFakeSlant=true]{NSimSun}\n"
        "\\setCJKsansfont[AutoFakeBold=true]{Microsoft YaHei}\n"
        "\\setCJKmonofont{FangSong}\n"
        "\\xeCJKsetup{CJKspace=true}\n"
        "\\definecolor{zhbilingual}{RGB}{24,78,148}\n"
        "\\DeclareRobustCommand{\\agyrBilingualScope}{\\colorlet{darkgray}{zhbilingual}\\colorlet{gray}{zhbilingual}\\colorlet{black}{zhbilingual}\\def\\normalcolor{\\color{zhbilingual}}\\color{zhbilingual}}\n"
        "\\providecommand{\\texorpdfstring}[2]{#1}\n"
        "% --- End xeCJK Injection ---\n"
    )
    if "\\usepackage{xeCJK}" not in tex_str and "\\usepackage[UTF8]{ctex}" not in tex_str:
        tex_str = tex_str.replace("\\begin{document}", cjk_block + "\\begin{document}", 1)
    return tex_str


def find_matching_brace(s, open_idx):
    depth = 0
    i = open_idx
    n = len(s)
    while i < n:
        ch = s[i]
        if ch == "\\":
            i += 2
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def scan_optional_bracket(s, open_idx):
    if open_idx >= len(s) or s[open_idx] != "[":
        return -1
    depth = 0
    i = open_idx
    n = len(s)
    while i < n:
        ch = s[i]
        if ch == "\\":
            i += 2
            continue
        if ch == "[":
            depth += 1
        elif ch == "]":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def scan_balanced_braced_command(s, arg_start, num_brace_args, max_opt_args=1):
    n = len(s)
    pos = arg_start
    opt_seen = 0
    while opt_seen < max_opt_args:
        tmp = pos
        while tmp < n and s[tmp].isspace():
            tmp += 1
        if tmp < n and s[tmp] == "[":
            close_opt = scan_optional_bracket(s, tmp)
            if close_opt == -1:
                return -1
            pos = close_opt + 1
            opt_seen += 1
        else:
            break

    for _ in range(num_brace_args):
        while pos < n and s[pos].isspace():
            pos += 1
        if pos >= n or s[pos] != "{":
            return -1
        close_brace = find_matching_brace(s, pos)
        if close_brace == -1:
            return -1
        pos = close_brace + 1
    return pos


def mask_inline_tex_tokens(text):
    placeholders = []
    out = []
    pos = 0
    n = len(text)

    token_re = re.compile(
        r"\$\$[\s\S]*?\$\$"
        r"|\\\[[\s\S]*?\\\]"
        r"|\\\([\s\S]*?\\\)"
        r"|(?<!\\)\$[^$\n]+?(?<!\\)\$"
        r"|\\(href|authorhref|citeauthor|citeyear|citealp|citealt|citep|citet|cite|pageref|autoref|eqref|cref|Cref|ref|label|url)\*?(?=\s*(?:\[|\{))"
    )

    while pos < n:
        m = token_re.search(text, pos)
        if not m:
            out.append(text[pos:])
            break
        cmd = m.group(1)
        if cmd is None:
            out.append(text[pos : m.start()])
            idx = len(placeholders)
            placeholders.append(m.group(0))
            out.append(f"[[TEX_{idx}]]")
            pos = m.end()
        else:
            num_brace = 2 if cmd in ("href", "authorhref") else 1
            max_opt = 2 if cmd.startswith("cite") else 1
            end_idx = scan_balanced_braced_command(text, m.end(), num_brace, max_opt)
            if end_idx == -1:
                # Incomplete or unmatched command arguments; emit literal prefix without splitting
                out.append(text[pos : m.end()])
                pos = m.end()
            else:
                out.append(text[pos : m.start()])
                idx = len(placeholders)
                placeholders.append(text[m.start() : end_idx])
                out.append(f"[[TEX_{idx}]]")
                pos = end_idx

    return "".join(out), placeholders


def fix_unbalanced_braces(text):
    """Ensure translated prose never injects unmatched { or } into surrounding TeX macros/environments."""
    out = []
    depth = 0
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == "\\":
            out.append(text[i : i + 2])
            i += 2
            continue
        if ch == "{":
            depth += 1
            out.append(ch)
        elif ch == "}":
            if depth > 0:
                depth -= 1
                out.append(ch)
        else:
            out.append(ch)
        i += 1
    if depth > 0:
        out.append("}" * depth)
    return "".join(out)


def unmask_inline_tex_tokens(translated_text, placeholders, for_heading=False):
    out = translated_text
    # Normalize slight whitespace drift from MT engines like "[[ TEX_0 ]]" -> "[[TEX_0]]"
    out = re.sub(r"\[\s*\[\s*TEX_(\d+)\s*\]\s*\]", r"[[TEX_\1]]", out)
    # Escape any bare unescaped % introduced by translation
    out = re.sub(r"(?<!\\)%", r"\\%", out)
    # Append any accidentally dropped placeholders at the end if references/labels matter
    missing = []
    for idx, orig in enumerate(placeholders):
        token = f"[[TEX_{idx}]]"
        if token in out:
            out = out.replace(token, orig)
        elif "\\label{" in orig or "\\ref{" in orig or "\\cite" in orig:
            missing.append(orig)
    if missing:
        out = out.rstrip() + " " + " ".join(missing)
    out = fix_unbalanced_braces(out)
    if for_heading:
        out = out.replace("\n", " ").strip()
    return out


def extract_and_tokenize_tex(assembled_tex):
    doc_start = assembled_tex.find("\\begin{document}")
    if doc_start == -1:
        raise RuntimeError("TeX 源码中未找到 \\begin{document}")
    body_start = doc_start + len("\\begin{document}")
    doc_end = assembled_tex.find("\\end{document}", body_start)
    if doc_end == -1:
        doc_end = len(assembled_tex)

    preamble = assembled_tex[:body_start]
    body = assembled_tex[body_start:doc_end]
    tail = assembled_tex[doc_end:]

    segments = []

    def add_seg(raw_text, kind, is_heading=False):
        clean_ws = re.sub(r"\s+", " ", raw_text).strip()
        if is_heading or kind == "caption":
            clean_ws = re.sub(r"\\vspace\*?\s*\{[^}]*\}", "", clean_ws).strip()
        if not clean_ws or len(clean_ws) < 2:
            return None
        # Skip blocks that are purely commands with no natural-language words
        alpha_check = re.sub(r"\\[a-zA-Z]+\*?(?:\[[^\]]*\])?\{[^{}]*\}", "", clean_ws)
        alpha_check = re.sub(r"\\[a-zA-Z]+\*?", "", alpha_check)
        if not re.search(r"[A-Za-z\u4e00-\u9fff]{3,}", alpha_check):
            return None
        masked, placeholders = mask_inline_tex_tokens(clean_ws)
        idx = len(segments)
        token = f"@@TEX_SEG_{idx}@@"
        segments.append(
            {
                "id": f"seg_{idx}",
                "index": idx,
                "token": token,
                "kind": kind,
                "isHeading": is_heading,
                "rawText": clean_ws,
                "maskedText": masked,
                "placeholders": placeholders,
            }
        )
        return token

    # Protect opaque environments & bibliography blocks (do NOT truncate content after \bibliography when \appendix follows)
    # Also do NOT inject surrounding newlines around @@OPAQUE_TEX_k@@ because tables/equations may sit inside \multicolumn or line continuations.
    protected_blocks = []
    opaque_env_names = (
        "equation|equation\\*|align|align\\*|gather|gather\\*|multline|multline\\*|"
        "flalign|flalign\\*|alignat|alignat\\*|subequations|eqnarray|eqnarray\\*|IEEEeqnarray|IEEEeqnarray\\*|"
        "tabular|tabular\\*|tabularx|tabulary|longtable|supertabular|sidewaystable|"
        "algorithm|algorithmic|algorithm2e|pseudo|pseudocode|"
        "lstlisting|minted|minted\\*|verbatim|tikzpicture|pgfpicture|forest|axis|circuitikz|CCSXML|math|displaymath|thebibliography"
    )
    opaque_re = re.compile(
        rf"(\\begin\{{({opaque_env_names})\}}[\s\S]*?\\end\{{\2\}}|\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\bibliography\{{[^{{}}]*\}}|\\bibliographystyle\{{[^{{}}]*\}})"
    )

    def protect_opaque(m):
        idx = len(protected_blocks)
        protected_blocks.append(m.group(0))
        return f"@@OPAQUE_TEX_{idx}@@"

    work_body = opaque_re.sub(protect_opaque, body)

    # Tokenize \title{...}, \section{...}, \subsection{...}, \subsubsection{...}, \paragraph{...}, \caption{...}, \captionof{...}{...}, \thanks{...}, \footnotetext{...}, \blfootnote{...}
    def replace_braced_command(text, cmd_names, kind, is_heading):
        pat = re.compile(rf"\\({'|'.join(cmd_names)})\*?(?:\[[^\]]*\])?\s*\{{")
        out = []
        pos = 0
        for m in pat.finditer(text):
            if m.start() < pos:
                continue
            prefix = text[max(0, m.start() - 24) : m.start()]
            if re.search(r"\\(?:def|edef|gdef|xdef|let|newcommand\*?|renewcommand\*?|providecommand\*?)\s*$", prefix):
                continue
            brace_open = m.end() - 1
            brace_close = find_matching_brace(text, brace_open)
            if brace_close == -1:
                continue
            inner = text[brace_open + 1 : brace_close]
            tok = add_seg(inner, kind, is_heading=is_heading)
            if tok:
                out.append(text[pos : brace_open + 1])
                out.append(tok)
                out.append("}")
                pos = brace_close + 1
        out.append(text[pos:])
        return "".join(out)

    def replace_captionof(text):
        """Tokenize \\captionof{figure}{...} / \\captionof*{table}[...]{...} keeping inner caption single-line."""
        pat = re.compile(r"\\captionof\*?\s*\{[^{}]+\}(?:\s*\[[^\]]*\])?\s*\{")
        out = []
        pos = 0
        for m in pat.finditer(text):
            if m.start() < pos:
                continue
            brace_open = m.end() - 1
            brace_close = find_matching_brace(text, brace_open)
            if brace_close == -1:
                continue
            inner = text[brace_open + 1 : brace_close]
            tok = add_seg(inner, "caption", is_heading=True)
            if tok:
                out.append(text[pos : brace_open + 1])
                out.append(tok)
                out.append("}")
                pos = brace_close + 1
        out.append(text[pos:])
        return "".join(out)

    def tokenize_caption_macros(text):
        """Tokenize helper caption macros like \\def\\figStoaCaption{...} or \\def\\qualCapt{...}."""
        pat = re.compile(r"\\def\\([a-zA-Z]*(?:Caption|Capt)[a-zA-Z]*)\s*\{")
        out = []
        pos = 0
        for m in pat.finditer(text):
            if m.start() < pos:
                continue
            brace_open = m.end() - 1
            brace_close = find_matching_brace(text, brace_open)
            if brace_close == -1:
                continue
            inner = text[brace_open + 1 : brace_close]
            tok = add_seg(inner, "caption", is_heading=True)
            if tok:
                out.append(text[pos : brace_open + 1])
                out.append(tok)
                out.append("}")
                pos = brace_close + 1
        out.append(text[pos:])
        return "".join(out)

    def tokenize_subfloat_captions(text):
        """Tokenize multi-word descriptive captions in \\subfloat[...]{...} and \\subfigure[...]{...}."""
        pat = re.compile(r"(\\sub(?:float|figure)\s*\[)([^\]]+)(\]\s*\{)")
        def repl(m):
            cap = m.group(2).strip()
            words = re.findall(r"[A-Za-z]{2,}", cap)
            if len(words) < 2 and len(cap) < 18:
                return m.group(0)
            tok = add_seg(cap, "caption", is_heading=True)
            if not tok:
                return m.group(0)
            return m.group(1) + tok + m.group(3)
        return pat.sub(repl, text)

    # Also check \title{...} and \thanks{...} in preamble!
    preamble = replace_braced_command(preamble, ["title"], "title", True)
    preamble = replace_braced_command(preamble, ["thanks"], "footnote", True)
    work_body = replace_braced_command(work_body, ["title"], "title", True)
    work_body = tokenize_caption_macros(work_body)
    work_body = tokenize_subfloat_captions(work_body)
    work_body = replace_braced_command(work_body, ["section", "subsection", "subsubsection", "paragraph"], "heading", True)
    work_body = replace_braced_command(work_body, ["caption"], "caption", True)
    work_body = replace_captionof(work_body)
    work_body = replace_braced_command(work_body, ["thanks", "footnotetext", "blfootnote"], "footnote", True)

    def is_safe_prose_chunk(s):
        if re.search(
            r"\\(?:begin|end)\s*\{|\\(?:def|edef|gdef|xdef|newcommand|renewcommand|providecommand|let|iffalse|iftrue|fi|else|appendix|makeatletter|makeatother)\b",
            s,
        ):
            return False
        if s.lstrip().startswith("}") or s.rstrip().endswith("{"):
            return False
        depth = 0
        i = 0
        n = len(s)
        while i < n:
            if s[i] == "\\":
                i += 2
                continue
            if s[i] == "{":
                depth += 1
            elif s[i] == "}":
                depth -= 1
                if depth < 0:
                    return False
            i += 1
        return depth == 0

    # Non-destructive structural boundary splitter: preserves ALL existing newlines & separators verbatim
    # while cleanly isolating glued \begin{...}, \end{...}, \item, \section, @@OPAQUE_TEX_k@@, and layout lines.
    boundary_re = re.compile(
        r"("
        r"\n[ \t]*\n+"
        r"|@@OPAQUE_TEX_\d+@@"
        r"|\\begin\{(?:abstract|itemize|enumerate|description|figure\*?|table\*?|center|quote|quotation|IEEEkeywords|theorem|lemma|proposition|corollary|definition|remark|proof|minipage|wrapfigure|teaserfigure)\}(?:\[[^\]]*\])?(?:\{[^{}]*\})?"
        r"|\\end\{(?:abstract|itemize|enumerate|description|figure\*?|table\*?|center|quote|quotation|IEEEkeywords|theorem|lemma|proposition|corollary|definition|remark|proof|minipage|wrapfigure|teaserfigure)\}"
        r"|\\(?:section|subsection|subsubsection)\*?\{@@TEX_SEG_\d+@@\}(?:\s*\\label\{[^}]+\})*"
        r"|^[ \t]*\\(?:vspace\*?|hspace\*?|centering|raggedright|raggedleft|label|newpage|clearpage|maketitle|thispagestyle|pagestyle|twocolumn|onecolumn|hfill|vfill|smallskip|medskip|bigskip|noindent)(?:\[[^\]]*\])?(?:\{[^{}]*\})*[ \t]*$"
        r"|^[ \t]*\\item(?:\s*\[[^\]]*\])?(?=\s)"
        r")",
        re.MULTILINE,
    )

    chunks = boundary_re.split(work_body)
    rebuilt_chunks = []
    for idx_chunk, chunk in enumerate(chunks):
        if idx_chunk % 2 == 1:
            # Exact structural separator / boundary preserved verbatim
            rebuilt_chunks.append(chunk)
            continue
        if not chunk or not chunk.strip():
            rebuilt_chunks.append(chunk)
            continue

        lead_len = len(chunk) - len(chunk.lstrip())
        trail_start = len(chunk.rstrip())
        lead_ws = chunk[:lead_len]
        trail_ws = chunk[trail_start:]
        stripped = chunk[lead_len:trail_start]

        # Handle chunks starting with \paragraph{@@TEX_SEG_k@@} or {\footnotesize \paragraph{@@TEX_SEG_k@@} ...body...}
        m_para = re.match(
            r"^(\{\\(?:footnotesize|small|scriptsize|tiny)\s+)?\\paragraph(\*?)\{@@TEX_SEG_(\d+)@@\}\s*(.+)$",
            stripped,
            re.DOTALL,
        )
        if m_para:
            outer_open = m_para.group(1) or ""
            p_star = m_para.group(2) or ""
            head_idx = m_para.group(3)
            p_rest = m_para.group(4).strip()
            outer_close = ""
            if outer_open and p_rest.endswith("}"):
                inner_candidate = p_rest[:-1].strip()
                if is_safe_prose_chunk(inner_candidate):
                    p_rest = inner_candidate
                    outer_close = "}"
            p_rest_norm = re.sub(r"\\IEEEPARstart\s*\{([^{}]*)\}\s*\{([^{}]*)\}", r"\1\2", p_rest)
            if is_safe_prose_chunk(p_rest_norm) and "@@TEX_SEG_" not in p_rest_norm and "@@OPAQUE_TEX_" not in p_rest_norm:
                tok = add_seg(p_rest_norm, "body", is_heading=False)
                if tok:
                    m_tok = re.match(r"@@TEX_SEG_(\d+)@@", tok)
                    body_idx = m_tok.group(1)
                    rebuilt_chunks.append(
                        lead_ws + f"@@TEX_BIPARA_START@@{head_idx}:{body_idx}:{p_star}|{outer_open}|{outer_close}@@TEX_BIPARA_END@@" + trail_ws
                    )
                    continue

        # Also strip leading \label{...} on a prose chunk before checking prose
        leading_prefix = ""
        m_lbl = re.match(r"^((?:\\label\{[^}]+\}\s*)+)([\s\S]+)$", stripped)
        if m_lbl:
            leading_prefix = m_lbl.group(1)
            stripped_for_prose = m_lbl.group(2).strip()
        else:
            stripped_for_prose = stripped

        # Handle inline leading `\noindent` cleanly
        m_noind = re.match(r"^(\\noindent\s+)([\s\S]+)$", stripped_for_prose)
        if m_noind:
            leading_prefix += m_noind.group(1)
            stripped_for_prose = m_noind.group(2).strip()

        # Strip optional leading/trailing \IEEEPARstart{T}{his} -> This for IEEE papers
        stripped_for_prose = re.sub(r"\\IEEEPARstart\s*\{([^{}]*)\}\s*\{([^{}]*)\}", r"\1\2", stripped_for_prose)

        if (
            not is_safe_prose_chunk(stripped_for_prose)
            or stripped_for_prose.startswith("@@OPAQUE_TEX_")
            or "@@TEX_SEG_" in stripped_for_prose
            or re.match(r"^\\(?:maketitle|centering|raggedright|raggedleft|clearpage|newpage|vspace|hspace|linewidth|includegraphics|bibliography|bibliographystyle|label|author|date|thanks|footnotetext|blfootnote|IEEEpeerreviewmaketitle|thispagestyle|pagestyle)\b", stripped_for_prose)
        ):
            rebuilt_chunks.append(chunk)
            continue

        # Normal prose / glued \item body chunk
        prev_sep = chunks[idx_chunk - 1] if idx_chunk > 0 else ""
        is_item_body = bool(re.match(r"^[ \t]*\\item\b", prev_sep))
        tok = add_seg(stripped_for_prose, "item" if is_item_body else "body", is_heading=False)
        if tok:
            rebuilt_chunks.append(lead_ws + leading_prefix + tok + trail_ws)
        else:
            rebuilt_chunks.append(chunk)

    template_body = "".join(rebuilt_chunks)
    for idx, blk in enumerate(protected_blocks):
        template_body = template_body.replace(f"@@OPAQUE_TEX_{idx}@@", blk)

    template_tex = normalize_preamble_for_xelatex(preamble + template_body + tail)
    return template_tex, segments


def parse_page_range(page_range_str, total_pages):
    if total_pages <= 0:
        return []
    if not page_range_str or page_range_str.strip().lower() in ("all", "full", "*"):
        return list(range(1, total_pages + 1))
    pages = set()
    for part in page_range_str.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            a, b = part.split("-", 1)
            start = max(1, int(a.strip()))
            end = min(total_pages, int(b.strip()))
            for p in range(start, end + 1):
                pages.add(p)
        else:
            p = int(part)
            if 1 <= p <= total_pages:
                pages.add(p)
    return sorted(pages)


_LIGATURE_MAP = {
    "\ufb00": "ff",
    "\ufb01": "fi",
    "\ufb02": "fl",
    "\ufb03": "ffi",
    "\ufb04": "ffl",
    "\ufb05": "st",
    "\ufb06": "st",
}

_GREEK_LATEX_MAP = {
    "α": r"\alpha", "β": r"\beta", "γ": r"\gamma", "δ": r"\delta",
    "ε": r"\epsilon", "ϵ": r"\varepsilon", "ζ": r"\zeta", "η": r"\eta",
    "θ": r"\theta", "ϑ": r"\vartheta", "ι": r"\iota", "κ": r"\kappa",
    "λ": r"\lambda", "μ": r"\mu", "ν": r"\nu", "ξ": r"\xi",
    "π": r"\pi", "ϖ": r"\varpi", "ρ": r"\rho", "ϱ": r"\varrho",
    "σ": r"\sigma", "ς": r"\varsigma", "τ": r"\tau", "υ": r"\upsilon",
    "φ": r"\phi", "ϕ": r"\varphi", "χ": r"\chi", "ψ": r"\psi", "ω": r"\omega",
    "Α": "A", "Β": "B", "Γ": r"\Gamma", "Δ": r"\Delta", "Ε": "E",
    "Ζ": "Z", "Η": "H", "Θ": r"\Theta", "Ι": "I", "Κ": "K",
    "Λ": r"\Lambda", "Μ": "M", "Ν": "N", "Ξ": r"\Xi", "Π": r"\Pi",
    "Ρ": "P", "Σ": r"\Sigma", "Τ": "T", "Υ": r"\Upsilon", "Φ": r"\Phi",
    "Χ": "X", "Ψ": r"\Psi", "Ω": r"\Omega",
}

_MATH_OP_LATEX_MAP = {
    "−": "-", "–": "-", "×": r"\times", "÷": r"\div", "·": r"\cdot", "∙": r"\cdot",
    "±": r"\pm", "∓": r"\mp", "≤": r"\le", "≥": r"\ge", "≠": r"\ne",
    "≈": r"\approx", "≡": r"\equiv", "∼": r"\sim", "≃": r"\simeq", "≅": r"\cong",
    "∈": r"\in", "∉": r"\notin", "∋": r"\ni", "⊂": r"\subset", "⊆": r"\subseteq",
    "∪": r"\cup", "∩": r"\cap", "∧": r"\wedge", "∨": r"\vee", "¬": r"\neg",
    "∥": r"\|", "∣": "|", "∗": r"^{*}", "∞": r"\infty", "∂": r"\partial",
    "∇": r"\nabla", "∑": r"\sum", "∏": r"\prod", "∫": r"\int", "√": r"\sqrt{}",
    "→": r"\to", "←": r"\leftarrow", "↔": r"\leftrightarrow",
    "⇒": r"\Rightarrow", "⇐": r"\Leftarrow", "⇔": r"\Leftrightarrow",
    "∀": r"\forall", "∃": r"\exists", "∅": r"\emptyset", "⟨": r"\langle", "⟩": r"\rangle",
    "′": "'", "″": "''", "‴": "'''",
}

_SUP_CHAR_MAP = {"⁰": "0", "¹": "1", "²": "2", "³": "3", "⁴": "4", "⁵": "5", "⁶": "6", "⁷": "7", "⁸": "8", "⁹": "9", "⁺": "+", "⁻": "-", "ⁿ": "n", "ⁱ": "i"}
_SUB_CHAR_MAP = {"₀": "0", "₁": "1", "₂": "2", "₃": "3", "₄": "4", "₅": "5", "₆": "6", "₇": "7", "₈": "8", "₉": "9", "₊": "+", "₋": "-", "ᵢ": "i", "ⱼ": "j", "ₖ": "k", "ₙ": "n"}

_MATH_HOLE_MAP = {
    "\u210e": "h",
    "\u210b": r"\mathcal{H}",
    "\u210c": r"\mathfrak{H}",
    "\u210d": r"\mathbb{H}",
    "\u2110": r"\mathcal{I}",
    "\u2111": r"\Im",
    "\u2112": r"\mathcal{L}",
    "\u2113": r"\ell",
    "\u2115": r"\mathbb{N}",
    "\u2118": r"\wp",
    "\u2119": r"\mathbb{P}",
    "\u211a": r"\mathbb{Q}",
    "\u211b": r"\mathcal{R}",
    "\u211d": r"\mathbb{R}",
    "\u2124": r"\mathbb{Z}",
    "\u212c": r"\mathcal{B}",
    "\u2130": r"\mathcal{E}",
    "\u2131": r"\mathcal{F}",
    "\u2133": r"\mathcal{M}",
}

_WINDOWS_CJK_TTFS = [
    r"C:\Windows\Fonts\msyh.ttc",
    r"C:\Windows\Fonts\msyhbd.ttc",
    r"C:\Windows\Fonts\simhei.ttf",
    r"C:\Windows\Fonts\simsun.ttc",
]


def normalize_ligatures(text):
    out = text
    for k, v in _LIGATURE_MAP.items():
        if k in out:
            out = out.replace(k, v)
    return out


def _char_to_math_token(ch):
    """If ch is a Unicode Mathematical Alphanumeric Symbol, Greek, or math op, return (is_math, latex_str)."""
    if ch in _MATH_HOLE_MAP:
        return True, _MATH_HOLE_MAP[ch]
    cp = ord(ch)
    if 0x1D400 <= cp <= 0x1D7FF:
        norm = unicodedata.normalize("NFKD", ch)
        if ch in ("𝐜", "𝐚") or (0x1D400 <= cp <= 0x1D433) or (0x1D468 <= cp <= 0x1D49B) or (0x1D7CE <= cp <= 0x1D7D7):
            # Bold Latin/digits vs italic
            if (0x1D400 <= cp <= 0x1D433) or (0x1D7CE <= cp <= 0x1D7D7):
                return True, f"\\mathbf{{{norm}}}" if norm.isalnum() else norm
        if 0x1D538 <= cp <= 0x1D56B:
            return True, f"\\mathbb{{{norm}}}"
        if 0x1D49C <= cp <= 0x1D4CF or 0x1D4D0 <= cp <= 0x1D503:
            return True, f"\\mathcal{{{norm}}}"
        if len(norm) == 1 and norm in _GREEK_LATEX_MAP:
            return True, _GREEK_LATEX_MAP[norm]
        return True, norm if norm else ""
    if ch in _GREEK_LATEX_MAP:
        return True, _GREEK_LATEX_MAP[ch]
    if ch in _MATH_OP_LATEX_MAP:
        return True, _MATH_OP_LATEX_MAP[ch]
    if ch in _SUP_CHAR_MAP:
        return True, f"^{{{_SUP_CHAR_MAP[ch]}}}"
    if ch in _SUB_CHAR_MAP:
        return True, f"_{{{_SUB_CHAR_MAP[ch]}}}"
    return False, ch


def convert_unicode_math_runs_to_latex(text):
    """Convert Unicode mathematical symbols outside $...$ into balanced inline $...$ tokens."""
    if not text:
        return text
    text = normalize_ligatures(text)
    out = []
    math_buf = []

    def flush_math():
        if not math_buf:
            return
        expr = "".join(math_buf).strip()
        math_buf.clear()
        if not expr:
            return
        # Clean redundant spacing inside math expression
        expr = re.sub(r"\s{2,}", " ", expr)
        # Keep adjacent comma/period outside unless part of subscript like V_{o,k}
        trail = ""
        while expr and expr[-1] in (".", ","):
            trail = expr[-1] + trail
            expr = expr[:-1].rstrip()
        if expr:
            out.append(f"${expr}$" + trail)
        elif trail:
            out.append(trail)

    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        # Pass through existing $...$ intact
        if ch == "$" and (i == 0 or text[i - 1] != "\\"):
            flush_math()
            end = i + 1
            while end < n and (text[end] != "$" or text[end - 1] == "\\"):
                end += 1
            if end < n:
                out.append(text[i : end + 1])
                i = end + 1
                continue
        # Combining right arrow above (vector): prefix or suffix on math symbol
        if ch == "\u20d7":
            if i + 1 < n:
                j = i + 1
                while j < n and text[j] == " ":
                    j += 1
                if j < n:
                    nxt_m, nxt_tok = _char_to_math_token(text[j])
                    if nxt_m or text[j].isalpha():
                        base_t = nxt_tok if nxt_m else text[j]
                        math_buf.append(f"\\vec{{{base_t}}}")
                        i = j + 1
                        continue
            if math_buf:
                last = math_buf.pop()
                math_buf.append(f"\\vec{{{last}}}")
            i += 1
            continue
        is_m, tok = _char_to_math_token(ch)
        if is_m:
            # Handle trailing combining vector arrow
            if i + 1 < n and text[i + 1] == "\u20d7":
                tok = f"\\vec{{{tok}}}"
                i += 1
            if math_buf and math_buf[-1][-1:].isalpha() and tok.startswith("\\"):
                math_buf.append(" " + tok)
            else:
                math_buf.append(tok)
            i += 1
            continue
        # While actively inside a math run, keep tight math glue chars (=, <, >, +, -, /, _, ^, comma in o,k, digits, prime)
        if math_buf:
            if ch in "=<>+-*/^_'()[]":
                math_buf.append(ch)
                i += 1
                continue
            if ch in (",", ";") and i + 1 < n:
                nxt_is_m, _ = _char_to_math_token(text[i + 1])
                if nxt_is_m or text[i + 1].isdigit() or text[i + 1] in (" ", "\t"):
                    # Only keep comma inside math if another math char follows immediately or after single space
                    j = i + 1
                    while j < n and text[j] == " ":
                        j += 1
                    if j < n and (_char_to_math_token(text[j])[0] or text[j].isdigit()):
                        math_buf.append(", " if text[i + 1] == " " else ",")
                        i = j if text[i + 1] == " " else i + 1
                        continue
            if ch.isdigit():
                math_buf.append(ch)
                i += 1
                continue
            if ch == " ":
                j = i + 1
                while j < n and text[j] == " ":
                    j += 1
                if j < n:
                    nxt_m, _ = _char_to_math_token(text[j])
                    if nxt_m or text[j] in "=<>±×÷≤≥≠≈∈∉∧∨":
                        math_buf.append(" ")
                        i = j
                        continue
            flush_math()
        out.append(ch)
        i += 1

    flush_math()
    # Clean edge artifacts like $a$$b$ -> $a b$ and consecutive subscripts/superscripts _{a}_{b} -> _{ab}
    res = "".join(out)
    res = re.sub(r"\$\s*\$", " ", res)
    for _ in range(4):
        nxt_res = re.sub(r"([_^])\{([^{}]+)\}\s*\1\{([^{}]+)\}", r"\1{\2\3}", res)
        if nxt_res == res:
            break
        res = nxt_res
    return res


def latex_escape_plain(text):
    """Escape plain Unicode text for XeLaTeX while safely turning any residual Unicode math into $...$."""
    norm = normalize_ligatures(text or "")
    # Protect any literal [[TEX_k]]? Those are swapped to @@TEXPHk@@ by caller before calling latex_escape_plain.
    with_math = convert_unicode_math_runs_to_latex(norm)
    parts = re.split(r"(\$[^$\n]+\$)", with_math)
    out = []
    replacements = [
        ("\\", "\\textbackslash{}"),
        ("&", "\\&"),
        ("%", "\\%"),
        ("$", "\\$"),
        ("#", "\\#"),
        ("_", "\\_"),
        ("{", "\\{"),
        ("}", "\\}"),
        ("~", "\\textasciitilde{}"),
        ("^", "\\textasciicircum{}"),
    ]
    for idx, part in enumerate(parts):
        if idx % 2 == 1 and part.startswith("$") and part.endswith("$") and len(part) >= 3:
            # Keep generated inline math intact (sanitize any stray % inside math)
            out.append(re.sub(r"(?<!\\)%", r"\\%", part))
        else:
            escaped = part
            for k, v in replacements:
                escaped = escaped.replace(k, v)
            out.append(escaped)
    return "".join(out)


def _format_sub_sup_expr(raw_sub):
    """Convert raw sub/sup span text to safe LaTeX math interior."""
    parts = []
    for ch in normalize_ligatures(raw_sub.strip()):
        if ch == "\u20d7" and parts:
            parts.append(f"\\vec{{{parts.pop()}}}")
            continue
        is_m, tok = _char_to_math_token(ch)
        parts.append(tok if is_m else ch)
    joined = "".join(parts).strip()
    joined = re.sub(r"\s+", "", joined)
    return joined


def reconstruct_line_with_spans(ln, body_fs):
    """Reconstruct a single PyMuPDF line preserving inter-span spaces and math sub/superscripts."""
    spans = [sp for sp in (ln.get("spans") or []) if sp.get("text")]
    if not spans:
        return ""
    main_spans = [sp for sp in spans if (sp.get("size") or body_fs) >= body_fs * 0.78]
    ref_spans = main_spans if main_spans else spans
    baselines = []
    for sp in ref_spans:
        orig = sp.get("origin")
        if orig and len(orig) >= 2:
            baselines.append(float(orig[1]))
        elif sp.get("bbox"):
            baselines.append(float(sp["bbox"][3]) - (sp.get("size") or body_fs) * 0.18)
    base_y = sorted(baselines)[len(baselines) // 2] if baselines else 0.0

    # Quick check whether spans contain explicit vertical sub/superscripts relative to base_y
    out_chunks = []
    prev_end_x = None
    prev_text = ""
    in_inline_math = False
    open_math_buf = []

    def close_open_math():
        nonlocal in_inline_math
        if in_inline_math and open_math_buf:
            expr = "".join(open_math_buf).strip()
            open_math_buf.clear()
            in_inline_math = False
            if expr:
                out_chunks.append(f"${expr}$")

    for idx, sp in enumerate(spans):
        raw_txt = normalize_ligatures(sp.get("text", ""))
        if not raw_txt:
            continue
        sz = float(sp.get("size") or body_fs)
        bbox = sp.get("bbox") or (0.0, 0.0, 0.0, 0.0)
        sp_x0, sp_y0, sp_x1, sp_y1 = float(bbox[0]), float(bbox[1]), float(bbox[2]), float(bbox[3])
        orig = sp.get("origin")
        sp_y = float(orig[1]) if orig and len(orig) >= 2 else (sp_y1 - sz * 0.18)
        dy = sp_y - base_y

        need_space = False
        if prev_end_x is not None and not prev_text.endswith((" ", "\t")) and not raw_txt.startswith((" ", "\t")):
            gap = sp_x0 - prev_end_x
            if gap > max(1.1, min(sz, body_fs) * 0.16):
                need_space = True

        # Detect sub/superscript only if text isn't pure whitespace and isn't a standalone body span
        is_small = sz < body_fs * 0.84 and len(raw_txt.strip()) <= 16
        is_sub = is_small and dy >= max(1.1, body_fs * 0.11)
        is_sup = is_small and dy <= -max(1.6, body_fs * 0.16)

        def merge_math_script(core_expr, op, val):
            m_prev = re.search(rf"({re.escape(op)}\{{([^{{}}]*)\}})$", core_expr)
            if m_prev:
                return core_expr[: m_prev.start(1)] + f"{op}{{{m_prev.group(2)}{val}}}"
            return f"{core_expr}{op}{{{val}}}"

        # Distinguish genuine math superscript vs citation footnote marker at end of word like Smith^1?
        # Keep short alphanumeric sub/sups following math/letters/digits/parens
        if (is_sub or is_sup) and out_chunks and not in_inline_math:
            # Attach to preceding trailing variable/digits/paren/math token if present
            prev_raw = out_chunks[-1] if out_chunks else ""
            m_tail = re.search(r"(\$[^$]+\$|\d+|[A-Za-z]|\))\s*$", prev_raw)
            if m_tail:
                expr_val = _format_sub_sup_expr(raw_txt)
                if expr_val:
                    tail_tok = m_tail.group(1)
                    prefix = prev_raw[: m_tail.start(1)]
                    core = tail_tok[1:-1] if tail_tok.startswith("$") and tail_tok.endswith("$") else tail_tok
                    op = "_" if is_sub else "^"
                    merged_core = merge_math_script(core, op, expr_val)
                    out_chunks[-1] = f"{prefix}${merged_core}$"
                    prev_end_x = sp_x1
                    prev_text = raw_txt
                    continue

        if (is_sub or is_sup) and in_inline_math:
            expr_val = _format_sub_sup_expr(raw_txt)
            if expr_val:
                op = "_" if is_sub else "^"
                if open_math_buf:
                    last_piece = open_math_buf[-1]
                    m_prev = re.search(rf"({re.escape(op)}\{{([^{{}}]*)\}})$", last_piece)
                    if m_prev:
                        open_math_buf[-1] = last_piece[: m_prev.start(1)] + f"{op}{{{m_prev.group(2)}{expr_val}}}"
                    else:
                        open_math_buf.append(f"{op}{{{expr_val}}}")
                else:
                    open_math_buf.append(f"{op}{{{expr_val}}}")
                prev_end_x = sp_x1
                prev_text = raw_txt
                continue

        # Check if this span itself is purely Unicode math symbols or mathematical italic variable
        converted = convert_unicode_math_runs_to_latex(raw_txt)
        is_single_math = bool(re.fullmatch(r"\$[^$\n]+\$", converted.strip()))
        # If next span is a sub/subscript on this short identifier (e.g. 'a' italic followed by subscript 'k'),
        # peek next span to attach cleanly
        if is_single_math and idx + 1 < len(spans):
            nxt = spans[idx + 1]
            nxt_sz = float(nxt.get("size") or body_fs)
            nxt_orig = nxt.get("origin")
            nxt_y = float(nxt_orig[1]) if nxt_orig and len(nxt_orig) >= 2 else base_y
            nxt_dy = nxt_y - base_y
            if nxt_sz < body_fs * 0.84 and (nxt_dy >= max(1.1, body_fs * 0.11) or nxt_dy <= -max(1.6, body_fs * 0.16)):
                if need_space and out_chunks:
                    out_chunks.append(" ")
                in_inline_math = True
                open_math_buf.append(converted.strip()[1:-1])
                prev_end_x = sp_x1
                prev_text = raw_txt
                continue

        close_open_math()
        if need_space and out_chunks:
            out_chunks.append(" ")
        out_chunks.append(converted)
        prev_end_x = sp_x1
        prev_text = raw_txt

    close_open_math()
    # Coalesce adjacent $a$$b$ only if consecutive without space; preserve explicit spaces
    line_str = "".join(out_chunks)
    line_str = re.sub(r"\$\s*,\s*\$", ", ", line_str)
    line_str = re.sub(r"\$\s+([^$\n]+?)\$", r"$\1$", line_str)
    line_str = re.sub(r"\$([^$\n]+?)\s+\$", r"$\1$", line_str)
    # Collapse any consecutive _{a}_{b} or ^{a}^{b} -> _{ab} / ^{ab} inside math to prevent TeX Double sub/superscript errors
    for _ in range(4):
        collapsed = re.sub(r"([_^])\{([^{}]+)\}\s*\1\{([^{}]+)\}", r"\1{\2\3}", line_str)
        if collapsed == line_str:
            break
        line_str = collapsed
    # Insert missing spaces around inline math tokens when glued to surrounding English words
    line_str = re.sub(r"([A-Za-z]{2,}|[,.;:])(\$[^$\n]+\$)", r"\1 \2", line_str)
    # Fix missing space between math token and following English word: e.g. $N$and -> $N$ and
    line_str = re.sub(r"(\$[^$\n]+\$)([A-Za-z])", r"\1 \2", line_str)
    # Fix prefix vector mark like '⃗ $A^{''}$' -> '$\vec{A}^{''}$'
    line_str = re.sub(r"\u20d7\s*\$([^$\n]+)\$", r"$\\vec{\1}$", line_str)
    # Fix punctuation space before comma/period outside math: $N$ , -> $N$,
    line_str = re.sub(r"(\$[^$\n]+\$)\s+([,.;:!?])", r"\1\2", line_str)
    return line_str.strip()


def is_math_or_formula_block(text, spans=None):
    clean = (text or "").strip()
    if not clean:
        return False
    # Display matrix brackets or tall integral/sum notation
    if any(c in clean for c in ("⎡", "⎤", "⎣", "⎦", "⎢", "⎥", "⎧", "⎨", "⎩")):
        return True
    # Standalone "arg min" / "∑" multi-line summation display block
    if ("∑" in clean or "∏" in clean or "∫" in clean) and len(clean) < 160 and not re.search(r"\b(the|and|with|where|which|that|this|in this|we)\b", clean, re.I):
        return True
    math_chars = sum(1 for c in clean if c in "=<>±×÷∑∏∫√∞≈≠≤≥∈∉∪∩→←⇒⇔∂∇∧∨∥∗∣αβγδθλμστωφψΩ−⎡⎤⎣⎦")
    math_alnum = sum(1 for c in clean if (0x1D400 <= ord(c) <= 0x1D7FF) or c in _MATH_HOLE_MAP)
    has_eq_num = bool(re.search(r"\(\d+(?:\.\d+)?\)\s*$", clean)) and len(clean) < 180
    if has_eq_num and (math_chars >= 1 or math_alnum >= 2 or "=" in clean):
        return True
    if len(clean) <= 140 and (math_chars + math_alnum) / max(1, len(clean)) > 0.22:
        # Avoid falsely tagging short prose lines like "where N stands for..."
        word_count = len(re.findall(r"[A-Za-z]{3,}", clean))
        if word_count <= 4 and ("=" in clean or math_chars >= 2):
            return True
    return False


def clamp_rect_against_text(fr, text_rects, pw, ph, pad=3.0, min_w=24.0, min_h=20.0):
    """Tighten a figure/table/eq clip rect so it never grabs adjacent prose or caption lines."""
    clip = fitz.Rect(max(0.0, fr.x0 - pad), max(0.0, fr.y0 - pad), min(pw, fr.x1 + pad), min(ph, fr.y1 + pad))
    for tr in text_rects:
        # Must overlap horizontally significantly to block vertical edges
        horiz_ov = min(clip.x1, tr.x1) - max(clip.x0, tr.x0)
        if horiz_ov <= 8.0:
            continue
        if not clip.intersects(tr):
            continue
        # If text line is strictly in top fringe of clip (or above center), push clip.y0 down below tr.y1
        tr_mid_y = (tr.y0 + tr.y1) * 0.5
        fr_mid_y = (fr.y0 + fr.y1) * 0.5
        if tr.y0 <= fr.y0 + 14.0 and tr_mid_y < fr_mid_y:
            new_y0 = tr.y1 + 1.5
            if clip.y1 - new_y0 >= min_h:
                clip.y0 = max(clip.y0, new_y0)
        elif tr.y1 >= fr.y1 - 14.0 and tr_mid_y > fr_mid_y:
            new_y1 = tr.y0 - 1.5
            if new_y1 - clip.y0 >= min_h:
                clip.y1 = min(clip.y1, new_y1)
    return clip


def extract_figure_labels(page, clip_rect):
    """Extract clean horizontal English text labels inside a figure clip rect for annotate/redraw."""
    labels = []
    seen = set()
    try:
        d = page.get_text("dict", clip=clip_rect) or {}
    except Exception:
        return labels
    raw_lines = []
    for b in d.get("blocks", []):
        if b.get("type") != 0:
            continue
        for ln in b.get("lines", []):
            dvec = ln.get("dir", (1, 0))
            if abs(dvec[0]) < abs(dvec[1]) * 0.8:
                continue  # skip vertical rotated y-axis tick labels
            spans = [sp for sp in (ln.get("spans") or []) if sp.get("text", "").strip()]
            if not spans:
                continue
            txt = normalize_ligatures(" ".join(sp["text"].strip() for sp in spans)).strip()
            txt = re.sub(r"\s+", " ", txt).strip()
            lb = fitz.Rect(ln["bbox"]) & clip_rect
            if lb.is_empty or lb.width < 10.0 or lb.height < 5.0:
                continue
            raw_lines.append((lb, txt, float(spans[0].get("size") or 8.0)))

    # Group stacked multi-line labels inside boxes? Keep per-line first (accurate bbox for redraw)
    for lb, txt, fs in raw_lines:
        if len(txt) < 2 or len(txt) > 90:
            continue
        # Exclude axis numbers / coordinates / figure tags "(a)" / "(b)" / "0 10 20"
        if re.fullmatch(r"[\d\s.,+\-%/()]+", txt):
            continue
        if re.fullmatch(r"\([a-zA-Z0-9]\)", txt):
            continue
        alpha_chars = sum(1 for c in txt if c.isascii() and c.isalpha())
        if alpha_chars < 2:
            continue
        key = txt.lower()
        rel_x0 = max(0.0, lb.x0 - clip_rect.x0)
        rel_y0 = max(0.0, lb.y0 - clip_rect.y0)
        rel_x1 = min(clip_rect.width, lb.x1 - clip_rect.x0)
        rel_y1 = min(clip_rect.height, lb.y1 - clip_rect.y0)
        if rel_x1 - rel_x0 < 8.0 or rel_y1 - rel_y0 < 5.0:
            continue
        labels.append({
            "text": txt,
            "key": key,
            "fontSize": round(fs, 2),
            "relRect": [round(rel_x0, 2), round(rel_y0, 2), round(rel_x1, 2), round(rel_y1, 2)],
        })
        if key not in seen:
            seen.add(key)
        if len(labels) >= 24:
            break
    return labels


def _find_windows_cjk_ttf():
    for cand in _WINDOWS_CJK_TTFS:
        if os.path.exists(cand):
            return cand
    return None


def _sample_border_bg_rgb(pix, px0, py0, px1, py1):
    """Sample median RGB along 2px border outside/inside box from PyMuPDF Pixmap (zero PIL dependency)."""
    w, h, n = pix.width, pix.height, pix.n
    samples = pix.samples
    if n < 3 or w <= 0 or h <= 0:
        return (1.0, 1.0, 1.0)
    cols = []
    # Sample top edge & bottom edge just outside box, plus left/right 1px rim
    coords = []
    step_x = max(1, (px1 - px0) // 10)
    for x in range(max(0, px0), min(w, px1), step_x):
        coords.append((x, max(0, py0 - 2)))
        coords.append((x, min(h - 1, py1 + 2)))
    step_y = max(1, (py1 - py0) // 6)
    for y in range(max(0, py0), min(h, py1), step_y):
        coords.append((max(0, px0 - 2), y))
        coords.append((min(w - 1, px1 + 2), y))
    for x, y in coords:
        idx = (y * w + x) * n
        cols.append((samples[idx], samples[idx + 1], samples[idx + 2]))
    if not cols:
        return (1.0, 1.0, 1.0)
    rs = sorted(c[0] for c in cols)
    gs = sorted(c[1] for c in cols)
    bs = sorted(c[2] for c in cols)
    m = len(cols) // 2
    return (rs[m] / 255.0, gs[m] / 255.0, bs[m] / 255.0)


def render_redrawn_figure_png(orig_png_path, out_png_path, fig_w_pt, fig_h_pt, label_items, dpi_scale=2.8):
    """Overlay translated CJK labels cleanly over masked figure boxes using pure PyMuPDF. Returns fallback legend list."""
    ttf_path = _find_windows_cjk_ttf()
    if not ttf_path or fitz is None:
        return [it for it in label_items if it.get("zh")]

    fallback_legend = []
    try:
        pix = fitz.Pixmap(str(orig_png_path))
        temp_doc = fitz.open()
        page = temp_doc.new_page(width=fig_w_pt, height=fig_h_pt)
        page.insert_image(fitz.Rect(0, 0, fig_w_pt, fig_h_pt), filename=str(orig_png_path))
        font = fitz.Font(fontfile=ttf_path)
        page.insert_font(fontname="agyr_cjk", fontfile=ttf_path)

        for item in label_items:
            zh = (item.get("zh") or "").strip()
            if not zh:
                continue
            rx0, ry0, rx1, ry1 = item["relRect"]
            rw = rx1 - rx0
            rh = ry1 - ry0
            if rw < 12.0 or rh < 5.5:
                fallback_legend.append(item)
                continue

            px0 = int(max(0, min(pix.width - 1, rx0 * dpi_scale)))
            py0 = int(max(0, min(pix.height - 1, ry0 * dpi_scale)))
            px1 = int(max(px0 + 1, min(pix.width, rx1 * dpi_scale)))
            py1 = int(max(py0 + 1, min(pix.height, ry1 * dpi_scale)))
            bg = _sample_border_bg_rgb(pix, px0, py0, px1, py1)
            lum = 0.299 * bg[0] + 0.587 * bg[1] + 0.114 * bg[2]
            fg = (1.0, 1.0, 1.0) if lum < 0.48 else (0.06, 0.08, 0.12)

            # Find legible font size fitting inside expanded box (allow modest 1.25x width flex safely within figure)
            box = fitz.Rect(max(1.0, rx0 - 1.5), max(1.0, ry0 - 1.0), min(fig_w_pt - 1.0, rx1 + 1.5), min(fig_h_pt - 1.0, ry1 + 1.0))
            base_fs = min(max(5.5, float(item.get("fontSize") or 8.0)), 11.5)
            chosen_fs = None
            for fs_try in [base_fs, base_fs * 0.9, base_fs * 0.8, 6.2, 5.5]:
                tw = font.text_length(zh, fontsize=fs_try)
                if tw <= box.width + 2.0:
                    chosen_fs = fs_try
                    break
            # Try 2-line wrap only if box is tall enough
            use_wrap = False
            if chosen_fs is None:
                if box.height >= 14.0:
                    chosen_fs = 5.8
                    use_wrap = True
                else:
                    fallback_legend.append(item)
                    continue

            page.draw_rect(box, color=None, fill=bg, overlay=True)
            if use_wrap:
                rc = page.insert_textbox(box, zh, fontname="agyr_cjk", fontsize=chosen_fs, color=fg, align=fitz.TEXT_ALIGN_CENTER)
                if rc < 0:
                    fallback_legend.append(item)
            else:
                tw = font.text_length(zh, fontsize=chosen_fs)
                tx = max(1.0, box.x0 + max(0.0, (box.width - tw) * 0.5))
                ty = min(fig_h_pt - 1.5, box.y0 + box.height * 0.78)
                page.insert_text((tx, ty), zh, fontname="agyr_cjk", fontsize=chosen_fs, color=fg)

        out_pix = page.get_pixmap(matrix=fitz.Matrix(dpi_scale, dpi_scale), alpha=False)
        out_pix.save(str(out_png_path))
        temp_doc.close()
        return fallback_legend
    except Exception:
        return [it for it in label_items if it.get("zh")]


def is_strict_heading(text, font_size, median_fs):
    """Strict scholarly heading check: never promote numbered algorithm lines, Keywords, or captions."""
    s = (text or "").strip()
    if not s or len(s) > 120:
        return False
    if re.match(r"^(?:Abstract|Keywords|Index Terms|Algorithm\s+\d+|Fig\.|Figure|TABLE|Table|\(\w\)|\[\d+\])", s, re.I):
        return False
    # Exact standard unnumbered headings
    if re.fullmatch(r"(?:REFERENCES|ACKNOWLEDGMENT|ACKNOWLEDGMENTS|APPENDIX(?:\s+[A-Z0-9]+)?|INTRODUCTION|CONCLUSION|CONCLUSIONS)", s, re.I):
        return True
    # Roman major sections: I. INTRODUCTION, II. SYSTEM ARCHITECTURE
    if re.match(r"^[IVX]+\.\s+[A-Z]", s):
        return True
    # Dotted subsections: A. Orientation Sensor, 1. Introduction, 1.2 Method (dot mandatory for single integer!)
    if re.match(r"^(?:[A-Z]\.\s+[A-Z]|\d+\.\d+(?:\.\d+)?\.?\s+[A-Z])", s) and len(s) <= 100:
        if font_size >= median_fs * 0.94:
            return True
    if re.match(r"^\d+\.\s+[A-Z]", s) and len(s) <= 72 and len(s.split()) <= 8:
        if not re.search(r"\b(?:the|a|an|of|to|in|for|with|and|or|is|are|was|were)\s*$", s, re.I) and font_size >= median_fs * 0.98:
            return True
    if font_size >= median_fs * 1.18 and not re.match(r"^\d+\s+", s) and len(s) <= 95:
        return True
    return False


def detect_table_rects_on_page(page, pw, ph, figure_rects):
    """Find ruled tables using page.find_tables(), ignoring graphic clusters already covered by figures."""
    tab_rects = []
    try:
        tf = page.find_tables()
        for tb in (tf.tables if tf else []):
            tr = fitz.Rect(tb.bbox)
            if tr.width < 40 or tr.height < 14:
                continue
            # Skip table boxes that fall predominantly inside a detected flowchart/figure
            if any((tr & fr).get_area() > tr.get_area() * 0.45 for fr in figure_rects):
                continue
            tab_rects.append(tr)
    except Exception:
        pass
    return tab_rects


def reverse_pdf_to_tex(pdf_path, work_dir, page_range_str=None, figure_text_mode="keep"):
    if fitz is None:
        raise RuntimeError("PyMuPDF (fitz) 未安装，无法进行 PDF 逆向重构。")
    src_dir = Path(work_dir) / "src"
    assets_dir = src_dir / "assets"
    os.makedirs(assets_dir, exist_ok=True)

    doc = fitz.open(str(pdf_path))
    segments = []
    figure_assets = {}
    tex_parts = []
    is_two_col = False

    try:
        total_pages = len(doc)
        pages = parse_page_range(page_range_str or "all", total_pages)
        if not pages:
            pages = [1] if total_pages > 0 else []

        if total_pages > 0:
            is_two_col = detect_doc_two_column(doc)

        col_max_pt = 242.0 if is_two_col else 478.0
        wide_max_pt = 486.0

        doc_cls = "\\documentclass[10pt,a4paper,twocolumn]{article}" if is_two_col else "\\documentclass[11pt,a4paper]{article}"
        tex_parts.append(
            f"{doc_cls}\n"
            "\\usepackage[margin=1.6cm]{geometry}\n"
            "\\usepackage{amsmath,amssymb}\n"
            "\\usepackage{graphicx}\n"
            "\\usepackage{xcolor}\n"
            "\\usepackage{xeCJK}\n"
            "\\usepackage[hidelinks]{hyperref}\n"
            "\\IfFontExistsTF{TeX Gyre Termes}{\\setmainfont{TeX Gyre Termes}}{\\IfFontExistsTF{Times New Roman}{\\setmainfont{Times New Roman}}{}}\n"
            "\\setCJKmainfont[AutoFakeBold=2.0,AutoFakeSlant=0.17]{NSimSun}\n"
            "\\setCJKsansfont[AutoFakeBold=true]{Microsoft YaHei}\n"
            "\\setCJKmonofont{FangSong}\n"
            "\\xeCJKsetup{CJKspace=true}\n"
            "\\definecolor{zhbilingual}{RGB}{18,62,132}\n"
            "\\DeclareRobustCommand{\\agyrBilingualScope}{\\colorlet{darkgray}{zhbilingual}\\colorlet{gray}{zhbilingual}\\colorlet{black}{zhbilingual}\\def\\normalcolor{\\color{zhbilingual}}\\color{zhbilingual}}\n"
            "\\setlength{\\columnsep}{0.65cm}\n"
            "\\setlength{\\parskip}{0.32em}\n"
            "\\linespread{1.14}\n"
            "\\begin{document}\n"
        )

        raw_flow_items = []
        frontmatter_items = []

        for page_num in pages:
            page = doc[page_num - 1]
            pw = page.rect.width or 612.0
            ph = page.rect.height or 792.0

            # 1. Detect embedded images first, then ruled tables outside dense image clusters, then drawings outside tables
            img_rects = []
            for img in page.get_image_info(xrefs=True) or []:
                bbox = img.get("bbox")
                if not bbox:
                    continue
                r = fitz.Rect(bbox)
                if r.width > 16 and r.height > 16 and r.width < pw * 0.96:
                    img_rects.append(r)

            tab_rects = detect_table_rects_on_page(page, pw, ph, img_rects)

            graphic_rects = list(img_rects)
            try:
                for dr in page.cluster_drawings() or []:
                    r = fitz.Rect(dr)
                    # Ignore thin vertical algorithm indent bars (width <= 12pt) and page frames
                    if r.width <= 12.0:
                        continue
                    if r.width > 34 and r.height > 26 and not (r.width > pw * 0.92 and r.height > ph * 0.92):
                        # Skip drawing clusters that belong to detected tables (e.g. TABLE I / TABLE II borders)
                        if any((r & tr).get_area() > r.get_area() * 0.45 for tr in tab_rects):
                            continue
                        graphic_rects.append(r)
            except Exception:
                pass

            # Merge overlapping AND horizontally adjacent subplot rects on the same vertical band
            merged_figs = list(sorted(graphic_rects, key=lambda x: (x.y0, x.x0)))
            changed = True
            while changed:
                changed = False
                next_figs = []
                for r in merged_figs:
                    placed = False
                    for i, mf in enumerate(next_figs):
                        expanded = fitz.Rect(mf.x0 - 14, mf.y0 - 12, mf.x1 + 14, mf.y1 + 12)
                        # Horizontal sibling subplot merge (e.g. Fig. 3 (a) and (b))
                        y_ov = min(mf.y1, r.y1) - max(mf.y0, r.y0)
                        min_h = max(1.0, min(mf.height, r.height))
                        gap_x = max(0.0, max(r.x0 - mf.x1, mf.x0 - r.x1))
                        same_col_band = (not is_two_col) or ((mf.x1 <= pw * 0.52) == (r.x1 <= pw * 0.52)) or ((mf.width > pw * 0.55) or (r.width > pw * 0.55))
                        if expanded.intersects(r) or (same_col_band and y_ov / min_h >= 0.55 and gap_x <= 48.0):
                            next_figs[i] = mf | r
                            placed = True
                            changed = True
                            break
                    if not placed:
                        next_figs.append(r)
                merged_figs = next_figs

            # Filter tables again against merged figures (e.g. flowchart boxes misclassified as tiny tables)
            tab_rects = [tr for tr in tab_rects if not any((tr & fr).get_area() > tr.get_area() * 0.45 for fr in merged_figs)]

            # 2. Pre-collect page dict, median font size, and split multi-line blocks at embedded headings/algorithm headers
            page_dict = page.get_text("dict") or {}
            pre_sizes = []
            raw_blocks_unsplit = []
            for b in page_dict.get("blocks", []):
                if b.get("type") != 0:
                    continue
                br = fitz.Rect(b["bbox"])
                lines = b.get("lines") or []
                is_vert = True
                for ln in lines:
                    dvec = ln.get("dir", (1, 0))
                    if abs(dvec[0]) >= abs(dvec[1]) * 0.6:
                        is_vert = False
                    for sp in ln.get("spans", []):
                        txt_s = (sp.get("text") or "").strip()
                        if txt_s:
                            pre_sizes.append(float(sp.get("size") or 10.0))
                if not is_vert and lines:
                    raw_blocks_unsplit.append((br, lines))

            pre_sizes.sort()
            median_fs = pre_sizes[len(pre_sizes) // 2] if pre_sizes else 10.0

            raw_blocks = []
            for br, lines in raw_blocks_unsplit:
                if len(lines) <= 1:
                    raw_blocks.append((br, lines))
                    continue
                first_szs = [float(sp.get("size") or median_fs) for sp in lines[0].get("spans", []) if (sp.get("text") or "").strip()]
                first_fs = sum(first_szs) / len(first_szs) if first_szs else median_fs
                if first_fs >= median_fs * 1.38:
                    raw_blocks.append((br, lines))
                    continue
                # Split out any leading/mid line that is a standalone heading or Algorithm/TABLE/Fig title
                chunk_lines = []
                for ln in lines:
                    ln_plain = normalize_ligatures("".join(sp.get("text", "") for sp in ln.get("spans", [])).strip())
                    ln_szs = [float(sp.get("size") or median_fs) for sp in ln.get("spans", []) if (sp.get("text") or "").strip()]
                    ln_fs = sum(ln_szs) / len(ln_szs) if ln_szs else median_fs
                    is_split_trigger = (
                        (ln_fs < median_fs * 1.38 and is_strict_heading(ln_plain, ln_fs, median_fs))
                        or bool(re.match(r"^(?:Algorithm\s+\d+\b|TABLE\s+[IVX\d]+[:.\s]|REFERENCES\b)", ln_plain))
                    )
                    if is_split_trigger:
                        if chunk_lines:
                            c_rect = fitz.Rect(chunk_lines[0]["bbox"])
                            for cl in chunk_lines[1:]:
                                c_rect |= fitz.Rect(cl["bbox"])
                            raw_blocks.append((c_rect, chunk_lines))
                            chunk_lines = []
                        raw_blocks.append((fitz.Rect(ln["bbox"]), [ln]))
                    else:
                        chunk_lines.append(ln)
                if chunk_lines:
                    c_rect = fitz.Rect(chunk_lines[0]["bbox"])
                    for cl in chunk_lines[1:]:
                        c_rect |= fitz.Rect(cl["bbox"])
                    raw_blocks.append((c_rect, chunk_lines))

            # Absorb adjacent chart tick/axis label blocks into figures (e.g. Fig. 3 axis numbers & 'Clustered samples' legends)
            absorbed_block_indices = set()
            if merged_figs and raw_blocks:
                col_limit_w = (pw * 0.45) if is_two_col else (pw * 0.72)
                for fi, fr in enumerate(merged_figs):
                    probe = fitz.Rect(fr.x0 - 20.0, fr.y0 - 20.0, fr.x1 + 20.0, fr.y1 + 20.0)
                    expanded_fr = fitz.Rect(fr)
                    for bi, (br, lines) in enumerate(raw_blocks):
                        if bi in absorbed_block_indices:
                            continue
                        if br.width > col_limit_w:
                            continue
                        b_plain = normalize_ligatures(" ".join("".join(sp.get("text", "") for sp in ln.get("spans", [])).strip() for ln in lines)).strip()
                        if not b_plain or len(b_plain) > 36:
                            continue
                        if re.match(r"^(?:Fig\.|Figure|TABLE|Table|\([a-z]\)\s+[A-Z]|[IVX]+\.\s+|[A-Z]\.\s+|Algorithm\s+\d+)", b_plain):
                            continue
                        b_szs = [float(sp.get("size") or median_fs) for ln in lines for sp in ln.get("spans", []) if (sp.get("text") or "").strip()]
                        b_fs = sum(b_szs) / len(b_szs) if b_szs else median_fs
                        if b_fs > median_fs * 0.96:
                            continue
                        # Also absorb short chart titles directly above/below subplots or numeric/unit ticks around axis
                        is_tick_or_legend = bool(re.fullmatch(r"[\d\s.,+\-%()−–]+", b_plain)) or len(b_plain.split()) <= 3
                        if is_tick_or_legend and probe.intersects(br):
                            expanded_fr |= br
                            absorbed_block_indices.add(bi)
                    merged_figs[fi] = expanded_fr

            # Pre-collect line text rects OUTSIDE figure interiors & tables so clamping never slices captions or prose
            outside_line_rects = []
            for bi, (br, lines) in enumerate(raw_blocks):
                if bi in absorbed_block_indices:
                    continue
                for ln in lines:
                    lb = fitz.Rect(ln["bbox"])
                    ln_plain = normalize_ligatures("".join(sp.get("text", "") for sp in ln.get("spans", [])).strip())
                    if not ln_plain:
                        continue
                    is_caption_line = bool(re.match(r"^(?:Fig\.|Figure|TABLE|Table|\([a-z]\)\s+\w)", ln_plain))
                    in_fig_core = any(
                        (lb & fitz.Rect(fr.x0 + 8, fr.y0 + 8, fr.x1 - 8, fr.y1 - 8)).get_area() > lb.get_area() * 0.55
                        for fr in merged_figs
                    )
                    in_tab = any((lb & tr).get_area() > lb.get_area() * 0.45 for tr in tab_rects)
                    if (not in_fig_core or is_caption_line) and not in_tab:
                        outside_line_rects.append(lb)

            # Build tightened figure items
            fig_items = []
            for f_idx, fr in enumerate(merged_figs):
                clip = clamp_rect_against_text(fr, outside_line_rects, pw, ph, pad=3.0, min_w=28.0, min_h=22.0)
                if clip.width < 28 or clip.height < 22:
                    continue
                fig_id = f"fig_p{page_num}_{f_idx + 1}"
                fig_name = f"{fig_id}.png"
                pix = page.get_pixmap(matrix=fitz.Matrix(2.8, 2.8), clip=clip)
                pix.save(str(assets_dir / fig_name))
                col_span = clip.width > pw * 0.56
                fig_labels = extract_figure_labels(page, clip) if figure_text_mode in ("annotate", "redraw") else []
                fig_items.append({
                    "type": "figure",
                    "figId": fig_id,
                    "y0": clip.y0,
                    "y1": clip.y1,
                    "x0": clip.x0,
                    "x1": clip.x1,
                    "widthPt": clip.width,
                    "heightPt": clip.height,
                    "path": f"assets/{fig_name}",
                    "wide": col_span,
                    "rect": clip,
                    "labels": fig_labels,
                })

            # Build tightened table items
            tab_items = []
            for t_idx, tr in enumerate(tab_rects):
                clip = clamp_rect_against_text(tr, outside_line_rects, pw, ph, pad=2.5, min_w=36.0, min_h=12.0)
                tab_name = f"tab_p{page_num}_{t_idx + 1}.png"
                pix = page.get_pixmap(matrix=fitz.Matrix(3.0, 3.0), clip=clip)
                pix.save(str(assets_dir / tab_name))
                col_span = clip.width > pw * 0.56
                tab_items.append({
                    "type": "image",
                    "y0": clip.y0,
                    "y1": clip.y1,
                    "x0": clip.x0,
                    "x1": clip.x1,
                    "widthPt": clip.width,
                    "path": f"assets/{tab_name}",
                    "wide": col_span,
                    "rect": clip,
                })

            # 4. Extract raw text blocks outside figure & table rects
            candidate_blocks = []
            for bi, (br, lines) in enumerate(raw_blocks):
                if bi in absorbed_block_indices:
                    continue
                if any((br & f["rect"]).get_area() > br.get_area() * 0.35 for f in fig_items):
                    # Unless it clearly starts with a caption like "Fig. 2:" overlapping only the bottom rim!
                    plain_peek = normalize_ligatures(" ".join("".join(sp.get("text", "") for sp in ln.get("spans", [])).strip() for ln in lines)).strip()
                    if not re.match(r"^(?:Fig\.|Figure|TABLE|Table|\([a-z]\)\s+\w)", plain_peek):
                        continue
                if any((br & t["rect"]).get_area() > br.get_area() * 0.45 for t in tab_items):
                    continue

                plain_lines = []
                math_lines = []
                b_sizes = []
                all_spans = []
                for ln in lines:
                    raw_ln_plain = normalize_ligatures("".join(sp.get("text", "") for sp in ln.get("spans", [])).strip())
                    if not raw_ln_plain:
                        continue
                    plain_lines.append(raw_ln_plain)
                    math_ln = reconstruct_line_with_spans(ln, median_fs)
                    if math_ln:
                        math_lines.append(math_ln)
                    for sp in ln.get("spans", []):
                        if (sp.get("text") or "").strip():
                            b_sizes.append(float(sp.get("size") or median_fs))
                            all_spans.append(sp)

                if not plain_lines:
                    continue

                def join_lines(arr):
                    out_s = ""
                    for s_item in arr:
                        if out_s.endswith("-") and s_item and s_item[0].islower():
                            out_s = out_s[:-1] + s_item
                        elif out_s:
                            out_s += " " + s_item
                        else:
                            out_s = s_item
                    return re.sub(r"\s+", " ", out_s).strip()

                joined_plain = join_lines(plain_lines)
                joined_math = join_lines(math_lines) or joined_plain
                if not joined_plain:
                    continue
                if re.match(r"^\d{1,4}$", joined_plain) and (br.y0 < ph * 0.08 or br.y1 > ph * 0.92):
                    continue
                if br.y1 < ph * 0.048:
                    continue
                if br.y1 < ph * 0.072 and len(plain_lines) == 1 and not re.match(r"^(?:Algorithm\s+\d+|TABLE|Table|Fig\.|Figure|[IVX]+\.|[A-Z]\.|Abstract)", joined_plain) and len(joined_plain) < 90:
                    continue
                if br.y0 > ph * 0.92:
                    continue
                if re.match(r"^arXiv:\d{4}\.\d+", joined_plain, re.I):
                    continue

                avg_fs = sum(b_sizes) / len(b_sizes) if b_sizes else median_fs
                is_wide = br.width > pw * 0.56 or (br.x0 < pw * 0.45 and br.x1 > pw * 0.55)
                col_side = "wide" if (not is_two_col or is_wide) else ("left" if br.x1 <= pw * 0.5 + 12 else "right")

                candidate_blocks.append({
                    "br": br,
                    "y0": br.y0,
                    "y1": br.y1,
                    "x0": br.x0,
                    "x1": br.x1,
                    "col": col_side,
                    "wide": is_wide,
                    "plain": joined_plain,
                    "mathText": joined_math,
                    "fontSize": avg_fs,
                    "isMath": is_math_or_formula_block(joined_plain, all_spans),
                })

            # Order blocks per column & cluster Algorithm blocks + adjacent Display Equations BEFORE emitting
            def process_column_blocks(col_list):
                col_sorted = sorted(col_list, key=lambda x: (x["y0"], x["x0"]))
                out = []
                i = 0
                n_b = len(col_sorted)
                while i < n_b:
                    blk = col_sorted[i]

                    # A) Algorithm block detection: genuine "Algorithm N: ..." title (NOT prose like "Algorithm 1. If the...")
                    is_alg_header = bool(re.match(r"^Algorithm\s+\d+\s*:", blk["plain"])) or (
                        bool(re.match(r"^Algorithm\s+\d+\b", blk["plain"]))
                        and len(blk["plain"]) <= 80
                        and i + 1 < n_b
                        and col_sorted[i + 1]["y0"] - blk["y1"] <= 16.0
                        and bool(re.match(r"^(?:Input:|Output:|1\s+)", col_sorted[i + 1]["plain"]))
                    )
                    if is_alg_header:
                        alg_rect = fitz.Rect(blk["br"])
                        j = i + 1
                        while j < n_b:
                            nxt = col_sorted[j]
                            gap_y = nxt["y0"] - alg_rect.y1
                            if gap_y > 14.0:
                                break
                            p_txt = nxt["plain"]
                            is_alg_line = (
                                re.match(r"^(?:Input:|Output:|return\b|end\b|else\b|then\b|\d+\s+)", p_txt)
                                or (nxt["x0"] >= blk["x0"] + 5.0 and len(p_txt) < 130)
                                or (gap_y <= 6.5 and len(p_txt) < 140 and not is_strict_heading(p_txt, nxt["fontSize"], median_fs) and not re.match(r"^(?:Fig\.|Figure|TABLE|Table)", p_txt))
                            )
                            # Stop if hitting a normal column-aligned prose paragraph
                            if re.match(r"^[a-zA-Z]{2,}\s+[a-z]+", p_txt) and not re.match(r"^(?:Input:|Output:|return\b|end\b|else\b|if\b|for\b|while\b)", p_txt, re.I) and gap_y > 4.5:
                                break
                            if not is_alg_line:
                                break
                            alg_rect = alg_rect | nxt["br"]
                            j += 1
                        # Include vertical indent bar drawings overlapping this algorithm range
                        try:
                            for dr in page.cluster_drawings() or []:
                                dr_r = fitz.Rect(dr)
                                if dr_r.width <= 16.0 and dr_r.y0 >= alg_rect.y0 - 4 and dr_r.y1 <= alg_rect.y1 + 12 and dr_r.x0 >= alg_rect.x0 - 8 and dr_r.x1 <= alg_rect.x1 + 20:
                                    alg_rect = alg_rect | dr_r
                        except Exception:
                            pass
                        non_alg_rects = [col_sorted[k]["br"] for k in range(n_b) if k < i or k >= j]
                        clip = clamp_rect_against_text(alg_rect, non_alg_rects, pw, ph, pad=3.0, min_w=40.0, min_h=24.0)
                        alg_name = f"alg_p{page_num}_{len(out) + 1}.png"
                        page.get_pixmap(matrix=fitz.Matrix(3.0, 3.0), clip=clip).save(str(assets_dir / alg_name))
                        out.append({
                            "type": "image",
                            "y0": clip.y0,
                            "y1": clip.y1,
                            "x0": clip.x0,
                            "x1": clip.x1,
                            "widthPt": clip.width,
                            "path": f"assets/{alg_name}",
                            "wide": blk["wide"],
                        })
                        i = j
                        continue

                    # B) Cluster adjacent display-equation blocks (e.g. broken matrix rows or summation pieces)
                    if blk["isMath"]:
                        eq_rect = fitz.Rect(blk["br"])
                        j = i + 1
                        while j < n_b:
                            nxt = col_sorted[j]
                            gap_y = nxt["y0"] - eq_rect.y1
                            y_ov = min(eq_rect.y1, nxt["y1"]) - max(eq_rect.y0, nxt["y0"])
                            if not nxt["isMath"]:
                                break
                            if gap_y > 14.0 and y_ov < -2.0:
                                break
                            eq_rect = eq_rect | nxt["br"]
                            j += 1
                        non_eq_rects = [col_sorted[k]["br"] for k in range(n_b) if k < i or k >= j]
                        clip = clamp_rect_against_text(eq_rect, non_eq_rects, pw, ph, pad=2.5, min_w=16.0, min_h=12.0)
                        eq_name = f"eq_p{page_num}_{len(out) + 1}.png"
                        page.get_pixmap(matrix=fitz.Matrix(3.0, 3.0), clip=clip).save(str(assets_dir / eq_name))
                        out.append({
                            "type": "image",
                            "y0": clip.y0,
                            "y1": clip.y1,
                            "x0": clip.x0,
                            "x1": clip.x1,
                            "widthPt": clip.width,
                            "path": f"assets/{eq_name}",
                            "wide": clip.width > pw * 0.56,
                        })
                        i = j
                        continue

                    # C) Normal text / heading / caption block
                    out.append({
                        "type": "text",
                        "page": page_num,
                        "y0": blk["y0"],
                        "y1": blk["y1"],
                        "x0": blk["x0"],
                        "x1": blk["x1"],
                        "text": blk["mathText"],
                        "plain": blk["plain"],
                        "fontSize": blk["fontSize"],
                        "medianFs": median_fs,
                        "wide": blk["wide"],
                    })
                    i += 1
                return out

            if is_two_col:
                processed_blocks = (
                    process_column_blocks([b for b in candidate_blocks if b["col"] == "wide"])
                    + process_column_blocks([b for b in candidate_blocks if b["col"] == "left"])
                    + process_column_blocks([b for b in candidate_blocks if b["col"] == "right"])
                )
            else:
                processed_blocks = process_column_blocks(candidate_blocks)

            combined = fig_items + tab_items + processed_blocks
            if is_two_col:
                split_x = pw * 0.5
                wide_items = sorted([x for x in combined if x.get("wide")], key=lambda x: x["y0"])
                left_items = [x for x in combined if not x.get("wide") and x["x1"] <= split_x + 12]
                right_items = [x for x in combined if not x.get("wide") and x not in left_items]
                ordered = []
                band_top = 0.0
                for wi in wide_items:
                    ordered.extend(sorted([x for x in left_items if band_top <= x["y0"] < wi["y0"]], key=lambda x: x["y0"]))
                    ordered.extend(sorted([x for x in right_items if band_top <= x["y0"] < wi["y0"]], key=lambda x: x["y0"]))
                    ordered.append(wi)
                    band_top = wi["y0"] + 0.01
                ordered.extend(sorted([x for x in left_items if x["y0"] >= band_top], key=lambda x: x["y0"]))
                ordered.extend(sorted([x for x in right_items if x["y0"] >= band_top], key=lambda x: x["y0"]))
            else:
                ordered = sorted(combined, key=lambda x: (x["y0"], x["x0"]))

            # On Page 1 in 2-col mode, lift wide header block(s) (and centered subheaders like 'Invited Paper' above them) into \twocolumn[...]
            if page_num == pages[0] and is_two_col:
                fm_bottom = max(
                    (it["y1"] for it in ordered if it["type"] == "text" and it.get("wide") and it["y0"] < ph * 0.36),
                    default=0.0,
                )
                for it in ordered:
                    if it["type"] == "text" and fm_bottom > 0.0 and it["y1"] <= fm_bottom + 2.0:
                        frontmatter_items.append(it)
                    else:
                        raw_flow_items.append(it)
            else:
                raw_flow_items.extend(ordered)

        # Classify headings/frontmatter/references & merge broken cross-column / cross-page prose sentences
        def classify_text_item(it, in_refs):
            txt = it["text"]
            plain = it.get("plain") or txt
            fs = it["fontSize"]
            med = it["medianFs"]
            if in_refs:
                return "ref_entry", False, in_refs
            if re.fullmatch(r"REFERENCES|BIBLIOGRAPHY", plain.strip(), re.I):
                return "heading", True, True
            if is_strict_heading(plain, fs, med):
                return "heading", True, in_refs
            if re.match(r"^(?:Fig\.|Figure|TABLE|Table)\s+[IVX\d]+[:.\s]", plain):
                return "caption", False, in_refs
            return "body", False, in_refs

        # First pass: merge adjacent body continuations across column/page boundaries
        merged_flow = []
        in_refs = False
        for it in raw_flow_items:
            if it["type"] in ("image", "figure"):
                merged_flow.append(it)
                continue
            role, is_hd, in_refs = classify_text_item(it, in_refs)
            it["role"] = role
            it["isHeading"] = is_hd

            if (
                role == "body"
                and merged_flow
                and merged_flow[-1].get("type") == "text"
                and merged_flow[-1].get("role") == "body"
            ):
                prev = merged_flow[-1]
                prev_p = (prev.get("plain") or prev["text"]).rstrip()
                curr_p = (it.get("plain") or it["text"]).lstrip()
                prev_no_end_punct = bool(prev_p) and prev_p[-1] not in ".?!:;”\""
                curr_starts_lower = bool(curr_p) and curr_p[0].islower()
                is_bullet_or_meta = bool(re.match(r"^(?:\*|•|—|Abstract\b|Keywords:|Index Terms|1\)|2\)|\d+\))", curr_p, re.I))
                if prev_no_end_punct and curr_starts_lower and not is_bullet_or_meta:
                    if prev["text"].rstrip().endswith("-") and curr_p[0].islower():
                        prev["text"] = prev["text"].rstrip()[:-1] + it["text"].lstrip()
                        prev["plain"] = prev_p[:-1] + curr_p
                    else:
                        prev["text"] = prev["text"].rstrip() + " " + it["text"].lstrip()
                        prev["plain"] = prev_p + " " + curr_p
                    continue

            merged_flow.append(it)

        def append_translatable_seg(raw_text, kind, is_heading=False, extra=None):
            masked, placeholders = mask_inline_tex_tokens(raw_text)
            idx = len(segments)
            tok = f"@@TEX_SEG_{idx}@@"
            seg_obj = {
                "id": f"seg_{idx}",
                "index": idx,
                "token": tok,
                "kind": kind,
                "isHeading": is_heading,
                "rawText": raw_text,
                "maskedText": masked,
                "placeholders": placeholders,
                "isPlainText": True,
            }
            if extra:
                seg_obj.update(extra)
            segments.append(seg_obj)
            return tok

        # Emit frontmatter inside \twocolumn[...] on Page 1 if present
        if frontmatter_items:
            fm_lines = []
            for fi, f_item in enumerate(frontmatter_items):
                txt = f_item["text"]
                fs = f_item["fontSize"]
                med = f_item["medianFs"]
                # Title (largest font or first wide item >= 1.4x body): translate!
                if fi == 0 or fs >= med * 1.45:
                    tok = append_translatable_seg(txt, "title", is_heading=True)
                    fm_lines.append(f"{{\\Large\\bfseries {tok}}}\\par\\vspace{{0.45em}}")
                elif re.fullmatch(r"Invited Paper", txt.strip(), re.I):
                    fm_lines.append(f"{{\\small\\itshape {latex_escape_plain(txt)}}}\\par\\vspace{{0.25em}}")
                elif fs >= med * 0.95:
                    fm_lines.append(f"{{\\normalsize {latex_escape_plain(txt)}}}\\par\\vspace{{0.2em}}")
                else:
                    fm_lines.append(f"{{\\footnotesize {latex_escape_plain(txt)}}}\\par")
            tex_parts.append("\\twocolumn[\n\\begin{center}\n" + "\n".join(fm_lines) + "\n\\end{center}\n\\vspace{0.55em}\n]\n\n")

        i_mf = 0
        n_mf = len(merged_flow)
        while i_mf < n_mf:
            item = merged_flow[i_mf]
            if item["type"] == "figure":
                fig_id = item["figId"]
                max_w = wide_max_pt if item.get("wide") else col_max_pt
                w_pt = min(float(item.get("widthPt") or max_w), max_w)
                label_entries = []
                for lbl in item.get("labels") or []:
                    lbl_tok = append_translatable_seg(lbl["text"], "figure_label", is_heading=True)
                    label_entries.append({
                        "token": lbl_tok,
                        "segIndex": len(segments) - 1,
                        "origText": lbl["text"],
                        "fontSize": lbl["fontSize"],
                        "relRect": lbl["relRect"],
                    })
                figure_assets[fig_id] = {
                    "figId": fig_id,
                    "origRelPath": item["path"],
                    "wide": bool(item.get("wide")),
                    "widthPt": round(w_pt, 1),
                    "figWidthPt": round(float(item["widthPt"]), 2),
                    "figHeightPt": round(float(item["heightPt"]), 2),
                    "labels": label_entries,
                }
                tex_parts.append(f"@@TEX_FIG_START@@{fig_id}@@TEX_FIG_END@@\n\n")
                i_mf += 1
                continue

            # Keep wide table/figure caption coupled inside its figure* float so caption never strands on previous page
            if (
                is_two_col
                and item.get("type") == "text"
                and item.get("role") == "caption"
                and i_mf + 1 < n_mf
                and merged_flow[i_mf + 1].get("type") == "image"
                and merged_flow[i_mf + 1].get("wide")
            ):
                nxt_img = merged_flow[i_mf + 1]
                cap_tok = append_translatable_seg(item["text"], "caption", is_heading=False)
                rel = nxt_img["path"]
                w_pt = min(float(nxt_img.get("widthPt") or wide_max_pt), wide_max_pt)
                tex_parts.append(
                    f"\\begin{{figure*}}[htbp]\n\\centering\n"
                    f"{{\\small\\bfseries {cap_tok}}}\\par\\vspace{{0.35em}}\n"
                    f"\\includegraphics[width={w_pt:.1f}pt,keepaspectratio]{{{rel}}}\n"
                    f"\\end{{figure*}}\n\n"
                )
                i_mf += 2
                continue

            if item["type"] == "image":
                rel = item["path"]
                max_w = wide_max_pt if item.get("wide") else col_max_pt
                w_pt = min(float(item.get("widthPt") or max_w), max_w)
                width_spec = f"{w_pt:.1f}pt"
                if item.get("wide") and is_two_col:
                    cap_after = ""
                    if i_mf + 1 < n_mf and merged_flow[i_mf + 1].get("type") == "text" and merged_flow[i_mf + 1].get("role") == "caption":
                        cap_tok = append_translatable_seg(merged_flow[i_mf + 1]["text"], "caption", is_heading=False)
                        cap_after = f"\n\\par\\vspace{{0.3em}}{{\\small\\bfseries {cap_tok}}}"
                        i_mf += 1
                    tex_parts.append(f"\\begin{{figure*}}[htbp]\n\\centering\n\\includegraphics[width={width_spec},keepaspectratio]{{{rel}}}{cap_after}\n\\end{{figure*}}\n\n")
                else:
                    tex_parts.append(f"\\begin{{center}}\n\\includegraphics[width={width_spec},keepaspectratio]{{{rel}}}\n\\end{{center}}\n\n")
                i_mf += 1
                continue

            raw_txt = item["text"]
            role = item.get("role", "body")
            if role == "ref_entry":
                # Split inline concatenated "[1] ... [2] ..." entries into separate hanging bibliography paragraphs
                ref_parts = [rp.strip() for rp in re.split(r"(?<!^)(?=\[\d+\]\s+)", raw_txt) if rp.strip()]
                for rp in ref_parts:
                    tex_parts.append(f"{{\\small\\noindent {latex_escape_plain(rp)}}}\\par\\vspace{{0.18em}}\n\n")
                i_mf += 1
                continue

            if role == "heading":
                tok = append_translatable_seg(raw_txt, "heading", is_heading=True)
                tex_parts.append(f"\\section*{{{tok}}}\n\n")
            elif role == "caption":
                tok = append_translatable_seg(raw_txt, "caption", is_heading=False)
                tex_parts.append(f"{{\\small\\bfseries {tok}}}\\par\n\n")
            else:
                tok = append_translatable_seg(raw_txt, "body", is_heading=False)
                tex_parts.append(f"{tok}\n\n")
            i_mf += 1

        tex_parts.append("\\end{document}\n")
    finally:
        doc.close()

    return "".join(tex_parts), segments, figure_assets


def cmd_inspect(args):
    info = detect_pdf_info(args.pdf, args.arxiv_id)
    print(json.dumps(info, ensure_ascii=True))


def cmd_prepare(args):
    work_dir = Path(args.work_dir).resolve()
    if work_dir.exists():
        shutil.rmtree(work_dir, ignore_errors=True)
    src_dir = work_dir / "src"
    os.makedirs(src_dir, exist_ok=True)

    info = detect_pdf_info(args.pdf, args.arxiv_id)
    source_type = info["sourceType"]
    compile_src_dir = src_dir
    figure_text_mode = getattr(args, "figure_text_mode", "keep") or "keep"
    figure_assets = {}

    if source_type == "local_tex" and info["localTexPath"]:
        local_root = Path(info["localTexPath"]).parent
        shutil.copytree(local_root, src_dir, dirs_exist_ok=True)
        main_tex = src_dir / Path(info["localTexPath"]).name
        compile_src_dir = main_tex.parent
        assembled = flatten_tex_includes(main_tex, compile_src_dir)
        template_tex, segments = extract_and_tokenize_tex(assembled)
    elif source_type == "arxiv_source" and info["arxivId"]:
        cache_tar = work_dir / "eprint_download.bin"
        try:
            download_arxiv_source(info["arxivId"], src_dir, cache_tar)
            main_tex = find_main_tex(src_dir)
            if not main_tex:
                raise RuntimeError("源码归档中未找到主 .tex 文档")
            compile_src_dir = main_tex.parent
            assembled = flatten_tex_includes(main_tex, compile_src_dir)
            template_tex, segments = extract_and_tokenize_tex(assembled)
        except Exception as e:
            # Clean fallback to PyMuPDF reverse-to-TeX if arXiv source lacks .tex
            source_type = "pdf_reverse_tex"
            info["fallbackReason"] = str(e)
            compile_src_dir = src_dir
            template_tex, segments, figure_assets = reverse_pdf_to_tex(args.pdf, work_dir, args.pages, figure_text_mode)
    else:
        source_type = "pdf_reverse_tex"
        compile_src_dir = src_dir
        template_tex, segments, figure_assets = reverse_pdf_to_tex(args.pdf, work_dir, args.pages, figure_text_mode)

    template_path = compile_src_dir / "translated_template.tex"
    template_path.write_text(template_tex, encoding="utf-8")

    manifest = {
        "pdfPath": str(Path(args.pdf).resolve()),
        "sourceType": source_type,
        "arxivId": info.get("arxivId"),
        "fallbackReason": info.get("fallbackReason"),
        "figureTextMode": figure_text_mode,
        "templatePath": str(template_path),
        "srcDir": str(compile_src_dir),
        "segments": segments,
        "figureAssets": figure_assets,
    }
    (work_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({
        "sourceType": source_type,
        "arxivId": info.get("arxivId"),
        "fallbackReason": info.get("fallbackReason"),
        "figureTextMode": figure_text_mode,
        "segmentCount": len(segments),
        "manifestPath": str(work_dir / "manifest.json"),
    }, ensure_ascii=True))


def render_plain_with_placeholders(text, placeholders):
    """Safely escape plain Unicode text while preserving every [[TEX_k]] inline math/citation placeholder."""
    norm = normalize_ligatures(text or "")
    if not placeholders:
        return latex_escape_plain(norm)
    norm = re.sub(r"\[\s*\[\s*TEX_(\d+)\s*\]\s*\]", r"[[TEX_\1]]", norm)
    # Swap [[TEX_k]] -> underscore-free ASCII sentinel @@TEXPHk@@ BEFORE latex_escape_plain
    sentinel_map = []
    out = norm
    for idx, orig in enumerate(placeholders):
        tok = f"[[TEX_{idx}]]"
        sentinel = f"@@TEXPH{idx}@@"
        if tok in out:
            out = out.replace(tok, sentinel)
            sentinel_map.append((sentinel, orig))
    escaped = latex_escape_plain(out)
    for sentinel, orig in sentinel_map:
        escaped = escaped.replace(sentinel, orig)
    return fix_unbalanced_braces(escaped)


def cmd_build(args):
    work_dir = Path(args.work_dir).resolve()
    manifest = json.loads((work_dir / "manifest.json").read_text(encoding="utf-8"))
    translations = json.loads(Path(args.translations_json).read_text(encoding="utf-8"))
    mode = args.mode  # 'replace' | 'bilingual'
    fig_mode = getattr(args, "figure_text_mode", None) or manifest.get("figureTextMode") or "keep"

    template_tex = Path(manifest["templatePath"]).read_text(encoding="utf-8")
    if "\\agyrBilingualScope" not in template_tex and "\\begin{document}" in template_tex:
        scope_def = (
            "\\DeclareRobustCommand{\\agyrBilingualScope}"
            "{\\colorlet{darkgray}{zhbilingual}\\colorlet{gray}{zhbilingual}\\colorlet{black}{zhbilingual}"
            "\\def\\normalcolor{\\color{zhbilingual}}\\color{zhbilingual}}\n"
        )
        template_tex = template_tex.replace("\\begin{document}", scope_def + "\\begin{document}", 1)

    src_dir = Path(manifest["srcDir"])
    is_two_col_doc = "\\documentclass[10pt,a4paper,twocolumn]" in template_tex
    out_tex_name = "translated_bilingual.tex" if mode == "bilingual" else "translated_zh.tex"
    out_tex_path = src_dir / out_tex_name

    seg_by_idx = {str(seg["index"]): seg for seg in manifest["segments"]}
    fig_assets = manifest.get("figureAssets") or {}

    def render_seg_pair(seg):
        key = str(seg["index"])
        tr_raw = (translations.get(key) or translations.get(seg["id"]) or "").strip()
        is_plain = bool(seg.get("isPlainText"))
        is_heading = bool(seg.get("isHeading"))
        placeholders = seg.get("placeholders") or []
        if is_plain:
            orig_base = seg.get("maskedText") if placeholders else seg["rawText"]
            orig_safe = render_plain_with_placeholders(orig_base, placeholders)
        else:
            orig_safe = seg["rawText"]
        if not tr_raw:
            return orig_safe, ""
        if is_plain:
            tr_safe = render_plain_with_placeholders(tr_raw, placeholders)
        else:
            tr_safe = unmask_inline_tex_tokens(tr_raw, placeholders, for_heading=is_heading)
        return orig_safe, tr_safe

    # Expand Figure placeholders according to figure_text_mode (keep | annotate | redraw)
    fig_pat = re.compile(r"@@TEX_FIG_START@@([^@]+)@@TEX_FIG_END@@")

    def repl_figure(m):
        fig_id = m.group(1)
        fa = fig_assets.get(fig_id)
        if not fa:
            return ""
        rel_path = fa["origRelPath"]
        w_pt = float(fa.get("widthPt") or 240.0)
        wide = bool(fa.get("wide"))
        labels = fa.get("labels") or []
        legend_items = []

        if fig_mode == "redraw" and labels:
            orig_abs = src_dir / rel_path
            redrawn_rel = rel_path.replace(".png", "_zh.png")
            redrawn_abs = src_dir / redrawn_rel
            enriched = []
            for lbl in labels:
                s_idx = str(lbl["segIndex"])
                zh_txt = (translations.get(s_idx) or translations.get(f"seg_{s_idx}") or "").strip()
                enriched.append({**lbl, "zh": zh_txt})
            fallback = render_redrawn_figure_png(
                orig_abs,
                redrawn_abs,
                float(fa.get("figWidthPt") or w_pt),
                float(fa.get("figHeightPt") or 120.0),
                enriched,
            )
            if redrawn_abs.exists():
                rel_path = redrawn_rel
            legend_items = fallback
        elif fig_mode == "annotate" and labels:
            for lbl in labels:
                s_idx = str(lbl["segIndex"])
                zh_txt = (translations.get(s_idx) or translations.get(f"seg_{s_idx}") or "").strip()
                if zh_txt and zh_txt.lower() != lbl["origText"].lower():
                    legend_items.append({**lbl, "zh": zh_txt})

        legend_tex = ""
        if legend_items:
            pairs = []
            seen_pairs = set()
            for it in legend_items:
                zh = (it.get("zh") or "").strip()
                en = (it.get("origText") or "").strip()
                if not zh or zh.lower() == en.lower():
                    continue
                k = f"{en}=>{zh}"
                if k in seen_pairs:
                    continue
                seen_pairs.add(k)
                pairs.append(f"\\textbf{{{latex_escape_plain(en)}}}~$\\rightarrow$~{latex_escape_plain(zh)}")
                if len(pairs) >= 16:
                    break
            if pairs:
                box_w = "\\textwidth-2em" if (wide and is_two_col_doc) else "\\columnwidth-1.2em"
                pairs_joined = "； ".join(pairs)
                legend_tex = (
                    f"\n\\par\\vspace{{0.2em}}\\noindent\\fcolorbox{{gray!35}}{{gray!6}}{{\\parbox{{\\dimexpr{box_w}}}"
                    f"{{\\scriptsize\\raggedright\\textbf{{图示译注：}}{pairs_joined}}}}}\n"
                )

        img_line = f"\\includegraphics[width={w_pt:.1f}pt,keepaspectratio]{{{rel_path}}}"
        if wide and is_two_col_doc:
            return f"\\begin{{figure*}}[htbp]\n\\centering\n{img_line}{legend_tex}\n\\end{{figure*}}"
        return f"\\begin{{center}}\n{img_line}{legend_tex}\n\\end{{center}}"

    template_tex = fig_pat.sub(repl_figure, template_tex)

    # Expand unified \paragraph{head} + body groups first so bilingual puts English paragraph+title together, followed by Chinese together
    bipara_pat = re.compile(r"@@TEX_BIPARA_START@@(\d+):(\d+):(\*?)\|([^|]*)\|([^@]*)@@TEX_BIPARA_END@@")

    def repl_bipara(m):
        h_idx, b_idx, p_star, outer_open, outer_close = m.groups()
        h_seg = seg_by_idx.get(h_idx)
        b_seg = seg_by_idx.get(b_idx)
        if not h_seg or not b_seg:
            return m.group(0)
        en_h, zh_h = render_seg_pair(h_seg)
        en_b, zh_b = render_seg_pair(b_seg)
        if mode == "bilingual":
            en_block = f"\\paragraph{p_star}{{{en_h}}} {en_b}"
            if zh_h or zh_b:
                zh_title = zh_h or en_h
                zh_body = zh_b or en_b
                zh_block = f"{{\\agyrBilingualScope \\smallskip\\noindent\\textbf{{{zh_title}}}~~{zh_body}}}"
                return f"{outer_open}{en_block}\n\n{zh_block}{outer_close}\n"
            return f"{outer_open}{en_block}{outer_close}"
        zh_title = zh_h or en_h
        zh_body = zh_b or en_b
        return f"{outer_open}\\paragraph{p_star}{{{zh_title}}} {zh_body}{outer_close}"

    template_tex = bipara_pat.sub(repl_bipara, template_tex)

    for seg in manifest["segments"]:
        token = seg["token"]
        if token not in template_tex:
            continue
        is_heading = bool(seg.get("isHeading"))
        kind = seg.get("kind", "body")
        orig_safe, tr_safe = render_seg_pair(seg)

        if not tr_safe:
            replacement = orig_safe
        elif mode == "bilingual":
            if kind == "title":
                replacement = f"{orig_safe}\\\\\n{{\\agyrBilingualScope {tr_safe}}}"
            elif kind == "heading":
                bookmark_plain = re.sub(r"\\[a-zA-Z]+\*?(?:\[[^\]]*\])?", "", tr_safe).replace("{", "").replace("}", "").strip()
                replacement = f"{orig_safe}\\texorpdfstring{{\\protect\\\\{{\\agyrBilingualScope {tr_safe}}}}}{{ ({bookmark_plain})}}"
            elif is_heading:
                replacement = f"{orig_safe} \\quad {{\\agyrBilingualScope {tr_safe}}}"
            else:
                replacement = f"{orig_safe}\n\n{{\\agyrBilingualScope {tr_safe}}}\n"
        else:
            replacement = tr_safe

        template_tex = template_tex.replace(token, replacement, 1)

    out_tex_path.write_text(template_tex, encoding="utf-8")

    # Preserve pre-built bibliography (.bbl / .brf) from original main tex stem when present
    out_stem = out_tex_path.stem
    for bbl_cand in sorted(src_dir.glob("*.bbl")):
        target_bbl = src_dir / f"{out_stem}.bbl"
        if bbl_cand.resolve() != target_bbl.resolve() and not target_bbl.exists():
            shutil.copyfile(bbl_cand, target_bbl)
            break
    for brf_cand in sorted(src_dir.glob("*.brf")):
        target_brf = src_dir / f"{out_stem}.brf"
        if brf_cand.resolve() != target_brf.resolve() and not target_brf.exists():
            shutil.copyfile(brf_cand, target_brf)
            break

    xelatex = find_xelatex()
    if not xelatex:
        raise RuntimeError("未找到 xelatex 可执行文件")

    compile_logs = []
    ok = False
    bib_files = list(src_dir.rglob("*.bib"))
    has_bbl = (src_dir / f"{out_stem}.bbl").exists()

    def run_xelatex(no_pdf, pass_label):
        cmd = [xelatex]
        if no_pdf:
            cmd.append("-no-pdf")
        cmd.extend(["-interaction=nonstopmode", "-file-line-error", out_tex_name])
        p = subprocess.run(
            cmd,
            cwd=str(src_dir),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=240,
        )
        compile_logs.append(f"=== {pass_label} (rc={p.returncode}) ===\n" + (p.stdout or "")[-2000:])
        return p.stdout or ""

    # Pass 1: fast syntax/aux generation skipping slow image embedding (-no-pdf)
    run_xelatex(no_pdf=True, pass_label="Pass 1 (aux)")
    ran_bibtex = False
    if not has_bbl and bib_files:
        bibtex = shutil.which("bibtex")
        if bibtex:
            subprocess.run(
                [bibtex, out_stem],
                cwd=str(src_dir),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=60,
            )
            ran_bibtex = True

    if ran_bibtex:
        run_xelatex(no_pdf=True, pass_label="Pass 2 (bibcite)")
        run_xelatex(no_pdf=False, pass_label="Pass 3 (pdf)")
    else:
        out2 = run_xelatex(no_pdf=False, pass_label="Pass 2 (pdf)")
        if "Rerun to get" in out2:
            run_xelatex(no_pdf=False, pass_label="Pass 3 (rerun pdf)")

    out_pdf_path = out_tex_path.with_suffix(".pdf")
    page_count = 0
    if out_pdf_path.exists() and out_pdf_path.stat().st_size > 1024:
        if fitz is not None:
            try:
                with fitz.open(str(out_pdf_path)) as d:
                    page_count = len(d)
            except Exception:
                page_count = 0
        else:
            page_count = 1
        ok = page_count > 0

    final_pdf = out_pdf_path
    final_tex = out_tex_path
    if ok and args.out_pdf:
        dest_pdf = Path(args.out_pdf).resolve()
        os.makedirs(dest_pdf.parent, exist_ok=True)
        shutil.copyfile(out_pdf_path, dest_pdf)
        final_pdf = dest_pdf
        dest_tex = dest_pdf.with_suffix(".tex")
        shutil.copyfile(out_tex_path, dest_tex)
        final_tex = dest_tex

    print(
        json.dumps(
            {
                "ok": ok,
                "pdfPath": str(final_pdf) if ok else "",
                "texPath": str(final_tex),
                "pageCount": page_count,
                "sourceType": manifest.get("sourceType"),
                "arxivId": manifest.get("arxivId"),
                "figureTextMode": fig_mode,
                "logTail": "\n".join(compile_logs)[-2500:],
            },
            ensure_ascii=True,
        )
    )
    if not ok:
        sys.exit(1)


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(description="PDF Reader Native TeX Reverse & XeLaTeX Compile Pipeline")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_ins = sub.add_parser("inspect")
    p_ins.add_argument("--pdf", required=True)
    p_ins.add_argument("--arxiv-id", default=None)

    p_prep = sub.add_parser("prepare")
    p_prep.add_argument("--pdf", required=True)
    p_prep.add_argument("--work-dir", required=True)
    p_prep.add_argument("--arxiv-id", default=None)
    p_prep.add_argument("--pages", default="all")
    p_prep.add_argument("--figure-text-mode", choices=["keep", "annotate", "redraw"], default="keep")

    p_bld = sub.add_parser("build")
    p_bld.add_argument("--work-dir", required=True)
    p_bld.add_argument("--translations-json", required=True)
    p_bld.add_argument("--mode", choices=["replace", "bilingual"], default="bilingual")
    p_bld.add_argument("--figure-text-mode", choices=["keep", "annotate", "redraw"], default=None)
    p_bld.add_argument("--out-pdf", default=None)

    args = parser.parse_args()
    if args.cmd == "inspect":
        cmd_inspect(args)
    elif args.cmd == "prepare":
        cmd_prepare(args)
    elif args.cmd == "build":
        cmd_build(args)


if __name__ == "__main__":
    main()
