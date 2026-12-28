import type {
  AccountMode,
  AestheticItem,
  CreateJobBody,
  DevicePollReply,
  ForgotReply,
  RegisterCompleteReply,
  RegisterStartReply,
  LoginStartReply,
  Job,
  MediaType,
  OptimizeReply,
  OrderDto,
  PackDto,
  PayChannel,
  Post,
  PostCopyReply,
  Project,
  RefInput,
  Result,
  SettingsPatch,
  UploadReply,
} from '@aigc/shared';
import {
  CAMS,
  EDIT_DEF,
  MAX_REFS,
  MAX_VIDEO_JOB_REFS,
  POST_PLATFORMS,
  TYPES,
  VIDEO_DUR_DEF,
  VIDEO_DUR_MIN,
  VIDEO_REF_FILE_LIMIT,
  affordable,
  agentParamText,
  paramsBrief,
  pickVideoResolution,
  planVideoRefs,
  resoOf,
  unitPrice,
  uid,
} from '@aigc/shared';
import { api } from '../lib/api';
import { copyText, downloadUrl, pickFiles, renderCaptionPng, renderEditedImage, resultDownloadUrl, thumbOf } from '../lib/util';
import { cloneEditDefaults, getState, setState, type DrawerType, type Page, type State } from './index';
import { fixParams } from './data';
import { boardOf, canvasItems, inScope, jobById, libResults, modelOf, payChannels, resultById, wsShort } from './selectors';
import { toast, toastError } from './toast';

/* ============================================================================
   动作：原型 ACTIONS 表一一迁过来，写操作先乐观更新再调服务端。
   ========================================================================== */

/* ---------------- 导航 ---------------- */

export function goStudio(type?: MediaType) {
  setState((s) => {
    s.page = 'studio';
    s.studioTab = 'gen';
    if (type) s.type = type;
  });
}

export function switchPage(page: Page) {
  setState((s) => {
    s.page = page;
    s.wsMenu = false;
  });
}

export function pickType(type: MediaType) {
  setState((s) => {
    s.type = type;
    s.page = 'studio';
    s.optimize = null;
    s.studioTab = 'gen';
  });
}

export function pickWs(id: string) {
  setState((s) => {
    s.ws = id;
    s.wsMenu = false;
    s.canvasSel = [];
    s.linkSel = null;
    s.linkFrom = null;
    s.editTextId = null;
    s.linkLabelEdit = null;
    s.cvsMenu = null;
    s.cvsPop = null;
    s.diverge = null;
    s.platforms = null;
    s.libSelect = [];
  });
}

export function openDrawer(type: DrawerType, id?: string) {
  setState((s) => {
    s.drawer = { type, id };
  });
}
export function closeDrawer() {
  setState((s) => {
    s.drawer = null;
  });
}

export function openQueue(onlyFailed = false) {
  setState((s) => {
    s.queueFilter = onlyFailed ? 'failed' : 'all';
    s.drawer = { type: 'queue' };
  });
}

export function openLibraryType(type: MediaType) {
  setState((s) => {
    s.page = 'library';
    s.libTab = 'lib';
    s.libFilter = type;
    s.libSearch = '';
  });
}

export function helpJump(act: string) {
  setState((s) => {
    s.drawer = null;
    if (act === 'fail') {
      s.page = 'jobs';
      s.jobFilter = 'failed';
    } else if (act === 'quota') s.drawer = { type: 'topup' };
    else if (act === 'models') s.page = 'models';
    else if (act === 'jobs') {
      s.page = 'jobs';
      s.jobFilter = 'all';
    } else if (act === 'settings') s.page = 'settings';
    else s.page = 'studio';
  });
  if (act !== 'quota') toast('info', '已跳转到相关入口');
}

/* ---------------- 生成表单 ---------------- */

export function setParam(key: string, val: unknown) {
  setState((s) => {
    const t = s.type;
    const p = s.params[t] as unknown as Record<string, unknown>;
    p[key] = val;
    if (t === 'audio' && key === 'use') {
      if (val === 'tts') p.dur = 30;
      if (val === 'music') p.dur = 60;
      if (val === 'sfx') p.dur = 5;
      fixParams(s);
    }
  });
}

export function changeModel(id: string) {
  setState((s) => {
    const p = s.params[s.type];
    p.model = id;
    const m = s.models.find((x) => x.id === id);
    /* 时长是自定义输入：换模型只把超出新模型上限的值收回来 */
    if (s.type === 'video') {
      if (!Number.isFinite(p.dur) || (p.dur || 0) < VIDEO_DUR_MIN) p.dur = VIDEO_DUR_DEF;
      else if (m?.maxDur && p.dur! > m.maxDur) p.dur = m.maxDur;
    }
    /* 平台模型按分辨率分档：换成不支持的档位时就近落到模型支持的档位 */
    if (s.type === 'video' && m?.videoRes?.length) p.vres = pickVideoResolution(p.vres, m.videoRes);
  });
  const s = getState();
  const m = modelOf(s, id);
  toast('info', `已切换模型：${m.name}`, m.usageBilling ? '平台渠道按实际用量扣点' : `单价 ${m.price} 点 / ${m.basis}`);
}

export const setPrompt = (v: string) => setState((s) => void (s.prompt[s.type] = v));
export const setNegative = (v: string) => setState((s) => void (s.negative[s.type] = v));
export const toggleAdv = () => setState((s) => void (s.adv = !s.adv));

export async function optimizePrompt() {
  const s = getState();
  const t = s.type;
  const cur = s.prompt[t].trim();
  if (!cur) {
    toast('info', '先写一句想法', '哪怕只写「秋季新品海报」也行，我来补细节');
    return;
  }
  setState((st) => void (st.optimizing = true));
  try {
    const r = await api.post<OptimizeReply>('/api/assist/optimize', { type: t, prompt: cur });
    setState((st) => void (st.optimize = r));
    toast('ai', r.mode === 'expand' ? '已用模型补成完整提示词' : '模型给了几条可加的细节', '看一眼，不满意就点「忽略」');
  } catch (e) {
    toastError(e);
  } finally {
    setState((st) => void (st.optimizing = false));
  }
}

export function applyOptimize() {
  setState((s) => {
    const o = s.optimize;
    if (!o) return;
    const t = s.type;
    if (o.mode === 'expand') s.prompt[t] = o.result;
    else s.prompt[t] = `${s.prompt[t].trim().replace(/[。.]+$/, '')}。${o.add}`;
    if (o.neg && !s.negative[t].trim()) s.negative[t] = o.neg;
    s.optimize = null;
  });
  toast('success', '已应用', '提示词已更新，可以直接生成');
}
export const dismissOptimize = () => setState((s) => void (s.optimize = null));

