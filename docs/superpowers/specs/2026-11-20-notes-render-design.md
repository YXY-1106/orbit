# 笔记模块 · Markdown 渲染补齐（P0 + P1）

日期：2026-11-20 · 前置：`2026-11-20-notes-module-design.md`

## 背景与问题

实测发现笔记模块有 5 个渲染缺陷，另有一处连带问题：

| # | 问题 | 根因 |
| --- | --- | --- |
| 1 | 图片不显示 | 开发模式页面来自 `http://localhost:5173`，Chromium 禁止 http 页面加载 `file://` 子资源；分屏预览里 markdown-it 输出的相对 `<img src="attachments/...">` 相对 index.html 解析必 404 |
| 2 | 内嵌 HTML 不渲染 | `livePreview.ts` 只有标题/强调 + 几条行级正则，没有 HTML 渲染通道 |
| 3 | 手写目录锚点点击不跳转 | `jumpToHeading` 按「标题原文相等」匹配，而 Typora/GitHub 生成的是 slug（去标点、小写、空格转 `-`）；分屏预览内的 `<a href="#…">` 无点击处理 |
| 4 | 点文件树里的 PDF 无反应 | `activateNode` 对非 `.md` 直接 return，只在树里显示 |
| 5 | Mermaid 不渲染 | 无 mermaid 依赖，实时预览连代码围栏都不渲染 |
| 6 | 代码围栏不渲染 | 同上：`livePreview.ts` 无 FencedCode 分支 |

## 设计决策

1. **渲染分工：双管齐下**。实时预览（CM6 装饰）负责就地渲染局部元素；分屏右侧（markdown-it）负责整篇完整渲染。两套实现分开维护，互不依赖。
2. **资源统一走自定义协议**。图片、PDF、Mermaid 之外的本地资源都通过 `orbit-asset://` 取，开发与生产一致。
3. **PDF/图片用独立只读标签页**，不再在 Markdown 里内嵌 iframe。
4. **本轮范围 P0 + P1**；KaTeX、Callout、Tag、块引用、导出、查找替换留 P2。

## 1. 资源通道 `orbit-asset://`

主进程 `src/main/assets.ts`：

- `protocol.registerSchemesAsPrivileged([{ scheme: 'orbit-asset', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }])`，在 app ready 之前执行（模块顶层副作用）。
- `app.whenReady()` 时 `protocol.handle('orbit-asset', handler)`。
- URL 形状：`orbit-asset://asset?src=<目标>&base=<笔记目录>`；两者都 `encodeURIComponent`。
- 解析顺序（**三级回退**，兼容不同工具的附件习惯）：
  1. `base/src`
  2. `src`（工作区相对）
  3. basename 全库唯一命中（懒建索引，换工作区即失效）
- 校验：结果必须在工作区根内；首段不得是 `.orbit / .git / node_modules`。
- 响应：`net.fetch(pathToFileURL(abs))` 取流，再包一层 `Response` 补 `Content-Type`（按扩展名）与 `Content-Length`，转发 `Range` 头，让 Chromium 内置 PDF 阅读器可以分批取页。

渲染进程 `src/renderer/src/editor/assets.ts`：`orbitUrl(target, baseDir?)` 生成 URL；`parseImageSize()` 解析 `=300x` / `|300`。

## 2. 实时预览扩展（`livePreview.ts`）

沿用「块级 StateField + `touches()` 光标回源码」：

| 元素 | 做法 |
| --- | --- |
| `FencedCode` | 块级 widget；`mermaid` → MermaidWidget，其它 → 代码块（highlight.js） |
| `HTMLBlock` | 块级 widget，`innerHTML = sanitize(raw)` |
| 行内 `<span…>…</span>`、`<br>` | 行内 replace widget（列表项里的 `<span style>` 走这条），光标进入回源码 |
| 图片 | src 改用 `orbitUrl`；新增 `![](x.png =300x)` 与 `![[x.png\|300]]` 尺寸 |
| PDF 卡片 | 按钮由「预览(内嵌 iframe)」改为「打开」→ 调 `onOpenFile` 跳独立标签 |

