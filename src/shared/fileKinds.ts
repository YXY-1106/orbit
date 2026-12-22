/**
 * 文件类型判断：渲染进程里文件树、附件确认框、文件查看器共用一份。
 * 避免各处各写一套扩展名列表，新增一种可预览格式时漏改某处。
 */

/** 可在应用内预览的图片格式（不区分大小写） */
export const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|avif|ico)$/i

/** 可在应用内只读预览的格式：PDF 与图片 */
export const PREVIEWABLE_RE = /\.(pdf|png|jpe?g|gif|webp|svg|bmp|avif|ico)$/i

export function isImagePath(relPath: string): boolean {
  return IMAGE_EXT_RE.test(relPath)
}

export function isPreviewablePath(relPath: string): boolean {
  return PREVIEWABLE_RE.test(relPath)
}