export function clearPrompt() {
  const s = getState();
  if (!s.prompt[s.type].trim()) {
    toast('info', '本来就是空的', '写一句想做什么就能生成');
    return;
  }
  setState((st) => {
    st.prompt[st.type] = '';
    st.optimize = null;
  });
}

export function copyPrompt() {
  const s = getState();
  const p = s.prompt[s.type].trim();
  if (!p) {
    toast('info', '还没有内容', '先写一句再复制');
    return;
  }
  copyText(p);
  toast('success', '已复制提示词', '粘贴到任何地方都能用');
}

export function cycleRef(i: number) {
  let w = 0.6;
  setState((s) => {
    const r = s.refs[s.type][i];
    if (!r) return;
    const order = [0.3, 0.6, 0.9];
    r.w = order[(order.indexOf(r.w) + 1) % order.length] || 0.6;
    w = r.w;
  });
  toast('info', `参考强度 ${w}`, '数值越高越贴近参考图，越低越自由');
}
export const removeRef = (i: number) => setState((s) => void s.refs[s.type].splice(i, 1));

export function moveRef(from: number, to: number) {
  setState((s) => {
    const refs = s.refs[s.type];
    if (from === to || from < 0 || to < 0 || from >= refs.length || to >= refs.length) return;
    const [ref] = refs.splice(from, 1);
    refs.splice(to, 0, ref);
  });
}

export function moveLibraryItem(from: string, target: string) {
  if (from === target) return;
  const order = libResults(getState()).map((result) => result.id);
  const at = order.indexOf(from);
  const to = order.indexOf(target);
  if (at < 0 || to < 0) return;
  order.splice(at, 1);
  order.splice(to, 0, from);
  setState((s) => { s.libraryOrder = order; });
}

export const refLimit = (type: MediaType) => type === 'video' ? MAX_VIDEO_JOB_REFS : MAX_REFS;

export function addRefs(type: MediaType, additions: RefInput[], replace = false) {
  if (type === 'audio') return 0;
  let count = 0;
  setState((s) => {
    const list = replace ? [] : s.refs[type];
    for (const ref of additions) {
      if (list.length >= refLimit(type)) break;
      if (type === 'image' && ref.kind === 'video') continue;
      if (list.some((item) => item.src === ref.src || (ref.rid && ref.rid === item.rid))) continue;
      list.push(ref);
      count += 1;
    }
    if (replace) s.refs[type] = list;
    if (count && type === 'video') {
      const params = s.params.video;
      const profile = planVideoRefs(list, params, modelOf(s, params.model)).profile;
      if (list.some((ref) => ref.kind === 'video') || (profile.images && list.length > profile.frames)) {
        params.videoRefMode = 'reference';
      }
      params.firstFrame = true;
    }
  });
  return count;
}

export async function uploadRefs(files: File[], type = getState().type) {
  if (type === 'audio' || !files.length) return;
  const room = Math.max(0, refLimit(type) - getState().refs[type].length);
  const supported = files.flatMap<{ file: File; kind: 'image' | 'video' }>((file) => {
    if (file.size > VIDEO_REF_FILE_LIMIT) return [];
    if (/\.(png|jpe?g|webp|gif)$/i.test(file.name)) return [{ file, kind: 'image' as const }];
    if (type === 'video' && /\.(mp4|mov|webm)$/i.test(file.name)) return [{ file, kind: 'video' as const }];
    return [];
  });
  const selected = supported.slice(0, room);
  if (!selected.length) {
    toast('warn', room ? '没有可用的参考文件' : '参考素材已满', room ? '请选择图片或当前页面支持的视频格式，单个文件不超过 20 MB' : '先移除一项再添加');
    return;
  }
  try {
    const uploads = await uploadFiles(selected.map(({ file }) => file));
    const count = addRefs(type, uploads.map((upload, index) => ({
      src: upload.url, t: upload.name.slice(0, 120), w: 0.6, from: 'local', kind: selected[index].kind,
    })));
    const skipped = files.length - count;
    toast(skipped ? 'warn' : 'success', `已添加 ${count} 项参考素材`, skipped ? `跳过 ${skipped} 项，文件格式、大小或可用位置不符合要求` : '可拖动缩略图调整顺序');
  } catch (error) {
    toastError(error, '参考素材上传失败');
  }
}

export const refOfResult = (r: Result, w: number, from?: RefInput['from']): RefInput => ({
  src: r.type === 'audio' ? thumbOf(r) || r.src : r.src,
  kind: r.type === 'audio' ? undefined : r.type,
  w,
  from,
  rid: r.id,
  t: r.title,
});

export function addRefItem(rid: string) {
  const s = getState();
  const r = resultById(s, rid);
  if (!r) return;
  const t = s.type;
  if (r.type !== 'image' && !(r.type === 'video' && t === 'video')) return toast('warn', '当前创作类型无法使用这个素材');
  if (!addRefs(t, [refOfResult(r, 0.6, 'library')])) return toast('info', '参考素材已满或已经添加');
  toast('success', '已加入参考');
}

/** 系列一致性：生成时把基准塞进参考素材与参数 */
function anchorInto(s: State, t: MediaType) {
  const a = boardOf(s).anchor;
  if (!a || a.params.type !== t) return;
  const it = canvasItems(s).find((i) => i.id === a.cvsId);
  if (!it) return;
  const src = it.type === 'image' ? it.src || it.thumb : it.thumb || it.src;
  if (src && !s.refs[t].some((r) => r.src === src) && s.refs[t].length < MAX_REFS && (t !== 'video' || !s.refs.video.length)) {
    s.refs[t].unshift({ src, w: 0.75, from: 'anchor', rid: it.rid, t: it.t });
  }
  const { type: _t, ...params } = a.params;
  Object.assign(s.params[t], params);
}

export const estCost = (s: State) => unitPrice(s.type, s.params[s.type], modelOf(s, s.params[s.type].model));

export function jobBody(s: State, t: MediaType): CreateJobBody {
  const p = s.params[t];
  const base = { type: t, ws: s.ws, model: p.model, prompt: s.prompt[t], negative: s.negative[t] || undefined, refs: s.refs[t] };
  if (t === 'image') return { ...base, ratio: p.ratio, count: p.count, res: p.res, seed: p.seed || undefined, format: p.format, refWeight: p.refWeight };
  if (t === 'video') return { ...base, ratio: p.ratio, dur: p.dur, cam: p.cam?.trim(), loop: p.loop, firstFrame: p.firstFrame, videoRefMode: p.videoRefMode, vres: p.vres };
  return { ...base, use: p.use, dur: p.dur, voice: p.voice, mood: p.mood, lang: p.lang, volume: p.volume };
}

