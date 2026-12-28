import type { AudioUse, MediaType, ResKey } from './types';

export const TYPES: Record<MediaType, { key: MediaType; name: string; ic: string; hint: string; unit: string }> = {
  image: { key: 'image', name: '图像', ic: 'image', hint: '主视觉 / 商品图 / 场景图', unit: '张' },
  video: { key: 'video', name: '视频', ic: 'video', hint: '短片 / 空镜 / 产品动效', unit: '条' },
  audio: { key: 'audio', name: '音频', ic: 'audio', hint: '配音 / 音乐 / 音效', unit: '条' },
};
export const TYPE_KEYS: MediaType[] = ['image', 'video', 'audio'];

export const PROJECT_DOTS = ['#F97316', '#4F46E5', '#7C5CFC', '#059669', '#E11D48', '#0EA5E9', '#D97706'];

export const RATIOS = ['1:1', '4:5', '3:4', '4:3', '16:9', '9:16'];
export const VIDEO_RATIOS: [string, string][] = [['9:16', '竖版 9:16'], ['16:9', '横版 16:9'], ['3:4', '竖版 3:4'], ['4:3', '横版 4:3'], ['1:1', '方形 1:1']];

/** 分辨率档位：只是输出尺寸，不再有价格倍率——单价一律按张 / 按秒算 */
export const RESOS: { k: ResKey; n: string; px: string; edge: number }[] = [
  { k: '1080p', n: '1080p', px: '1080 × 1080', edge: 1080 },
  { k: '2k', n: '2K', px: '2048 × 2048', edge: 2048 },
  { k: '4k', n: '4K', px: '4096 × 4096', edge: 4096 },
];

/** 视频时长：自定义输入，默认 3 秒；模型声明了上限时以模型为准 */
export const VIDEO_DUR_DEF = 3;
export const VIDEO_DUR_MIN = 1;
export const VIDEO_DUR_MAX = 60;

/** 平台标价是美元；估算点数时按 1 USD ≈ 7.2 点（1 点 = ¥1）折算，实际消耗以平台账本为准 */
export const USD_TO_POINTS = 7.2;
export const resoOf = (k?: string) => RESOS.find((x) => x.k === k) || RESOS[1];
export const resRank = (k?: string) => RESOS.findIndex((x) => x.k === k);

export const VIDEO_RES = ['480p', '720p', '1080p'];
export const CAMS = ['固定', '推近', '拉远', '环绕', '跟随'];
export const VOICES = [
  { k: 'lan', n: '岚 · 温和女声', upstream: 'nova' },
  { k: 'mu', n: '牧 · 沉稳男声', upstream: 'onyx' },
  { k: 'qi', n: '琪 · 明快女声', upstream: 'shimmer' },
  { k: 'ava', n: 'Ava · 英文女声', upstream: 'alloy' },
];
export const MOODS = [
  { k: 'morning', n: '清晨专注' },
  { k: 'night', n: '深夜氛围' },
  { k: 'upbeat', n: '轻快活力' },
  { k: 'warm', n: '品牌温暖' },
];
export const AU_DURS = [{ k: 15, n: '15 秒' }, { k: 30, n: '30 秒' }, { k: 60, n: '60 秒' }];
export const SFX_DURS = [{ k: 5, n: '5 秒' }, { k: 8, n: '8 秒' }];
export const AUDIO_USES: [AudioUse, string, string][] = [['tts', '配音', 'mic'], ['music', '音乐', 'audio'], ['sfx', '音效', 'zap']];
export const LANGS = ['中文', '英文', '中英混读'];

/** 描述偏短时走「扩写」，而不是只追加术语；这是新手最容易卡住的一步 */
export const EXPAND_THRESHOLD = 24;

/** 多平台适配：每个比例重新构图，不是裁剪 */
export const PLATFORMS = [
  { k: 'xhs', n: '小红书', ratio: '3:4', note: '封面 3:4，竖版信息流', ic: 'image' },
  { k: 'douyin', n: '抖音', ratio: '9:16', note: '全屏竖版，主体居中', ic: 'video' },
  { k: 'wechat', n: '公众号', ratio: '16:9', note: '头图横版，左右留白', ic: 'link' },
  { k: 'weibo', n: '微博', ratio: '4:3', note: '横版信息流', ic: 'send' },
  { k: 'square', n: '方图通用', ratio: '1:1', note: '头像 / 商品卡 / 多平台兜底', ic: 'grid' },
];
export const PLATFORM_DEFAULT = ['xhs', 'douyin', 'wechat'];

