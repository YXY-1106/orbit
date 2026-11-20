# 面板分隔条与宽度持久化设计

日期：2026-11-20 · 对应需求：§8.5 应用级配置（侧栏宽度与收起状态）

当前三处布局都是固定宽度，无法拖动：`App.vue` 的侧栏 / 主区域、`NotesView.vue` 的文件树 / 编辑区、编辑区 / 大纲。本设计补上拖动调整能力，并把宽度与侧栏收起状态落到应用级 `settings.json`。

## 结论

抽出「一个组件 + 一个单例」：`SplitHandle.vue` 负责指针交互与视觉，`useLayout` 负责读取、钳制与保存宽度。三个布局点各自接一次，不重复写坐标换算。

## 数据与持久化

`src/shared/layout.ts`（新增）是唯一出处，主进程默认值与渲染层限额共用，避免两边漂移：

| 面板 | 默认 | 最小 | 最大 | 配置字段 |
| --- | --- | --- | --- | --- |
| 侧栏 | 240 | 188 | 420 | `sidebarWidth` |
| 文件树 | 262 | 200 | 480 | `noteTreeWidth` |
| 大纲 | 200 | 160 | 420 | `noteOutlineWidth` |

默认值与现有 CSS 完全一致，升级前后的外观不变。

- `AppSettings` 增加 `sidebarWidth`、`noteTreeWidth`、`noteOutlineWidth` 三个数字字段；`sidebarCollapsed` 已存在，本次真正接上。
- `src/main/settings.ts` 的 `defaults()` 从共享常量取值。
- `src/renderer/src/composables/useLayout.ts`：`reactive` 单例 + `loadLayout()` + `saveLayout(patch)`。
  - `loadLayout()` 在 `main.ts` 里于 `createApp().mount()` 之前调用一次：宽度是首帧就要对的，挂载后再补会看到侧栏从默认宽度滑到用户宽度。
  - `NotesView` 直接读单例，不重复 invoke。
  - 读到的值再按视口钳制一次，防止小窗口恢复出把编辑器挤没的宽度。
  - `saveLayout()` 写失败只吞掉错误，不打断拖动。
- 写入时机：`pointerup`、双击复位、键盘微调结束；拖动过程中的 `pointermove` 不落盘。

## 视口钳制

拖动与恢复共用同一套钳制函数，单个面板最多占视口的一定比例，防止一块面板把编辑区吞掉：

- 侧栏：`clamp(188, min(420, 视口宽 × 0.35))`
- 文件树：`clamp(200, min(480, 视口宽 × 0.5))`
- 大纲：`clamp(160, min(420, 视口宽 × 0.4))`

这是逐块上限，不是总预算：三块同时拉满时编辑区仍会被压窄，靠 `.workspace` 的 `min-width: 0` 与编辑器自身滚动兜底，不做跨面板的总宽度分配（YAGNI，实际使用中很少同时拉满）。

窗口缩小时不主动改写用户配置，只在下次拖动或下次启动时钳制，避免用户拉回大窗口后配置被永久改小。

## `SplitHandle.vue`

Props：

| 名称 | 用途 |
| --- | --- |
| `modelValue` | 被调整面板的像素宽度 |
| `min` / `max` | 钳制区间 |
| `side` | `'left'` 表示被调面板在分隔条左侧，`'right'` 表示在右侧（大纲），决定拖动取正还是取反 |
| `resetWidth` | 双击恢复的默认宽度 |
| `label` | 无障碍名称，如「调整文件树宽度」 |

事件：`update:modelValue`（拖动中持续）、`commit`（落盘时机）。

交互：

- `pointerdown` 捕获指针，记录起始 X 与起始宽度；`pointermove` 按 `startWidth ± dx` 钳制后派发；`pointerup` / `pointercancel` 释放并 `commit`。
- 双击恢复 `resetWidth` 并 `commit`。
- 键盘：手柄可获得焦点，←/→ 微调 8px，Shift 加速到 32px，同样派发 `commit`。
- 无障碍：`role="separator"`、`aria-orientation="vertical"`、`aria-valuenow/min/max`、`aria-label`、`tabindex="0"`。

拖动期间给 `document.body` 加 `col-resizing` 类，定义在 `tokens.css`：

- `cursor: col-resize !important`，避免划过编辑器时光标跳变；
- `user-select: none !important`，避免误选中正文；
- `.app.resizing .sidebar { transition: none }` 由 `App.vue` 在拖动侧栏时挂 `resizing` 类，否则 0.26s 宽度过渡会让侧栏追不上指针。

视觉（沿用现有黑白体系）：

- 手柄 6px 宽命中区，静止时居中画一条 1px `--line-soft` 线；
- hover 与拖动中变 `--ink-4`，拖动中背景加 `rgba(10, 15, 22, 0.03)`；
- 三个面板原来的 `border-right` / `border-left` 移除，线由手柄画，不留双线。

## 三处接入

| 位置 | 改动 |
| --- | --- |
| `App.vue` `.body` | `SideBar` 与 `main` 之间插 `<SplitHandle v-model="layout.sidebarWidth" side="left" …>`；`.app` 内联绑定 `--sidebar-w`；`collapsed` 时 `v-if` 隐藏手柄 |
| `App.vue` 侧栏收起 | 新增 `toggleSidebar()`：翻转 `collapsed` 并 `saveLayout({ sidebarCollapsed })`；顶栏按钮与 `NotesView` 的 Ctrl+B 都走它；挂载时从设置恢复 `collapsed` |
| `NotesView.vue` `.notes` | `.tree` 宽度绑 `layout.noteTreeWidth`，后面插手柄 |
| `NotesView.vue` `.editor-row` | 大纲前插手柄（`side="right"`），大纲关闭时一并隐藏；`.outline` 宽度绑 `layout.noteOutlineWidth` |

侧栏宽度通过 `.app` 上的 CSS 变量下发，`SideBar.vue` 里的 `.nav` / `.foot` 的 `min-width: var(--sidebar-w)` 自动跟随，无需改动。

## 不做

- 不做上下方向的拖动（当前没有上下分栏）。
- 不做多窗口之间 `settings:changed` 的实时同步：拖动中收到广播会和指针打架，单窗口场景也没有收益。
- 不做「拖到极窄自动收起」之类的吸附行为。
- 不引入 splitpanes 等第三方布局库。

## 验证

- `npm run typecheck`、`npm run build` 通过。
- 手工：三条分隔线都能拖且光标正确；双击各自回到默认宽度；重启应用后宽度与侧栏收起状态保留；侧栏收起 / 大纲关闭时手柄消失；把窗口拉窄后拖动，上限随视口收敛，恢复默认值不超过当前视口。