export async function gen() {
  const s0 = getState();
  if (s0.genLock) return;
  const t = s0.type;
  if (!s0.prompt[t].trim()) {
    toast('warn', '提示词为空', '至少描述主体与用途，或补充一段基础描述');
    return;
  }
  const m = modelOf(s0, s0.params[t].model);
  if (m.status !== 'on') {
    toast('warn', '这个模型当前不可用', '换一个模型，或到「设置」里刷新模型列表');
    return;
  }
  setState((s) => {
    s.genLock = true;
    anchorInto(s, t);
  });
  setTimeout(() => setState((s) => void (s.genLock = false)), 900);
  try {
    const body = jobBody(getState(), t);
    if (t === 'video') {
      const plan = planVideoRefs(body.refs, body, m);
      if (plan.error) return toast('warn', plan.error);
      if (m.usageBilling && plan.items.some(({ role }) => role === 'reference_video')) return toast('warn', '平台网关尚未开放参考视频提交', '请改用参考图片');
    }
    const { jobs } = await api.post<{ jobs: Job[] }>('/api/jobs', { jobs: [body] });
    const j = jobs[0];
    if (j && j.status !== 'failed') {
      const n = getState().jobs.filter((x) => x.status === 'queued' || x.status === 'running').length;
      toast('info', '已加入生成队列', `${j.name} · 队列当前 ${Math.max(n, 1)} 个任务，可在顶栏「队列」查看`);
    }
  } catch (e) {
    toastError(e, '没能加入队列');
    const status = (e as { status?: number }).status;
    /* 企业员工的用量由租户结算，不能充值：别把人带进一个永远显示「充值暂未开放」的抽屉 */
    if (status === 402 && getState().session?.accountMode === 'enterprise') toast('info', '额度不足', '企业账号由租户统一结算，请联系租户管理员');
    else if (status === 402 || status === 403) openDrawer(status === 402 ? 'topup' : 'account');
  }
}

/** 沿用这条的参数再来一次：提示词、模型、比例、分辨率 / 时长全部回填 */
export function reuseParams(rid: string) {
  const s = getState();
  const r = resultById(s, rid);
  const j = r ? jobById(s, r.job) : undefined;
  if (!r || !j) {
    toast('info', '这条没有可沿用的参数', '它是在编辑器里改出来的');
    return;
  }
  const t = r.type;
  setState((st) => {
    st.type = t;
    st.page = 'studio';
    st.studioTab = 'gen';
    st.prompt[t] = j.prompt;
    st.optimize = null;
    st.cvsPop = null;
    const p = st.params[t];
    if (t === 'image') Object.assign(p, { model: j.model, ratio: j.ratio || '1:1', count: j.count || 4, res: j.res || '2k' });
    else if (t === 'video') {
      Object.assign(p, { model: j.model, ratio: j.ratio || '9:16', dur: j.dur || VIDEO_DUR_DEF, cam: j.cam || '', firstFrame: j.firstFrame ?? true, videoRefMode: j.videoRefMode, vres: j.vres, loop: j.loop });
      st.customCamera = !j.cam || !CAMS.includes(j.cam);
    }
    else Object.assign(p, { model: j.model, use: j.use || 'tts', dur: j.dur || 30, voice: j.voice || p.voice, mood: j.mood || p.mood });
    fixParams(st);
  });
  toast('success', '参数已回填，可以直接生成', `${TYPES[t].name} · ${paramsBrief(j)} · 预计 ${estCost(getState())} 点`);
}

/** 变体：把该结果设为参考素材并回填提示词 */
export function makeVariant(rid: string) {
  const s = getState();
  const r = resultById(s, rid);
  if (!r) return;
  const j = jobById(s, r.job);
  setState((st) => {
    st.type = r.type;
    if (j) st.prompt[r.type] = j.prompt;
    /* 只有图片能当参考图：视频 / 音频的文件地址不是图，当参考会让缩略图裂掉、上游 400 */
    if (r.type === 'image') {
      const refs = st.refs[r.type].filter((x) => x.rid !== r.id);
      refs.unshift(refOfResult(r, 0.6));
      st.refs[r.type] = refs.slice(0, MAX_REFS);
    }
    st.optimize = null;
    st.page = 'studio';
    st.studioTab = 'gen';
    st.drawer = null;
  });
  toast(
    'ai',
    r.type === 'image' ? '已回填为参考素材' : '已回填提示词',
    r.type === 'image' ? `${j ? '提示词已替换为来源任务的描述，' : ''}参考素材已换成「${r.title}」` : `${j ? '提示词已替换为来源任务的描述；' : ''}视频和音频不能当参考素材，按需调整参数后重新生成`,
  );
}

export function copyPromptOf(rid: string) {
  const s = getState();
  const r = resultById(s, rid);
  const j = r ? jobById(s, r.job) : undefined;
  if (!j) {
    toast('info', '这条没有原始提示词', '它是在编辑器里改出来的');
    return;
  }
  copyText(j.prompt);
  toast('success', '已复制提示词', '粘贴到任何地方都能用');
}

/* ---------------- 任务 ---------------- */

export async function cancelJob(id: string) {
  try {
    const { job, refunded } = await api.post<{ job: Job; refunded: boolean }>(`/api/jobs/${id}/cancel`);
    const usage = modelOf(getState(), job.model).usageBilling;
    toast('info', '任务已取消', usage ? '平台已受理的任务按实际用量计费，取消不退回' : refunded ? `已退回 ${job.cost} 点` : '该任务未扣费，无需退回');
  } catch (e) {
    toastError(e);
  }
}

export async function retryJob(id: string) {
  try {
    const { job } = await api.post<{ job: Job }>(`/api/jobs/${id}/retry`);
    const usage = modelOf(getState(), job.model).usageBilling;
    toast('info', '已重新排队', usage ? `${job.name} · 平台会按新的实际用量再次计费` : `${job.name} · 参数不变，重新扣除 ${job.cost} 点`);
  } catch (e) {
    toastError(e);
  }
}

export async function fixJob(id: string) {
  try {
    const { log } = await api.post<{ job: Job; log: string[] }>(`/api/jobs/${id}/fix`);
    toast('success', '已按建议修复并排队', log.length ? `已调整：${log.join(' · ')}` : '参数已按建议调整，可在任务行核对');
  } catch (e) {
    toastError(e);
  }
}