行内 HTML 只处理单行内成对标签与常见空标签，跨行的复杂块交给 `HTMLBlock`。

## 3. 分屏渲染管线（`editor/markdownPipeline.ts`）

markdown-it + `html: true` + `linkify`，插件：

- 自写 heading 锚点：`id = slugify(text)`（与大纲共用同一函数）
- `markdown-it-task-lists`、`markdown-it-footnote`
- 图片规则：src 改写为 `orbitUrl`，并处理尺寸语法
- 自写 mermaid 围栏规则：输出 `<div class="md-mermaid" data-src="…">` 占位，渲染后替换
- `highlight.js` 代码高亮

`MarkdownEditor.vue` 渲染完成后：`nextTick` 里把占位 div 换成 SVG；容器上挂点击委托（锚点 / http(s) / 相对 `.md` / 图片打开标签）。

## 4. 锚点跳转（`editor/slug.ts`）

- `slugify(text)`：NFKC → 小写 → 去标点（`、，。：；？！“”‘’（）《》【】…` 及 ASCII 标点）→ 空白转 `-` → 合并连续 `-`。
- `normalizeKey(text)`：去全部空白与标点后小写，用于宽松匹配。
- `parseOutline` 每项增加 `slug` / `key`。
- `jumpToHeading`：精确 slug → 宽松 key → `decodeURIComponent` 重试 → 包含兜底。

## 5. 文件查看标签页

- `NoteTab` 增加 `kind: 'note' | 'file'`；file 标签不进 `docs` / `editorStates` / 草稿 / 自动保存 / 大纲 / 反链。
- `activateNode`：`.md` → 笔记；`.pdf/.png/.jpg/.jpeg/.gif/.webp/.svg` → 只读标签；其它 → 「用系统程序打开」。
- `components/FileViewer.vue`：PDF 用 `<embed type="application/pdf">` 全高；图片适配 / 1:1 切换；未知类型给按钮。
- 新增 IPC `notes:openPath`（`shell.openPath`，限工作区内）。
- 状态栏在 file 标签显示「只读」。

## 6. HTML 净化（`editor/sanitize.ts`）

删 `<script>`，删 `on*` 属性，清空 `javascript:` 链接；保留 `style/class`（用户就是要 `color:red`）；`iframe` 仅允许 http(s) 与 `orbit-asset`。本地笔记只防误伤，不做严格沙箱。

## 改动清单

- 主进程：`main/assets.ts`(新)、`main/index.ts`、`main/notes.ts`、`preload/index.ts`、`shared/types.ts`
- 渲染：`editor/assets.ts`(新)、`editor/slug.ts`(新)、`editor/sanitize.ts`(新)、`editor/mermaidRender.ts`(新)、`editor/markdownPipeline.ts`(新)、`editor/livePreview.ts`、`components/MarkdownEditor.vue`、`components/FileViewer.vue`(新)、`views/NotesView.vue`、`stores/notes.ts`
- 依赖：`mermaid`、`highlight.js`、`markdown-it-task-lists`、`markdown-it-footnote`

## 验证

1. 造临时工作区：`chapter01/notes.md`（含截图里的 HTML 列表、手写 TOC）+ `attachments/chapter01/中文名.png` + `x.pdf` + mermaid + 代码块 + 任务列表 + 脚注。
2. `npm run typecheck`、`npm run build` 通过。
3. `npm run dev` 实机逐项确认：图片、HTML 上色、TOC 跳转、PDF 翻页、mermaid 出图、代码高亮、任务列表、脚注。
4. 回归：自动保存、草稿恢复、双链、大纲、外部改动同步、表格点击回源。

## 不做（P2）

KaTeX、Callout、Tag、块引用、导出 PDF/HTML、查找替换、拼写检查、图片灯箱、代码块复制按钮、深色主题 Mermaid。

