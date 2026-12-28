import type { AgentEnhanceReply, AgentPlanReply, AgentPlanStep, AgentResult, Board, CanvasItem, CanvasView, MediaType, Result, TextSize } from '@aigc/shared';
import {
  DIVERGE_AXES,
  GROUP_AXES,
  MAX_JOB_BATCH,
  MAX_REFS,
  PLATFORMS,
  TYPES,
  VIDEO_DUR_DEF,
  agentParamText,
  agentReadBoard,
  clamp,
  ratioLabel,
  fileKindOf,
  hostOf,
  isDirectVideo,
  postPlatformOf,
  round1,
  singleUnitCost,
  uid,
  videoPlatformOf,
  type CreateJobBody,
  type Job,
  type LinkPreview,
} from '@aigc/shared';
import { api } from '../lib/api';
import { copyText, downloadText, downloadUrl, pickFiles, readText, thumbOf } from '../lib/util';
import { getState, setState, type State } from '../store';
import { addRefs, addToAesthetic, batchDownload, canAfford, jobBody, refOfResult, uploadFiles } from '../store/actions';
import { fixParams, releaseCanvasOrphans, silently } from '../store/data';
import { boardOf, canvasHas, canvasItems, canvasLinks, canvasSelItems, emptyBoard, jobById, modelOf, resultById, savedToLib, wsShort } from '../store/selectors';
import { toast, toastError } from '../store/toast';
import { CVS_AR, CVS_H_NODE, CVS_H_POST, CVS_H_WEB, CVS_W, CVS_W_TEXT, TEXT_H, TEXT_SIZE_NAME, cvsBounds, cvsItemH, cvsItemW, cvsZ, inGroup } from './geometry';

/* ============================================================================
   画布动作：所有对画板数据的修改都从这里走（撤销快照与持久化由数据层统一处理）
   ========================================================================== */

/** 视口：平移缩放期间先改这里和 DOM，停下来再写回 store */
export const live: { ws: string; view: CanvasView | null } = { ws: '', view: null };

export const currentView = (s: State = getState()): CanvasView =>
  live.ws === s.ws && live.view ? live.view : boardOf(s).view || { x: 40, y: 40, k: 1 };

export const viewportEl = () => document.getElementById('cvsViewport');

export function mutateBoard(fn: (b: Board, s: State) => void) {
  setState((s) => {
    if (!s.ws) return;
    const b = (s.boards[s.ws] = s.boards[s.ws] || emptyBoard());
    fn(b, s);
  });
}

export function setView(v: CanvasView) {
  live.ws = getState().ws;
  live.view = v;
  mutateBoard((b) => {
    b.view = { x: Math.round(v.x), y: Math.round(v.y), k: v.k };
  });
}

const selected = () => canvasSelItems(getState());

/* ---------------- 进画布 ---------------- */

/** 没指定落点（点「放进画布」）：在当前视野里按网格找第一个不压住已有元素的空位；视野排满了就放中央 */
function freeSpot(s: State) {
  const vp = viewportEl();
  const v = currentView();
  const taken = canvasItems(s);
  const x0 = vp ? -v.x / v.k + 40 : 40;
  const y0 = vp ? -v.y / v.k + 40 : 40;
  const x1 = vp ? (vp.clientWidth - v.x) / v.k - CVS_W - 20 : 40 + 3 * (CVS_W + 24);
  const y1 = vp ? (vp.clientHeight - v.y) / v.k - 210 : Infinity;
  const hits = (x: number, y: number) =>
    taken.some((t) => t.kind !== 'group' && t.x < x + CVS_W + 12 && t.x + cvsItemW(t) > x - 12 && t.y < y + 200 && t.y + cvsItemH(t) > y - 12);
  for (let y = y0; y <= Math.max(y0, y1); y += 210) {
    for (let x = x0; x <= Math.max(x0, x1); x += CVS_W + 24) {
      if (!hits(x, y)) return { x: Math.round(x), y: Math.round(y) };
    }
  }
  return dropPoint(null, null);
}

/** 把一条产出放进画布：收件箱里算「留用」，草稿箱里算「捞回来」 */
export function keepResult(rid: string, at?: { x: number; y: number }, opts: { quiet?: boolean; linkFrom?: string } = {}): string | null {
  const s = getState();
  const r = resultById(s, rid);
  if (!r) return null;
  if (canvasHas(s, rid)) {
    if (!opts.quiet) toast('info', '已经在画布上了', r.title);
    return null;
  }
  const from = r.home;
  /* 没指定落点（点「放进画布」）：放在当前视野中央，并错开已有元素，不要排到屏幕外 */
  const pos = at || freeSpot(s);
  const id = uid('c');
  const j = jobById(s, r.job);
  mutateBoard((b) => {
    b.items.push({
      id,
      kind: 'media',
      type: r.type,
      src: r.src,
      thumb: thumbOf(r) || undefined,
      t: r.title,
      rid,
      x: Math.round(pos.x),
      y: Math.round(pos.y),
      ar: r.type === 'image' && r.ratio ? ratioAr(r.ratio) : undefined,
      dur: r.dur || undefined,
      seed: r.seed,
    });
    /* 从某张图发散 / 适配出来的，拖进来时自动连回源元素——产出天然有结构 */
    if (j?.fromCvsId && b.items.some((x) => x.id === j.fromCvsId)) b.links.push({ id: uid('L'), from: j.fromCvsId, to: id });
    /* 裁切 / 取帧得到的新元素：连回它的来源，来龙去脉一眼能看清 */
    else if (opts.linkFrom && b.items.some((x) => x.id === opts.linkFrom)) b.links.push({ id: uid('L'), from: opts.linkFrom, to: id });
  });
  setState((st) => {
    st.canvasOpen = true;
    const res = st.results.find((x) => x.id === rid);
    if (res && (from === 'inbox' || from === 'draft')) res.home = 'canvas';
  });
  if (from === 'inbox' || from === 'draft') void api.patch(`/api/results/${rid}`, { home: 'canvas' }).catch(() => {});
  if (!opts.quiet) toast('success', from === 'draft' ? '已从草稿箱捞回画布' : '已放进画布', `${r.title} · 满意后可以保存到素材库`);
  return id;
}

/**
 * 裁切 / 取帧都要「产出」做来源：本地上传的素材没有产出记录，这里先登记一条（同一文件只登记一次），
 * 并把产出 id 写回画布元素。拿不到就提示原因并返回 null。
 */
export async function ensureRid(itemId: string): Promise<string | null> {
  const s = getState();
  const it = canvasItems(s).find((x) => x.id === itemId);
  if (!it || it.kind !== 'media') return null;
  if (it.rid && resultById(s, it.rid)) return it.rid;
  if (!it.src || !it.src.startsWith('/files/')) {
    toast('warn', '这个素材没有本机文件', '只有生成的产出和本地上传的文件才能裁切 / 取帧；链接素材请先下载到本地');
    return null;
  }
  try {
    const { result } = await api.post<{ result: Result }>('/api/results/local', {
      src: it.src,
      ws: s.ws,
      type: it.type || 'image',
      title: it.t || '本地素材',
      ratio: it.ar ? ratioLabel(1, it.ar) : undefined,
      dur: it.dur,
    });
    setState((st) => {
      if (!st.results.some((x) => x.id === result.id)) st.results.unshift(result);
    });
    silently(() =>
      mutateBoard((b) => {
        const x = b.items.find((y) => y.id === itemId);
        if (x) x.rid = result.id;
      }),
    );
    return result.id;
  } catch (e) {
    toastError(e, '没能登记这个素材');
    return null;
  }
}

/** 把裁切 / 取帧得到的新产出摆在来源元素下面一排，并连回来源 */
export function placeDerived(srcItemId: string, results: Result[]) {
  const it = canvasItems(getState()).find((x) => x.id === srcItemId);
  if (!it) return;
  const y = it.y + cvsItemH(it) + 28;
  results.forEach((r, i) => {
    setState((st) => {
      if (!st.results.some((x) => x.id === r.id)) st.results.unshift(r);
    });
    keepResult(r.id, { x: it.x + i * (CVS_W + 20), y }, { quiet: true, linkFrom: srcItemId });
  });
}

export function cropOpen() {
  const it = selected()[0];
  setState((s) => void (s.cvsMenu = null));
  if (!it || it.kind !== 'media' || it.type !== 'image') {
    toast('info', '先选中一张图片');
    return;
  }
  setState((s) => void ((s.crop = { srcId: it.id }), (s.diverge = null), (s.platforms = null)));
}

export function compareOpen() {
  const sel = selected().filter((i) => i.kind === 'media');
  setState((s) => void (s.cvsMenu = null));
  if (sel.length < 2) return toast('info', '先选 2 到 4 个素材', '按住 Shift 点选，或者框选');
  if (sel.length > 4) return toast('info', '一次最多并排 4 个', '少选几个，对比起来才看得清');
  setState((s) => void (s.compare = { ids: sel.map((i) => i.id) }));
}

/** 关键动作之前自动存一份快照（不阻塞、失败不打扰）；服务端只留最近 30 个自动快照 */
export function autoSnapshot(name: string) {
  const s = getState();
  if (!s.ws || !canvasItems(s).length) return;
  void api.post('/api/snapshots', { ws: s.ws, name, auto: true }).catch(() => {});
}

