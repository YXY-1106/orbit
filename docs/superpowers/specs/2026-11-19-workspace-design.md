# Orbit 工作区 + 顶部工具栏 设计

日期：2026-11-19 · 对应需求：A03 / A04 / A10 / P01–P07（P08 除外）

## 目标

应用启动后可选择一个文件夹作为工作区并记住它；顶栏显示工作区名，点击可切换、新建、在文件管理器中打开；工作区内的真实目录以只读树展示。不涉及笔记编辑、目标、搜索等模块。

## 数据与文件

- 工作区标记：`<工作区>/.orbit/workspace.json`
  ```json
  { "version": 1, "name": "学习库", "createdAt": "2026-11-19T10:00:00.000Z" }
  ```
  存在该文件才算 Orbit 工作区；打开无标记目录必须先经用户确认「认领」，确认后才写入。
- 应用级设置（`%APPDATA%/orbit/settings.json`，已存在）新增：
  - `recentWorkspaces: { path, name, lastOpenedAt }[]`（最多 8 条，按路径去重）
  - `lastWorkspace: string | null`
  - `skipWorkspacePrompt: boolean`
  - `defaultWorkspaceDir: string`（默认 `文档/Orbit`，用于新建与文件选择框起点）

## 分层

- `src/core/workspace/`（纯 TS，不 import electron）
  - `scan.ts` `scanWorkspace(root)`：递归读目录，忽略 `.orbit`、`.git`、`node_modules`，跳过符号链接；目录在前、文件在后，按 `localeCompare('zh')` 排序；深度上限 20 防止异常目录。
  - `meta.ts` `readWorkspaceMeta` / `createWorkspace`：读、写标记文件，写入复用 `atomicWriteFile`。
  - `recent.ts` `upsertRecent(list, entry)`：去重（Windows 路径大小写不敏感）、置顶、截断到 8 条。
- `src/shared/types.ts`：主进程、preload、渲染进程共用的类型（设置、目录树、IPC 返回值）。
- `src/main/workspace.ts`：当前工作区状态与 IPC。打开成功后向发起窗口广播 `workspace:changed`。
- `src/preload/index.ts`：新增 `workspace` 白名单（startup / pickDirectory / open / create / openInExplorer / onChanged）。
- 渲染进程：
  - `composables/useWorkspace.ts`：模块级 reactive 状态（root、name、tree、recent、defaultDir），供顶栏、弹窗、笔记树共用。
  - `components/WorkspaceSwitcher.vue`：顶栏「工作区名 + 下拉」，下拉含当前路径、在文件管理器中打开、切换工作区…、新建工作区…、最近列表；点外部 / Esc 关闭。
  - `components/WorkspaceModal.vue`：四种视图 —— `startup`（默认工作区居中、回车进入、不再询问、最近列表）、`switch`、`create`（名称 + 路径预览 + 就地校验）、`claim`（确认认领）。
  - `views/NotesView.vue`：未打开工作区时给空状态；打开后左侧只读目录树（可展开/折叠），右侧占位提示编辑器在后续里程碑接入。
  - `views/SettingsView.vue`：通用组新增「默认工作区位置」（选择文件夹，立即保存）。

## 关键流程

- 启动：`workspace:startup`。若 `skipWorkspacePrompt` 且 `lastWorkspace` 仍存在且带标记 → 直接打开并返回状态；否则返回最近列表让渲染进程弹 `startup` 弹窗。弹窗可关闭，进入「未打开工作区」空状态。**没有历史工作区时，弹窗正中提供「默认工作区」选项**，指向 `defaultWorkspaceDir`（系统默认 `文档/Orbit`），回车即创建并进入。
- 打开：`open(root, claim)`。目录不存在 → 错误；无标记且未确认 → `needsClaim`；有标记或已确认 → 建标记、扫描、持久化、广播。
- 新建：`create(name, parent)`。名称空 / 含路径分隔符 / 目录已存在 → 就地报错；否则在所选位置（默认 `defaultWorkspaceDir`）下创建并打开。新建弹窗的「位置」字段右侧带文件夹图标，可临时更换存放位置。
- 遮罩：弹窗挂在 `.app` 内部（`.app` 为 `position: relative` + `overflow: hidden`），只覆盖应用卡片并按圆角裁切，不盖住窗口外的阴影留白。
- 切换（P06）：保存当前文档（暂无编辑器，占位注释）→ 停 watcher（暂无）→ 清空本地树与选中态 → 打开新工作区。

## 窗口行为

- 可缩放：窗口是透明无边框的，系统原生缩放只在窗口真实边缘（可见卡片外 32px 的留白处）。在卡片可见边缘放置 8 个透明热区（主要落在留白里、只向卡片内吃 1px），按下后把屏幕坐标交给主进程换算 bounds。
- 尺寸校准：Windows 上 `setBounds(w)` 后再 `getBounds()` 会多出约 2px 不可见边框；启动时探测一次偏差，所有程序化改尺寸都扣除它，避免每次拖拽把窗口撑大。
- 最大化后拖动标题栏：还原到原尺寸并让窗口跟随鼠标（自算最大化不会由系统代为还原）。
- 最大化时隐藏缩放热区。

## 明确不做

工作台 / 目标 / 搜索 / 编辑器 / 文件树写操作；`.gitignore` 生成；窗口位置与透明度持久化；多小窗。
