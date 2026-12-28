/* ============================================================================
   领域类型：服务端与前端共用的一份数据合同
   ========================================================================== */
import type { OrderDto, PayChannel, UserProfile, WalletDto } from './cloud';
import type { AccountConfig, AccountMode } from './account';

export type MediaType = 'image' | 'video' | 'audio';
export type ResKey = '1080p' | '2k' | '4k';
export type AudioUse = 'tts' | 'music' | 'sfx';
export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled';
/** 产出的位置：收件箱 → 画布 → 素材库，没被取用的沉入草稿箱 */
export type ResultHome = 'inbox' | 'canvas' | 'library' | 'draft';
/** 产出的选中状态 */
export type ResultStatus = 'new' | 'adopted' | 'fav';

/** 项目：个人按项目分类，没有成员与配额 */
export interface Project {
  id: string;
  name: string;
  dot: string;
  used: number;
  createdAt: number;
}

/** 模型渠道：模型经过渠道层统一接入、路由与计费。每个 Provider 实例就是一个渠道 */
export interface Channel {
  id: 'cloud' | 'direct';
  name: string;
  note: string;
  kind: 'cloud' | 'direct';
  /** 云端渠道=已登录；直连渠道=已配 Key */
  ready: boolean;
}

export interface ModelInfo {
  /** 本地模型 ID。Mock 渠道沿用原型 ID，TreeCloud 渠道为 `tc:<上游 ID>` */
  id: string;
  name: string;
  type: MediaType;
  /** 单价（点 / basis），可在设置里覆盖 */
  price: number;
  basis: string;
  status: 'on' | 'off';
  /** 'cloud' = 云端网关；'direct' = 用户自填 Key 直连 */
  channel: 'cloud' | 'direct';
  /** 上游公开模型 ID */
  upstream?: string;
  /** 图像：分辨率上限；未知时不做本地校验 */
  maxRes?: ResKey;
  /** 视频：可选时长与上限 */
  durs?: number[];
  maxDur?: number;
  /** 视频：上游最短时长（平台未公布可选档位时只约束下限） */
  minDur?: number;
  ratios?: string[];
  /** 视频：上游支持的清晰度档位（来自平台按分辨率计时价的键，如 480p / 768p / 2k） */
  videoRes?: string[];
  /** 音频：支持的用途 */
  uses?: AudioUse[];
  /** 图像能力（来自上游 capabilities.limits） */
  maxOutputs?: number;
  imageSizes?: string[];
  maxInputImages?: number;
  /** 估算耗时：图像为秒/张，视频为秒/秒 */
  secPer?: number;
  /** 平台网关按实际用量扣点：实际消耗以平台账本为准，本地只给预估 */
  usageBilling?: boolean;
  /** 平台上游标价（USD）：图像每张、视频每秒；视频另有按清晰度档位的价 */
  usdPer?: number;
  usdPerByRes?: Record<string, number>;
  note: string;
  caps: string[];
  limit: string;
  sample?: string;
}

export interface JobParams {
  ratio?: string;
  count?: number;
  res?: ResKey;
  dur?: number;
  cam?: string;
  /** 视频清晰度（上游 resolution） */
  vres?: string;
  use?: AudioUse;
  voice?: string;
  mood?: string;
  lang?: string;
  seed?: string;
  format?: string;
  fps?: number;
  loop?: boolean;
  volume?: number;
  firstFrame?: boolean;
  videoRefMode?: 'frames' | 'reference';
  refWeight?: number;
}

export interface RefInput {
  /** 素材地址（本机服务的 URL 路径） */
  src: string;
  /** 参考强度 */
  w: number;
  from?: 'canvas' | 'library' | 'anchor' | 'local';
  kind?: 'image' | 'video';
  rid?: string;
  t?: string;
}

export interface JobFail {
  code: string;
  reason: string;
  fix: string;
}

