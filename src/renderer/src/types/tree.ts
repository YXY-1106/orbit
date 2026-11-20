/** 文件树的行内编辑状态：新建笔记/文件夹，或重命名某个节点 */
export interface TreeEditing {
  mode: 'create-note' | 'create-folder' | 'rename'
  /** 新建时输入框挂在哪个目录下（'' 表示根） */
  parentRel: string
  /** 重命名时目标节点的路径 */
  relPath: string
  /** 输入框初始值（重命名用） */
  initial: string
}
