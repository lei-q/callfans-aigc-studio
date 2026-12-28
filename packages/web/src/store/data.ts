import type { Board, Bootstrap, MediaType, ServerEvent, WalletDto } from '@aigc/shared';
import { TYPE_KEYS, VIDEO_DUR_DEF, VIDEO_DUR_MIN, pickVideoResolution } from '@aigc/shared';
import { api, ApiError, subscribe } from '../lib/api';
import { includeInHistory, rebaseBoard, snapOf } from './boardSync';
import { getState, setState, useStore, type State } from './index';
import { emptyBoard, modelsFor } from './selectors';
import { toast } from './toast';

/* ============================================================================
   数据层：首屏一次拉全量，之后靠服务端事件（SSE）增量更新。
   画板改动 350ms 内写回服务端；界面偏好也记在服务端。
   ========================================================================== */

const byCreatedDesc = <T extends { createdAt: number }>(a: T, b: T) => b.createdAt - a.createdAt;

function upsert<T extends { id: string }>(list: T[], item: T, sort?: (a: T, b: T) => number) {
  const i = list.findIndex((x) => x.id === item.id);
  if (i >= 0) list[i] = item;
  else {
    list.unshift(item);
    if (sort) list.sort(sort);
  }
}

/** 当前参数里的模型不属于当前渠道时，换成这个渠道里选定的模型，没选就是第一个可用模型 */
export function fixParams(s: State) {
  const picks = s.settings ? s.settings.models[s.settings.channel] : { text: '', image: '', video: '', audio: '' };
  for (const t of TYPE_KEYS as MediaType[]) {
    const p = s.params[t];
    const list = modelsFor(s, t, t === 'audio' ? p.use : undefined).filter((m) => m.status === 'on');
    if (!list.some((m) => m.id === p.model) && list.length) {
      const want = picks[t];
      p.model = list.some((m) => m.id === want) ? want : list[0].id;
    }
    const m = s.models.find((x) => x.id === p.model);
    /* 时长是自定义输入：只把超出模型上限的值收回来，不再往固定档位上对齐 */
    if (t === 'video') {
      const cap = m?.maxDur;
      if (!Number.isFinite(p.dur) || (p.dur || 0) < VIDEO_DUR_MIN) p.dur = VIDEO_DUR_DEF;
      else if (cap && p.dur! > cap) p.dur = cap;
    }
    if (t === 'video' && m?.videoRes?.length) p.vres = pickVideoResolution(p.vres, m.videoRes);
  }
}

const UI_KEYS = ['formOpen', 'agentDock', 'canvasOpen', 'ws', 'type', 'adv', 'params', 'customCamera', 'divergeAxes', 'groupAxes', 'cropRatios', 'platformPicks', 'libraryOrder'] as const;

let subscribed = false;
let walletPoll: ReturnType<typeof setInterval> | null = null;
let walletBusy = false;

/** 账户积分：主动向账号服务查一次，结果走同一份 store（顶栏、充值抽屉、设置页都会跟着变） */
export async function refreshWallet() {
  if (walletBusy || !getState().session?.loggedIn) return;
  walletBusy = true;
  try {
    const { wallet } = await api.post<{ wallet: WalletDto | null }>('/api/billing/wallet/refresh');
    if (wallet) setState((s) => void (s.wallet = wallet));
  } catch {
    /* 查询失败不打扰用户：积分以服务端账本为准，下一轮再试 */
  } finally {
    walletBusy = false;
  }
}

/** 每 10 秒刷新一次积分；页面在后台时跳过，切回前台立刻补一次 */
const WALLET_POLL_MS = 10_000;
function startWalletPoll() {
  if (walletPoll) return;
  walletPoll = setInterval(() => {
    if (!document.hidden) void refreshWallet();
  }, WALLET_POLL_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refreshWallet();
  });
}