---

# 追加：P2 补齐（同日第二轮）

用户确认「把剩下几项也开发完」，范围与结论：

| 能力 | 实现位置 | 说明 |
| --- | --- | --- |
| 代码块底色 | `styles/tokens.css` | 覆盖 highlight.js 主题自带的白底，去掉"灰底包白底"的双层效果 |
| 代码块复制按钮 | `livePreview.ts`（`.cm-lp-copy`）、`markdownPipeline.ts`（`.md-copy`） | 悬停出现，点击写入剪贴板并回显「已复制」 |
| 图片灯箱 | `ImageWidget` + `MarkdownEditor` 的 `.zoom-mask` | 实时预览 **双击**放大，分屏预览单击放大；单击实时预览仍是进语法编辑 |
| 查找替换 | CM6 `basicSetup` 自带 `search` + `searchKeymap` | 只需把面板样式对齐界面，Ctrl+F 可用 |
| 拼写检查 | `main/window.ts` | `spellcheck: true` + 右键拼写建议菜单（中文不参与） |
| KaTeX 公式 | `editor/math.ts` + 管线 `math_inline` / `math_block` + 实时预览两个 widget | `$…$`、`$$…$$`；`$5 到 $6` 这类金额不误判 |
| Callout | 管线 core rule 给 blockquote 打 meta；实时预览按行加色块 | `> [!note] 标题`，支持 note/info/tip/success/warning/caution/danger/error/bug |
| 标签 | 管线 `md_tag` 行内规则；实时预览 `data-tag` 胶囊 | 点击打开全文搜索并预填 `#tag`（`Palette` 新增 `initialQuery`） |
| 块引用 | `livePreview` 隐藏 `^id`；`NotesView.jumpToBlock` | 只做局部链接 `[[笔记#^id]]` 跳转，**不做** `![[笔记#^id]]` 内嵌 |
| 导出 PDF | `editor/exportHtml.ts` + `main/notes.ts:exportPdf` | 正文渲染成独立 HTML（含 Mermaid SVG）→ 隐藏窗口 `printToPDF` → 保存对话框 |

## 关键取舍

- **PDF 只导出正文**：独立 HTML 走隐藏窗口打印，不打印侧栏/标题栏；图片仍用 `orbit-asset://`（协议在打印窗口同样可用），因此不需要把图片转 base64。
- **KaTeX 字体**：打印窗口里没有 KaTeX 字体文件，公式会退化成系统字体。可读但不完美，需要时再补字体内联。
- **拼写检查只对英文有效**：Chromium 拼写器没有中文词典。
- **块引用只跳转不内嵌**：内嵌需要跨文件读取、缓存与外部改动重渲染，留待后续。
- **双链整段捕获**：`[[笔记]]`、`[[笔记|别名]]`、`[[笔记#^块id]]` 都能带完整目标；别名只影响显示。

## 验证

- `vue-tsc` 无错误、`electron-vite build` 通过。
- 管线断言（Node + esbuild，DOM 用替身）：Callout / 普通引用 / 行内公式 / 块级公式 / 金额不误判 / 标签 / 代码块复制 / Mermaid 占位 / 标题锚点 / 任务列表 / 脚注 —— 11/11 通过。
- 实时预览、PDF 导出、拼写菜单需要实机点一遍（主进程改动需重启 dev）。

---

# 追加：A 方案（实时预览排版对齐阅读模式）

## 问题

实时预览只是"去标记"：字体仍是等宽、没有段距与标题留白、列表/引用按行处理，视觉上与分屏阅读差距很大。

## 做法

1. **排版令牌集中到 `styles/tokens.css`**：`--md-font / --md-size / --md-line / --md-gap / --md-h1..h4 / --md-content-w`，两个视图共用同一套数值。
2. **字体按模式切换**：`MarkdownEditor` 新增 `fontCompartment`，源码用等宽 13.5px/1.9，预览与分屏用正文字体 14px/1.85。
   - 坑：`EditorView.theme` 的普通选择器会被 style-mod 改写成 `.主题类 .cm-scroller`，两份主题特异性相同，谁生效取决于注入顺序。所以字体必须**只有一个来源**，不能靠"后加载覆盖"。
