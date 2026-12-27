/**
 * 统一矢量图标库（纯字符串输出，零 DOM 依赖，可安全用于 Bun 单测与浏览器端）
 *
 * 与顶栏 `.topbar .icon-btn` 风格保持完全一致：
 * - viewBox="0 0 20 20"
 * - stroke="currentColor" stroke-width="1.7"
 * - stroke-linecap="round" stroke-linejoin="round"
 */

export type MediaActionIconName =
  | 'miniPlayer'
  | 'mediaPlugin'
  | 'localPlayer'
  | 'expand'
  | 'preview'
  | 'locate'
  | 'sizeS'
  | 'sizeM'
  | 'sizeL'
  | 'nativePip'
  | 'close'
  | 'play'
  | 'pause'
  | 'volume'
  | 'volumeMute'
  | 'video'
  | 'audio'
  | 'chevronDown'
  | 'refresh'
  | 'code'
  | 'globe'
  | 'zoomIn'
  | 'zoomOut'
  | 'checker'
  | 'copy'
  | 'check'
  | 'fullscreen';

const ICON_PATHS: Record<MediaActionIconName, string> = {
  // 右下角悬浮小窗（圆角外框 + 右下实心小矩形）
  miniPlayer:
    '<rect x="2.5" y="3.5" width="15" height="13" rx="2.4" />' +
    '<rect x="10.2" y="9.4" width="5" height="4.4" rx="1" fill="currentColor" stroke="none" />',

  // 在反重力插件 / 独立标签中打开（外框 + 右上跃出箭头）
  mediaPlugin:
    '<path d="M11.2 3.5H16.5V8.8" />' +
    '<line x1="16.2" y1="3.8" x2="9.6" y2="10.4" />' +
    '<path d="M15.2 11.4V14.5a2 2 0 0 1-2 2H5.5a2 2 0 0 1-2-2V6.8a2 2 0 0 1 2-2H8.6" />',

  // 本机播放器（桌面显示器 + 居中实心播放三角 + 底座）
  localPlayer:
    '<rect x="2.5" y="3.2" width="15" height="10.6" rx="2.1" />' +
    '<polygon points="8.6 6.2 13.1 8.5 8.6 10.8" fill="currentColor" stroke="none" />' +
    '<line x1="6.8" y1="16.6" x2="13.2" y2="16.6" />' +
    '<line x1="10" y1="13.8" x2="10" y2="16.6" />',

  // 影院 / 原地展开（右上与左下对角外扩箭头）
  expand:
    '<polyline points="11.8 3.6 16.4 3.6 16.4 8.2" />' +
    '<line x1="16.1" y1="3.9" x2="11.2" y2="8.8" />' +
    '<polyline points="8.2 16.4 3.6 16.4 3.6 11.8" />' +
    '<line x1="3.9" y1="16.1" x2="8.8" y2="11.2" />',

  // 快速预览（眼睛轮廓 + 瞳孔）
  preview:
    '<path d="M2.2 10s3-5.2 7.8-5.2 7.8 5.2 7.8 5.2-3 5.2-7.8 5.2-7.8-5.2-7.8-5.2Z" />' +
    '<circle cx="10" cy="10" r="2.2" />',

  // 定位回原文（十字准星）
  locate:
    '<circle cx="10" cy="10" r="4.8" />' +
    '<circle cx="10" cy="10" r="1.4" fill="currentColor" stroke="none" />' +
    '<line x1="10" y1="2.4" x2="10" y2="4.6" />' +
    '<line x1="10" y1="15.4" x2="10" y2="17.6" />' +
    '<line x1="2.4" y1="10" x2="4.6" y2="10" />' +
    '<line x1="15.4" y1="10" x2="17.6" y2="10" />',

  // 小窗尺寸档位 S（外圆角框 + 极小实心内框）
  sizeS:
    '<rect x="2.6" y="3.6" width="14.8" height="12.8" rx="2.3" />' +
    '<rect x="5.4" y="10.2" width="4.4" height="3.6" rx="0.9" fill="currentColor" stroke="none" />',

  // 小窗尺寸档位 M（外圆角框 + 中等实心内框）
  sizeM:
    '<rect x="2.6" y="3.6" width="14.8" height="12.8" rx="2.3" />' +
    '<rect x="5.4" y="8.2" width="6.8" height="5.6" rx="1" fill="currentColor" stroke="none" />',

  // 小窗尺寸档位 L（外圆角框 + 较大实心内框）
  sizeL:
    '<rect x="2.6" y="3.6" width="14.8" height="12.8" rx="2.3" />' +
    '<rect x="5.4" y="6.3" width="9.2" height="7.5" rx="1.1" fill="currentColor" stroke="none" />',

  // 系统原生画中画（双层叠窗 + 指向右下独立浮窗的微箭头）
  nativePip:
    '<path d="M16.5 9.2V5.5a2 2 0 0 0-2-2h-9a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h4" />' +
    '<rect x="11.2" y="11" width="6.2" height="5" rx="1.1" />' +
    '<polyline points="7.5 6.8 10.6 9.9" />' +
    '<polyline points="8.3 9.9 10.6 9.9 10.6 7.6" />',

  // 细线叉号
  close:
    '<line x1="5.2" y1="5.2" x2="14.8" y2="14.8" />' +
    '<line x1="14.8" y1="5.2" x2="5.2" y2="14.8" />',

  // 圆角实心播放三角
  play:
    '<path d="M6.6 4.8c0-.9 1-1.45 1.78-.98l8.1 5.02a1.15 1.15 0 0 1 0 1.96l-8.1 5.02c-.78.48-1.78-.08-1.78-.98V4.8Z" fill="currentColor" stroke="none" />',

  // 圆角实心暂停双竖条
  pause:
    '<rect x="5.4" y="4.4" width="3.2" height="11.2" rx="1" fill="currentColor" stroke="none" />' +
    '<rect x="11.4" y="4.4" width="3.2" height="11.2" rx="1" fill="currentColor" stroke="none" />',

  // 音量（扬声器 + 两条声波弧）
  volume:
    '<path d="M3.2 7.6H6L9.8 4.4v11.2L6 12.4H3.2a.8.8 0 0 1-.8-.8V8.4a.8.8 0 0 1 .8-.8Z" />' +
    '<path d="M12.9 7.3a3.6 3.6 0 0 1 0 5.4" />' +
    '<path d="M15.2 5.2a6.4 6.4 0 0 1 0 9.6" />',

  // 静音（扬声器 + 叉号）
  volumeMute:
    '<path d="M3.2 7.6H6L9.8 4.4v11.2L6 12.4H3.2a.8.8 0 0 1-.8-.8V8.4a.8.8 0 0 1 .8-.8Z" />' +
    '<line x1="13" y1="7.8" x2="17.2" y2="12.2" />' +
    '<line x1="17.2" y1="7.8" x2="13" y2="12.2" />',

  // 小窗左上角视频类型图标
  video:
    '<rect x="2.2" y="4.5" width="11.2" height="11" rx="2" />' +
    '<path d="m13.4 8.2 4.4-2.4v8.4l-4.4-2.4Z" />',

  // 小窗左上角音频类型图标
  audio:
    '<path d="M7.8 14.5V4.8l8.2-1.8v9.8" />' +
    '<circle cx="5.4" cy="14.6" r="2.3" />' +
    '<circle cx="13.6" cy="12.8" r="2.3" />',

  // 微型下拉箭头
  chevronDown: '<polyline points="5.5 7.8 10 12.2 14.5 7.8" />',

  // 刷新
  refresh:
    '<path d="M16 10a6 6 0 1 1-1.7-4.2L16.5 8" />' +
    '<polyline points="16.5 3.8 16.5 8 12.3 8" />',

  // 查看源码
  code:
    '<polyline points="7.2 6.2 3.2 10 7.2 13.8" />' +
    '<polyline points="12.8 6.2 16.8 10 12.8 13.8" />' +
    '<line x1="11.1" y1="4.4" x2="8.9" y2="15.6" />',

  // 浏览器 / 外部网页
  globe:
    '<circle cx="10" cy="10" r="7" />' +
    '<ellipse cx="10" cy="10" rx="3.1" ry="7" />' +
    '<line x1="3.2" y1="10" x2="16.8" y2="10" />',

  // 放大
  zoomIn:
    '<circle cx="8.8" cy="8.8" r="5.3" />' +
    '<line x1="12.8" y1="12.8" x2="16.8" y2="16.8" />' +
    '<line x1="8.8" y1="6.4" x2="8.8" y2="11.2" />' +
    '<line x1="6.4" y1="8.8" x2="11.2" y2="8.8" />',

  // 缩小 / 适应窗口
  zoomOut:
    '<circle cx="8.8" cy="8.8" r="5.3" />' +
    '<line x1="12.8" y1="12.8" x2="16.8" y2="16.8" />' +
    '<line x1="6.4" y1="8.8" x2="11.2" y2="8.8" />',

  // 透明棋盘底
  checker:
    '<rect x="3" y="3" width="14" height="14" rx="2.2" />' +
    '<rect x="3.5" y="3.5" width="6.5" height="6.5" fill="currentColor" fill-opacity="0.72" stroke="none" />' +
    '<rect x="10" y="10" width="6.5" height="6.5" fill="currentColor" fill-opacity="0.72" stroke="none" />',

  // 复制
  copy:
    '<rect x="7" y="7" width="9.8" height="9.8" rx="1.8" />' +
    '<path d="M5.2 13H4.8A1.8 1.8 0 0 1 3 11.2V4.8A1.8 1.8 0 0 1 4.8 3h6.4A1.8 1.8 0 0 1 13 4.8v.4" />',

  // 勾选反馈
  check: '<polyline points="4.5 10.5 8.4 14.2 15.8 6.2" />',

  // 全屏灯箱
  fullscreen:
    '<polyline points="3.5 7.4 3.5 3.5 7.4 3.5" />' +
    '<polyline points="12.6 3.5 16.5 3.5 16.5 7.4" />' +
    '<polyline points="16.5 12.6 16.5 16.5 12.6 16.5" />' +
    '<polyline points="7.4 16.5 3.5 16.5 3.5 12.6" />',
};

/**
 * 渲染统一风格的矢量 SVG 图标字符串
 */
export function renderMediaIconSvg(name: MediaActionIconName, size = 14): string {
  const paths = ICON_PATHS[name];
  return (
    `<svg width="${size}" height="${size}" viewBox="0 0 20 20" fill="none" ` +
    `stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" ` +
    `aria-hidden="true">${paths}</svg>`
  );
}
