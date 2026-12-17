---
name: pptx
description: "Load when reading PPTX files, creating or editing PowerPoint presentations, or when guidance is needed on reader limitations."
---

## Reading PowerPoint files

Call the `read_pptx` tool with the exact file path:

```json
{"file_path": "/workspace/inbox/presentation.pptx"}
```

The tool reads the whole presentation and returns Markdown with the total slide
count, numbered slides, titles, body text, and tables. Use the slide headings to
locate content relevant to the question.

- Uploaded files are under `/workspace/inbox/`; project files are under `/workspace/`.
- The tool accepts only `file_path`; it does not offer slide-range or metadata-only options.
- Do not use the built-in `read` tool on the PPTX binary.
- If the output is truncated, do not claim to have read the complete presentation.
- If extraction fails, report the error rather than guessing content.

## Creating or editing presentations

`python-pptx` (`import pptx`) is preinstalled in `python3`; do not install it or another
PowerPoint library. Write a script that builds the presentation and saves it at its final
`/workspace/...` path:

```python
from pptx import Presentation

presentation = Presentation()
slide = presentation.slides.add_slide(presentation.slide_layouts[1])  # Title and content
slide.shapes.title.text = "季度总结"
slide.placeholders[1].text_frame.text = "本季度重点工作进展"
presentation.save("/workspace/季度总结.pptx")
```

- Write real PowerPoint files with `python-pptx`; text or Markdown saved under a `.pptx` name is not a presentation.
- Pictures must be files in the workspace (`slide.shapes.add_picture(path, left, top, width=...)`).
- Before reporting success, call `read_pptx` on the saved file and check the slide count,
  titles and key text. Without a display you cannot see the visual layout; say so if the
  user asked about appearance.