export async function boot() {
  try {
    const b = await api.get<Bootstrap>('/api/bootstrap');
    const firstBoot = !getState().ready;
    syncFromServer(() => setState((s) => {
      s.app = b.app;
      s.projects = b.projects;
      s.jobs = b.jobs;
      s.results = b.results;
      s.wallet = b.wallet;
      s.session = b.session;
      for (const p of b.projects) receiveBoard(s, p.id, b.boards[p.id] ?? emptyBoard());
      const projectIds = new Set(b.projects.map((p) => p.id));
      for (const ws of Object.keys(s.boards)) {
        if (!projectIds.has(ws)) {
          delete s.boards[ws];
          dirtyBoards.delete(ws);
          serverBoards.delete(ws);
          lastSnap.delete(ws);
        }
      }
      s.aesthetic = b.aesthetic;
      s.posts = b.posts;
      s.models = b.models;
      s.channels = b.channels;
      s.settings = b.settings;
      s.apiKeys = b.apiKeys;
      if (firstBoot) restoreUi(s, { ...b.ui, ...pendingUi });
      if (!projectIds.has(s.ws)) s.ws = b.projects[0]?.id || '';
      fixParams(s);
      s.ready = true;
      s.bootError = null;
    }));
    for (const [ws, board] of Object.entries(getState().boards)) {
      lastSnap.set(ws, snapOf(board));
    }
    for (const ws of dirtyBoards) scheduleSave(ws);
    if (Object.keys(pendingUi).length) scheduleUi();
    /* 批注：服务端存着的先灌回来（和刷新前一样继续标） */
    void api
      .get<{ annotations: Record<string, Record<string, import('../canvas/annot').Annot[]>> }>('/api/annotations')
      .then((r) => {
        const merged: Record<string, import('../canvas/annot').Annot[]> = {};
        for (const [ws, m] of Object.entries(r.annotations)) {
          annotSaved.set(ws, JSON.stringify(m));
          Object.assign(merged, m);
        }
        if (Object.keys(merged).length) setState((st) => void (st.annotCache = { ...merged, ...st.annotCache }));
      })
      .catch(() => {});
    startWalletPoll();
    if (!subscribed) {
      subscribed = true;
      subscribe(applyEvent, (ok) => {
        const was = getState().online;
        setState((s) => void (s.online = ok));
        /* 断线重连后补一次全量，避免漏掉断线期间的事件 */
        if (ok && !was) void boot();
      });
      setTimeout(() => toast('ai', '欢迎来到 AIGC 创作台', '写下提示词，生成结果会自动排入画布。'), 400);
    }
  } catch (e) {
    setState((s) => void (s.bootError = (e as Error).message || '连不上本机服务'));
  }
}

export function applyEvent(raw: unknown) {
  const e = raw as ServerEvent;
  if (e.type === 'notice') {
    toast(e.level, e.title, e.desc);
    return;
  }
  if (e.type === 'board') {
    syncFromServer(() => setState((s) => {
      if (s.projects.some((project) => project.id === e.ws)) receiveBoard(s, e.ws, e.board);
    }));
    return;
  }
  setState((s) => {
    switch (e.type) {
      case 'job':
        upsert(s.jobs, e.job, byCreatedDesc);
        break;
      case 'job.deleted':
        s.jobs = s.jobs.filter((j) => j.id !== e.id);
        delete s.expanded[e.id];
        break;
      case 'result':
        upsert(s.results, e.result, byCreatedDesc);
        break;
      case 'result.deleted':
        s.results = s.results.filter((r) => r.id !== e.id);
        s.libSelect = s.libSelect.filter((x) => x !== e.id);
        break;
      case 'wallet':
        s.wallet = e.wallet;
        break;
      case 'session':
        s.session = e.session;
        /* 登录流程由轮询结果（成功 / 被拒 / 过期）收尾；这里清掉会把「登录失败的原因」一起吞掉 */
        if (!e.session.loggedIn) {
          s.wallet = null;
          /* 订单是账号的：退出后换另一个账号登录，不能还看到上一个账号的订单与进行中的支付 */
          s.orders = [];
          s.activeOrder = null;
        }
        fixParams(s);
        break;
      case 'order':
        upsert(s.orders, e.order, (a, b2) => b2.createdAt - a.createdAt);
        if (s.activeOrder && s.activeOrder.id === e.order.id) s.activeOrder = e.order;
        break;
      case 'project':
        upsert(s.projects, e.project, (a, b) => a.createdAt - b.createdAt);
        if (!s.boards[e.project.id]) s.boards[e.project.id] = emptyBoard();
        break;
      case 'project.deleted':
        s.projects = s.projects.filter((p) => p.id !== e.id);
        delete s.boards[e.id];
        /* 服务端连带删了这个项目的任务、产出、帖子，只发了一个事件：本地也要一起清，否则「全部项目」里还有点不开的幽灵产出 */
        s.jobs = s.jobs.filter((j) => j.ws !== e.id);
        s.results = s.results.filter((r) => r.ws !== e.id);
        s.posts = s.posts.filter((p) => p.ws !== e.id);
        delete s.history[e.id];
        delete s.future[e.id];
        s.libSelect = [];
        dirtyBoards.delete(e.id);
        serverBoards.delete(e.id);
        lastSnap.delete(e.id);
        if (s.ws === e.id) s.ws = s.projects[0]?.id || '';
        break;
      case 'models':
        s.models = e.models;
        s.channels = e.channels;
        fixParams(s);
        break;
      case 'settings':
        s.settings = e.settings;
        fixParams(s);
        break;
      case 'api':
        s.apiKeys = e.apiKeys;
        break;
    }
  });
}