/** 移除失败任务：只删本地记录，点数在失败时已经退回 */
export async function removeJob(id: string) {
  const j = jobById(getState(), id);
  try {
    await api.del(`/api/jobs/${id}`);
    setState((s) => {
      s.jobs = s.jobs.filter((x) => x.id !== id);
      delete s.expanded[id];
    });
    toast('info', '已移除失败任务', j ? `${j.name} · 不会再出现在任务记录里` : undefined);
  } catch (e) {
    toastError(e);
  }
}

export const toggleJob = (id: string) => setState((s) => void (s.expanded[id] = !s.expanded[id]));

export function openJob(id: string) {
  setState((s) => {
    s.expanded[id] = true;
    s.page = 'jobs';
    s.drawer = null;
  });
}

export function goJobs() {
  setState((s) => {
    s.drawer = null;
    s.page = 'jobs';
    s.jobFilter = 'all';
  });
}

/**
 * 主动对一次账：账号流水到的比任务完成晚，打开任务记录时补一次，
 * 让「待结算」尽快换成实际消耗。
 */
export async function settleJobs() {
  try {
    await api.post('/api/jobs/settle');
  } catch {
    /* 对账是尽力而为：失败不影响任务本身，后台每分钟还会再对一次 */
  }
}

/* ---------------- 产出 ---------------- */

export async function patchResult(id: string, patch: Partial<Pick<Result, 'home' | 'status' | 'title' | 'note' | 'tags' | 'isNew'>>) {
  setState((s) => {
    const r = s.results.find((x) => x.id === id);
    if (r) Object.assign(r, patch);
  });
  try {
    await api.patch(`/api/results/${id}`, patch);
  } catch (e) {
    toastError(e, '没能保存');
  }
}

export function openResult(id: string) {
  const r = resultById(getState(), id);
  if (r?.isNew) void patchResult(id, { isNew: false });
  openDrawer('result', id);
}

export function adoptResult(id: string) {
  const r = resultById(getState(), id);
  if (!r) return;
  const status = r.status === 'adopted' ? 'new' : 'adopted';
  void patchResult(id, { status });
  toast(status === 'adopted' ? 'success' : 'info', status === 'adopted' ? '已采用' : '已取消采用', r.title);
}

export function adoptAll(jobId: string) {
  const s = getState();
  const j = jobById(s, jobId);
  if (!j) return;
  j.results.forEach((id) => void patchResult(id, { status: 'adopted' }));
  toast('success', '本批结果已全部采用', `${j.name} · ${j.results.length} 项`);
}

export async function addToAesthetic(entry: Omit<AestheticItem, 'id' | 'createdAt'>, quiet = false) {
  try {
    const { item } = await api.post<{ item: AestheticItem }>('/api/aesthetic', entry);
    setState((s) => void s.aesthetic.unshift(item));
    if (!quiet) toast('success', '已收进审美库', `${item.t} · 在「审美库」里长期留着`);
    return true;
  } catch (e) {
    if ((e as { status?: number }).status === 409) toast('info', '已经在审美库里了', entry.t);
    else toastError(e);
    return false;
  }
}

export async function removeAesthetic(id: string, quiet = false) {
  const a = getState().aesthetic.find((x) => x.id === id);
  setState((s) => void (s.aesthetic = s.aesthetic.filter((x) => x.id !== id)));
  try {
    await api.del(`/api/aesthetic/${id}`);
    if (!quiet) toast('info', '已移出审美库', a ? a.t : '');
  } catch (e) {
    toastError(e);
  }
}

/** 收藏：同时进审美库（跨项目长期留着） */
export async function favResult(id: string) {
  const s = getState();
  const r = resultById(s, id);
  if (!r) return;
  const key = `r:${r.id}`;
  const existing = s.aesthetic.find((a) => a.key === key);
  if (existing) {
    await removeAesthetic(existing.id, true);
    if (r.status === 'fav') void patchResult(id, { status: 'new' });
    toast('info', '已移出审美库', r.title);
    return;
  }
  const ok = await addToAesthetic(
    {
      key,
      kind: r.type,
      src: thumbOf(r) || r.src,
      t: r.title,
      note: (r.tags || []).slice(0, 2).join(' · '),
      tags: r.tags || [],
      from: wsShort(s, r.ws).name,
    },
    true,
  );
  if (ok) {
    void patchResult(id, { status: 'fav' });
    toast('success', '已收进审美库', `${r.title} · 在「审美库」里长期留着`);
  }
}

export function downloadResult(id: string) {
  const r = resultById(getState(), id);
  if (!r) return;
  downloadUrl(resultDownloadUrl(r));
  toast('success', '已开始下载', `${r.title} · 产出可直接商用`);
}

/**
 * 批量下载：选中的产出打成一个 zip。只能打包本机已有的文件，
 * 链接素材（只有远程地址）和已删除的会被跳过，并明确告诉用户跳过了几个。
 */
export function batchDownload(ids: string[], name = '') {
  const s = getState();
  const rs = [...new Set(ids)].map((id) => resultById(s, id)).filter((r): r is Result => !!r);
  const local = rs.filter((r) => r.src.startsWith('/files/'));
  if (!local.length) {
    toast('warn', '没有可打包的文件', rs.length ? '选中的都是只有链接的素材，没有本机文件' : '先选中要下载的内容');
    return;
  }
  if (local.length === 1) {
    downloadUrl(resultDownloadUrl(local[0]));
    toast('success', '已开始下载原文件', rs.length > 1 ? `跳过没有本机文件的 ${rs.length - 1} 项` : local[0].title);
    return;
  }
  const picked = local.slice(0, 500);
  const skipped = rs.length - picked.length;
  const label = name || `AIGC-${picked.length}项`;
  downloadUrl(`/api/download/zip?ids=${picked.map((r) => encodeURIComponent(r.id)).join(',')}&name=${encodeURIComponent(label)}`);
  toast('success', `已开始打包下载 ${picked.length} 项`, skipped > 0 ? `另有 ${skipped} 项没有本机文件（或超过单次 500 项），已跳过` : `${label}.zip · 产出可直接商用`);
}

export async function deleteResult(id: string) {
  const r = resultById(getState(), id);
  if (!r) return;
  setState((s) => {
    s.results = s.results.filter((x) => x.id !== id);
    s.drawer = null;
  });
  try {
    await api.del(`/api/results/${id}`);
    toast('info', '已删除该产出', '任务历史仍保留记录');
  } catch (e) {
    toastError(e);
  }
}

export function draftToLib(id: string) {
  const r = resultById(getState(), id);
  if (!r) return;
  void patchResult(id, { home: 'library', isNew: false });
  toast('success', '已存进素材库', `${r.title} · 从草稿箱移出`);
}

