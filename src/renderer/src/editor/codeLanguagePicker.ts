/** 代码块语言选择浮层：支持搜索、别名、以及直接输入自定义标识 */
import { codeLanguages, normalizeLang } from './codeLanguages'
import { openFloatingList } from './floatingList'

export function openLanguagePicker(
  anchor: HTMLElement,
  current: string,
  onPick: (lang: string) => void,
  onClose?: () => void
): void {
  openFloatingList(
    anchor,
    {
      className: 'md-lang-picker',
      placeholder: '搜索语言，如 python / js…',
      current: normalizeLang(current),
      allowCustom: true,
      onClose,
      items: codeLanguages.map((lang) => ({
        id: lang.id,
        label: lang.label,
        detail: lang.id,
        keywordsHint: lang.keywords
      }))
    },
    (lang) => onPick(lang.trim().toLowerCase())
  )
}