3. **块级节奏**：空行压成 12px（`--md-gap`）；标题上下留白用 padding（CM6 里 margin 不参与行高测量）；h2 加底部分隔线。
4. **补齐块级元素**：有序列表定宽编号、删除线、脚注引用（可点上标）与脚注定义、表格单元格按行内 Markdown 渲染（粗体/代码/公式/标签，链接可点）。
5. **分屏 CSS 改用同一批令牌**，避免两套数值继续分叉。

## 验证（实机，CDP 读 computedStyle）

| 模式 | 字体 | 字号 | 行高 | 装饰 |
| --- | --- | --- | --- | --- |
| 实时预览 | PingFang SC | 14px | 25.9px | 12 |
| 源码 | Cascadia Code | 13.5px | 25.65px | 0 |
| 分屏 | PingFang SC | 14px | 25.9px | 12 |

空行高度 12px，有序列表标记 4 处渲染为定宽数字。

## 未覆盖（留给 B）

段落内软换行合并、列表折行悬挂缩进、跨行引用合并为整块、内容超出视口时的块级一致性。

---

# 追加：三个观感/编辑问题（同日第三轮）

## 1. Callout 里的 `>` 还露在外面

**原因**：`>` 前缀只在「普通引用」分支里被隐藏，Callout 分支为了加色块跳过了那段；于是首行的 `> [!note] 标记` 里的 `>` 留在正文，正文行（`> 支持正文…`）的 `>` 也从不隐藏，且 `> - 第一点` 因为行首是 `>`，列表规则匹配不到，只能原样显示。

**做法**：每行先剥掉 `^\s*>\s?` 前缀并把它隐藏，后续所有行内规则（列表、任务、图片、标签、公式、脚注……）都作用在剥掉后的「正文」上，偏移统一加 `base`。Callout 判定也改成在正文上匹配 `[!type]`。

## 2. 表格不能在预览里编辑

- **点单元格**：按 DOM 的 `tr/td` 位置反查源码行与列，用 `cellRange()` 算出该单元格在文档里的范围，光标直接落进去，改的就是那一格。
- **悬停工具条**：`+ 行 / + 列 / - 行 / - 列`，把表格当单元格矩阵改完再整块写回（分隔行原样保留，对齐不丢）。
- **没做**：拖拽重排行列（需要一套拖拽命中模型，收益不如上面四个动作大）。

## 3. 块级 HTML 与代码块两个视图样式不一致

**原因**：widget 用的是编辑器主题里的一套（`.cm-lp-codeblock`），阅读模式用的是组件 scoped 的另一套（`.md-preview :deep(pre)`），数值稍有差别就露馅。

**做法**：新增 `styles/markdown-blocks.css`，两个视图输出**同一套 class**（`.md-code-wrap / .md-code / .md-copy / .md-html-block / .md-mermaid / .md-callout / .md-tag`），样式只写一次；删掉组件里重复的 scoped 规则与编辑器主题里的孤儿规则。

## 顺手加固

`renderMermaid` 增加了动态加载失败与 10 秒超时的兜底：以前失败会静默停在「正在渲染图表…」，现在直接显示原因。

## 验证（实机）

| 项 | 结果 |
| --- | --- |
| Callout | 8 行渲染色块，徽标「备注/注意/提示」，正文中不再出现 `>` |
| 表格 | 工具条 4 个按钮；点 + 行 3→4 行、点 - 行 4→3 行，源码表格还原 |
| 代码块 / HTML 块 | `.md-code` 2 处、`.md-html-block` 1 处，两侧共用样式 |
| 排版（A 轮） | 预览 PingFang SC 14px/1.85；源码 Cascadia 13.5px/1.9 |
