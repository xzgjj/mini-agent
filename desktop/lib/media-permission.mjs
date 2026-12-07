/**
 * 麦克风权限的唯一判定：只放行主窗口的 audio，摄像头与其他权限继续拒绝。
 *
 * 独立成纯函数，主进程的 request/check 两个 handler 共用，单测可直接覆盖。
 */
export function allowsMicrophone(contents, permission, details, mainContents) {
  if (contents !== mainContents) return false
  if (permission !== 'media') return false
  const types = Array.isArray(details?.mediaTypes)
    ? details.mediaTypes
    : (typeof details?.mediaType === 'string' ? [details.mediaType] : [])
  return types.includes('audio') && !types.includes('video')
}