export function openInEditor(id: string) {
  const s = getState();
  const r = resultById(s, id);
  if (!r) return;
  setState((st) => {
    st.type = r.type;
    st.editPick[r.type] = r.id;
    const ops = cloneEditDefaults();
    if (r.type !== 'image') {
      (ops[r.type] as { in: number; out: number }).in = 0;
      (ops[r.type] as { in: number; out: number }).out = r.dur || (r.type === 'video' ? 5 : 30);
    }
    st.editOps[r.type] = ops[r.type] as never;
    st.page = 'studio';
    st.studioTab = 'edit';
    st.drawer = null;
  });
  toast('ai', '已在编辑器中打开', `${r.title} · ${s.projects.find((p) => p.id === r.ws)?.name || ''}`);
}

export async function saveMeta(id: string, title: string, note: string, tagsRaw: string) {
  const tags = tagsRaw.split(/[\s,，、]+/).filter(Boolean);
  const r = resultById(getState(), id);
  await patchResult(id, { title: title.trim() || r?.title, note: note.trim(), tags });
  closeDrawer();
  toast('success', '已保存', '标题、说明、标签都跟着这条产出走了');
}

/* ---------------- 素材库 / 帖子 ---------------- */

export function libSel(id: string) {
  setState((s) => {
    s.libSelect = s.libSelect.includes(id) ? s.libSelect.filter((x) => x !== id) : [...s.libSelect, id];
  });
}

async function savePost(p: Post): Promise<boolean> {
  try {
    await api.put(`/api/posts/${p.id}`, { ws: p.ws, title: p.title, body: p.body, items: p.items, platform: p.platform });
    return true;
  } catch (e) {
    toastError(e, '帖子没能保存');
    return false;
  }
}

function updatePost(id: string, fn: (p: Post) => void): Promise<boolean> {
  let out: Post | undefined;
  setState((s) => {
    const p = s.posts.find((x) => x.id === id);
    if (!p) return;
    fn(p);
    p.updatedAt = Date.now();
    out = JSON.parse(JSON.stringify(p));
  });
  return out ? savePost(out) : Promise.resolve(false);
}

export function libPack() {
  const s = getState();
  const ids = s.libSelect.filter((id) => resultById(s, id));
  if (ids.length < 2) {
    toast('info', '至少选 2 项', '打包成帖是把几张图组成一条内容');
    return;
  }
  const first = resultById(s, ids[0])!;
  const p: Post = { id: uid('P'), ws: first.ws, title: first.title, body: '', items: ids, platform: 'xhs', updatedAt: Date.now() };
  setState((st) => {
    st.posts.unshift(p);
    st.libSelect = [];
    st.libTab = 'post';
    st.drawer = { type: 'post', id: p.id };
  });
  void savePost(p);
  toast('success', '已打包成帖子草稿', `${ids.length} 张配图 · 补上标题和正文就能用`);
}

export function postNew() {
  const s = getState();
  const p: Post = { id: uid('P'), ws: s.ws, title: '', body: '', items: [], platform: 'xhs', updatedAt: Date.now() };
  setState((st) => {
    st.posts.unshift(p);
    st.libTab = 'post';
    st.drawer = { type: 'post', id: p.id };
  });
  void savePost(p);
}

export async function postSave(id: string, title: string, body: string, captions?: Record<string, string>) {
  const ok = await updatePost(id, (p) => {
    p.title = title.trim() || '未命名帖子';
    p.body = body;
    if (captions) p.captions = captions;
  });
  /* 没写进去就别说「已保存」，也别关抽屉：用户还能改了再试 */
  if (!ok) return;
  closeDrawer();
  const p = getState().posts.find((x) => x.id === id);
  toast('success', '帖子已保存', `${p?.items.length || 0} 张配图 · ${(p?.body || '').length} 字`);
}

export async function postDel(id: string) {
  setState((s) => {
    s.posts = s.posts.filter((x) => x.id !== id);
    s.drawer = null;
  });
  try {
    await api.del(`/api/posts/${id}`);
    toast('info', '帖子已删除', '素材库里的产出不受影响');
  } catch (e) {
    toastError(e);
  }
}

export const postPlatform = (id: string, k: string) => updatePost(id, (p) => void (p.platform = k));
export const postItemAdd = (id: string, rid: string) => updatePost(id, (p) => void (!p.items.includes(rid) && p.items.push(rid)));
export const postItemDel = (id: string, rid: string) => updatePost(id, (p) => void (p.items = p.items.filter((x) => x !== rid)));
/** 设为封面：把这张移到第一位，其余顺序不变 */
export const postSetCover = (id: string, rid: string) =>
  updatePost(id, (p) => {
    if (!p.items.includes(rid)) return;
    p.items = [rid, ...p.items.filter((x) => x !== rid)];
  });

export function postItemShift(id: string, rid: string, dir: -1 | 1) {
  updatePost(id, (p) => {
    const i = p.items.indexOf(rid);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= p.items.length) return;
    p.items.splice(j, 0, p.items.splice(i, 1)[0]);
  });
}
/** 拖到谁身上就排在谁前面 */
export function postItemMove(id: string, from: string, to: string) {
  if (from === to) return;
  updatePost(id, (p) => {
    const fi = p.items.indexOf(from);
    const ti = p.items.indexOf(to);
    if (fi < 0 || ti < 0) return;
    p.items.splice(fi, 1);
    p.items.splice(ti, 0, from);
  });
}

/** 每张图的配文：帖子里单独写的优先，没有就用产出自己的备注 */
export const captionOf = (p: Post, r: Result) => p.captions?.[r.id]?.trim() || r.note || '';

export function postText(s: State, p: Post) {
  const items = p.items.map((id) => resultById(s, id)).filter((r): r is Result => !!r);
  const plat = POST_PLATFORMS.find((x) => x.k === p.platform);
  const origin = window.location.origin;
  const lines = [`# ${p.title || '未命名帖子'}`, ''];
  if (p.body) lines.push(p.body, '');
  if (items.length) {
    lines.push('---', '');
    items.forEach((r) => {
      const cap = captionOf(p, r);
      lines.push(`![${cap || r.title}](${r.src.startsWith('/') ? origin + r.src : r.src})`);
      if (cap) lines.push(`*${cap}*`);
      lines.push('');
    });
  }
  lines.push('---', `目标平台：${plat ? plat.n : '未指定'} · 配图 ${items.length} 张`);
  return lines.join('\n');
}