/** 发散的六个方向轴 */
export const DIVERGE_AXES = [
  { k: 'style', n: '换风格', d: '主体不变，换一种视觉语言', add: '改为手绘插画风格，笔触松弛、边缘不规则' },
  { k: 'light', n: '换光线', d: '主体不变，换一种打光', add: '改为冷调侧光，明暗对比更强，阴影更硬' },
  { k: 'angle', n: '换视角', d: '主体不变，换一个机位', add: '改为俯拍平铺视角，画面更规整、留白更均匀' },
  { k: 'scene', n: '换场景', d: '主体放进不同环境', add: '放进自然光下的生活场景，加入环境元素与人物痕迹' },
  { k: 'subject', n: '换主体', d: '风格不变，换一个主体', add: '主体换为同品类的其他对象，保持原有色调、光线与构图' },
  { k: 'format', n: '换画幅', d: '同一画面换一种构图', add: '改为竖版构图，主体偏上，下方留出大片文字安全区' },
];
export const DIVERGE_DEFAULT = ['style', 'light', 'scene'];
export const MAX_JOB_BATCH = 60;

/** 社媒平台：运营最核心的参考物 */
export const POST_PLATFORMS = [
  { k: 'xhs', n: '小红书', re: /(^|\.)xiaohongshu\.com|xhslink\.com/i, color: '#FF2442', label: '图文笔记', ic: 'image' },
  { k: 'douyin', n: '抖音', re: /(^|\.)douyin\.com|iesdouyin\.com/i, color: '#161823', label: '短视频', ic: 'video' },
  { k: 'weibo', n: '微博', re: /(^|\.)weibo\.(com|cn)/i, color: '#E6162D', label: '微博', ic: 'send' },
  { k: 'wechat', n: '公众号', re: /mp\.weixin\.qq\.com/i, color: '#07C160', label: '图文推送', ic: 'link' },
  { k: 'bili', n: 'B 站', re: /(^|\.)bilibili\.com|b23\.tv/i, color: '#00A1D6', label: '视频', ic: 'film' },
  { k: 'zhihu', n: '知乎', re: /(^|\.)zhihu\.com/i, color: '#0084FF', label: '回答 / 文章', ic: 'user' },
];
/** 视频平台：运营看视频参考时看的是「时长 + 播放量」 */
export const VIDEO_PLATFORMS = [
  { k: 'youtube', n: 'YouTube', re: /(^|\.)youtube\.com|youtu\.be/i, color: '#FF0000', label: '视频', ic: 'video' },
  { k: 'vimeo', n: 'Vimeo', re: /(^|\.)vimeo\.com/i, color: '#1AB7EA', label: '视频', ic: 'video' },
  { k: 'tencent', n: '腾讯视频', re: /(^|\.)v\.qq\.com/i, color: '#FF7F00', label: '视频', ic: 'film' },
  { k: 'youku', n: '优酷', re: /(^|\.)youku\.com/i, color: '#1E90FF', label: '视频', ic: 'film' },
];
export type PlatformDef = (typeof POST_PLATFORMS)[number];

/**
 * 各平台发帖的软提示（参考值，以平台实际规则为准——只用来提醒，不拦截、不当成官方硬限制）。
 * 0 = 没有需要提醒的上限。
 */
export const POST_LIMITS: Record<string, { title: number; body: number; images: number }> = {
  xhs: { title: 20, body: 1000, images: 18 },
  douyin: { title: 55, body: 1000, images: 35 },
  weibo: { title: 0, body: 2000, images: 18 },
  wechat: { title: 64, body: 0, images: 0 },
  bili: { title: 80, body: 2000, images: 0 },
  zhihu: { title: 50, body: 0, images: 0 },
};

export const videoPlatformOf = (url?: string): PlatformDef | null =>
  VIDEO_PLATFORMS.find((x) => x.re.test(url || '')) || null;
export const postPlatformOf = (url?: string): PlatformDef | null =>
  POST_PLATFORMS.find((x) => x.re.test(url || '')) || videoPlatformOf(url);