export interface Job extends JobParams {
  id: string;
  name: string;
  type: MediaType;
  ws: string;
  model: string;
  prompt: string;
  negative?: string;
  refs: RefInput[];
  /** 本地点数价（自定义渠道 / Mock 云）：创建时即扣 */
  cost: number;
  /**
   * 平台渠道按实际用量计费。记在任务上而不是现查模型目录：
   * 用户切到自定义渠道后目录里就没有平台模型了，否则老任务会失去这个标记。
   */
  usageBilling?: boolean;
  /** 平台渠道：创建时的预估点数；实际消耗见 pointsSpent */
  pointsEst?: number;
  /** 平台渠道：从账号流水对上的实际消耗点数（重跑会累加；未对上为 undefined） */
  pointsSpent?: number;
  /** 平台渠道：已经认领的流水条目，一条流水只能记到一个任务的某一次运行上 */
  ledgerEntryIds?: string[];
  /** 平台渠道：本次运行的起点，重跑会刷新 */
  runStartedAt?: number;
  /** 平台渠道：已经完成对账的那次运行的起点；等于 runStartedAt 就说明这次运行已结算 */
  settledRunAt?: number;
  /** 平台渠道：流水里暂时没有这笔扣点时的说明 */
  pointsNote?: string;
  status: JobStatus;
  progress?: number;
  eta?: string;
  queueNote?: string;
  outputNote?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  durText?: string;
  results: string[];
  fail?: JobFail;
  fixed?: boolean;
  fixLog?: string[];
  divergeAxis?: string;
  platform?: string;
  /** 从画布哪个元素发散 / 适配出来的，产出拖进画布时自动连回 */
  fromCvsId?: string;
  /** 同一次提交的一批任务（发散 / 适配）共用；同批产出互不沉入草稿箱 */
  batch?: string;
  upstreamTaskId?: string;
  requestId?: string;
  source?: 'web' | 'api';
  /** API 调用用的本地 Key */
  keyId?: string;
}

export interface ResultEdit {
  css?: string;
  ops?: Record<string, unknown>;
}

export interface Result {
  id: string;
  /** 来源任务；编辑器保存的产出没有来源任务 */
  job: string | null;
  type: MediaType;
  ws: string;
  title: string;
  /** 原件地址 */
  src: string;
  /** 缩略图 / 封面；没有时前端按类型画占位 */
  thumb?: string;
  mime?: string;
  ratio: string;
  model: string;
  seed: number;
  createdAt: number;
  status: ResultStatus;
  tags: string[];
  note?: string;
  dur: number;
  cam?: string;
  home: ResultHome;
  isNew?: boolean;
  edit?: ResultEdit;
}


/* ---------------- 画布 ---------------- */

export type CanvasKind = 'media' | 'web' | 'post' | 'file' | 'draw' | 'node' | 'text' | 'group';
export type TextSize = 'sm' | 'md' | 'lg';

export interface CanvasItem {
  id: string;
  kind: CanvasKind;
  x: number;
  y: number;
  w?: number;
  h?: number;
  memberIds?: string[];
  /** 高宽比 */
  ar?: number;
  z?: number;
  rot?: number;
  flipH?: boolean;
  flipV?: boolean;
  op?: number;
  /* 素材 */
  type?: MediaType;
  src?: string;
  thumb?: string;
  t?: string;
  rid?: string;
  local?: boolean;
  link?: boolean;
  seed?: number;
  dur?: number;
  /* 网页 / 帖子 */
  url?: string;
  cover?: string;
  platform?: string;
  isVideo?: boolean;
  author?: string;
  like?: string;
  save?: string;
  cmt?: string;
  vdur?: string;
  site?: string;
  desc?: string;
  /* 文档 */
  ftype?: string;
  bytes?: number;
  /* 手绘 */
  color?: string;
  lw?: number;
  pts?: [number, number][];
  /* 节点 / 文字 */
  text?: string;
  size?: TextSize;
  /** 导图：由哪个素材展开出来的 */
  mm?: string;
  mmAxis?: string;
}

export interface CanvasLink {
  id: string;
  from: string;
  to: string;
  label?: string;
}

export interface CanvasView {
  x: number;
  y: number;
  k: number;
}

export interface StyleAnchor {
  cvsId: string;
  params: { type: MediaType } & JobParams;
}

export interface Board {
  revision?: number;
  items: CanvasItem[];
  links: CanvasLink[];
  view: CanvasView;
  anchor: StyleAnchor | null;
}

/* ---------------- 审美库 / 帖子 ---------------- */

export interface AestheticItem {
  id: string;
  /** 去重键：r:结果id / f:文件名:大小 / w:url / c:画布元素 */
  key: string;
  kind: 'image' | 'video' | 'audio' | 'web';
  src: string;
  url?: string;
  t: string;
  note?: string;
  tags: string[];
  from?: string;
  createdAt: number;
}

export interface Post {
  id: string;
  ws: string;
  title: string;
  body: string;
  items: string[];
  platform: string;
  /** 每张配图单独的配文 / alt，key 是产出 id；封面仍是 items[0]，旧帖子没有这个字段 */
  captions?: Record<string, string>;
  updatedAt: number;
}

/* ---------------- API 接入 ---------------- */

export interface ApiKey {
  id: string;
  name: string;
  /** 'cloud' = 云端网关；'direct' = 用户自填 Key 直连 */
  channel: 'cloud' | 'direct';
  /** 掩码后的 Key，完整值只在创建时返回一次 */
  masked: string;
  createdAt: number;
  lastUsedAt?: number;
  on: boolean;
}

/* ---------------- 设置 ---------------- */

export type RunMode = 'desktop' | 'web';

/** 生成渠道：平台渠道（cloud）/ 自定义渠道（direct） */
export type ChannelId = 'cloud' | 'direct';

