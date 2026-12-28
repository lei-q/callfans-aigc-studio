import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import type {
  AestheticItem,
  AgentResult,
  ApiKey,
  AppInfo,
  Board,
  Channel,
  EditOpsMap,
  Job,
  JobParams,
  LoginStartReply,
  MediaType,
  ModelInfo,
  OptimizeReply,
  OrderDto,
  PackDto,
  PayChannel,
  Post,
  Project,
  RefInput,
  Result,
  SessionInfo,
  Settings,
  UpdateState,
  WalletDto,
} from '@aigc/shared';
import { EDIT_DEF, PEN_COLORS } from '@aigc/shared';

export type Page = 'studio' | 'jobs' | 'library' | 'projects' | 'models' | 'api' | 'aesthetic' | 'settings';
export interface AgentPlanState {
  goal: string;
  loading: boolean;
  error: string | null;
  summary: string;
  steps: (import('@aigc/shared').AgentPlanStep & { model: string })[] | null;
  submitting: boolean;
}

export type DrawerType = 'result' | 'help' | 'queue' | 'ref-add' | 'topup' | 'edit' | 'post' | 'project' | 'account';

export interface Toast {
  id: number;
  type: 'ai' | 'success' | 'info' | 'warn';
  title: string;
  desc?: string;
  out?: boolean;
}

export type StudioParams = JobParams & { model: string };

export interface State {
  /* ---------------- 数据 ---------------- */
  ready: boolean;
  online: boolean;
  bootError: string | null;
  app: AppInfo | null;
  projects: Project[];
  jobs: Job[];
  results: Result[];
  /** 云端钱包缓存；未登录为 null */
  wallet: WalletDto | null;
  session: SessionInfo | null;
  boards: Record<string, Board>;
  aesthetic: AestheticItem[];
  posts: Post[];
  models: ModelInfo[];
  channels: Channel[];
  settings: Settings | null;
  apiKeys: ApiKey[];
  /** 桌面端自动更新：主进程推送的最新状态；Web 模式为 null */
  update: UpdateState | null;

  /* ---------------- 账号 / 充值 ---------------- */
  loginFlow: (LoginStartReply & { startedAt: number }) | null;
  /** 结算幂等键：同一档位/渠道的重试复用，成功后清空 */
  checkoutKey: string | null;
  loginError: string | null;
  packs: PackDto[];
  packsLoading: boolean;
  payChannel: PayChannel;
  activeOrder: OrderDto | null;
  orders: OrderDto[];

  /* ---------------- 导航 ---------------- */
  page: Page;
  ws: string;
  wsMenu: boolean;
  studioTab: 'gen' | 'edit';
  type: MediaType;
  drawer: { type: DrawerType; id?: string } | null;

  /* ---------------- 生成表单 ---------------- */
  prompt: Record<MediaType, string>;
  negative: Record<MediaType, string>;
  refs: Record<MediaType, RefInput[]>;
  params: Record<MediaType, StudioParams>;
  optimize: OptimizeReply | null;
  optimizing: boolean;
  adv: boolean;
  customCamera: boolean;
  genLock: boolean;

  /* ---------------- 列表筛选 ---------------- */
  queueFilter: 'all' | 'failed';
  jobFilter: 'all' | 'failed' | 'running';
  expanded: Record<string, boolean>;
  libTab: 'lib' | 'draft' | 'post';
  libFilter: string;
  libSearch: string;
  libScope: 'ws' | 'all';
  libSelect: string[];
  libraryOrder: string[];
  refScope: 'ws' | 'all';
  editScope: 'ws' | 'all';
  aestheticFilter: 'all' | 'image' | 'video' | 'web';

  /* ---------------- 编辑器 ---------------- */
  editPick: Record<MediaType, string | null>;
  /** 视频 / 音频正在渲染（ffmpeg 要几秒到几分钟，期间不能重复点保存） */
  editBusy: boolean;
  editOps: EditOpsMap;

  /* ---------------- 播放 ---------------- */
  play: { id: string | null; t: number };

