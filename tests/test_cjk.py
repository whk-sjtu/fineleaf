from contextlib import redirect_stderr
from io import StringIO
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src/cli"))
import fineleaf
from latex_parser import build, load_config

try:
    import pymupdf as fitz
    from pdf_map import build_map, caption_match
except ImportError:
    fitz = None


class ChinesePaperTests(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.tex = self.root / "paper.tex"
        self.config = load_config(self.root / "paper.config.json", tex=self.tex)

    def test_chapter_headings_wrappers_and_bilingual_front_matter(self):
        self.tex.write_text(r"""
\documentclass{ctexbook}
\usepackage{CJKutf8}
\begin{document}
\begin{CJK}{UTF8}{gbsn}
\begin{abstract}中文摘要。\end{abstract}
\keywords{字体，排版}
\begin{abstract}English abstract.\end{abstract}
\chapter{研究背景}\section{引言}\subsection{材料}
\setCJKmainfont[BoldFont=secret]{ExampleFont}正文。
\section*{实验方法}\section*{实验结果}\section*{实验方法}
\chapter{后续工作}\section{讨论}
\end{CJK}
\end{document}""")
        paper, warnings = build(self.config)
        self.assertFalse(warnings)
        self.assertEqual(paper["defaultLang"], "zh-CN")
        headings = [b for b in paper["blocks"] if "plain_title" in b]
        self.assertEqual([(b["type"], b["number"]) for b in headings[:3]],
                         [("section", "1"), ("subsection", "1.1"), ("subsubsection", "1.1.1")])
        self.assertEqual(headings[-1]["number"], "2.1")
        self.assertEqual(len({b["id"] for b in headings}), len(headings))
        self.assertTrue(all(re.fullmatch(r"[A-Za-z0-9.-]+", b["id"]) for b in headings))
        self.assertTrue(headings[5]["id"].startswith(headings[3]["id"] + "-"))
        self.assertEqual([b["html"] for b in paper["blocks"] if "html" in b],
                         ["中文摘要。", "字体，排版", "English abstract.", "正文。"])
        self.assertEqual(build(self.config)[0], paper)

    def test_chinese_graphic_names_survive_reordering_and_relocation(self):
        names = ["结果/测量.svg", "草稿/测量.svg", "图.版本.svg", "ascii.svg"]
        published = {}
        for i, order in enumerate((names, list(reversed(names)))):
            directory = self.root / str(i)
            directory.mkdir()
            figures = []
            for name in order:
                path = directory / name
                path.parent.mkdir(exist_ok=True)
                path.write_text('<svg xmlns="http://www.w3.org/2000/svg"/>')
                figures.append(r"\begin{figure}\includegraphics{" + name + r"}\caption{" + name + r"}\end{figure}")
            tex = directory / "paper.tex"
            tex.write_text(r"\begin{document}" + "".join(figures) + r"\end{document}")
            paper, warnings = build(load_config(directory / "paper.config.json", tex=tex))
            self.assertFalse(warnings)
            assets = {b["caption"]: b["src"] for b in paper["blocks"]}
            self.assertEqual(len(set(assets.values())), len(names))
            self.assertTrue(all(re.fullmatch(r"figures/[\w-][\w.-]*\.svg", src, re.ASCII) for src in assets.values()))
            self.assertEqual(assets["ascii.svg"], "figures/ascii.svg")
            if published:
                self.assertEqual(assets, published)
            published = assets

    def test_auto_recovers_from_cjk_conversion_error_only_when_requested(self):
        self.tex.write_text(r"\documentclass{ctexrep}\begin{document}\chapter{方法}正文\end{document}")
        with patch.object(fineleaf.latexml_adapter, "find_binary", return_value="oxide"), \
                patch.object(fineleaf.latexml_adapter, "build", side_effect=ValueError("fontset unavailable")), \
                redirect_stderr(StringIO()) as diagnostics:
            self.assertEqual(fineleaf.build_paper(self.config)["blocks"][0]["title"], "方法")
            self.assertIn("fontset unavailable", diagnostics.getvalue())
            with self.assertRaisesRegex(ValueError, "fontset unavailable"):
                fineleaf.build_paper({**self.config, "parser": "latexml"})

    def test_auto_recovers_when_a_local_class_loads_ctex(self):
        self.tex.write_text(r"\documentclass{thesis}\begin{document}\chapter{背景}正文\end{document}")
        (self.root / "thesis.cls").write_text(r"\LoadClass{ctexrep}")
        with patch.object(fineleaf.latexml_adapter, "find_binary", return_value="oxide"), \
                patch.object(fineleaf.latexml_adapter, "convert",
                             side_effect=lambda *args: args[-1].append("TeX conversion: Error: CTeX fontset")), \
                redirect_stderr(StringIO()):
            self.assertEqual(fineleaf.build_paper(self.config)["blocks"][0]["title"], "背景")

    @unittest.skipUnless(fitz, "PyMuPDF required")
    def test_caption_numbers(self):
        for label, number, caption in [("图１．１：模型", "1.1", "模型"), ("图 1-1　实验", "1-1", "实验"),
                                       ("表2.1精度", "2.1", "精度"), ("表 1：测量", "1", "测量")]:
            self.assertEqual(caption_match(label).groups()[1:], (number, caption))

    @unittest.skipUnless(fitz, "PyMuPDF required")
    def test_wrapped_prose_across_columns_and_pages(self):
        lines = ["左栏从这里开始介绍我们的实验方法", "我们根据计算结果调整段落的排列顺序",
                 "右栏首先列出不同条件下的测量结果", "这个段落将延续到下一页并且保留原文",
                 "下一页左上角接着说明参数的选取依据", "本次实验统计了所有样本中的错误数量",
                 "最后一栏给出了详细的分析和解释", "全文以读者能够复现的方法作为结论"]
        with fitz.open() as doc:
            for page_index in (0, 1):
                page = doc.new_page(width=600, height=700)
                for col in (0, 1):
                    for row in (0, 1):
                        i = page_index * 4 + col * 2 + row
                        page.insert_text((42 + 300 * col, 110 + 16 * row), lines[i], fontname="china-s", fontsize=10)
            pdf = doc.tobytes()
        # A small source edit forces fuzzy alignment on a continuous string.
        passage = "".join(lines[1:5]).replace("调整段落", "调整文章段落")
        blocks = [{"type": "paragraph", "id": str(i), "html": text} for i, text in
                  enumerate([lines[0], passage, "".join(lines[5:])])]
        mapping = build_map(pdf, {"blocks": blocks})
        self.assertEqual(mapping["unmatched"], [])
        self.assertEqual(mapping["columns"], [2, 2])
        regions = mapping["blocks"]["1"]["regions"]
        self.assertEqual([r["page"] for r in regions], [1, 1, 2])
        self.assertLess(regions[0]["rect"][2], 0.5)
        self.assertGreater(regions[1]["rect"][0], 0.5)
        self.assertLess(regions[2]["rect"][2], 0.5)

    @unittest.skipUnless(fitz and shutil.which("xelatex") and shutil.which("kpsewhich"), "XeLaTeX and PyMuPDF required")
    def test_compiled_single_and_double_column_papers(self):
        for resource in ["ctexart.cls", "FandolSong-Regular.otf"]:
            if subprocess.run(["kpsewhich", resource], capture_output=True).returncode:
                self.skipTest(resource + " required")
        for i, name in enumerate(("模型架构", "实验结果")):
            with fitz.open() as doc:
                page = doc.new_page(width=200, height=70)
                page.draw_rect((1, 1, 199, 69), fill=(0.2, i / 2, 0.6))
                doc.save(self.root / (name + ".pdf"))
        template = (ROOT / "tests/fixtures/chinese-paper.tex").read_text()
        for columns in (1, 2):
            with self.subTest(columns=columns):
                source = template if columns == 1 else template.replace("[fontset=", "[twocolumn,fontset=")
                self.tex.write_text(source)
                result = subprocess.run(["xelatex", "-no-shell-escape", "-interaction=nonstopmode",
                                         "-halt-on-error", self.tex.name], cwd=self.root, capture_output=True)
                self.assertEqual(result.returncode, 0, result.stdout.decode(errors="replace")[-2000:])
                paper, warnings = build(self.config)
                self.assertEqual(warnings, [])
                self.assertTrue(any("检索程序需要保留" in b.get("html", "") for b in paper["blocks"]))
                images = [b["src"] for b in paper["blocks"] if b["type"] == "figure"]
                self.assertEqual(len(set(images)), 2)
                self.assertTrue(all(re.fullmatch(r"figures/[\w-]+\.png", src, re.ASCII) for src in images))
                data = [(self.config["out"].parent / src).read_bytes() for src in images]
                self.assertNotEqual(*data)
                mapping = build_map(self.tex.with_suffix(".pdf").read_bytes(), paper)
                self.assertIn(columns, mapping["columns"])
                self.assertEqual(mapping["unmatched"], [])
