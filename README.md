# Paper Workbench · 论文阅读 + 审阅批注 + 论文手搓工作台

**English** | [中文](#中文)

Three tools in one local app: a **paper reader** that puts the original arXiv PDF side by side with an aligned translation (plus a **paper library** to grade and track what you read), a **review mode** for annotating your own paper's English and Chinese PDFs, and a **hand-rewriting workbench** where you turn an AI-generated draft, sentence by sentence and by your own hand, into writing that sounds like *you*.

- **Paper reading** – enter an arXiv ID (or upload a PDF). The original PDF is rendered untouched on the left, the translation on the right, aligned sentence by sentence or paragraph by paragraph; hover or click to highlight the same sentence on both sides, and switch the PDF between drag and select-text. Translation via any OpenAI-compatible LLM API, DeepL, Google, or your ChatGPT subscription (official *Sign in with ChatGPT*).
- **Paper library** – every paper you've opened on one dashboard: arXiv ID, the conference or journal it appeared in (looked up automatically from arXiv, DBLP and Semantic Scholar), grade (deep read / skim / archive), status (to read / reading / done), tags, notes and translation progress, with search, filters, sorting and card or list view.
- **Review & annotate** – review your own paper like Word's review mode: your LaTeX-compiled English PDF on the left, its Chinese translation PDF on the right, aligned sentence by sentence. Drag-select any text to leave a typed note, then export a self-explaining Markdown "review pack" to hand to the Claude working on your paper. Each recompile is a new round; open notes carry over and show how the sentence changed.
- **Hand-rewriting workbench** – the AI draft stays read-only on the left, your own revision lives on the right. Pick a sentence or a paragraph, rewrite it, see the diff against the AI text, undo anything. Every edit is logged as a trace (before / after / context) you can review or export.
- **Math-aware** – KaTeX rendering for `$…$` / `$$…$$`; formulas are never split and are masked before translation.
- **Private by design** – pure Python standard library + SQLite, no third-party packages, no build step. All data (drafts, edits, API keys, login tokens, PDFs) stays in `data/` on your machine.

![Paper reading: original PDF on the left, aligned translation on the right](docs/screenshots/reading.png)

![Paper library: grades, reading status, venues and tags at a glance](docs/screenshots/library.png)

![Review mode: English PDF and Chinese PDF aligned sentence by sentence, with notes](docs/screenshots/review.png)

![Rewrite workbench: AI draft on the left, your revision on the right](docs/screenshots/workbench.png)

![Sentence-level editing with diff against the AI text and live formula preview](docs/screenshots/workbench-edit.png)

<sub>Screenshots use made-up demo drafts, demo library entries and the public pdf.js sample paper (Gal et al., PLDI 2009) with a hand-written demo translation.</sub>

## Download & run

**Option A – ready-to-run build (no Python needed).** Go to [Releases](../../releases/latest) and download the zip for your system:

| System | File | How to start |
| --- | --- | --- |
| Windows 10/11 (x64) | `PaperWorkbench-windows-x64.zip` | unzip, double-click `PaperWorkbench.exe` |
| macOS (Apple Silicon) | `PaperWorkbench-macos-arm64.zip` | unzip, then in Terminal: `xattr -dr com.apple.quarantine PaperWorkbench && ./PaperWorkbench` |
| macOS (Intel) | – | run from source (Option B) |
| Linux (x64) | `PaperWorkbench-linux-x64.zip` | unzip, `./PaperWorkbench` |

The binaries are not code-signed, so Windows SmartScreen may say "Windows protected your PC" → *More info* → *Run anyway*; macOS needs the `xattr` command above (or right-click → Open). Data is stored in a `data/` folder next to the executable.

**Option B – from source (Python 3.8+).**

```bash
git clone https://github.com/ly-rrrrr/paper-workbench.git
cd paper-workbench
python3 app/server.py          # or: Windows double-click start.bat, macOS double-click start.command, Linux ./start.sh
```

The browser opens `http://127.0.0.1:8765/` automatically (the next free port is used if 8765 is taken). Close the window / press Ctrl+C to stop. Options: `--port 8800`, `--db other.db`, `--export-dir dir`, `--no-browser`.

Translation needs an API key (Settings → 翻译接口) or a ChatGPT sign-in; the rewrite workbench works fully offline. The UI is currently in Chinese.

## Build it yourself

```bash
pip install pyinstaller
pyinstaller --onefile --name PaperWorkbench --paths app --add-data "app/static:static" app/server.py
# → dist/PaperWorkbench(.exe)
```

Publishing a release with a tag like `v0.6.0` runs [`.github/workflows/release.yml`](.github/workflows/release.yml), which builds Windows / macOS / Linux binaries and attaches them to a GitHub Release.

---

<a id="中文"></a>

# 中文说明

三个工具，一个本地应用：

- **论文阅读**：输入 arXiv 编号（或上传 PDF），左边是一个字不改的原版 PDF，右边是逐句对齐的译文，鼠标移到哪句，两边一起高亮；左栏 PDF 可以在“拖动”和“选文字”之间切换。自带**论文库**：分级（精读 / 泛读 / 存档）、阅读状态、自动识别的会议期刊、标签和笔记，一屏总览。
- **审阅批注**：像 Word 审阅一样批注自己的论文。左边是本地编译出的英文 PDF，右边是对应的中文 PDF，逐句对齐；拖选任意文字就能留批注，最后导出一份自带说明的审阅包交给论文项目的 Claude。每次重新编译算一轮，没处理完的批注会带到下一轮，并标出原句改了什么。
- **论文手搓工作台**：左栏 AI 初稿，右栏你的修改稿；逐句或逐段改写，实时看到与 AI 原文的差异，每次修改都会记成一条轨迹，可以回看和导出。

当前版本 **v0.6**：论文阅读（原版 PDF + 逐页译文对照，论文库分级管理）和改写工作台（导入、双栏对照、按句 / 按段改写、撤销、修改轨迹、导出）都可以用。

## 下载与启动

**方式一：直接下载可执行文件（不用装 Python）**。到 [Releases](../../releases/latest) 下载对应系统的压缩包：

- Windows：解压后双击 `PaperWorkbench.exe`。第一次运行如果出现“Windows 已保护你的电脑”，点“更多信息 → 仍要运行”（程序没有做代码签名）。
- macOS：解压后在终端运行 `xattr -dr com.apple.quarantine PaperWorkbench && ./PaperWorkbench`（或右键 → 打开）。目前只提供 Apple 芯片版本，Intel Mac 请用下面的源码方式启动。
- Linux：解压后 `./PaperWorkbench`。

数据存在可执行文件旁边的 `data/` 文件夹里。

**方式二：从源码运行（需要 Python 3.8 以上，不用装任何第三方包）**

- Windows：双击 `start.bat`
- macOS：双击 `start.command`，或终端里 `./start.sh`
- Linux：`./start.sh`
- 或者直接：`python app/server.py`

浏览器会自动打开 `http://127.0.0.1:8765/`（端口被占用时会顺延）。关掉启动窗口就停止。常用参数：`--port 8800`、`--db 其他路径.db`、`--export-dir 其他目录`、`--no-browser`。

**改动存在哪里**：每次“写入右栏”都会马上存进 `data/workbench.db`，**不会改动你导入的原文件**。备份时复制这个文件即可。翻译接口的 Key、ChatGPT 登录凭证、下载的 PDF 也都在 `data/` 里，只在本机，已在 `.gitignore` 中排除。

## 论文阅读

顶栏点“论文阅读”。

- **打开论文**：填 arXiv 编号或链接（`1706.03762`、`arXiv:2305.14314v2`、`https://arxiv.org/abs/…` 都行），会下载原版 PDF 存到 `data/pdfs/`；也可以“上传本地 PDF”。打开过的论文会留在列表里，下次直接接着读。
- **对照**：左栏是原版 PDF 页面（pdf.js 渲染，放在 `app/static/vendor/pdfjs`，离线可用），一个字不改；右栏是这一页的译文，和左边逐页对齐。“按句 / 按段”切换粒度；鼠标移到右栏哪句（段），左边 PDF 上对应位置会盖一层黄色高亮，反过来在 PDF 上移动也一样；单击任意一句（段），两栏对应位置固定高亮（再点一次取消）；双击右栏译文才弹出小卡片，可以重新翻译、修改译文、复制译文。`Alt+↓/↑` 换一句，`Esc` 收起。
- **识别的局限**：句子和段落是从 PDF 文字层按版面推出来的，支持单栏和双栏。跨栏、跨页的句子会出现两块高亮；公式很密的句子高亮可能略有偏差；图里的文字、页眉页脚、脚注、参考文献和首页作者信息不翻译；独立公式不翻译，右栏写“公式，见左侧原文”。扫描版或文字层是乱码的 PDF 没法识别。
- **论文库**：工具栏左边的“论文库”是一个总览面板，所有打开过的论文一屏看完：
  - **顶部统计**：总篇数、阅读进度（待读 / 在读 / 已读）、分级分布、发表情况（会议 / 期刊 / 预印本），点图例直接筛选；
  - **每篇论文**显示 arXiv 编号（点开 arXiv 页面）、被收录的**会议或期刊**（如 NeurIPS 2023、TACL 2020）、年份、作者、标签、笔记或摘要、翻译进度；
  - **会议 / 期刊自动识别**：依次查 arXiv 元数据（journal_ref、作者备注里的 “Accepted at …”）、DBLP、Semantic Scholar，查不到记为预印本；也可以在“⋯”里手动改。联网走设置页的“网络代理”；
  - **分级**：精读 / 泛读 / 存档（再点一次取消）；**阅读状态**：待读 / 在读 / 已读，待读的论文一打开就自动变成在读；
  - **标签和笔记**、**搜索**（标题、作者、arXiv 编号、会议期刊、标签、笔记）、按分级 / 会议期刊 / 标签筛选；按最近打开、最近加入、分级、发表年份、会议期刊、翻译进度或标题排序并分组；卡片和列表两种显示方式。

  ![论文库](docs/screenshots/library.png)

  读论文时页面顶部也能直接改分级和状态。“重新识别原文”会把分级、状态、会议期刊、标签和笔记一起带到新版本。
- **旧论文**：v0.3 时打开的论文（HTML 版）在“打开论文”菜单里点“重新识别原文”，会换成 PDF 对照，已有的译文能对上原句的都会自动保留。
- **公式**：送去翻译前把公式换成占位符，翻译回来再原样换回。
- **翻译接口**（设置页“翻译接口”）：
  - 大模型接口（OpenAI 兼容格式，推荐）：内置 DeepSeek、通义千问、Kimi、智谱、硅基流动、OpenAI、Ollama 预设，填 Key 即可；支持术语表。
  - ChatGPT 订阅：选“ChatGPT 订阅”，点“用 ChatGPT 账号登录”，在 OpenAI 官方页面登录你的 Plus / Pro 账号并同意授权（OpenAI 官方的 Sign in with ChatGPT，面向本机运行的个人项目开放）。翻译用订阅里的额度，不用 API Key；用量在 ChatGPT 的“设置 → Usage”里看。登录凭证存在 `data/chatgpt-auth.json`，只在本机；登录时会在本机 127.0.0.1:1455 临时开一个回调端口（被占用会顺延）。连 OpenAI 同样走上面的“网络代理”设置。
  - DeepL：填 Auth Key。
  - Google 翻译网页接口：不用 Key，但国内网络通常需要代理。
  - 可选译成简体中文、繁体中文、日语、韩语；“同时翻译几段”控制并发。
- 打开新论文后不会自动翻译，点“翻译全文”开始，随时可以停止、继续；“打开论文”菜单里可以导出中英对照 Markdown。
- 数据同样存在 `data/workbench.db`：`documents.kind = 'reading'` 的是阅读的论文，译文在 `units.trans_text`，每句在 PDF 上的位置在 `units.anchor`，分级、状态、标签、笔记、会议期刊在 `documents.grade / status / tags / notes / venue`，不影响改写稿。

## 审阅批注

- **新建审阅**：顶部“审阅批注”→“新建审阅”，选（或拖入）英文 PDF 和中文 PDF。两份都只读取，不会改动原文件。工作台识别两份 PDF 的版面，先按章节标题、再按段落和句子，把中英文一一对齐。
- **对照**：两栏都是原版 PDF，图、公式、版面都保留。鼠标移到任意一句，两栏对应的句子一起高亮；单击一句，另一栏会滚到同一句。英文 PDF 的缩放按钮对两栏同时生效。
- **批注**：在任意一栏拖选文字，弹出批注框：选类型（措辞 / 逻辑 / 术语 / 引用 / 疑问 / 其他），写下疑惑或意见（也可以空着只做标记），`Ctrl+Enter` 保存。批注在页面上画下划线，编号标在页边；另一栏的对应句子用虚线框标出。右侧“批注列表”里可以改说明、改类型，标记“待处理 / 已解决 / 不改了”。
- **导出审阅包**：“导出审阅包”可以复制到剪贴板、保存到 `exports/` 或下载。审阅包是 Markdown，开头写好了给 Claude 的说明，每条批注带着：选中的原文、所在的整句英文、对应的中文、章节和页码、你的批注，以及之前轮次的记录。把它粘贴或上传到 Claude 桌面版的论文项目里，那边就能逐条理解并修改。
- **多轮复审**：Claude 改完、你重新编译并重新翻译后，在“审阅”菜单里点“开始新一轮”，选新的两份 PDF。上一轮还没处理的批注会自动带过来：原句没变、原句改过（可以展开看逐词对比）、找不到原句，三种情况分别标出。旧轮次随时可以在轮次下拉框里回看。
- **共享给老师在线审阅**：工具栏“共享给老师”→“开启在线共享”，会生成一个外网链接（`https://….trycloudflare.com/g/<随机口令>/`）。老师打开看到的就是这套审阅界面：原版中英 PDF、逐句对应的悬停高亮和单击跳转、拖选文字写批注。老师第一次打开时填一个称呼，写的批注直接存进你的工作台，署着老师的名字、用蓝色标出；两边每隔几秒自动刷新，你能看到老师的批注，老师也能看到你的。
  - 安全：主服务仍然只监听本机。共享时另开一个只监听 127.0.0.1 的访客入口，只放行这一份审阅的读取、它的 PDF、写批注以及改删访客自己的批注，你的设置、API key、ChatGPT 登录和其他论文一概看不到。链接带随机口令，点“关闭共享”或关掉工作台就失效，下次开启会换新链接。
  - 外网链接用 Cloudflare 的免费临时隧道 `cloudflared`，不用注册账号，装一次即可：Windows 运行 `winget install --id Cloudflare.cloudflared`，macOS 运行 `brew install cloudflared`，装好后重开工作台。也可以用 cpolar、frp 等其他内网穿透工具，指向弹窗里显示的本机端口。
  - 你的电脑和工作台要一直开着，老师才能访问。
- **离线分享（电脑不能一直开着时）**：工具栏“分享给老师”把这一轮的 PDF 和批注打包成**一个网页（.html）**：每页 PDF 渲染成图片，你的批注高亮在原文上，旁边是按编号排列的批注卡片，可以切换英文稿、中文稿或中英对照，手机上也能看。顶部可以写一段“给老师的话”。
  - 老师在网页里点“写批注”：单击一句选中整句，或按住拖动框选公式、图表等任意区域，写意见、选类型；也可以在你的批注下点“回复”。批注自动存在老师自己的浏览器里。
  - 写完点“交回批注”，生成一个小的 .json 文件（或复制成一段文字）发回给你。你在“审阅 ▾ → 导入老师交回的批注”里选文件或粘贴，老师的批注就出现在那一轮里，蓝色标出、写着老师的称呼，导出审阅包时会标明“来自某老师”。同一份重复导入只会更新，不会重复。
  - 发网页的方式：微信或邮件直接发 .html，双击用浏览器打开，不联网、不需要账号。也可以交给 Claude 发布成 claude.ai 页面，在 Share 里选 “Anyone with the link”，对方不用登录就能打开、写批注（这时“下载”会被拦，老师用“复制批注内容”发回即可；需要 Pro 及以上订阅，单页最大 16 MB）。
- **识别的局限**：和论文阅读一样，句子是从 PDF 文字层推出来的。中文 PDF 需要带文字编码（xelatex / ctex 编译的一般都可以）；扫描版没法识别。对齐靠章节编号和长度，翻译时大段增删的地方可能对不准，不影响在 PDF 上拖选批注。

## 论文手搓工作台

- **导入初稿**：粘贴文字，或选 / 拖入 .txt、.md 文件。空行分段，`#` 开头当标题，```` ``` ```` 和 `$$` 包住的块整段保留不切句。导入后左右两栏完全一致。
- **公式与格式**：`$…$`、`\(…\)` 行内公式和 `$$…$$`、`\[…\]` 独立公式用 KaTeX 渲染（已放在 `app/static/vendor/katex`，离线可用），`**加粗**`、`*斜体*`、`` `代码` `` 也会显示出来。改写框里仍是原始文字，带公式时下方会给出排版预览。切句时不会把公式和加粗内容从中间切开。
- **改标题**：点左栏或右栏的任意章节标题即可改写，同样记入修改轨迹、可撤销；页面左上角点初稿标题可以改初稿名。
- **双栏对照**：每段左右对齐。改过的句子在右栏标绿，左栏对应句加下划线。
- **按句 / 按段选取**：点左栏或右栏任意一句（段），右栏下方展开改写框，实时显示和 AI 原文的差异。按段改写后会按句重新对齐，多出的句子并入最后一句，少了的标为“已删去”。
- **手动改写**：写入、写入并改下一句、恢复 AI 原文、放弃改动；切走时没写入的文字会留作草稿。每句都能看到自己的修改记录，一键“用这版”。
- **撤销**：工具栏“撤销”或 `Ctrl+Z`（不在输入框里时），可以一直往回撤。
- **写作轨迹**：统计改了多少句、整篇改动幅度、平均每次改动，列出每次修改的前后对比，可以跳回原句。
- **导出**：修改稿 Markdown / 纯文本、AI 初稿原文、修改轨迹 JSONL；可以下载，也可以一键保存到 `exports/`。

快捷键：`Ctrl+Enter` 写入，`Ctrl+Shift+Enter` 写入并到下一句，`Alt+↓/↑` 换一句，`Esc` 收起。

## 目录

```
start.bat / start.sh / start.command   启动脚本（Windows / Linux·macOS / macOS 双击）
app/
  server.py              本地服务：Python 标准库 http.server + sqlite3
  reading.py             论文阅读：arXiv 抓取、PDF / LaTeXML 解析、翻译接口
  chatgpt_auth.py        用 ChatGPT 账号登录（OAuth + PKCE）
  review.py              审阅批注：轮次、批注、审阅包
  guest.py               共享给老师：带口令的访客入口 + cloudflared 临时隧道
  static/share/viewer.html  “分享给老师”导出页的模板（自带查看器和老师批注）
  static/                页面（index.html、style.css、app.js 改写、read.js 阅读、review.js 审阅、pdflayout.js 版面识别、align.js 中英对齐；无框架无构建）
  static/vendor/         KaTeX、pdf.js（离线使用，各自的许可证在对应目录）
data/                    本地数据（首次启动时生成，不进 git）
exports/                 “保存到 exports 文件夹”的输出
docs/screenshots/        截图
.github/workflows/       打包并发布 Windows / macOS / Linux 可执行文件
```

## 自己打包

```bash
pip install pyinstaller
pyinstaller --onefile --name PaperWorkbench --paths app --add-data "app/static:static" app/server.py
```

在 GitHub 上发布一个 `v*` 标签的 Release（如 `v0.6.0`）会自动在 GitHub Actions 上打出三个系统的版本并挂到这个 Release 上。

## 许可证

MIT，见 [LICENSE](LICENSE)。`app/static/vendor/` 下的 KaTeX（MIT）和 pdf.js（Apache-2.0）遵循各自的许可证。