  /* ---------------- 画布 ---------------- */
  canvasOpen: boolean;
  cvsFull: boolean;
  formOpen: boolean;
  canvasSel: string[];
  linkSel: string | null;
  linkFrom: string | null;
  cvsMenu: { x: number; y: number } | null;
  cvsPop: { rid: string; sx: number; sy: number } | null;
  cvsPen: { on: boolean; color: string; lw: number };
  editTextId: string | null;
  linkLabelEdit: string | null;
  diverge: { ids: string[]; axes: string[]; instruction: string } | null;
  /** 发散面板上次勾选的方向：关掉再打开沿用，不回到出厂默认 */
  divergeAxes: string[];
  groupAxes: string[];
  cropRatios: string[];
  platformPicks: string[];
  platforms: { ids: string[]; picks: string[] } | null;
  /** 裁切弹层 / 视频工具弹层：对哪个画布元素操作 */
  crop: { srcId: string } | null;
  vtool: { srcId: string } | null;
  compare: { ids: string[] } | null;
  regen: { srcId: string } | null;
  annot: { srcId: string } | null;
  snapOpen: boolean;
  agentPlan: AgentPlanState;
  linkDl: boolean;
  group: { srcId: string; axes: string[]; adds: Record<string, string> } | null;
  check: { ids: string[] } | null;
  /** 批注缓存：画布元素 id → 批注；只在本次会话里，生成提交后清掉 */
  annotCache: Record<string, import('../canvas/annot').Annot[]>;
  agent: { open: boolean; result: AgentResult | null; loading: boolean };
  agentPos: { x: number; y: number } | null;
  agentDock: boolean;
  canvasConfirm: boolean;
  cvsSpace: boolean;
  dragRid: string | null;
  refDropHot: boolean;
  history: Record<string, string[]>;
  future: Record<string, string[]>;

  toasts: Toast[];
}

export const cloneEditDefaults = (): EditOpsMap => ({
  image: { ...EDIT_DEF.image },
  video: { ...EDIT_DEF.video },
  audio: { ...EDIT_DEF.audio },
});

export const initialState: State = {
  ready: false,
  online: true,
  bootError: null,
  app: null,
  projects: [],
  jobs: [],
  results: [],
  wallet: null,
  session: null,
  boards: {},
  aesthetic: [],
  posts: [],
  models: [],
  channels: [],
  settings: null,
  apiKeys: [],
  update: null,

  loginFlow: null,
  checkoutKey: null,
  loginError: null,
  packs: [],
  packsLoading: false,
  payChannel: 'huifu',
  activeOrder: null,
  orders: [],

  page: 'studio',
  ws: '',
  wsMenu: false,
  studioTab: 'gen',
  type: 'image',
  drawer: null,

  prompt: { image: '', video: '', audio: '' },
  negative: { image: '', video: '', audio: '' },
  refs: { image: [], video: [], audio: [] },
  params: {
    image: { model: '', ratio: '1:1', count: 4, res: '2k', seed: '', refWeight: 0.6, format: 'PNG' },
    video: { model: '', ratio: '9:16', dur: 3, cam: '', firstFrame: true, loop: false, vres: '720p' },
    audio: { model: '', use: 'tts', dur: 30, voice: 'lan', mood: 'morning', lang: '中文', volume: 80 },
  },
  optimize: null,
  optimizing: false,
  adv: false,
  customCamera: true,
  genLock: false,

  queueFilter: 'all',
  jobFilter: 'all',
  expanded: {},
  libTab: 'lib',
  libFilter: 'all',
  libSearch: '',
  libScope: 'ws',
  libSelect: [],
  libraryOrder: [],
  refScope: 'ws',
  editScope: 'ws',
  aestheticFilter: 'all',

  editPick: { image: null, video: null, audio: null },
  editBusy: false,
  editOps: cloneEditDefaults(),

  play: { id: null, t: 0 },

  canvasOpen: true,
  cvsFull: false,
  formOpen: true,
  canvasSel: [],
  linkSel: null,
  linkFrom: null,
  cvsMenu: null,
  cvsPop: null,
  cvsPen: { on: false, color: PEN_COLORS[0], lw: 3 },
  editTextId: null,
  linkLabelEdit: null,
  diverge: null,
  divergeAxes: [],
  groupAxes: [],
  cropRatios: [],
  platformPicks: [],
  platforms: null,
  crop: null,
  vtool: null,
  compare: null,
  regen: null,
  annot: null,
  snapOpen: false,
  agentPlan: { goal: '', loading: false, error: null, summary: '', steps: null, submitting: false },
  linkDl: false,
  group: null,
  check: null,
  annotCache: {},
  agent: { open: false, result: null, loading: false },
  agentPos: null,
  agentDock: false,
  canvasConfirm: false,
  cvsSpace: false,
  dragRid: null,
  refDropHot: false,
  history: {},
  future: {},

  toasts: [],
};

export const useStore = create<State>()(immer(() => initialState));

export const getState = () => useStore.getState();
export const setState = (fn: (s: State) => void) => useStore.setState(fn);