/** 某条渠道下按类型记住的默认模型 */
export interface ModelPicks {
  /** 文本模型：提示词助手与 Agent */
  text: string;
  image: string;
  video: string;
  audio: string;
}

export interface CheckInfo {
  ok: boolean;
  at: number;
  message: string;
}

export interface Settings {
  /** 账号服务（Fast-SSO 登录 / 注册 / 积分 / 充值） */
  account: AccountConfig;
  /** 可选：平台生成网关地址；未接入时留空，生成只走直连 TreeCloud */
  cloud: { baseUrl: string };
  runner: { concurrency: number };
  /** 高级选项：用户自填 TreeCloud Key 直连，不扣平台点数 */
  direct: {
    enabled: boolean;
    baseUrl: string;
    hasKey: boolean;
    keyHint?: string;
    lastCheck?: CheckInfo;
    /** 该渠道可用的文本模型（来自 GET /v1/models 里的对话模型） */
    chatModels: string[];
  };
  /** 当前生成渠道：cloud = 平台渠道（默认）；direct = 自定义渠道 */
  channel: ChannelId;
  /** 两个渠道各自记住的默认模型；空串 = 自动挑第一个可用模型 */
  models: Record<ChannelId, ModelPicks>;
  runtime: {
    mode: RunMode;
    host: string;
    port: number;
    lan: boolean;
    hasToken: boolean;
  };
}

export interface AppInfo {
  version: string;
  mode: RunMode;
  dataDir: string;
  platform: string;
  /** 运行在 Electron 桌面壳里 */
  desktop: boolean;
}

export interface SessionInfo {
  loggedIn: boolean;
  profile?: UserProfile;
  /** 登录页 / 云端不可达时的说明 */
  cloudReachable: boolean;
  cloudMessage?: string;
  /** 云端当前开放的支付渠道；未知（还没探测到）为 undefined，明确为空数组表示暂未开放充值 */
  payChannels?: PayChannel[];
  /** browser：系统浏览器 OIDC 授权码；device：设备码（开发用 Mock 云） */
  loginMode?: 'browser' | 'device';
  /** 是否支持在应用内注册 / 找回密码（Fast-SSO 账号服务） */
  registerEnabled?: boolean;
  /** 当前登录入口：个人账号或企业员工；未登录为 undefined */
  accountMode?: AccountMode;
  /** 企业模式下令牌所属租户 */
  tenant?: { id: string; name: string };
  /** 企业模式下当前账号已准入的应用 */
  apps?: string[];
  /** 企业模式下当前账号的租户角色 */
  roles?: string[];
}

export interface Bootstrap {
  app: AppInfo;
  projects: Project[];
  jobs: Job[];
  results: Result[];
  /** 云端钱包缓存；未登录为 null */
  wallet: WalletDto | null;
  session: SessionInfo;
  boards: Record<string, Board>;
  aesthetic: AestheticItem[];
  posts: Post[];
  models: ModelInfo[];
  channels: Channel[];
  settings: Settings;
  apiKeys: ApiKey[];
  ui: Record<string, unknown>;
}

/** 服务端推送的事件 */
export type ServerEvent =
  | { type: 'job'; job: Job }
  | { type: 'job.deleted'; id: string }
  | { type: 'result'; result: Result }
  | { type: 'result.deleted'; id: string }
  | { type: 'wallet'; wallet: WalletDto | null }
  | { type: 'session'; session: SessionInfo }
  | { type: 'order'; order: OrderDto }
  | { type: 'project'; project: Project }
  | { type: 'project.deleted'; id: string }
  | { type: 'board'; ws: string; board: Board }
  | { type: 'models'; models: ModelInfo[]; channels: Channel[] }
  | { type: 'settings'; settings: Settings }
  | { type: 'api'; apiKeys: ApiKey[] }
  | { type: 'notice'; level: 'info' | 'success' | 'warn' | 'ai'; title: string; desc?: string };

/* ---------------- 项目快照 / 批注（上下文包用） ---------------- */

/** 画板在某一刻的样子；只读回看，恢复时另存为新项目，不覆盖当前画布 */
export interface Snapshot {
  id: string;
  ws: string;
  name: string;
  /** 自动快照（关键动作前）会按数量上限清理，手动的不会 */
  auto: boolean;
  createdAt: number;
  board: Pick<Board, 'items' | 'links' | 'anchor'>;
}

export type SnapshotMeta = Omit<Snapshot, 'board'> & { items: number; links: number };

/** 持久化的批注（和前端 annotCache 同形）：key 是画布元素 id */
export interface StoredAnnot {
  id: number;
  kind: 'box' | 'brush' | 'point';
  x: number;
  y: number;
  w: number;
  h: number;
  pts?: [number, number][];
  text: string;
}