/* ---------------- 画板持久化 + 撤销快照 ---------------- */

const serverBoards = new Map<string, Board>();
const lastSnap = new Map<string, string>();
const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
const savingBoards = new Set<string>();
/** 改了但还没确认写进本机服务的画板：断线重连后要保留本地版本并补写，不能被服务端旧版本覆盖 */
const dirtyBoards = new Set<string>();
let applyingSnap = false;
/** 正在写撤销栈：嵌套 setState 通知时不要再当成一次画板改动 */
let recordingHistory = false;
let receiving = false;

function syncFromServer(apply: () => void) {
  receiving = true;
  try {
    silently(apply);
  } finally {
    receiving = false;
  }
}

function receiveBoard(state: State, ws: string, board: Board, acknowledged?: Board) {
  const previous = serverBoards.get(ws);
  if (previous && (previous.revision ?? 0) >= (board.revision ?? 0)) return;
  const local = state.boards[ws];
  if (local && previous) {
    const knownIds = new Set([...previous.items, ...local.items, ...(acknowledged?.items ?? [])].map(({ id }) => id));
    const items = board.items.filter(({ id }) => !knownIds.has(id));
    if (items.length) {
      const newIds = new Set(items.map(({ id }) => id));
      const additions = { items, links: board.links.filter(({ from, to }) => newIds.has(from) || newIds.has(to)) };
      if (state.history[ws]) state.history[ws] = state.history[ws].map((snapshot) => includeInHistory(snapshot, additions));
      if (state.future[ws]) state.future[ws] = state.future[ws].map((snapshot) => includeInHistory(snapshot, additions));
    }
  }
  state.boards[ws] = local && dirtyBoards.has(ws) ? rebaseBoard(acknowledged ?? previous ?? emptyBoard(), local, board) : board;
  serverBoards.set(ws, board);
}

/**
 * 产出从画布上拿掉（删除 / 撤销 / 清空）后：没有任何画板还引用它、又没存进素材库的，退回草稿箱。
 * 否则它的 home 停在 canvas，收件箱、草稿箱、素材库三处都列不出来。
 */
export function releaseCanvasOrphans() {
  const s = getState();
  const used = new Set<string>();
  for (const b of Object.values(s.boards)) for (const i of b.items) if (i.rid) used.add(i.rid);
  const orphans = s.results.filter((r) => r.home === 'canvas' && !used.has(r.id));
  if (!orphans.length) return;
  setState((st) => {
    for (const r of st.results) if (r.home === 'canvas' && !used.has(r.id)) r.home = 'draft';
  });
  for (const r of orphans) void api.patch(`/api/results/${r.id}`, { home: 'draft' }).catch(() => {});
}

