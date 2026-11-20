# 实施计划：工作区 + 顶部工具栏

每步完成后做标注的验证。

1. **共享类型与设置**
   - 新增 `src/shared/types.ts`；`main/settings.ts` 扩展四个字段；`preload/index.ts` 改为从 shared 重导出类型。
   - 验证：`npm run typecheck`。

2. **core/workspace**
   - `scan.ts`、`meta.ts`、`recent.ts`，全部纯 TS。
   - 验证：`npm run typecheck`。

3. **主进程 IPC**
   - `src/main/workspace.ts` 实现 startup / pick / open / create / openInExplorer，`main/index.ts` 注册并广播 `workspace:changed`。
   - 验证：`npm run typecheck`。

4. **preload 白名单**
   - 暴露 `workspace` API，类型与返回值和主进程一致。
   - 验证：`npm run typecheck`。

5. **渲染进程状态与组件**
   - `useWorkspace.ts`、`WorkspaceSwitcher.vue`、`WorkspaceModal.vue`；TitleBar 接入；App.vue 管理弹窗与启动流程。
   - 验证：`npm run typecheck`。

6. **笔记树与设置项**
   - `FileTree.vue` 只读树；NotesView 空状态 + 树；SettingsView 加默认工作区位置。
   - 验证：`npm run typecheck`。

7. **构建与人工验证**
   - `npm run build`；启动应用走一遍：启动弹窗 → 打开文件夹 → 认领 → 顶栏切换 → 新建 → 重启记忆 → 勾选不再询问。
