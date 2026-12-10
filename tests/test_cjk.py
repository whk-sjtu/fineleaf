from contextlib import redirect_stderr
from io import StringIO
from pathlib import Path
import re
import shutil
import subprocess
import sys
import unicodedata
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src/cli"))
import fineleaf
from latex_parser import Parser, build, load_config, slugify

try:
    import pymupdf as fitz
    from pdf_map import build_map, caption_match, caption_score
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

    def test_font_options_and_source_line_breaks(self):
        self.tex.write_text(r"""
\documentclass{article}\usepackage{ctex}\title{A bilingual report}
\begin{document}
\setCJKfamilyfont{zhsong}[BoldFont=X]{SimSun}\CJKfamily{zhsong}甲。
\ctexset{section={format=\Large}}\xeCJKsetup{PunctStyle=plain}\songti\heiti\kaishu\fangsong
\textbf{粗}
体）”
《中文书》
（引言）
正文。
\end{document}""")
        paper, _ = build(self.config)
        self.assertEqual(paper["language"], "zh-CN")
        self.assertEqual(paper["blocks"][0]["html"], "甲。<strong>粗</strong>体）”《中文书》（引言）正文。")
        self.assertEqual(slugify("ＡＢＣ"), "abc")

    def test_line_breaks_use_visible_text_around_inline_commands(self):
        self.tex.write_text(r"""
\documentclass{ctexart}\begin{document}
甲乙
\textbf{丙}丁
\emph{戊}
己。
\textbf{粗}

使用
\textbf{Python}
实现。

文献
\cite{paper}。
\begin{thebibliography}{9}\bibitem{paper}参考条目。\end{thebibliography}
\end{document}""")
        paper, _ = build(self.config)
        first, mixed, citation = [b["html"] for b in paper["blocks"] if b["type"] == "paragraph"]
        self.assertEqual(first, "甲乙<strong>丙</strong>丁<em>戊</em>己。<strong>粗</strong>")
        self.assertEqual(mixed, "使用 <strong>Python</strong> 实现。")
        self.assertTrue(citation.startswith('文献<span class="cite-group">'))

    def test_english_report_keeps_builtin_block_ids(self):
        self.tex.write_text(r"\documentclass{report}\title{Book}\begin{document}"
                            r"\chapter{Methods}\section{Inputs}Text.\end{document}")
        paper, _ = build(self.config)
        self.assertEqual([b["id"] for b in paper["blocks"]], ["p-front-1", "sec-1", "p-sec-1-1"])
        self.assertEqual(paper["defaultLang"], "en")

    @unittest.skipUnless(fineleaf.latexml_adapter.find_binary(), "LaTeXML-oxide required")
    def test_english_report_keeps_latexml_block_ids(self):
        self.tex.write_text(r"\documentclass{report}\title{Book}\begin{document}\maketitle"
                            r"\chapter{Methods}\section{Inputs}Text.\end{document}")
        paper, _ = fineleaf.latexml_adapter.build(self.config, fineleaf.latexml_adapter.find_binary())
        self.assertEqual([b["id"] for b in paper["blocks"]], ["sec-1", "sec-1.1", "p-sec-1.1-1"])

    def test_language_hints_and_chapter_depth_in_both_backends(self):
        adapter = fineleaf.latexml_adapter
        markup = ('<article class="ltx_document"><h1 class="ltx_title_document">English title</h1>'
                  '<section class="ltx_chapter"><h2 class="ltx_title ltx_title_chapter">背景</h2>'
                  '<section class="ltx_section"><h3 class="ltx_title ltx_title_section">方法</h3>'
                  '</section></section></article>')
        for cls, package in [("ctexbook", ""), ("report", "ctex"), ("book", "CJKutf8")]:
            with self.subTest(cls=cls, package=package):
                declaration = r"\usepackage{" + package + "}" if package else ""
                self.tex.write_text(r"\documentclass{" + cls + "}" + declaration + r"\title{English title}"
                                    r"\begin{document}\chapter{背景}\section{方法}\end{document}")
                xml = self.root / "paper.xml"
                xml.write_text(f'<?latexml class="{cls}"?><?latexml package="{package}"?><document/>')
                _, _, _, packages = adapter.source_index(xml)
                converted = adapter.Adapter(self.config, self.root).render(markup, packages)
                for paper in (build(self.config)[0], converted):
                    self.assertEqual(paper["language"], "zh-CN")
                    self.assertEqual([b["type"] for b in paper["blocks"]], ["section", "subsection"])

    def test_chinese_graphic_names_survive_reordering_and_relocation(self):
        names = ["模型/café图.svg", "a" * 220 + "图图.svg", "结果/测量.svg", "草稿/测量.svg", "图.版本.svg", "ascii.svg"]
        published = {}
        for i, order in enumerate((names, list(reversed(names)))):
            directory = self.root / str(i)
            directory.mkdir()
            figures = []
            for name in order:
                spelling = unicodedata.normalize("NFD" if i else "NFC", name)
                path = directory / spelling
                path.parent.mkdir(exist_ok=True)
                path.write_text('<svg xmlns="http://www.w3.org/2000/svg"/>')
                figures.append(r"\begin{figure}\includegraphics{" + spelling + r"}\caption{" + name + r"}\end{figure}")
            tex = directory / "paper.tex"
            tex.write_text(r"\begin{document}" + "".join(figures) + r"\end{document}")
            paper, warnings = build(load_config(directory / "paper.config.json", tex=tex))
            self.assertFalse(warnings)
            assets = {b["caption"]: b["src"] for b in paper["blocks"]}
            self.assertEqual(len(set(assets.values())), len(names))
            self.assertTrue(all(re.fullmatch(r"figures/[\w-][\w.-]*\.svg", src, re.ASCII) for src in assets.values()))
            self.assertTrue(all(len(Path(src).name) <= 255 for src in assets.values()))
            self.assertEqual(assets["ascii.svg"], "figures/ascii.svg")
            if published:
                self.assertEqual(assets, published)
            published = assets

    @unittest.skipUnless(fitz, "PyMuPDF required")
    def test_clips_and_ascii_name_collision_preserve_both_assets(self):
        with fitz.open() as doc:
            page = doc.new_page(width=100, height=60)
            page.draw_rect((0, 0, 100, 60), fill=(1, 0, 0))
            doc.save(self.root / "模型.pdf")
        output = self.config["figures_dir"]
        parser = Parser(self.config, self.tex, "", output, [], None, None)
        figure = parser.figure_asset("模型.pdf", "")
        name = Path(figure["src"]).name
        original = (output / name).read_bytes()
        clipped = parser.figure_asset("模型.pdf", "trim=10 0 10 0,clip")
        self.assertLess(clipped["width"], figure["width"])
        self.assertEqual(parser.figure_asset("模型.pdf", ""), figure)
        (self.root / name).write_bytes((output / Path(clipped["src"]).name).read_bytes())
        other = parser.figure_asset(name, "")
        self.assertEqual(len({asset["src"] for asset in (figure, clipped, other)}), 3)
        self.assertEqual((output / name).read_bytes(), original)
        self.assertEqual((output / Path(other["src"]).name).read_bytes(), (self.root / name).read_bytes())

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
        self.assertIsNone(caption_score(caption_match("表 2 列出了所有测量值"), ""))
        self.assertEqual(caption_score(caption_match("表 2"), ""), 0)

    @unittest.skipUnless(fitz, "PyMuPDF required")
    def test_single_column_table_and_figure_reference_in_prose(self):
        prose = "图 3 所示的结果来自另外一组实验。"
        wide = "本节说明测量方法并报告各项实验结果，随后讨论对应的误差来源。"
        with fitz.open() as doc:
            page = doc.new_page(width=600, height=700)
            for y, line in [(90, wide), (110, wide), (130, prose), (160, "表1：测量结果")]:
                page.insert_text((100, y), line, fontsize=11, fontname="china-s")
            for y in (170, 225):
                page.draw_line((95, y), (470, y))
            for x, y, line in [(105, 185, "样本"), (330, 185, "实验结果"),
                               (105, 208, "图 3 所示"), (330, 208, "测试组记录的平均数")]:
                page.insert_text((x, y), line, fontsize=11, fontname="china-s")
            pdf = doc.tobytes()
        table = {"id": "t", "type": "table", "number": "1", "caption": "测量结果",
                 "html": "<table><tr><td>样本</td><td>实验结果</td></tr>"
                         "<tr><td>图 3 所示</td><td>测试组记录的平均数</td></tr></table>"}
        blocks = [{"id": "p", "type": "paragraph", "html": prose}, table,
                  {"id": "f", "type": "figure", "number": "3", "caption": "模型结构"}]
        mapping = build_map(pdf, {"blocks": blocks})
        self.assertEqual(mapping["columns"], [1])
        self.assertEqual([item["id"] for item in mapping["unmatched"]], ["f"])
        rect = mapping["blocks"]["t"]["regions"][0]["rect"]
        self.assertAlmostEqual(rect[2], 470 / 600, places=4)
        self.assertAlmostEqual(rect[3], 225 / 700, places=4)
        self.assertEqual(caption_match("Figure 1-2 methods").groups(), ("Figure", "1", "2 methods"))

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