function scheduleSave(ws: string) {
  dirtyBoards.add(ws);
  const t = saveTimers.get(ws);
  if (t) clearTimeout(t);
  saveTimers.set(
    ws,
    setTimeout(async () => {
      saveTimers.delete(ws);
      if (!dirtyBoards.has(ws) || savingBoards.has(ws)) return;
      const b = getState().boards[ws];
      if (!b || !getState().projects.some((p) => p.id === ws)) {
        dirtyBoards.delete(ws);
        return;
      }
      savingBoards.add(ws);
      let retry = true;
      try {
        const { board } = await api.put<{ board: Board }>(`/api/boards/${ws}`, { ...b, revision: serverBoards.get(ws)?.revision ?? 0 });
        if (getState().boards[ws] === b) dirtyBoards.delete(ws);
        syncFromServer(() => setState((s) => {
          if (s.boards[ws]) receiveBoard(s, ws, board, b);
        }));
      } catch (error) {
        const conflict = error instanceof ApiError && error.status === 409 ? (error.body as { board?: Board })?.board : undefined;
        if (conflict) {
          syncFromServer(() => setState((s) => {
            if (s.boards[ws]) receiveBoard(s, ws, conflict);
          }));
        } else {
          retry = false;
          toast('warn', '画板没能保存', '恢复连接后会补写');
        }
      } finally {
        savingBoards.delete(ws);
        if (retry && dirtyBoards.has(ws)) scheduleSave(ws);
      }
    }, 350),
  );
}

/** 不进撤销栈的改动（比如文字实测宽高回写）放在这里面执行 */
export function silently(fn: () => void) {
  const previous = applyingSnap;
  applyingSnap = true;
  try {
    fn();
  } finally {
    applyingSnap = previous;
  }
}

let persisting = false;

export function startPersistence() {
  if (persisting) return;
  persisting = true;
  useStore.subscribe((s, prev) => {
    if (recordingHistory) return;
    if (s.boards !== prev.boards) {
      for (const [ws, board] of Object.entries(s.boards)) {
        const prevBoard = prev.boards[ws];
        if (prevBoard === board) continue;
        if (!receiving) scheduleSave(ws);
        if (!prevBoard || (prevBoard.items === board.items && prevBoard.links === board.links)) continue;
        const k = snapOf(board);
        /* 本次会话新建的项目没有快照：以改动前的画板作为第一个撤销点 */
        const last = lastSnap.get(ws) ?? snapOf(prevBoard);
        if (k === last) {
          lastSnap.set(ws, k);
          continue;
        }
        if (!applyingSnap) {
          /* 同步入栈：拖拽、连线、对齐可能在同一帧里连续发生，延迟入栈会让撤销丢步 */
          recordingHistory = true;
          try {
            setState((st) => {
              const h = (st.history[ws] = st.history[ws] || []);
              h.push(last);
              if (h.length > 40) h.shift();
              st.future[ws] = [];
            });
          } finally {
            recordingHistory = false;
          }
        }
        lastSnap.set(ws, k);
      }
    }
    if (prev.ready && !receiving) noteUiChanges(s, prev);
    if (s.annotCache !== prev.annotCache) scheduleAnnots();
  });
}

/* 批注也要落盘：上下文包要用，刷新后也不该丢。按项目拆开存，key 是画布元素 id */
let annotTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleAnnots() {
  if (annotTimer) clearTimeout(annotTimer);
  annotTimer = setTimeout(() => {
    const s = getState();
    for (const [ws, board] of Object.entries(s.boards)) {
      const ids = new Set(board.items.map((i) => i.id));
      const mine = Object.fromEntries(Object.entries(s.annotCache).filter(([id, list]) => ids.has(id) && list.length));
      const key = JSON.stringify(mine);
      if (annotSaved.get(ws) === key) continue;
      annotSaved.set(ws, key);
      api.put(`/api/annotations/${ws}`, mine).catch(() => annotSaved.delete(ws));
    }
  }, 700);
}
const annotSaved = new Map<string, string>();

