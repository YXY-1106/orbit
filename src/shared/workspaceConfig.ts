/**
 * 工作区配置的默认值与清洗规则。
 * 主进程读盘、渲染进程兜底都走这一份，避免两边各写一套默认值后越走越偏。
 */

import type {
  WorkspaceAttachmentOpenMode,
  WorkspaceCodeLang,
  WorkspaceConfig,
  WorkspaceDefaultMode,
  WorkspaceDensity,
  WorkspaceImageDir,
  WorkspaceMonofont
} from './types'

export const DEFAULT_WORKSPACE_CONFIG: WorkspaceConfig = {
  autosaveDelaySec: 1,
  bodyFontSize: 14,
  lineHeight: 1.85,
  density: 'normal',
  monofont: 'cascadia',
  editFontSize: 13,
  tabWidth: 2,
  showLineNumbers: false,
  autoWrap: true,
  syncScroll: true,
  defaultMode: 'edit',
  codeShowLineNumbers: false,
  codeDefaultLang: 'text',
  codeIndentWidth: 2,
  codeWrap: true,
  attachmentOpenMode: 'ask',
  imageDir: 'assets',
  recycleKeepDays: 30
}

/** 等宽字体档位对应的 CSS 字体栈；设置页选完写到 :root 的 --md-mono */
export const MONOFONT_STACKS: Record<WorkspaceMonofont, string> = {
  cascadia: '"Cascadia Code", "JetBrains Mono", Consolas, "SF Mono", monospace',
  jetbrains: '"JetBrains Mono", "Cascadia Code", Consolas, "SF Mono", monospace',
  consolas: 'Consolas, "SF Mono", "Cascadia Code", monospace'
}

function num(raw: unknown, fallback: number, min: number, max: number, decimals = 0): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  const factor = 10 ** decimals
  const rounded = Math.round(raw * factor) / factor
  return Math.min(max, Math.max(min, rounded))
}

function oneOf<T extends string>(raw: unknown, allowed: readonly T[], fallback: T): T {
  return typeof raw === 'string' && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback
}

function bool(raw: unknown, fallback: boolean): boolean {
  return typeof raw === 'boolean' ? raw : fallback
}

const DENSITIES: readonly WorkspaceDensity[] = ['normal', 'compact', 'loose']
const MONOFONTS: readonly WorkspaceMonofont[] = ['cascadia', 'jetbrains', 'consolas']
const DEFAULT_MODES: readonly WorkspaceDefaultMode[] = ['edit', 'read']
const ATTACHMENT_OPEN_MODES: readonly WorkspaceAttachmentOpenMode[] = ['ask', 'internal', 'external']
const IMAGE_DIRS: readonly WorkspaceImageDir[] = ['assets', 'same']
const CODE_LANGS: readonly WorkspaceCodeLang[] = [
  'text', 'javascript', 'typescript', 'python', 'json', 'html', 'css', 'bash',
  'markdown', 'java', 'go', 'rust', 'sql', 'yaml', 'cpp', 'csharp'
]

/**
 * 把任意来源（磁盘文件 / IPC 参数）的配置清洗成完整对象。
 * 老版本 config.json 只有 autosaveDelaySec，缺的字段在这里补齐；
 * 手改坏了的字段回落到默认值，不让脏数据进编辑器。
 */
export function sanitizeWorkspaceConfig(raw: unknown): WorkspaceConfig {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const d = DEFAULT_WORKSPACE_CONFIG
  return {
    autosaveDelaySec: num(src.autosaveDelaySec, d.autosaveDelaySec, 1, 60),
    bodyFontSize: num(src.bodyFontSize, d.bodyFontSize, 12, 20),
    lineHeight: num(src.lineHeight, d.lineHeight, 1.2, 2.4, 1),
    density: oneOf(src.density, DENSITIES, d.density),
    monofont: oneOf(src.monofont, MONOFONTS, d.monofont),
    editFontSize: num(src.editFontSize, d.editFontSize, 11, 20),
    tabWidth: num(src.tabWidth, d.tabWidth, 1, 8),
    showLineNumbers: bool(src.showLineNumbers, d.showLineNumbers),
    autoWrap: bool(src.autoWrap, d.autoWrap),
    syncScroll: bool(src.syncScroll, d.syncScroll),
    defaultMode: oneOf(src.defaultMode, DEFAULT_MODES, d.defaultMode),
    codeShowLineNumbers: bool(src.codeShowLineNumbers, d.codeShowLineNumbers),
    codeDefaultLang: oneOf(src.codeDefaultLang, CODE_LANGS, d.codeDefaultLang),
    codeIndentWidth: num(src.codeIndentWidth, d.codeIndentWidth, 1, 8),
    codeWrap: bool(src.codeWrap, d.codeWrap),
    attachmentOpenMode: oneOf(src.attachmentOpenMode, ATTACHMENT_OPEN_MODES, d.attachmentOpenMode),
    imageDir: oneOf(src.imageDir, IMAGE_DIRS, d.imageDir),
    recycleKeepDays: num(src.recycleKeepDays, d.recycleKeepDays, 1, 365)
  }
}
