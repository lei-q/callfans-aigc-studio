import type { AudioUse, Board, CanvasItem, CanvasLink, Job, MediaType, ModelInfo, PayChannel, Result, SessionInfo } from '@aigc/shared';
import { round1 } from '@aigc/shared';
import type { State } from './index';

export const emptyBoard = (): Board => ({ items: [], links: [], view: { x: 40, y: 40, k: 1 }, anchor: null });

export const projectOf = (s: State, id: string) => s.projects.find((p) => p.id === id) || s.projects[0];
export const wsShort = (s: State, id: string) => {
  const p = projectOf(s, id);
  return { name: p ? p.name.split(' · ')[0] : '未命名', dot: p ? p.dot : '#8A90A2' };
};

/** 模型不在当前目录时的占位；按 id 缓存，保证选择器每次返回同一个引用 */
const MISSING_MODELS = new Map<string, ModelInfo>();
export const modelOf = (s: State, id: string): ModelInfo => {
  const found = s.models.find((m) => m.id === id);
  if (found) return found;
  const hit = MISSING_MODELS.get(id);
  if (hit) return hit;
  const made: ModelInfo = {
    id,
    name: id.replace(/^(tc:|cloud:)/, '') || '未选择',
    type: 'image',
    price: 0,
    basis: '张',
    status: 'off',
    channel: 'cloud',
    note: id ? '模型已不在当前目录里' : '还没有可用模型',
    caps: [],
    limit: '',
  };
  MISSING_MODELS.set(id, made);
  return made;
};

/** 当前渠道能不能生成：平台渠道（Mock 云）要登录，自定义渠道要配了 Key */
export const channelReady = (s: State) =>
  s.settings?.channel === 'direct' ? !!(s.settings.direct.enabled && s.settings.direct.hasKey) : !!s.session?.loggedIn;

/** 当前渠道下某类型可用的模型；音频再按用途过滤 */
export function modelsFor(s: State, type: MediaType, use?: AudioUse) {
  /* 未声明 uses 的音频模型视为通用；声明了就必须支持当前用途 */
  return s.models.filter((m) => m.type === type && (type !== 'audio' || !use || !m.uses?.length || m.uses.includes(use)));
}

/** 当前生成走哪条路：平台渠道扣点数；自定义渠道由用户自己的上游结算 */
export function routeInfo(s: State, type: MediaType, use?: AudioUse): { kind: 'cloud' | 'direct'; model?: ModelInfo } | { kind: null; reason: string } {
  const ready = modelsFor(s, type, use);
  if (s.settings?.channel === 'direct') {
    if (!s.settings.direct.hasKey) return { kind: null, reason: '自定义渠道还没有配置：到「模型与价格」填入 Base URL 与 API Key' };
    if (!ready.length) return { kind: null, reason: `自定义渠道里没有可用的${typeName(type)}模型：到「模型与价格」刷新模型列表` };
    return { kind: 'direct', model: ready[0] };
  }
  /* 平台渠道：模型清单免令牌，能看见模型不等于能生成——还要登录才有平台点数 */
  if (!s.session?.loggedIn) return { kind: null, reason: '登录后才能用平台点数生成' };
  if (ready.length) return { kind: 'cloud', model: ready[0] };
  return { kind: null, reason: `当前账号下没有可用的${typeName(type)}模型：到「模型与价格」刷新清单` };
}

const typeName = (type: MediaType) => (type === 'image' ? '图像' : type === 'video' ? '视频' : '音频');

export const resultById = (s: State, id?: string | null) => (id ? s.results.find((r) => r.id === id) : undefined);
export const jobById = (s: State, id?: string | null) => (id ? s.jobs.find((j) => j.id === id) : undefined);
export const resultsOfJob = (s: State, j: Job) => j.results.map((id) => resultById(s, id)).filter((r): r is Result => !!r);

export function libResults(s: State) {
  const library = s.results.filter((r) => r.home === 'library');
  if (!s.libraryOrder.length) return library;
  const rank = new Map(s.libraryOrder.map((id, index) => [id, index]));
  return library.sort((a, b) => (rank.get(a.id) ?? -1) - (rank.get(b.id) ?? -1));
}
export const draftResults = (s: State) => s.results.filter((r) => r.home === 'draft');
export const inboxResults = (s: State) => s.results.filter((r) => r.home === 'inbox' && r.ws === s.ws);
export const inScope = (s: State, r: { ws: string }) => s.libScope === 'all' || r.ws === s.ws;

export const queueJobs = (s: State) => s.jobs.filter((j) => j.status === 'running' || j.status === 'queued' || j.status === 'failed');
export const failJobs = (s: State) => s.jobs.filter((j) => j.status === 'failed');
export const openJobs = (s: State) => s.jobs.filter((j) => j.status === 'running' || j.status === 'queued');

export const balance = (s: State) => round1(s.wallet?.balance ?? 0);
export const dailyFreeLeft = (s: State) => round1(Math.max(0, s.wallet?.freeToday ?? 0));

/* ---------------- 画布 ---------------- */

/** 没有画板时返回同一个空对象，避免选择器每次返回新引用 */
const EMPTY_BOARD: Board = Object.freeze(emptyBoard()) as Board;
export const boardOf = (s: State, ws = s.ws): Board => s.boards[ws] || EMPTY_BOARD;
export const canvasItems = (s: State): CanvasItem[] => boardOf(s).items;
export const canvasLinks = (s: State): CanvasLink[] => boardOf(s).links;
export const canvasSelItems = (s: State) => canvasItems(s).filter((i) => s.canvasSel.includes(i.id));
export const canvasHas = (s: State, rid: string) => canvasItems(s).some((i) => i.rid === rid);
export const savedToLib = (s: State, rid?: string) => !!rid && resultById(s, rid)?.home === 'library';

/** 顺着 rid → result → job 拿到当时那条提示词 */
export function sourcePrompt(s: State, rid?: string) {
  const r = resultById(s, rid);
  const j = r ? jobById(s, r.job) : undefined;
  return { r, j };
}

/**
 * 充值页实际展示的渠道：微信支付暂时隐藏；汇付聚合正扫默认走支付宝，
 * 和 alipay 同时出现时只保留一个，避免两个同名「支付宝」。
 */
export function payChannels(session?: SessionInfo | null): PayChannel[] {
  const list = (session?.payChannels || []).filter((c) => c !== 'wechat');
  if (list.includes('huifu') && list.includes('alipay')) return list.filter((c) => c !== 'alipay');
  return list;
}

/** 云端是否开放充值：明确返回空渠道才算未开放，未知时按开放处理（避免探测失败误藏入口） */
export const topupOpen = (s: State) =>
  !s.session || s.session.payChannels === undefined || payChannels(s.session).length > 0;