/** 把转写文字作为一个文字元素放在视频旁边，并连回视频 */
export function addTranscriptText(srcId: string, text: string) {
  const it = canvasItems(getState()).find((x) => x.id === srcId);
  if (!it || !text.trim()) return;
  const id = uid('c');
  mutateBoard((b) => {
    b.items.push({ id, kind: 'text', text: text.trim().slice(0, 4000), size: 'sm', x: Math.round(it.x + cvsItemW(it) + 40), y: Math.round(it.y) });
    b.links.push({ id: uid('L'), from: srcId, to: id });
  });
  toast('success', '转写文字已放进画布', '在视频右边，并连回视频');
}

export function linkDlOpen() {
  setState((s) => void ((s.cvsMenu = null), (s.linkDl = true)));
}

export function snapshotsOpen() {
  setState((s) => void ((s.cvsMenu = null), (s.snapOpen = true)));
}

export function groupOpen() {
  const it = selected()[0];
  setState((s) => void (s.cvsMenu = null));
  const s = getState();
  if (!it || it.kind !== 'media' || it.type !== 'image') return toast('info', '先选中一张图片作为锚点', '组图以它的主体和整体风格为准');
  if (!sourceBase(s, it).trim()) return toast('warn', '这张图没有可用的描述', '换一张生成出来的图当锚点，或先在创作页写好描述');
  setState((st) => void (st.group = { srcId: it.id, axes: [...st.groupAxes], adds: {} }));
}

export function checkOpen() {
  const sel = selected().filter((i) => i.kind === 'media');
  setState((s) => void (s.cvsMenu = null));
  if (sel.length < 2) return toast('info', '先选 2 个以上素材', '按住 Shift 点选，或框选一组');
  setState((s) => void (s.check = { ids: sel.map((i) => i.id) }));
}

/** 提交组图：锚点作参考图，每条变化轴出一张；全部连回锚点 */
export async function groupRun() {
  const s = getState();
  const d = s.group;
  const it = d ? canvasItems(s).find((i) => i.id === d.srcId) : undefined;
  if (!d || !it || !d.axes.length) return false;
  const base = sourceBase(s, it).replace(/[。.]+$/, '');
  const p = s.params.image;
  const unit = singleUnitCost('image', { ...p, count: 1 }, modelOf(s, p.model));
  const axes = GROUP_AXES.filter((a) => d.axes.includes(a.k));
  const total = round1(unit * axes.length);
  if (!canAfford(s, total)) {
    toast('warn', '点数不够出这么多张', `需要约 ${total} 点，当前余额 ${s.wallet?.balance ?? 0} 点`);
    return false;
  }
  const ref = refFromItem(s, it);
  const tpl = jobBody(s, 'image');
  autoSnapshot(`组图前 · ${axes.length} 张`);
  const bodies = axes.map((a) => ({
    ...tpl,
    refs: ref ? [{ ...ref, w: 0.85 }] : [],
    prompt: `${base}。${(d.adds[a.k] ?? a.add).trim()}。保持主体、产品细节与整体风格和参考图一致。`,
    name: `组图 · ${a.n}`,
    divergeAxis: a.n,
    fromCvsId: it.id,
    count: 1,
  }));
  try {
    await api.post<{ jobs: Job[] }>('/api/jobs', { jobs: bodies });
    setState((st) => {
      st.group = null;
      st.canvasSel = [];
    });
    toast('success', `已排队 ${axes.length} 张`, '生成后会排在锚点右侧');
    return true;
  } catch (e) {
    toastError(e, '没能加入队列');
    return false;
  }
}

/** 收件箱里这一批（发散 / 组图 / 适配）一次摆进画布：排在来源元素下面、连回来源；group 为 true 时连来源一起圈成一组 */
export function placeInboxBatch(group: boolean) {
  const s = getState();
  const list = s.results.filter((r) => r.home === 'inbox' && r.ws === s.ws);
  if (!list.length) return;
  const srcId = jobById(s, list[0].job)?.fromCvsId;
  const src = srcId ? canvasItems(s).find((i) => i.id === srcId) : undefined;
  const sorted = [...list].sort((a, b) => a.createdAt - b.createdAt);
  const startX = src ? src.x : dropPoint(null, null).x;
  const y = src ? src.y + cvsItemH(src) + 40 : dropPoint(null, null).y;
  const placed: string[] = [];
  sorted.forEach((r, i) => {
    const id = keepResult(r.id, { x: startX + (i % 4) * (CVS_W + 24), y: y + Math.floor(i / 4) * 230 }, { quiet: true });
    if (id) placed.push(id);
  });
  if (group && placed.length) {
    const members = canvasItems(getState()).filter((i) => placed.includes(i.id) || i.id === srcId);
    if (members.length >= 2) {
      const pad = 26;
      const head = 30;
      const x1 = Math.min(...members.map((i) => i.x)) - pad;
      const y1 = Math.min(...members.map((i) => i.y)) - pad - head;
      const x2 = Math.max(...members.map((i) => i.x + cvsItemW(i))) + pad;
      const y2 = Math.max(...members.map((i) => i.y + cvsItemH(i))) + pad;
      mutateBoard((b) => void b.items.unshift({ id: uid('c'), kind: 'group', memberIds: members.map(({ id }) => id), t: `${src?.t || '组图'} · 一组`, x: Math.round(x1), y: Math.round(y1), w: Math.round(x2 - x1), h: Math.round(y2 - y1 + head) }));
    }
  }
  setState((st) => void ((st.canvasOpen = true), (st.canvasSel = placed)));
  toast('success', `已放进画布 ${placed.length} 张`, group ? '已和锚点圈成一组，可以右键「一致性检查」' : '已连回来源');
}

