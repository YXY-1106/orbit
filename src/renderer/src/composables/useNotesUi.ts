import { reactive } from 'vue'

/**
 * 笔记页里那些「用户自己摆好的样子」：文件树展开了哪些目录、右侧大纲栏开没开。
 *
 * 单独放一份是因为会话快照要读写它们，而它们原本是 NotesView 的局部 ref。
 * expanded 用响应式 Set：增删直接触发重渲染，不用再 `new Set(...)` 整体替换。
 */
export const notesUi = reactive({
  /** 文件树里展开的目录（relPath） */
  expanded: new Set<string>(),
  /** 右侧大纲 / 反链栏是否展开 */
  outlineOpen: true,
  /** 专注模式：只高亮当前行，其余正文淡出 */
  focusMode: false,
  /** 打字机模式：光标所在行保持在视口中间 */
  typewriterMode: false
})