const UI_STORAGE = 'aigc:pending-ui';
let pendingUi: Record<string, unknown> = {};
try {
  pendingUi = JSON.parse(localStorage.getItem(UI_STORAGE) || '{}') || {};
} catch {
  // 禁用浏览器存储时仍可保存到本机服务。
}

function restoreUi(state: State, ui: Record<string, unknown>) {
  for (const key of ['formOpen', 'agentDock', 'canvasOpen', 'adv', 'customCamera'] as const) {
    if (typeof ui[key] === 'boolean') state[key] = ui[key];
  }
  for (const key of ['divergeAxes', 'groupAxes', 'cropRatios', 'platformPicks', 'libraryOrder'] as const) {
    if (Array.isArray(ui[key])) state[key] = ui[key].filter((item): item is string => typeof item === 'string');
  }
  if (typeof ui.ws === 'string') state.ws = ui.ws;
  if (TYPE_KEYS.includes(ui.type as MediaType)) state.type = ui.type as MediaType;
  const params = ui.params as Partial<State['params']> | undefined;
  for (const type of TYPE_KEYS) {
    const saved = params?.[type];
    if (saved && typeof saved === 'object') Object.assign(state.params[type], saved);
  }
}

function cachePendingUi() {
  try {
    if (Object.keys(pendingUi).length) localStorage.setItem(UI_STORAGE, JSON.stringify(pendingUi));
    else localStorage.removeItem(UI_STORAGE);
  } catch {
    // 服务端保存不依赖浏览器存储。
  }
}

function noteUiChanges(state: State, previous: State) {
  const changed = UI_KEYS.filter((key) => state[key] !== previous[key]);
  if (!changed.length) return;
  for (const key of changed) pendingUi[key] = state[key];
  cachePendingUi();
  scheduleUi();
}

let uiTimer: ReturnType<typeof setTimeout> | null = null;
let savingUi = false;
function scheduleUi() {
  if (uiTimer) clearTimeout(uiTimer);
  uiTimer = setTimeout(async () => {
    uiTimer = null;
    if (savingUi || !Object.keys(pendingUi).length) return;
    savingUi = true;
    const sent = { ...pendingUi };
    try {
      await api.put('/api/ui', sent);
      for (const key of Object.keys(sent)) {
        if (pendingUi[key] === sent[key]) delete pendingUi[key];
      }
      cachePendingUi();
      if (Object.keys(pendingUi).length) scheduleUi();
    } catch {
      // 下次重连时补写，刷新期间保留刚修改的参数。
    } finally {
      savingUi = false;
    }
  }, 250);
}

function applySnap(ws: string, k: string) {
  const b = JSON.parse(k) as { i: Board['items']; l: Board['links'] };
  applyingSnap = true;
  setState((s) => {
    const board = s.boards[ws];
    if (!board) return;
    board.items = b.i;
    board.links = b.l;
    s.canvasSel = [];
    s.linkSel = null;
    s.cvsMenu = null;
  });
  applyingSnap = false;
  lastSnap.set(ws, k);
  releaseCanvasOrphans();
}

export function undo() {
  const s = getState();
  const ws = s.ws;
  const h = s.history[ws] || [];
  if (!h.length) {
    toast('info', '没有可撤销的操作');
    return;
  }
  const cur = snapOf(s.boards[ws]);
  const prev = h[h.length - 1];
  setState((st) => {
    st.history[ws].pop();
    (st.future[ws] = st.future[ws] || []).push(cur);
  });
  applySnap(ws, prev);
  toast('info', '已撤销', `还能撤 ${h.length - 1} 步`);
}

export function redo() {
  const s = getState();
  const ws = s.ws;
  const f = s.future[ws] || [];
  if (!f.length) {
    toast('info', '没有可重做的操作');
    return;
  }
  const cur = snapOf(s.boards[ws]);
  const next = f[f.length - 1];
  setState((st) => {
    st.future[ws].pop();
    (st.history[ws] = st.history[ws] || []).push(cur);
  });
  applySnap(ws, next);
  toast('info', '已重做');
}