export function annotOpen() {
  const it = selected()[0];
  setState((s) => void (s.cvsMenu = null));
  if (!it || it.kind !== 'media' || it.type !== 'image' || !it.src) return toast('info', '先选中一张图片');
  if (!it.src.startsWith('/files/') && !/^https?:\/\//.test(it.src)) return toast('info', '这张图没有可用的文件');
  setState((s) => void (s.annot = { srcId: it.id }));
}

export function regenOpen() {
  const it = selected()[0];
  setState((s) => void (s.cvsMenu = null));
  if (!it?.src || it.kind !== 'media' || (it.type !== 'image' && it.type !== 'video')) return toast('info', '请选中要修改的图片或视频');
  setState((st) => void (st.regen = { srcId: it.id }));
}

export function vtoolOpen() {
  const it = selected()[0];
  setState((s) => void (s.cvsMenu = null));
  if (!it || it.kind !== 'media' || it.type !== 'video') {
    toast('info', '先选中一个视频');
    return;
  }
  setState((s) => void ((s.vtool = { srcId: it.id }), (s.diverge = null), (s.platforms = null)));
}

const ratioAr = (ratio: string) => {
  const [w, h] = ratio.split(':').map(Number);
  return w && h ? h / w : undefined;
};

export const addResultToCanvas = (rid: string) => {
  setState((s) => {
    s.page = 'studio';
    s.studioTab = 'gen';
    s.drawer = null;
  });
  keepResult(rid);
};

/** 屏幕坐标落点 → 世界坐标 */
export function dropPoint(clientX: number | null, clientY: number | null, offX = CVS_W / 2, offY = 60) {
  const vp = viewportEl();
  const v = currentView();
  if (!vp) return { x: 40, y: 40 };
  const rect = vp.getBoundingClientRect();
  const cx = clientX == null ? rect.left + rect.width / 2 : clientX;
  const cy = clientY == null ? rect.top + rect.height / 2 : clientY;
  return { x: Math.round((cx - rect.left - v.x) / v.k - offX), y: Math.round((cy - rect.top - v.y) / v.k - offY) };
}

/** 从电脑拖进来、或者粘贴：上传到本机，刷新后也还在 */
export async function addLocalFiles(files: File[], clientX: number | null, clientY: number | null) {
  if (!files.length) return;
  const base = dropPoint(clientX, clientY);
  let ups;
  try {
    ups = await uploadFiles(files);
  } catch (e) {
    toastError(e, '文件没能放进画布');
    return;
  }
  const counts: Record<string, number> = {};
  const added: CanvasItem[] = [];
  files.forEach((f, idx) => {
    const up = ups[idx];
    if (!up) return;
    const x = base.x + idx * 26;
    const y = base.y + idx * 26;
    const name = f.name.replace(/\.[^.]+$/, '').slice(0, 40) || '未命名';
    const m = /^(image|video|audio)\//.exec(f.type || '');
    if (m) {
      const type = m[1] as MediaType;
      added.push({
        id: uid('c'),
        kind: 'media',
        type,
        src: up.url,
        local: true,
        t: name,
        x,
        y,
        seed: 4000 + Math.floor(Math.random() * 9000),
        ar: type === 'image' ? CVS_AR : type === 'video' ? 0.62 : 0.5,
      });
      counts[type] = (counts[type] || 0) + 1;
    } else {
      const fk = fileKindOf(f.type, f.name);
      added.push({ id: uid('c'), kind: 'file', ftype: fk.k, t: f.name.slice(0, 48), bytes: f.size, src: up.url, x, y });
      counts['文档'] = (counts['文档'] || 0) + 1;
    }
  });
  mutateBoard((b) => void b.items.push(...added));
  setState((s) => void (s.canvasOpen = true));
  /* 拿到真实尺寸后再摆一次，图片和视频都适用 */
  added.forEach((it) => probeMedia(it));
  const name = (k: string) => (k === '文档' ? '文档' : k === 'image' ? '图片' : k === 'video' ? '视频' : '音频');
  toast('success', `已放进画布：${Object.keys(counts).map((k) => `${counts[k]} 个${name(k)}`).join(' · ')}`, '本地文件保存在本机，不会进素材库');
}

/** 媒体加载后按文件真实宽高比纠正元素比例；差异很小就不动，避免无谓写回 */
export function fitMediaAr(id: string, ar: number) {
  if (!ar || !isFinite(ar)) return;
  const cur = boardOf(getState()).items.find((x) => x.id === id);
  if (!cur || (cur.ar && Math.abs(cur.ar - ar) < 0.01)) return;
  silently(() =>
    mutateBoard((b) => {
      const x = b.items.find((y) => y.id === id);
      if (x) x.ar = Math.round(ar * 1000) / 1000;
    }),
  );
}

function probeMedia(it: CanvasItem) {
  if (it.kind !== 'media' || !it.src) return;
  const apply = (ar?: number, dur?: number) =>
    silently(() =>
      mutateBoard((b) => {
        const x = b.items.find((y) => y.id === it.id);
        if (!x) return;
        if (ar && isFinite(ar)) x.ar = ar;
        if (dur) x.dur = dur;
      }),
    );
  if (it.type === 'image') {
    const im = new Image();
    im.onload = () => im.naturalWidth && apply(im.naturalHeight / im.naturalWidth);
    im.src = it.src;
  } else if (it.type === 'video') {
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.onloadedmetadata = () => v.videoWidth && apply(v.videoHeight / v.videoWidth, Math.round(v.duration) || 0);
    v.src = it.src;
  }
}

/** 链接拖进来 / 粘贴进来：直链视频能播，平台链接落成卡片，服务端抓标题和封面 */
export async function addLink(url: string, clientX: number | null, clientY: number | null) {
  const clean = url.trim();
  if (!/^https?:\/\//i.test(clean)) return false;
  if (isDirectVideo(clean)) {
    const p = dropPoint(clientX, clientY);
    const item: CanvasItem = {
      id: uid('c'),
      kind: 'media',
      type: 'video',
      src: clean,
      link: true,
      t: decodeURIComponent((clean.split('/').pop() || '').split('?')[0]).slice(0, 40) || '视频链接',
      ...p,
    };
    mutateBoard((b) => void b.items.push(item));
    setState((s) => void (s.canvasOpen = true));
    probeMedia(item);
    toast('success', '已放进画布：视频链接', '直链视频可以直接在画布上播放');
    return true;
  }
  const vpf = videoPlatformOf(clean);
  const pf = vpf || postPlatformOf(clean);
  const id = uid('c');
  if (pf) {
    const p = dropPoint(clientX, clientY, CVS_W / 2, CVS_H_POST / 2);
    mutateBoard((b) => void b.items.push({ id, kind: 'post', url: clean, platform: pf.k, isVideo: !!vpf, t: `${pf.n}${pf.label}`, ...p }));
    toast('success', `已放进画布：${pf.n}${vpf ? '视频' : pf.label}`, '正在抓标题与封面；抓不到也可以自己补封面');
  } else {
    const p = dropPoint(clientX, clientY, CVS_W / 2, CVS_H_WEB / 2);
    mutateBoard((b) => void b.items.push({ id, kind: 'web', url: clean, t: hostOf(clean), ...p }));
    toast('success', '已放进画布', `${hostOf(clean)} · 正在抓取页面标题`);
  }
  setState((s) => void (s.canvasOpen = true));
  try {
    const prev = await api.get<LinkPreview & { error?: string }>(`/api/link-preview?url=${encodeURIComponent(clean)}`);
    silently(() =>
      mutateBoard((b) => {
        const it = b.items.find((x) => x.id === id);
        if (!it) return;
        if (prev.title) it.t = prev.title.slice(0, 80);
        if (prev.author) it.author = prev.author.slice(0, 40);
        if (prev.site) it.site = prev.site;
        if (prev.desc) it.desc = prev.desc;
        if (prev.image && !it.cover) it.cover = prev.image;
      }),
    );
  } catch {
    /* 抓不到就保持域名 */
  }
  return true;
}

/* ---------------- 选择 / 删除 / 复制 ---------------- */

export function selectAll() {
  setState((s) => {
    s.canvasSel = canvasItems(s).map((i) => i.id);
    s.linkSel = null;
    s.cvsMenu = null;
  });
  const n = getState().canvasSel.length;
  if (n) toast('info', `已选中全部 ${n} 个元素`);
}

export const clearSel = () => setState((s) => void (s.canvasSel = []));

/** 元素没了：编辑态、连线起点、连线标签这些瞬态不能还指着它 */
function dropTransients(ids: Set<string>) {
  setState((s) => {
    if (s.editTextId && ids.has(s.editTextId)) s.editTextId = null;
    if (s.linkFrom && ids.has(s.linkFrom)) s.linkFrom = null;
    s.linkSel = null;
    s.linkLabelEdit = null;
  });
}

export function removeItem(id: string) {
  mutateBoard((b, s) => {
    b.items = b.items.filter((i) => i.id !== id);
    b.links = b.links.filter((l) => l.from !== id && l.to !== id);
    s.canvasSel = s.canvasSel.filter((x) => x !== id);
    if (b.anchor?.cvsId === id) b.anchor = null;
  });
  dropTransients(new Set([id]));
  releaseCanvasOrphans();
}

export function removeOne(id: string) {
  const it = canvasItems(getState()).find((x) => x.id === id);
  removeItem(id);
  toast('info', it?.kind === 'group' ? '分组框移除了' : '已从画布移除', it?.kind === 'group' ? '组里的元素都还在画板上' : '素材库里的产出不受影响');
}

export function deleteSel() {
  const s = getState();
  const ids = s.canvasSel.slice();
  if (!ids.length) return;
  const hadGroup = ids.some((id) => canvasItems(s).find((x) => x.id === id)?.kind === 'group');
  mutateBoard((b, st) => {
    const set = new Set(ids);
    b.items = b.items.filter((i) => !set.has(i.id));
    b.links = b.links.filter((l) => !set.has(l.from) && !set.has(l.to));
    if (b.anchor && set.has(b.anchor.cvsId)) b.anchor = null;
    st.canvasSel = [];
    st.cvsMenu = null;
  });
  dropTransients(new Set(ids));
  releaseCanvasOrphans();
  toast('info', `已移除 ${ids.length} 个元素`, hadGroup ? '分组框移除了，组里的元素都还在画板上' : '素材库里的产出不受影响');
}

/** 把当前画布整理成外部 Agent 能读懂的 JSON 复制到剪贴板（和 MCP get_canvas_context 同一份） */
export async function copyCanvasContext() {
  const s = getState();
  setState((st) => void (st.cvsMenu = null));
  try {
    const ctx = await api.get<{ summary: string }>(`/api/canvas/context?ws=${encodeURIComponent(s.ws)}`);
    if (copyText(JSON.stringify(ctx, null, 2))) {
      toast('success', '已复制画布上下文', `${ctx.summary}。里面有提示词和本机地址，只发给你信任的 Agent`);
    } else toast('warn', '复制失败', '浏览器不允许写剪贴板，换个浏览器或手动复制');
  } catch (e) {
    toastError(e, '读取画布上下文失败');
  }
}

export async function downloadSel() {
  const items = effectiveSelection(getState()).filter(({ src }) => src?.startsWith('/files/'));
  setState((s) => void (s.cvsMenu = null));
  if (items.length === 1) {
    const item = items[0];
    downloadUrl(`/api/download?src=${encodeURIComponent(item.src!)}&name=${encodeURIComponent(item.t || '素材')}`);
    return;
  }
  const rids = (await Promise.all(items.map((item) => item.rid || ensureRid(item.id)))).filter((id): id is string => !!id);
  batchDownload(rids, '画布素材');
}

export function duplicateSel() {
  const state = getState();
  const sel = canvasSelItems(state);
  if (!sel.length) return;
  const items = [...new Set([...sel, ...effectiveSelection(state)])];
  const ids = new Map(items.map(({ id }) => [id, uid('c')]));
  const added = items.map((item): CanvasItem => ({
    ...JSON.parse(JSON.stringify(item)), id: ids.get(item.id)!, x: item.x + 26, y: item.y + 26,
    ...(item.kind === 'group' ? { memberIds: groupMembers(state, item.id).map(({ id }) => ids.get(id)!) } : {}),
  }));
  mutateBoard((b, s) => {
    b.items.push(...added);
    s.canvasSel = sel.map(({ id }) => ids.get(id)!);
    s.cvsMenu = null;
  });
  const extra = added.length - sel.length;
  toast('success', `已复制 ${sel.length} 个`, extra ? `含组内 ${extra} 个成员，副本在原位置右下角` : '副本在原位置右下角，可以直接拖走');
}

/* 按住方向键会连发几十次：同一选区 600ms 内连续的微调合并成一条撤销记录，不然 40 步的历史一下就被冲光 */
let lastNudge = { at: 0, sel: '' };
export function nudge(dx: number, dy: number) {
  const key = getState().canvasSel.join(',');
  const merge = Date.now() - lastNudge.at < 600 && lastNudge.sel === key;
  lastNudge = { at: Date.now(), sel: key };
  const run = () =>
    mutateBoard((b, s) => {
      for (const i of b.items)
        if (s.canvasSel.includes(i.id)) {
          i.x += dx;
          i.y += dy;
        }
    });
  if (merge) silently(run);
  else run();
}

/* ---------------- 对齐 / 分布 / 层级 / 变换 ---------------- */

export function align(mode: string) {
  const sel = selected();
  if (sel.length < 2) return;
  const b = cvsBounds(sel)!;
  mutateBoard((bd, s) => {
    for (const i of bd.items) {
      if (!s.canvasSel.includes(i.id)) continue;
      const w = cvsItemW(i);
      const h = cvsItemH(i);
      if (mode === 'left') i.x = b.x1;
      else if (mode === 'hcenter') i.x = Math.round(b.x1 + (b.w - w) / 2);
      else if (mode === 'right') i.x = b.x2 - w;
      else if (mode === 'top') i.y = b.y1;
      else if (mode === 'vcenter') i.y = Math.round(b.y1 + (b.h - h) / 2);
      else if (mode === 'bottom') i.y = b.y2 - h;
    }
    s.cvsMenu = null;
  });
  toast('success', '已对齐', `${sel.length} 个元素`);
}

export function distribute(axis: 'h' | 'v') {
  const sel = selected();
  if (sel.length < 3) {
    toast('info', '至少要选 3 个', '两个元素之间没有「中间」可分布');
    return;
  }
  const list = sel.slice().sort((a, b) => (axis === 'h' ? a.x - b.x : a.y - b.y));
  const first = list[0];
  const last = list[list.length - 1];
  const pos: Record<string, number> = {};
  if (axis === 'h') {
    const span = last.x + cvsItemW(last) - first.x;
    const gap = (span - list.reduce((n, i) => n + cvsItemW(i), 0)) / (list.length - 1);
    let cur = first.x;
    list.forEach((i) => {
      pos[i.id] = Math.round(cur);
      cur += cvsItemW(i) + gap;
    });
  } else {
    const span = last.y + cvsItemH(last) - first.y;
    const gap = (span - list.reduce((n, i) => n + cvsItemH(i), 0)) / (list.length - 1);
    let cur = first.y;
    list.forEach((i) => {
      pos[i.id] = Math.round(cur);
      cur += cvsItemH(i) + gap;
    });
  }
  mutateBoard((b, s) => {
    for (const i of b.items) {
      if (pos[i.id] == null) continue;
      if (axis === 'h') i.x = pos[i.id];
      else i.y = pos[i.id];
    }
    s.cvsMenu = null;
  });
  toast('success', axis === 'h' ? '已水平均分' : '已垂直均分', `${list.length} 个元素`);
}

export function reorder(mode: 'front' | 'back') {
  if (!selected().length) return;
  mutateBoard((b, s) => {
    const zs = b.items.map((i, idx) => cvsZ(i, idx));
    const top = Math.max(...zs);
    const bottom = Math.min(...zs);
    let k = 0;
    for (const i of b.items) {
      if (!s.canvasSel.includes(i.id)) continue;
      i.z = mode === 'front' ? top + 1 + k : bottom - 1 - k;
      k += 1;
    }
    s.cvsMenu = null;
  });
  toast('info', mode === 'front' ? '已置顶' : '已置底');
}

function transformSel(fn: (i: CanvasItem) => void, label: string) {
  const n = selected().length;
  if (!n) {
    toast('info', '先选中元素', '单击或框选都可以');
    return;
  }
  mutateBoard((b, s) => {
    for (const i of b.items) if (s.canvasSel.includes(i.id)) fn(i);
    s.cvsMenu = null;
  });
  toast('success', label, `${n} 个元素`);
}

export const flip = (axis: 'h' | 'v') =>
  transformSel((i) => (axis === 'h' ? (i.flipH = !i.flipH) : (i.flipV = !i.flipV)), axis === 'h' ? '已水平翻转' : '已垂直翻转');
export const rotate = (d: number) => transformSel((i) => void (i.rot = ((i.rot || 0) + d + 360) % 360), d > 0 ? '已顺时针转 90°' : '已逆时针转 90°');
export const opacity = (op: number) => transformSel((i) => void (i.op = op), op < 1 ? '已设为半透明' : '已恢复不透明');
export const resetEl = () =>
  transformSel((i) => {
    i.rot = 0;
    i.flipH = false;
    i.flipV = false;
    i.op = 1;
    /* 节点、分组、文字的宽度不是素材默认宽，跟着重置会变形 */
    if (i.kind !== 'node' && i.kind !== 'group' && i.kind !== 'text') i.w = CVS_W;
  }, '已恢复原状');

export function resizeItem(id: string, size: { w: number; x: number; y: number }) {
  mutateBoard((b) => {
    const it = b.items.find((x) => x.id === id);
    if (!it) return;
    /* 手绘：高度随宽度等比走，线条才不会被拉扁 */
    if (it.kind === 'draw' && it.w && it.h) it.h = Math.max(12, Math.round((it.h * size.w) / it.w));
    Object.assign(it, { w: size.w, x: Math.round(size.x), y: Math.round(size.y) });
  });
}

export function moveItems(pos: Record<string, { x: number; y: number }>) {
  mutateBoard((b) => {
    for (const i of b.items) {
      const p = pos[i.id];
      if (p) {
        i.x = Math.round(p.x);
        i.y = Math.round(p.y);
      }
    }
  });
}

/* ---------------- 视口 ---------------- */

export function fitAll(padding = 56) {
  const vp = viewportEl();
  const s = getState();
  const b = cvsBounds(canvasItems(s));
  if (!vp) return;
  if (!b) {
    setView({ x: 40, y: 40, k: 1 });
    return;
  }
  const inset = Math.max(0, Math.min(padding, vp.clientWidth / 5, vp.clientHeight / 5));
  const vw = Math.max(1, vp.clientWidth - inset * 2);
  const vh = Math.max(1, vp.clientHeight - inset * 2);
  const k = Math.min(vw / b.w, vh / b.h, 1);
  setView({ k, x: Math.round(inset + (vw - b.w * k) / 2 - b.x1 * k), y: Math.round(inset + (vh - b.h * k) / 2 - b.y1 * k) });
}

export function resetView() {
  setView({ x: 40, y: 40, k: 1 });
  toast('info', '画布已回到原点', '缩放回到 100%');
}

export function zoomTo100() {
  const v = currentView();
  setView({ ...v, k: 1 });
}

/** 按当前视口宽度把所有元素排成规整网格 */
export function arrange() {
  const s = getState();
  /* 分组框和手绘标注不是卡片：排进网格会把分组拆散、让标注离开它圈住的图 */
  const items = canvasItems(s).filter((i) => i.kind !== 'group' && i.kind !== 'draw');
  if (!items.length) {
    toast('info', canvasItems(s).length ? '没有可整理的元素' : '画布是空的', canvasItems(s).length ? '分组框和手绘标注不参与整理' : '先往里面丢点东西');
    return;
  }
  const vp = viewportEl();
  const v = currentView();
  const usable = vp ? Math.max(240, vp.clientWidth / v.k - 80) : 900;
  const gap = 20;
  let x = 40;
  let y = 40;
  let rowH = 0;
  const pos: Record<string, { x: number; y: number }> = {};
  items.forEach((it) => {
    const w = cvsItemW(it);
    const h = cvsItemH(it);
    if (x > 40 && x + w > 40 + usable) {
      x = 40;
      y += rowH + gap;
      rowH = 0;
    }
    pos[it.id] = { x, y };
    x += w + gap;
    rowH = Math.max(rowH, h);
  });
  moveItems(pos);
  setState((st) => void (st.cvsMenu = null));
  /* 网格从 (40,40) 起排：视口平移到别处时，整理完要把视野带回来 */
  fitAll();
  toast('success', '已整理', `${items.length} 个元素排成网格`);
}

function viewportCenter(w: number, h: number) {
  const vp = viewportEl();
  const v = currentView();
  return {
    x: Math.round(vp ? (vp.clientWidth / 2 - v.x) / v.k - w / 2 : 40),
    y: Math.round(vp ? (vp.clientHeight / 2 - v.y) / v.k - h / 2 : 40),
  };
}

/* ---------------- 节点 / 文字 / 分组 / 导图 ---------------- */

export function newText() {
  const id = uid('c');
  const c = viewportCenter(CVS_W_TEXT, TEXT_H.md);
  mutateBoard((b, s) => {
    b.items.push({ id, kind: 'text', text: '', size: 'md', ...c, w: CVS_W_TEXT, h: TEXT_H.md });
    s.canvasSel = [id];
    s.editTextId = id;
    s.cvsMenu = null;
  });
}

export function textSize(size: TextSize) {
  const sel = selected().filter((i) => i.kind === 'text');
  if (!sel.length) return;
  mutateBoard((b, s) => {
    for (const i of b.items) if (s.canvasSel.includes(i.id) && i.kind === 'text') {
      i.size = size;
      i.h = TEXT_H[size];
    }
    s.cvsMenu = null;
  });
  toast('success', `字号：${TEXT_SIZE_NAME[size]}`, `${sel.length} 个文字`);
}

export function setItemText(id: string, text: string, w?: number, h?: number) {
  const it = canvasItems(getState()).find((x) => x.id === id);
  if (!it) return;
  if (it.text === text && (w == null || it.w === w) && (h == null || it.h === h)) return;
  mutateBoard((b) => {
    const x = b.items.find((y) => y.id === id);
    if (!x) return;
    x.text = text;
    if (w) x.w = w;
    if (h) x.h = h;
  });
}

/** 文字实测宽高回写：不进撤销栈 */
export function measureText(id: string, w: number, h: number) {
  const it = canvasItems(getState()).find((x) => x.id === id);
  if (!it || (it.w === w && it.h === h)) return;
  silently(() =>
    mutateBoard((b) => {
      const x = b.items.find((y) => y.id === id);
      if (x) {
        x.w = w;
        x.h = h;
      }
    }),
  );
}

export function setGroupName(id: string, name: string) {
  mutateBoard((b) => {
    const g = b.items.find((x) => x.id === id);
    if (g) g.t = name.trim().slice(0, 24) || '未命名分组';
  });
}

export function newNode() {
  const id = uid('c');
  const c = viewportCenter(CVS_W, CVS_H_NODE);
  mutateBoard((b, s) => {
    b.items.push({ id, kind: 'node', text: '', ...c, w: 180, h: CVS_H_NODE });
    s.canvasSel = [id];
    s.linkFrom = id;
    s.cvsMenu = null;
  });
  toast('info', '节点已建好，接着连一个目标', '点另一个元素把它连起来；按 Esc 只留节点');
}

export function groupSelection() {
  const s = getState();
  const sel = canvasSelItems(s).filter((i) => i.kind !== 'group');
  setState((st) => void (st.cvsMenu = null));
  if (sel.length < 2) {
    toast('info', '至少选两个元素', '分组是把一批相关的东西圈在一起');
    return;
  }
  const pad = 26;
  const head = 30;
  const x1 = Math.min(...sel.map((i) => i.x)) - pad;
  const y1 = Math.min(...sel.map((i) => i.y)) - pad - head;
  const x2 = Math.max(...sel.map((i) => i.x + cvsItemW(i))) + pad;
  const y2 = Math.max(...sel.map((i) => i.y + cvsItemH(i))) + pad;
  mutateBoard((b, st) => {
    b.items.unshift({ id: uid('c'), kind: 'group', memberIds: sel.map(({ id }) => id), t: `${wsShort(st, st.ws).name} · 一组`, x: Math.round(x1), y: Math.round(y1), w: Math.round(x2 - x1), h: Math.round(y2 - y1 + head) });
    st.canvasSel = [];
  });
  toast('success', `已归为一组（${sel.length} 个）`, '拖分组标题栏可以整组移动，标题可以直接改');
}

export function groupAll() {
  setState((s) => void (s.canvasSel = canvasItems(s).filter((i) => i.kind !== 'group').map((i) => i.id)));
  groupSelection();
}

/** 新分组记录成员 ID，避免批量处理时把刚好落在边框内的其他素材也算进去。 */
export function groupMembers(s: State, id: string) {
  const items = canvasItems(s);
  const group = items.find((item) => item.id === id && item.kind === 'group');
  if (!group) return [];
  const members = Array.isArray(group.memberIds) ? new Set(group.memberIds) : null;
  return items.filter((item) => item.kind !== 'group' && (members ? members.has(item.id) : inGroup(item, group)));
}

export function effectiveSelection(s: State) {
  const ids = new Set(canvasSelItems(s).flatMap((item) => item.kind === 'group' ? groupMembers(s, item.id).map(({ id }) => id) : [item.id]));
  return canvasItems(s).filter(({ id }) => ids.has(id));
}

export function selectGroupMembers(id: string) {
  setState((s) => {
    s.canvasSel = groupMembers(s, id).map((item) => item.id);
    s.cvsMenu = null;
  });
  agentResync();
}

/** 展开为导图：以素材为中心向右生成六个方向节点；再点一次就重新布局 */
export function mindmap() {
  const s = getState();
  const it = canvasSelItems(s).find((i) => i.kind === 'media');
  setState((st) => void (st.cvsMenu = null));
  if (!it) {
    toast('info', '先选中一个素材', '导图以它为中心展开');
    return;
  }
  const old = canvasItems(s).filter((x) => x.kind === 'node' && x.mm === it.id);
  const cx = it.x + cvsItemW(it) / 2;
  const cy = it.y + cvsItemH(it) / 2;
  const gap = 118;
  const startY = cy - ((DIVERGE_AXES.length - 1) * gap) / 2 - 27;
  const ids: string[] = [];
  mutateBoard((b, st) => {
    if (old.length) {
      const oldIds = new Set(old.map((x) => x.id));
      b.items = b.items.filter((x) => !oldIds.has(x.id));
      b.links = b.links.filter((l) => !oldIds.has(l.from) && !oldIds.has(l.to));
    }
    DIVERGE_AXES.forEach((a, i) => {
      const nid = uid('c');
      b.items.push({ id: nid, kind: 'node', text: a.n, w: 150, h: 54, mm: it.id, mmAxis: a.k, x: Math.round(cx + 240), y: Math.round(startY + i * gap) });
      b.links.push({ id: uid('L'), from: it.id, to: nid });
      ids.push(nid);
    });
    st.canvasSel = [it.id, ...ids];
  });
  toast('success', old.length ? '导图已重新展开' : '已展开为导图', `${DIVERGE_AXES.length} 个方向分支 · 节点文字可以直接改，再点一次会重新布局`);
}

/* ---------------- 连线 ---------------- */

const linkHas = (from: string, to: string) => canvasLinks(getState()).some((l) => (l.from === from && l.to === to) || (l.from === to && l.to === from));

export function linkPair() {
  const sel = getState().canvasSel;
  setState((s) => void (s.cvsMenu = null));
  if (sel.length !== 2) {
    toast('info', '要选两个元素', '先框选或按住 Shift 点选两个');
    return;
  }
  if (linkHas(sel[0], sel[1])) {
    toast('info', '这两个已经连过了');
    return;
  }
  mutateBoard((b) => void b.links.push({ id: uid('L'), from: sel[0], to: sel[1] }));
  toast('success', '已连线', '线表示关系，Agent 会读它来判断你的意图');
}

export function linkStart(id: string) {
  setState((s) => {
    s.linkFrom = id;
    s.cvsMenu = null;
  });
  toast('info', '选一个目标元素', '点谁就连到谁；按 Esc 取消');
}

export function linkTo(target: string | null) {
  const from = getState().linkFrom;
  setState((s) => void (s.linkFrom = null));
  if (!from || !target || target === from) return;
  const ids = new Set(canvasItems(getState()).map((i) => i.id));
  if (!ids.has(from) || !ids.has(target)) return;
  if (linkHas(from, target)) {
    toast('info', '这两个已经连过了');
    return;
  }
  mutateBoard((b) => void b.links.push({ id: uid('L'), from, to: target }));
  toast('success', '已连线');
}

export function linkLabelStart(id: string) {
  setState((s) => {
    s.linkLabelEdit = id;
    s.cvsMenu = null;
  });
}

export function linkLabelSave(text: string) {
  const id = getState().linkLabelEdit;
  const label = text.trim().slice(0, 12);
  mutateBoard((b, s) => {
    const l = b.links.find((x) => x.id === id);
    if (l) l.label = label;
    s.linkLabelEdit = null;
  });
  if (label) toast('success', `线已命名：${label}`, 'Agent 读画板时会带上这个关系');
}

export function linkLabelClear() {
  const id = getState().linkSel;
  mutateBoard((b, s) => {
    const l = b.links.find((x) => x.id === id);
    if (l) l.label = '';
    s.cvsMenu = null;
  });
}

export function linkRemove() {
  const id = getState().linkSel;
  if (!id) return;
  mutateBoard((b, s) => {
    b.links = b.links.filter((l) => l.id !== id);
    s.linkSel = null;
    s.cvsMenu = null;
  });
  toast('info', '已删除连线');
}

/* ---------------- 封面 / 审美库 / 基准 ---------------- */

export async function setCover(id: string) {
  const [f] = await pickFiles('image/*', false);
  if (!f) return;
  try {
    const [up] = await uploadFiles([f]);
    mutateBoard((b) => {
      const it = b.items.find((x) => x.id === id);
      if (it) it.cover = up.url;
    });
    toast('success', '封面已补上', '链接卡片现在有预览图了');
  } catch (e) {
    toastError(e);
  }
}

export async function keepAesthetic(id: string) {
  const s = getState();
  setState((st) => void (st.cvsMenu = null));
  const it = canvasItems(s).find((x) => x.id === id);
  if (!it) return;
  if (it.kind === 'web' || it.kind === 'post') {
    const pf = postPlatformOf(it.url);
    await addToAesthetic({
      key: `w:${it.url}`,
      kind: 'web',
      src: it.cover || it.url || '',
      url: it.url,
      t: it.t || hostOf(it.url),
      note: pf ? `${pf.n}${pf.label}${it.like ? ` · ${it.like} 赞` : ''}` : it.desc || '',
      tags: pf ? [pf.n, '爆款参考'] : ['网页参考'],
      from: wsShort(s, s.ws).name,
    });
    return;
  }
  if (it.kind !== 'media') {
    toast('info', '这个暂不支持收藏', '审美库目前收图片、视频和网页');
    return;
  }
  const r = resultById(s, it.rid);
  await addToAesthetic({
    key: it.rid ? `r:${it.rid}` : `c:${it.src}`,
    kind: it.type || 'image',
    src: it.thumb || it.src || '',
    t: it.t || '未命名',
    note: r ? (r.tags || []).slice(0, 2).join(' · ') : '',
    tags: r ? r.tags : [it.local ? '外部收藏' : '生成产出'],
    from: it.local ? '画板' : wsShort(s, s.ws).name,
  });
  if (r && r.status !== 'adopted') {
    setState((st) => {
      const x = st.results.find((y) => y.id === r.id);
      if (x) x.status = 'fav';
    });
    void api.patch(`/api/results/${r.id}`, { status: 'fav' }).catch(() => {});
  }
}

/** 系列一致性：钉住一个风格基准，一个项目同时只钉一个 */
export function anchorToggle(id: string) {
  const s = getState();
  const b = boardOf(s);
  setState((st) => void (st.cvsMenu = null));
  if (b.anchor?.cvsId === id) {
    mutateBoard((bd) => void (bd.anchor = null));
    toast('info', '已取消风格基准', '后续生成不再自动带上它');
    return;
  }
  const it = canvasItems(s).find((x) => x.id === id);
  if (!it || it.kind !== 'media' || !it.type) {
    toast('info', '只有素材能当风格基准');
    return;
  }
  const r = resultById(s, it.rid);
  const j = r ? jobById(s, r.job) : undefined;
  const p = s.params[it.type];
  const params =
    it.type === 'image'
      ? { type: 'image' as const, ratio: j?.ratio || r?.ratio || p.ratio || '1:1', res: j?.res || p.res || '2k' }
      : it.type === 'video'
        ? { type: 'video' as const, ratio: j?.ratio || p.ratio || '9:16', dur: j?.dur || p.dur || VIDEO_DUR_DEF, cam: j?.cam || p.cam || '固定' }
        : { type: 'audio' as const, use: j?.use || p.use || 'tts', dur: j?.dur || p.dur || 30 };
  mutateBoard((bd) => void (bd.anchor = { cvsId: id, params }));
  toast('success', '已设为风格基准', `${it.t} · 后续生成会自动带上它，保证系列一致`);
}

export function anchorApply() {
  const a = boardOf(getState()).anchor;
  if (!a) return;
  setState((s) => {
    s.type = a.params.type;
    s.studioTab = 'gen';
    const { type: _t, ...rest } = a.params;
    Object.assign(s.params[a.params.type], rest);
    fixParams(s);
  });
  toast('success', '已应用基准参数');
}

/* ---------------- 发散 / 适配 ---------------- */

/** 来源素材的基础提示词：优先原始提示词，其次标题 */
export function sourceBase(s: State, it: CanvasItem) {
  const r = resultById(s, it.rid);
  const j = r ? jobById(s, r.job) : undefined;
  return j?.prompt || it.t || '';
}

export function divergeOpen() {
  const ids = effectiveSelection(getState()).filter((item) => item.kind === 'media' && (item.type === 'image' || item.type === 'video') && item.src).map((item) => item.id);
  if (!ids.length) return toast('info', '先选中要发散的图片或视频');
  setState((s) => {
    s.diverge = { ids, axes: [...s.divergeAxes], instruction: '' };
    s.platforms = null;
    s.cvsMenu = null;
  });
}

export function platformsOpen() {
  const ids = effectiveSelection(getState()).filter((item) => item.kind === 'media' && item.type === 'image' && item.src).map((item) => item.id);
  if (!ids.length) return toast('info', '先选中要适配的图片');
  setState((s) => {
    s.platforms = { ids, picks: [...s.platformPicks] };
    s.diverge = null;
    s.cvsMenu = null;
  });
}

const refFromItem = (s: State, it: CanvasItem) => {
  const r = resultById(s, it.rid);
  if (r) return refOfResult(r, 0.6, 'canvas');
  const src = it.src;
  return src && (it.type === 'image' || it.type === 'video') ? { src, kind: it.type, w: 0.6, from: 'canvas' as const, t: it.t } : null;
};

let submittingBatch = false;
async function submitJobs(bodies: CreateJobBody[]) {
  if (!bodies.length || submittingBatch) return;
  if (bodies.length > MAX_JOB_BATCH) return toast('warn', `单次最多 ${MAX_JOB_BATCH} 个任务`, '减少素材或方向后再提交');
  const s = getState();
  const total = round1(bodies.reduce((sum, body) => sum + singleUnitCost(body.type, body, modelOf(s, body.model)), 0));
  if (!canAfford(s, total)) return toast('warn', '点数不足', `当前选择预计需要 ${total} 点`);
  submittingBatch = true;
  try {
    const { jobs } = await api.post<{ jobs: Job[] }>('/api/jobs', { jobs: bodies });
    const accepted = jobs.filter((job) => job.status !== 'failed').length;
    if (!accepted) return toast('warn', '任务未通过参数校验', '可在任务记录中查看原因');
    setState((s) => {
      s.diverge = null;
      s.platforms = null;
      s.canvasSel = [];
    });
    toast(accepted < jobs.length ? 'warn' : 'success', `已排队 ${accepted} 项`, '产出会排在各自参考素材右侧');
  } catch (e) {
    toastError(e);
  } finally {
    submittingBatch = false;
  }
}

export async function divergeRun() {
  const s = getState();
  const d = s.diverge;
  if (!d) return;
  const variants = DIVERGE_AXES.filter(({ k }) => d.axes.includes(k)).map(({ n, add }) => ({ title: n, prompt: add }));
  if (d.instruction.trim()) variants.push({ title: '自定义', prompt: d.instruction.trim() });
  const targets = canvasItems(s).filter((item) => d.ids.includes(item.id));
  await submitJobs(targets.flatMap((item) => {
    if (item.type !== 'image' && item.type !== 'video') return [];
    const type = item.type;
    const ref = type === 'video' && item.thumb ? { src: item.thumb, w: 0.6, kind: 'image' as const } : refFromItem(s, item);
    return variants.map((variant) => ({
      ...jobBody(s, type),
      refs: ref ? [ref] : [],
      prompt: [sourceBase(s, item), variant.prompt].filter(Boolean).join('。').slice(0, 8000),
      name: `发散 · ${variant.title}`,
      divergeAxis: variant.title,
      fromCvsId: item.id,
      ...(type === 'image' ? { count: 1 } : { firstFrame: true, videoRefMode: undefined }),
    }));
  }));
}

export async function platformsRun() {
  const s = getState();
  const d = s.platforms;
  if (!d || !d.picks.length) return;
  const list = PLATFORMS.filter((pf) => d.picks.includes(pf.k));
  const tpl = jobBody(s, 'image');
  const targets = canvasItems(s).filter((item) => d.ids.includes(item.id) && item.type === 'image');
  await submitJobs(targets.flatMap((item) => {
    const ref = refFromItem(s, item);
    return list.map((pf) => ({
      ...tpl,
      refs: ref ? [ref] : [],
      prompt: `${sourceBase(s, item)}。按 ${pf.ratio} 重新构图：${pf.note}`.slice(0, 8000),
      name: `适配 · ${pf.n} ${pf.ratio}`,
      platform: pf.n,
      ratio: pf.ratio,
      count: 1,
      fromCvsId: item.id,
    }));
  }));
}

/* ---------------- Agent ---------------- */

export function computeAgent(s: State): AgentResult {
  const sel = canvasSelItems(s);
  const scoped = sel.length > 0;
  return agentReadBoard({
    items: scoped ? sel : canvasItems(s),
    links: canvasLinks(s),
    scoped,
    fallbackType: s.type,
    resolve: (rid) => {
      const r = resultById(s, rid);
      const j = r ? jobById(s, r.job) : undefined;
      if (!j) return null;
      const tags = r?.tags?.length ? `，${r.tags.join('，')}` : '';
      return { prompt: j.prompt + (r?.note ? `，${r.note}` : '') + tags, type: j.type, model: j.model, ratio: j.ratio, res: j.res, dur: j.dur, cam: j.cam, use: j.use };
    },
  });
}

let agentSeq = 0;
/** 上一次分析的范围签名与已润色签名：选区没变就不重复请求对话模型 */
let agentSig = '';
let agentEnhancedSig = '';
let agentTimer: ReturnType<typeof setTimeout> | null = null;

function agentSignature(s: State) {
  const sel = canvasSelItems(s);
  const items = sel.length ? sel : canvasItems(s);
  return JSON.stringify([
    sel.length > 0,
    items.map((i) => [i.id, i.kind, i.type, i.rid, i.t, i.text, i.src]),
    canvasLinks(s).map((l) => [l.from, l.to]),
    s.type,
  ]);
}

export async function agentOpen(force = false) {
  const s = getState();
  const sig = agentSignature(s);
  if (!force && s.agent.open && sig === agentSig) return;
  agentSig = sig;
  const result = computeAgent(s);
  const seq = ++agentSeq;
  const llm = !!s.session?.loggedIn;
  /* 没有提示词、手写文字或帖子可读时，润色只能得到空泛结论，白白消耗对话 token */
  const hasSignal = result.counts.prompts > 0 || result.counts.posts > 0 || result.nodeTexts.length > 0 || result.notes.length > 0 || result.linkCount > 0;
  const willEnhance = llm && !!result.draft && hasSignal && (force || sig !== agentEnhancedSig);
  setState((st) => void (st.agent = { open: true, result, loading: willEnhance }));
  if (!willEnhance) return;
  try {
    const items = result.scoped ? canvasSelItems(s) : canvasItems(s);
    const prompts = items
      .map((i) => resultById(s, i.rid))
      .map((r) => (r ? jobById(s, r.job)?.prompt : undefined))
      .filter((p): p is string => !!p);
    const facts = [result.typeText, ...result.postLines, ...result.notes].filter(Boolean);
    const { enhanced } = await api.post<{ enhanced: AgentEnhanceReply | null }>('/api/assist/agent', {
      mainType: result.mainType,
      facts,
      prompts,
      nodeTexts: result.nodeTexts,
      draft: result.draft,
    });
    if (seq !== agentSeq) return;
    agentEnhancedSig = sig;
    setState((st) => {
      if (!st.agent.result) return;
      st.agent.loading = false;
      if (enhanced) {
        st.agent.result.draft = enhanced.draft;
        st.agent.result.understanding = enhanced.understanding;
        st.agent.result.enhanced = true;
      }
    });
  } catch {
    if (seq === agentSeq) setState((st) => void (st.agent.loading = false));
  }
}

/** 选区一变就重算，否则结论和范围对不上；连续点击只算最后一次 */
export function agentResync() {
  if (!getState().agent.open) return;
  if (agentTimer) clearTimeout(agentTimer);
  agentTimer = setTimeout(() => {
    agentTimer = null;
    void agentOpen();
  }, 450);
}

export function agentScopeAll() {
  setState((s) => void (s.canvasSel = []));
  void agentOpen(true);
}

/* ---------------- Agent 计划：目标 → 几步生成 → 确认后才建任务 ---------------- */

/** 参与参考的素材：选中的优先；没选就取画布前 4 个素材 */
function planItems(s: State) {
  const sel = canvasSelItems(s).filter((i) => i.kind === 'media');
  return (sel.length ? sel : canvasItems(s).filter((i) => i.kind === 'media')).slice(0, MAX_REFS);
}

export const agentPlanGoal = (goal: string) => setState((s) => void (s.agentPlan.goal = goal));

export async function agentPlanRun() {
  const s = getState();
  const goal = s.agentPlan.goal.trim();
  if (goal.length < 2) return toast('info', '先写一句目标', '例如：做一组春季饮品的小红书配图，再配一条 5 秒短视频');
  const items = planItems(s);
  const result = s.agent.result || computeAgent(s);
  const prompts = (result.scoped ? canvasSelItems(s) : canvasItems(s))
    .map((i) => resultById(s, i.rid))
    .map((r) => (r ? jobById(s, r.job)?.prompt : undefined))
    .filter((p): p is string => !!p);
  setState((st) => void (st.agentPlan = { ...st.agentPlan, loading: true, error: null, steps: null, summary: '' }));
  try {
    const plan = await api.post<AgentPlanReply>('/api/assist/plan', {
      goal,
      facts: [result.typeText, ...result.postLines, ...result.notes].filter(Boolean),
      prompts,
      nodeTexts: result.nodeTexts,
      items: items.map((i) => ({ id: i.id, type: i.type || 'image', title: i.t || '未命名' })),
    });
    const st0 = getState();
    setState((st) => {
      st.agentPlan.loading = false;
      st.agentPlan.summary = plan.summary;
      st.agentPlan.steps = plan.steps.map((x) => ({ ...x, model: st0.params[x.kind].model }));
    });
  } catch (e) {
    /* 失败就是失败：保留目标文字，说明原因，不拿模板冒充 AI 的计划 */
    setState((st) => void ((st.agentPlan.loading = false), (st.agentPlan.error = (e as Error).message || '计划生成失败')));
  }
}

export function agentPlanEdit(id: string, patch: Partial<AgentPlanStep & { model: string }>) {
  setState((s) => {
    const x = s.agentPlan.steps?.find((y) => y.id === id);
    if (x) Object.assign(x, patch);
  });
}

export function agentPlanRemove(id: string) {
  setState((s) => void (s.agentPlan.steps && (s.agentPlan.steps = s.agentPlan.steps.filter((x) => x.id !== id))));
}

export function agentPlanCost(s: State) {
  return round1(
    (s.agentPlan.steps || []).reduce((n, x) => {
      const m = modelOf(s, x.model);
      const p = x.kind === 'video' ? { ...s.params.video, dur: x.dur } : { ...s.params.image, count: x.count };
      return n + singleUnitCost(x.kind, p, m) * (x.kind === 'image' ? x.count : 1);
    }, 0),
  );
}

export async function agentPlanConfirm() {
  const s = getState();
  const steps = s.agentPlan.steps;
  if (!steps?.length || s.agentPlan.submitting) return;
  const total = agentPlanCost(s);
  if (!canAfford(s, total)) return toast('warn', '点数不够执行这份计划', `需要约 ${total} 点，当前余额 ${s.wallet?.balance ?? 0} 点`);
  const defaults = planItems(s);
  setState((st) => void (st.agentPlan.submitting = true));
  try {
    autoSnapshot(`Agent 计划前 · ${steps.length} 步`);
    const bodies: CreateJobBody[] = steps.map((x) => {
      const items = (x.refIds.length ? x.refIds.map((id) => canvasItems(s).find((i) => i.id === id)).filter((i): i is CanvasItem => !!i) : defaults).slice(0, MAX_REFS);
      const refs = items.map((i) => refFromItem(s, i)).filter((r): r is NonNullable<typeof r> => !!r);
      const tpl = jobBody(s, x.kind);
      return {
        ...tpl,
        model: x.model,
        prompt: x.prompt,
        refs,
        ratio: x.ratio,
        name: `Agent · ${x.title}`.slice(0, 80),
        fromCvsId: items[0]?.id,
        ...(x.kind === 'image' ? { count: x.count } : { dur: x.dur || 5 }),
      };
    });
    await api.post<{ jobs: Job[] }>('/api/jobs', { jobs: bodies });
    setState((st) => void (st.agentPlan = { goal: '', loading: false, error: null, summary: '', steps: null, submitting: false }));
    toast('success', `已按计划排队 ${bodies.length} 项`, `约 ${total} 点（平台渠道以实际用量为准）；产出会连回参考素材`);
  } catch (e) {
    setState((st) => void (st.agentPlan.submitting = false));
    toastError(e, '没能提交计划');
  }
}

/** 能力卡：能直接交给现成工具的就直接打开；其余把目标填进去让 Agent 出计划 */
export function agentCard(k: 'group' | 'replicate' | 'edit' | 'adapt') {
  const sel = canvasSelItems(getState()).filter((i) => i.kind === 'media');
  const one = sel.length === 1 ? sel[0] : null;
  const needImage = () => (one?.type === 'image' ? true : (toast('info', '先选中一张图片', '单击画布上的图片，再点这张卡'), false));
  if (k === 'group') return needImage() && groupOpen();
  if (k === 'edit') return needImage() && annotOpen();
  if (k === 'adapt') return needImage() && cropOpen();
  agentPlanGoal('参考选中的素材（或帖子），复刻一条同风格的爆款短视频：先拆成几个镜头，再生成');
  void agentPlanRun();
}

export function agentClose() {
  if (agentTimer) clearTimeout(agentTimer);
  agentTimer = null;
  agentSig = '';
  agentEnhancedSig = '';
  setState((s) => void (s.agent = { open: false, result: null, loading: false }));
}

export function agentApply() {
  const r = getState().agent.result;
  if (!r || !r.draft) return;
  const t = r.mainType;
  setState((s) => {
    s.type = t;
    s.page = 'studio';
    s.studioTab = 'gen';
    s.prompt[t] = r.draft;
    s.optimize = null;
    Object.assign(s.params[t], r.params);
    s.agent = { open: false, result: null, loading: false };
    if (!s.formOpen) s.formOpen = true;
    fixParams(s);
  });
  toast('success', '已按 Agent 的建议填好', `${TYPES[t].name} · ${agentParamText(t, r.params)}`);
}

export function agentCopy() {
  const r = getState().agent.result;
  if (!r) return;
  copyText(r.draft);
  toast('success', '已复制提示词');
}

/* ---------------- 带去做 / 参考 / 存素材库 ---------------- */

const fitsReference = (item: CanvasItem, type: MediaType) => item.kind === 'media' && (type === 'video' ? item.type === 'image' || item.type === 'video' : type === 'image' && item.type === 'image');

/** 选中的素材写进该类型的参考素材，文字一并写进提示词 */
export function canvasUse(type: MediaType) {
  const s = getState();
  const sel = effectiveSelection(s);
  if (!sel.length) return;
  const media = sel.map((item) => fitsReference(item, type) ? refFromItem(s, item) : null).filter((ref) => ref != null);
  const texts = sel.filter((i) => (i.kind === 'text' || i.kind === 'node') && (i.text || '').trim());
  const prevRefs = s.refs[type].length;
  const count = media.length ? addRefs(type, media, true) : 0;
  setState((st) => {
    if (texts.length) {
      const joined = texts.map((i) => (i.text || '').trim()).join('，');
      const cur = (st.prompt[type] || '').trim();
      st.prompt[type] = cur ? `${cur}，${joined}` : joined;
    }
    st.type = type;
    st.page = 'studio';
    st.studioTab = 'gen';
    st.optimize = null;
    if (!st.formOpen) st.formOpen = true;
  });
  toast(
    'ai',
    '已把画布内容带过来',
    `${count} 项参考素材${texts.length ? ` · ${texts.length} 处文字已写进提示词` : ''}${count && prevRefs ? ` · 替换了原有 ${prevRefs} 项` : ''}`,
  );
}

/** 画布元素拖到「参考素材」区后回到原位。 */
export function toRefs(ids: string[]) {
  const s = getState();
  const t = s.type;
  const items = ids.map((id) => canvasItems(s).find((i) => i.id === id)).filter((i): i is CanvasItem => !!i);
  const refs = items.flatMap((item) => item.kind === 'group' ? groupMembers(s, item.id) : [item])
    .map((item) => fitsReference(item, t) ? refFromItem(s, item) : null).filter((ref) => ref != null);
  const count = addRefs(t, refs);
  if (!count) toast('info', '无法添加参考素材', '检查素材类型、可用位置以及是否重复');
  else toast('success', `已加入 ${count} 项参考素材`);
  return count > 0;
}

export function saveSelToLib() {
  const s = getState();
  const sel = effectiveSelection(s).filter((i) => i.rid && !savedToLib(s, i.rid));
  setState((st) => void (st.cvsMenu = null));
  if (!sel.length) {
    toast('info', '没有需要保存的内容', '选中的都已经在素材库里了');
    return;
  }
  setState((st) => {
    for (const i of sel) {
      const r = st.results.find((x) => x.id === i.rid);
      if (r) {
        r.home = 'library';
        r.isNew = false;
      }
    }
  });
  sel.forEach((i) => void api.patch(`/api/results/${i.rid}`, { home: 'library', isNew: false }).catch(() => {}));
  toast('success', `已保存 ${sel.length} 项到素材库`, '画布上的元素不会消失，只是多了「已存素材库」标记');
}

export async function dropInbox() {
  const s = getState();
  if (!s.results.some((r) => r.home === 'inbox' && r.ws === s.ws)) {
    toast('info', '当前项目没有待处理的产出');
    return;
  }
  try {
    const { count } = await api.post<{ count: number }>(`/api/inbox/${s.ws}/drop`);
    toast('info', '已全部收进草稿箱', `${count} 项 · 想找回就去素材库的「草稿箱」`);
  } catch (e) {
    toastError(e);
  }
}

export function canvasClear() {
  const s = getState();
  if (!s.canvasConfirm) {
    setState((st) => void (st.canvasConfirm = true));
    setTimeout(() => setState((st) => void (st.canvasConfirm = false)), 3500);
    toast('warn', '再点一次确认清空', '只会清空当前项目的画布，素材库与产出不受影响');
    return;
  }
  autoSnapshot('清空画板前');
  mutateBoard((b, st) => {
    b.items = [];
    b.links = [];
    b.anchor = null;
    st.canvasConfirm = false;
    st.canvasSel = [];
    st.linkSel = null;
    st.cvsMenu = null;
  });
  setState((st) => void ((st.linkFrom = null), (st.editTextId = null), (st.linkLabelEdit = null)));
  releaseCanvasOrphans();
  setView({ x: 40, y: 40, k: 1 });
  toast('info', '画布已清空', '只清空了当前项目的画布；按 Ctrl+Z 可以撤销');
}

/* ---------------- 保存 / 导入画板 ---------------- */

export function saveBoardFile() {
  const s = getState();
  const items = canvasItems(s);
  if (!items.length) {
    toast('info', '画板是空的', '先往里面放点东西');
    return;
  }
  const p = s.projects.find((x) => x.id === s.ws);
  const b = boardOf(s);
  const local = items.filter((i) => i.local).length;
  const board = {
    kind: 'aigc-studio-board',
    version: 2,
    savedAt: new Date().toISOString(),
    project: { id: s.ws, name: p?.name },
    view: b.view,
    links: b.links,
    anchor: b.anchor,
    items: items.map((i) => ({ ...i, local: i.local ? true : undefined })),
  };
  downloadText(`画板-${p?.name || s.ws}-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(board, null, 2), 'application/json');
  toast('success', '画板已保存', `${items.length} 个元素${local ? ` · ${local} 个本地文件只记了引用，换台机器需要重新拖入` : ''}`);
}

export async function loadBoardFile() {
  const [f] = await pickFiles('.json,application/json', false);
  if (!f) return;
  try {
    const board = JSON.parse(await readText(f)) as { kind?: string; items?: CanvasItem[]; links?: Board['links']; view?: CanvasView; anchor?: Board['anchor'] };
    if (!board || board.kind !== 'aigc-studio-board' || !Array.isArray(board.items)) {
      toast('warn', '这不是画板文件', '请选择用「保存画板」导出的 JSON');
      return;
    }
    /* 本地文件只有引用：本机还在就留着，不在就丢掉并告知 */
    const checks = await Promise.all(
      board.items.map(async (i) => {
        if (!i.local || !i.src) return true;
        try {
          const r = await fetch(i.src, { method: 'HEAD' });
          return r.ok;
        } catch {
          return false;
        }
      }),
    );
    const items = board.items.filter((_i, idx) => checks[idx]);
    const dropped = board.items.length - items.length;
    const ids = new Set(items.map((i) => i.id));
    mutateBoard((b, s) => {
      b.items = items;
      b.links = (board.links || []).filter((l) => ids.has(l.from) && ids.has(l.to));
      b.anchor = board.anchor && ids.has(board.anchor.cvsId) ? board.anchor : null;
      s.canvasSel = [];
      s.cvsPop = null;
    });
    if (board.view) setView(board.view);
    toast('success', `已导入画板：${items.length} 个元素`, dropped ? `有 ${dropped} 个本地文件在这台机器上找不到，需要重新拖进来` : '');
  } catch {
    toast('warn', '画板文件读不出来', '文件可能损坏');
  }
}

/* ---------------- 面板开关 ---------------- */

export function toggleCanvas() {
  setState((s) => {
    s.canvasOpen = !s.canvasOpen;
    if (!s.canvasOpen) {
      s.canvasSel = [];
      s.cvsPop = null;
    }
  });
}

export function toggleForm() {
  setState((s) => void (s.formOpen = !s.formOpen));
  const open = getState().formOpen;
  toast('info', open ? '已展开生成表单' : '已收起，现在是纯画布', open ? '' : '按 [ 或点左侧竖条可以展开');
}

export function togglePen() {
  setState((s) => {
    s.cvsPen.on = !s.cvsPen.on;
    if (s.cvsPen.on) {
      s.cvsMenu = null;
      s.cvsPop = null;
    }
  });
  const on = getState().cvsPen.on;
  toast('info', on ? '画笔已开启' : '画笔已关闭', on ? '在画布上拖动即可标注，再点一次关闭' : '');
}

export function addDrawing(pts: [number, number][], color: string, lw: number) {
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  const w = Math.max(12, Math.round(Math.max(...xs) - x));
  const h = Math.max(12, Math.round(Math.max(...ys) - y));
  mutateBoard((b) =>
    b.items.push({
      id: uid('c'),
      kind: 'draw',
      color,
      lw,
      pts: pts.map(([px, py]) => [Math.round(px - x), Math.round(py - y)] as [number, number]),
      x: Math.round(x),
      y: Math.round(y),
      w,
      h,
    }),
  );
}

/** 生成参数浮层：贴着按钮右对齐，并且不越出画布 */
export function openParamsPop(rid: string, btn: DOMRect) {
  const vp = viewportEl();
  if (!vp) return;
  const vr = vp.getBoundingClientRect();
  const w = 312;
  const sx = clamp(btn.right - vr.left - w, 8, Math.max(8, vr.width - w - 8));
  let sy = btn.bottom - vr.top + 6;
  if (sy > vr.height - 220) sy = Math.max(8, btn.top - vr.top - 230);
  setState((s) => {
    s.cvsPop = { rid, sx, sy };
    s.cvsMenu = null;
  });
}

export function menuParams() {
  const s = getState();
  const it = canvasSelItems(s)[0];
  setState((st) => void (st.cvsMenu = null));
  if (!it?.rid) return;
  const node = document.querySelector(`#cvsWorld .cvs-el[data-id="${it.id}"]`);
  if (node) openParamsPop(it.rid, node.getBoundingClientRect());
}

export { CVS_W, CVS_AR, CVS_H_NODE };