const VIDEO_FILE_RE = /\.(mp4|webm|ogv|mov|m4v)([?#]|$)/i;
export const isDirectVideo = (url?: string) => VIDEO_FILE_RE.test(url || '');
export const hostOf = (url?: string) => {
  try {
    return new URL(url || '').host.replace(/^www\./, '');
  } catch {
    return '链接';
  }
};

/** 文档类型：从 MIME 和扩展名判断，只用来选图标与文案 */
export const FILE_KINDS = [
  { k: 'pdf', re: /pdf/, n: 'PDF', ic: 'bookmark' },
  { k: 'doc', re: /word|officedocument\.wordprocessing|msword|rtf|\.docx?$/, n: '文档', ic: 'list' },
  { k: 'sheet', re: /sheet|excel|csv|\.xlsx?$/, n: '表格', ic: 'chart' },
  { k: 'slide', re: /presentation|powerpoint|\.pptx?$/, n: '演示', ic: 'film' },
  { k: 'text', re: /^text\/|markdown|json|\.(txt|md)$/, n: '文本', ic: 'pen' },
];
export const fileKindOf = (type: string, name: string) => {
  const hay = `${type || ''} ${name || ''}`.toLowerCase();
  return FILE_KINDS.find((x) => x.re.test(hay)) || { k: 'other', re: /$^/, n: '文件', ic: 'box' };
};

/* ---------------- 基础编辑 ---------------- */
export const EDIT_FILTERS = [
  { k: 'none', n: '原图', css: '' },
  { k: 'warm', n: '暖调', css: 'sepia(.22) saturate(1.12) hue-rotate(-6deg)' },
  { k: 'cool', n: '冷调', css: 'hue-rotate(10deg) saturate(1.06) brightness(1.02)' },
  { k: 'mono', n: '黑白', css: 'grayscale(1) contrast(1.06)' },
  { k: 'film', n: '胶片', css: 'contrast(1.12) saturate(.92) sepia(.08)' },
];
export const EDIT_CROPS = ['原图', '1:1', '4:5', '16:9', '9:16'];

export interface ImageEditOps {
  filter: string;
  flipH: boolean;
  flipV: boolean;
  brightness: number;
  contrast: number;
  saturate: number;
  crop: string;
}
export interface VideoEditOps {
  in: number;
  out: number;
  speed: number;
  mute: boolean;
  cover: string;
  caption: string;
}
export interface AudioEditOps {
  in: number;
  out: number;
  volume: number;
  fadeIn: number;
  fadeOut: number;
  denoise: boolean;
  norm: boolean;
}
export interface EditOpsMap {
  image: ImageEditOps;
  video: VideoEditOps;
  audio: AudioEditOps;
}
export const EDIT_DEF: EditOpsMap = {
  image: { filter: 'none', flipH: false, flipV: false, brightness: 0, contrast: 0, saturate: 0, crop: '原图' },
  video: { in: 0, out: 5, speed: 1, mute: false, cover: '首帧', caption: '' },
  audio: { in: 0, out: 30, volume: 100, fadeIn: 0, fadeOut: 0, denoise: false, norm: true },
};

export const HELP_TOPICS = [
  { t: '写不出提示词', d: '先写一句大白话，按右上「帮我写详细」补成完整提示词', act: 'studio' },
  { t: '定不好画质', d: '分辨率选 1080p / 2K / 4K，注意每个模型有上限，选超了会失败', act: 'studio' },
  { t: '想先摆一摆参考图', d: '右侧画布可以拖入任意图片，拖空白框选、空格拖平移', act: 'studio' },
  { t: '处理失败任务', d: '顶栏「失败」只看失败任务，点「修复」按建议重试', act: 'fail' },
  { t: '复用已有产出', d: '素材库里卡片「变体」可回填参考图继续生成', act: 'studio' },
  { t: '充值点数', d: '顶栏账号芯片点一下，微信 / 支付宝扫码在线充值', act: 'quota' },
  { t: '查看用量与账单', d: '「模型与价格」里看模型清单、价格与近 7 天调用', act: 'models' },
  { t: '查看历史任务', d: '任务记录里按状态筛选，点行展开看产出', act: 'jobs' },
  { t: '登录账号', d: '登录后用平台模型润色提示词；图片 / 视频生成在「模型与价格」配置自定义渠道', act: 'account' },
];

export const PEN_COLORS = ['#4F46E5', '#E11D48', '#F59E0B', '#059669', '#171A23'];

export const MAX_REFS = 4;
export const DEFAULT_PORT = 5780;
export const TREECLOUD_BASE_URL = 'https://api.jtreecloud.com';

/** 组图的变化轴：锚点（主体与整体风格）不变，只换其中一个维度。每条轴出一张 */
export const GROUP_AXES = [
  ...DIVERGE_AXES,
  { k: 'color', n: '换配色', d: '构图不变，换一套配色', add: '整体配色换为莫兰迪低饱和色系，保持主体与构图不变' },
  { k: 'time', n: '换时间', d: '同一场景，换一个时间', add: '改为黄昏时分，暖橙色逆光，天空有渐变晚霞' },
  { k: 'pose', n: '换姿态', d: '主体换一个动作 / 摆法', add: '主体换一个自然的动作或摆放角度，其余保持不变' },
  { k: 'shot', n: '换景别', d: '同一主体，拉近或拉远', add: '改为近景特写，突出主体的材质与细节' },
];
export const GROUP_DEFAULT = ['light', 'scene', 'color', 'shot'];