export function postCopy(id: string, title?: string, body?: string, captions?: Record<string, string>) {
  const s = getState();
  const p = s.posts.find((x) => x.id === id);
  if (!p) return;
  copyText(postText(s, { ...p, title: title ?? p.title, body: body ?? p.body, captions: captions ?? p.captions }));
  toast('success', '正文已复制', '标题、正文、配图说明都在里面');
}

/** 导出：先把当前编辑的内容存下来，再下载 zip（index.md + images/，相对路径，换台电脑也能打开） */
export async function postExport(id: string, title?: string, body?: string, captions?: Record<string, string>) {
  const p = getState().posts.find((x) => x.id === id);
  if (!p) return;
  const ok = await updatePost(id, (x) => {
    if (title !== undefined) x.title = title.trim() || '未命名帖子';
    if (body !== undefined) x.body = body;
    if (captions) x.captions = captions;
  });
  if (!ok) return;
  downloadUrl(`/api/posts/${encodeURIComponent(id)}/export`);
  toast('success', '已开始导出', 'zip 里是 index.md 和 images/，图片用相对路径，可以直接换台电脑打开');
}

/** AI 写文案：成功才回填；失败原样保留用户的标题和正文，把原因说清楚 */
export async function postAiCopy(id: string, title: string, body: string, captions: Record<string, string>) {
  const s = getState();
  const p = s.posts.find((x) => x.id === id);
  if (!p) return null;
  const images = p.items
    .map((rid) => resultById(s, rid))
    .filter((r): r is Result => !!r)
    .map((r) => ({ title: r.title, prompt: jobById(s, r.job)?.prompt, caption: captions[r.id] || r.note || undefined }));
  try {
    return await api.post<PostCopyReply>('/api/assist/post-copy', { platform: p.platform, title, body, images });
  } catch (e) {
    toastError(e, 'AI 写文案没成功');
    return null;
  }
}

/* ---------------- 审美库：从电脑收藏 ---------------- */

export async function uploadFiles(files: File[]): Promise<UploadReply[]> {
  const fd = new FormData();
  files.forEach((f) => fd.append('file', f, f.name));
  const { files: out } = await api.upload<{ files: UploadReply[] }>('/api/files', fd);
  return out;
}

export async function aestheticAddFile() {
  const files = await pickFiles('image/*', true);
  if (!files.length) return;
  try {
    const ups = await uploadFiles(files);
    let n = 0;
    for (let i = 0; i < ups.length; i++) {
      const f = files[i];
      const ok = await addToAesthetic(
        {
          key: `f:${f.name}:${f.size}`,
          kind: 'image',
          src: ups[i].url,
          t: f.name.replace(/\.[^.]+$/, '').slice(0, 40) || '外部收藏',
          note: '',
          tags: ['外部收藏'],
          from: '本地文件',
        },
        true,
      );
      if (ok) n += 1;
    }
    if (n) toast('success', `已收藏 ${n} 张`, '图片已存进本机，原文件删了也还在');
  } catch (e) {
    toastError(e);
  }
}

/* ---------------- 钱包 ---------------- */

export const canAfford = (s: State, cost: number) => affordable(s.wallet, cost);

/* ---------------- 账号：Fast-SSO（授权码 + PKCE）/ Mock 云设备码 ---------------- */

export async function loginStart(mode: AccountMode = 'consumer') {
  const desktop = !!window.aigcDesktop;
  /* Web 端在点击的同一拍先开一个空白页：Discovery 慢时再开新窗口会被浏览器拦掉 */
  const pre = desktop ? null : window.open('', '_blank');
  setState((st) => {
    st.loginError = null;
    st.loginFlow = null;
  });
  try {
    const r = await api.post<LoginStartReply>('/api/auth/login', { mode });
    setState((st) => void (st.loginFlow = { ...r, startedAt: Date.now() }));
    if (r.mode === 'browser') {
      if (desktop) {
        /* 桌面端由本机服务直接拉起系统浏览器，这里只处理没拉起来的情况 */
        if (r.opened === false) {
          setState((st) => void (st.loginError = '登录页没能自动打开：点「复制登录链接」，粘贴到浏览器里打开'));
          toast('warn', '登录页没能自动打开', '复制下面的登录链接，在浏览器里打开即可');
        }
      } else if (pre && !pre.closed) {
        pre.location.href = r.loginUrl;
      } else if (!window.open(r.loginUrl, '_blank')) {
        setState((st) => void (st.loginError = '浏览器拦住了登录页：点「复制登录链接」，粘贴到浏览器里打开'));
      }
    } else {
      pre?.close();
    }
    void loginPollLoop();
  } catch (e) {
    pre?.close();
    setState((st) => void (st.loginError = (e as Error).message));
    toastError(e, '发起登录失败');
  }
}

export async function copyLoginLink(url: string) {
  try {
    await navigator.clipboard.writeText(url);
    toast('success', '已复制登录链接', '粘贴到浏览器地址栏打开，登录完成后会回到应用');
  } catch {
    toast('warn', '复制失败', '请手动选中登录链接复制');
  }
}

let pollTimer: ReturnType<typeof setTimeout> | null = null;
export function loginPollLoop() {
  if (pollTimer) clearTimeout(pollTimer);
  const step = async () => {
    const flow = getState().loginFlow;
    if (!flow) return;
    if (Date.now() - flow.startedAt > flow.expiresIn * 1000) {
      setState((st) => void (st.loginError = '登录链接已过期，请重新发起'));
      setState((st) => void (st.loginFlow = null));
      return;
    }
    let r: DevicePollReply | null = null;
    try {
      r = await api.post<DevicePollReply>('/api/auth/poll', { deviceCode: flow.deviceCode });
    } catch {
      /* 网络抖动：继续轮询 */
    }
    if (r?.status === 'approved') {
      setState((st) => {
        st.loginFlow = null;
        st.loginError = null;
      });
      toast('success', '登录成功', '点数已跟你的账号绑定，换设备也不会丢');
      return;
    }
    if (r?.status === 'expired' || r?.status === 'denied') {
      setState((st) => {
        st.loginFlow = null;
        st.loginError = r?.status === 'denied' ? r.error || '登录被拒绝' : '登录链接已过期';
      });
      return;
    }
    pollTimer = setTimeout(step, (r ? 2 : flow.interval) * 1000);
  };
  pollTimer = setTimeout(step, 1200);
}

export function loginCancel() {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
  setState((st) => void (st.loginFlow = null));
  api.post('/api/auth/cancel').catch(() => {});
}

export async function logout() {
  try {
    await api.post('/api/auth/logout');
    toast('info', '已退出登录', '本机的项目与素材保留在这台电脑上');
  } catch (e) {
    toastError(e);
  }
}

/* ---------------- 注册 / 找回密码 ---------------- */

