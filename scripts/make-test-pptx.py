"""生成一个用于端到端测试的 PPTX。

刻意覆盖这几种情况：
  - 纯文本要点页
  - 带表格的页（测试原生图表类内容的渲染还原）
  - 带演讲者备注的页（PDF 转换会丢掉备注，验证我们的补救路径）
  - 含公式文字的页

用法：
    python scripts/make-test-pptx.py <输出路径>
"""
import sys
import os

from pptx import Presentation
from pptx.util import Inches

out = sys.argv[1] if len(sys.argv) > 1 else "tmp/test-deck.pptx"
os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)

prs = Presentation()

# ── 第 1 页：标题页
slide = prs.slides.add_slide(prs.slide_layouts[0])
slide.shapes.title.text = "Convolutional Neural Networks"
slide.placeholders[1].text = "Lecture 3 — Feature extraction and weight sharing"

# ── 第 2 页：要点列表
slide = prs.slides.add_slide(prs.slide_layouts[1])
slide.shapes.title.text = "Key Ideas"
tf = slide.placeholders[1].text_frame
tf.text = "Local receptive fields"
for line in (
    "Weight sharing dramatically reduces the parameter count",
    "Pooling provides a degree of translation invariance",
    "Depth lets the network build increasingly abstract features",
):
    p = tf.add_paragraph()
    p.text = line
    p.level = 1

# ── 第 3 页：表格（PowerPoint 原生表格，不是图片 —— 专门用来验证渲染还原）
slide = prs.slides.add_slide(prs.slide_layouts[5])
slide.shapes.title.text = "Layer Comparison"
rows, cols = 4, 3
table = slide.shapes.add_table(
    rows, cols, Inches(1), Inches(2), Inches(8), Inches(2)
).table
data = [
    ["Layer", "Parameters", "Output size"],
    ["Conv 3x3x16", "448", "64 x 64 x 16"],
    ["MaxPool 2x2", "0", "32 x 32 x 16"],
    ["Fully connected", "8.4M", "512"],
]
for r in range(rows):
    for c in range(cols):
        table.cell(r, c).text = data[r][c]

# ── 第 4 页：带演讲者备注
slide = prs.slides.add_slide(prs.slide_layouts[1])
slide.shapes.title.text = "Backpropagation"
slide.placeholders[1].text = "Gradients flow backwards through the chain rule."
slide.notes_slide.notes_text_frame.text = (
    "Mention that the transpose is needed to align matrix dimensions. "
    "Students usually confuse this with the Jacobian."
)

# ── 第 5 页：公式文字
slide = prs.slides.add_slide(prs.slide_layouts[1])
slide.shapes.title.text = "Forward Pass"
tf = slide.placeholders[1].text_frame
tf.text = "y[i][j] = sum over m,n of w[m][n] * x[i+m][j+n]"
p = tf.add_paragraph()
p.text = "The bias term b is added after the convolution, before the activation."
p.level = 0

prs.save(out)
print(f"已生成测试 PPTX：{out}（{len(prs.slides)} 页）")