export async function loadAccountDocuments() {
  return api.get<{ termsVersion: string; privacyVersion: string }>('/api/account/documents');
}

/** 第一步要带条款同意：调用方必须已经让用户勾选（界面里勾选框在发验证码之前） */
export async function registerStart(body: { identifier: string; termsVersion: string; privacyVersion: string }) {
  return api.post<RegisterStartReply>('/api/account/register/start', { ...body, acceptedTerms: true });
}

export async function registerComplete(body: {
  challengeId: string;
  identifier: string;
  code: string;
  password: string;
  displayName?: string;
  consents: { termsVersion: string; privacyVersion: string; marketing: boolean };
}) {
  return api.post<RegisterCompleteReply>('/api/account/register/complete', { ...body, consents: { ...body.consents, accepted: true } });
}

export async function forgotPassword(identifier: string) {
  return api.post<ForgotReply>('/api/account/password/forgot', { identifier });
}

export async function resetPassword(body: { challengeId: string; identifier: string; code: string; newPassword: string }) {
  return api.post('/api/account/password/reset', body);
}

/* ---------------- 充值：Fast-SSO 积分档位 / 微信 / 支付宝 / 汇付 ---------------- */

export async function loadPacks() {
  setState((st) => void (st.packsLoading = true));
  try {
    const { packs } = await api.get<{ packs: PackDto[] }>('/api/billing/packs');
    setState((st) => {
      st.packs = packs;
      const chans = payChannels(st.session);
      if (chans.length && !chans.includes(st.payChannel)) st.payChannel = chans[0]!;
    });
  } catch (e) {
    toastError(e, '没能拉到充值档位');
  } finally {
    setState((st) => void (st.packsLoading = false));
  }
}

function newCheckoutKey() {
  const c = globalThis.crypto as Crypto | undefined;
  return c?.randomUUID?.() || `ck-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function placeOrder(body: { packId: string } | { points: number }, channel: PayChannel) {
  /* 幂等键：网络超时重试复用同一个；成功后再生成新的 */
  const key = getState().checkoutKey || newCheckoutKey();
  setState((st) => void (st.checkoutKey = key));
  try {
    const { order } = await api.post<{ order: OrderDto }>('/api/billing/orders', { ...body, channel, idempotencyKey: key });
    setState((st) => void (st.activeOrder = order));
    let next = order;
    try {
      const pre = await api.post<{ order: OrderDto }>(`/api/billing/orders/${encodeURIComponent(order.id)}/prepay`, {});
      next = pre.order;
      setState((st) => void (st.activeOrder = pre.order));
    } catch (e) {
      toastError(e, '生成收款码失败');
    }
    setState((st) => void (st.checkoutKey = null));
    void pollOrder(order.id);
    return next;
  } catch (e) {
    toastError(e, '下单失败');
    return null;
  }
}

export function createOrder(packId: string, channel: PayChannel) {
  return placeOrder({ packId }, channel);
}

/** 临时测试入口：按任意正整数点数下单（1 点 = ¥1），正式上线前移除 */
export function createCustomOrder(points: number, channel: PayChannel) {
  return placeOrder({ points }, channel);
}

/** 重新展示已有订单的收款码（关闭弹窗再打开 / 上次 prepay 失败） */
export async function prepayOrder(id: string) {
  try {
    const { order } = await api.post<{ order: OrderDto }>(`/api/billing/orders/${encodeURIComponent(id)}/prepay`, {});
    setState((st) => void (st.activeOrder = order));
    void pollOrder(id);
    return order;
  } catch (e) {
    toastError(e, '获取收款码失败');
    return null;
  }
}

let orderTimer: ReturnType<typeof setTimeout> | null = null;
export function pollOrder(id: string) {
  if (orderTimer) clearTimeout(orderTimer);
  const step = async () => {
    const cur = getState().activeOrder;
    if (!cur || cur.id !== id) return;
    if (cur.status === 'paid' || cur.status === 'closed' || cur.status === 'refunded') return;
    if (Date.now() > cur.expireAt) {
      setState((st) => void (st.activeOrder = st.activeOrder && { ...st.activeOrder, status: 'closed' }));
      return;
    }
    try {
      const { order } = await api.get<{ order: OrderDto }>(`/api/billing/orders/${encodeURIComponent(id)}`);
      setState((st) => {
        /* 订单查询不一定带二维码；轮询时保留 prepay 拿到的内容，避免收款码一闪就空 */
        const merged: OrderDto = { ...order, qrContent: order.qrContent || cur.qrContent, cashierUrl: order.cashierUrl || cur.cashierUrl };
        st.activeOrder = merged;
        const i = st.orders.findIndex((x) => x.id === merged.id);
        if (i >= 0) st.orders[i] = merged;
        else st.orders.unshift(merged);
      });
      if (order.status === 'paid') {
        toast('success', '充值到账', `${order.points} 点 · ${order.packName}`);
        return;
      }
      if (order.status === 'closed' || order.status === 'refunded') return;
    } catch {
      /* 网络抖动：继续轮询 */
    }
    orderTimer = setTimeout(step, 2000);
  };
  orderTimer = setTimeout(step, 1200);
}

export function closeActiveOrder() {
  if (orderTimer) clearTimeout(orderTimer);
  orderTimer = null;
  setState((st) => void (st.activeOrder = null));
}

/** 关闭待支付订单；上游 close 成功后停止轮询，订单记录显示已关闭 */
export async function cancelOrder(id: string) {
  try {
    const { order } = await api.post<{ order: OrderDto }>(`/api/billing/orders/${encodeURIComponent(id)}/cancel`, {});
    if (orderTimer) {
      clearTimeout(orderTimer);
      orderTimer = null;
    }
    setState((st) => {
      st.activeOrder = null;
      const i = st.orders.findIndex((x) => x.id === order.id);
      if (i >= 0) st.orders[i] = order;
      else st.orders.unshift(order);
    });
    toast('info', '订单已取消', '这笔订单不会再继续等待支付，二维码已关闭。');
    return order;
  } catch (e) {
    toastError(e, '取消订单失败');
    return null;
  }
}

export async function loadOrders() {
  try {
    const { orders } = await api.get<{ orders: OrderDto[] }>('/api/billing/orders');
    setState((st) => void (st.orders = orders));
  } catch (e) {
    toastError(e, '没能拉到订单');
  }
}

/* ---------------- 项目 ---------------- */

export async function createProject(name: string) {
  try {
    const { project } = await api.post<{ project: Project }>('/api/projects', { name });
    setState((s) => {
      if (!s.projects.some((p) => p.id === project.id)) s.projects.push(project);
      if (!s.boards[project.id]) s.boards[project.id] = { items: [], links: [], view: { x: 40, y: 40, k: 1 }, anchor: null };
    });
    pickWs(project.id);
    toast('success', '项目已创建', project.name);
  } catch (e) {
    toastError(e);
  }
}

export async function renameProject(id: string, name: string) {
  try {
    await api.patch(`/api/projects/${id}`, { name });
    toast('success', '已重命名', name);
  } catch (e) {
    toastError(e);
  }
}

export async function deleteProject(id: string) {
  try {
    await api.del(`/api/projects/${id}`);
    toast('info', '项目已删除', '它的任务、产出、画板和帖子一并删除了');
  } catch (e) {
    toastError(e);
  }
}

/* ---------------- 设置 ---------------- */

export async function patchSettings(patch: SettingsPatch, okMsg?: string) {
  try {
    const { settings } = await api.patch<{ settings: State['settings'] }>('/api/settings', patch);
    setState((s) => {
      s.settings = settings;
      fixParams(s);
    });
    if (okMsg) toast('success', okMsg);
    return true;
  } catch (e) {
    toastError(e);
    return false;
  }
}

export async function refreshModels() {
  try {
    const { settings } = await api.post<{ settings: State['settings'] }>('/api/settings/direct/refresh');
    setState((s) => {
      s.settings = settings;
      fixParams(s);
    });
    const c = settings?.direct.lastCheck;
    toast(c?.ok ? 'success' : 'warn', c?.ok ? '模型列表已刷新' : '连接失败', c?.message || '');
  } catch (e) {
    toastError(e);
  }
}

/* ---------------- 编辑器 ---------------- */

export const editPool = (s: State, type: MediaType) =>
  libResults(s).filter((r) => r.type === type && (s.editScope === 'all' || r.ws === s.ws));

export function editPicked(s: State, type: MediaType) {
  const id = s.editPick[type];
  if (id) {
    const hit = s.results.find((r) => r.id === id);
    if (hit) return hit;
  }
  return editPool(s, type)[0] || null;
}

export function editPick(id: string) {
  setState((s) => {
    const t = s.type;
    s.editPick[t] = id;
    s.editOps[t] = { ...EDIT_DEF[t] } as never;
    const r = s.results.find((x) => x.id === id);
    if (t !== 'image' && r) (s.editOps[t] as { out: number }).out = r.dur || (t === 'video' ? 5 : 30);
  });
}

export function editOp(key: string, raw: string) {
  setState((s) => {
    const ops = s.editOps[s.type] as unknown as Record<string, unknown>;
    const now = ops[key];
    if (typeof now === 'boolean') ops[key] = !now;
    else if (typeof now === 'number') ops[key] = Number(raw);
    else ops[key] = now === raw && key === 'crop' ? '原图' : raw;
  });
}

export function editInput(key: string, value: string) {
  setState((s) => {
    const ops = s.editOps[s.type] as unknown as Record<string, unknown>;
    ops[key] = typeof ops[key] === 'number' ? Number(value) : value;
  });
}

export function editReset() {
  setState((s) => {
    const t = s.type;
    s.editOps[t] = { ...EDIT_DEF[t] } as never;
    const cur = editPicked(s, t);
    if (t !== 'image' && cur) (s.editOps[t] as { out: number }).out = cur.dur || (t === 'video' ? 5 : 30);
  });
  toast('info', '已重置参数', '回到素材原始状态');
}

function editTags(s: State, t: MediaType) {
  if (t === 'image') {
    const o = s.editOps.image;
    const tags = ['已编辑'];
    if (o.filter !== 'none') tags.push(({ warm: '暖调', cool: '冷调', mono: '黑白', film: '胶片' } as Record<string, string>)[o.filter] || o.filter);
    if (o.crop !== '原图') tags.push(`裁剪 ${o.crop}`);
    if (o.brightness || o.contrast || o.saturate) tags.push('调过明暗');
    return tags.slice(0, 3);
  }
  if (t === 'video') return ['已编辑', `变速 ${s.editOps.video.speed}x`, s.editOps.video.mute ? '已静音' : '保留原声'];
  return ['已编辑', `音量 ${s.editOps.audio.volume}%`, s.editOps.audio.denoise ? '已降噪' : '原声'];
}

export async function editSave() {
  const s = getState();
  const t = s.type;
  const cur = editPicked(s, t);
  if (!cur) {
    toast('warn', '先选一条素材', '左边缩略图里点一个');
    return;
  }
  const ops = s.editOps[t];
  const def = { ...EDIT_DEF[t] } as Record<string, unknown>;
  if (t !== 'image') def.out = cur.dur || (t === 'video' ? 5 : 30);
  if (JSON.stringify(ops) === JSON.stringify(def)) {
    toast('info', '还没有做任何修改', '调整一下参数再保存');
    return;
  }
  if (s.editBusy) return;
  setState((st) => void (st.editBusy = true));
  try {
    let dataUrl: string | undefined;
    let captionPng: string | undefined;
    if (t === 'image') {
      dataUrl = await renderEditedImage(cur.src, s.editOps.image, cur.ratio);
    } else {
      toast('info', `正在渲染${t === 'video' ? '视频' : '音频'}…`, '素材越长越久，完成前请不要离开这个页面');
      if (t === 'video' && s.editOps.video.caption.trim()) captionPng = renderCaptionPng(s.editOps.video.caption);
    }
    const { result } = await api.post<{ result: Result }>('/api/results/edited', {
      sourceId: cur.id,
      title: `${cur.title.replace(/（已编辑）$/, '')}（已编辑）`,
      tags: editTags(s, t),
      edit: { ops: ops as unknown as Record<string, unknown> },
      dataUrl,
      captionPng,
    });
    setState((st) => {
      if (!st.results.some((r) => r.id === result.id)) st.results.unshift(result);
      st.editPick[t] = result.id;
    });
    /* 参数已经烘进新产出：不重置的话预览会在新图上再叠一遍，再点保存就是双重编辑 */
    editReset();
    toast('success', '已保存为新产出', `${result.title} · 原素材没有被改动，可在素材库找到`);
  } catch (e) {
    toastError(e, '保存失败');
  } finally {
    setState((st) => void (st.editBusy = false));
  }
}

/* ---------------- 杂项 ---------------- */

export const refPool = (s: State) =>
  libResults(s).filter((r) => (s.type === 'video' ? r.type !== 'audio' : s.type === 'image' && r.type === 'image') && (s.refScope === 'all' || r.ws === s.ws));
export const agentParamLabel = agentParamText;
export { resoOf, inScope };
