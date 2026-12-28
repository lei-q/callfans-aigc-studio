import type { CreateJobBody, Job, ModelInfo, Result } from '@aigc/shared';
import { applyFix, durationText, estPoints, MAX_REFS, planVideoRefs, resultTags, TYPES, uid, unitPrice, validateJob } from '@aigc/shared';
import { placeResults } from './boardPlacement';
import type { Core } from './core';
import { scheduleSettle, settlePoints } from './points';
import type { ProviderOutput, RunContext } from './providers/types';
import { ProviderError } from './providers/types';

/** 平台渠道的点数对账节拍：流水晚到也能在几分钟内补上 */
const SETTLE_POLL_MS = 60_000;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly detail?: string,
  ) {
    super(message);
  }
}

/* ============================================================================
   任务调度：按渠道限并发排队执行。
   点数扣费在云端网关完成（创建时冻结、失败 / 取消退回），本地不做任何加扣款；
   直连渠道不涉及平台点数。
   ========================================================================== */

export class JobRunner {
  private running = new Map<string, AbortController>();
  private timer: NodeJS.Timeout | null = null;
  private settleTimer: NodeJS.Timeout | null = null;
  /** 应用退出后不再排新任务：正在跑的会在 finally 里再 pump 一次 */
  private stopped = false;

  constructor(private readonly core: Core) {}

  private get store() {
    return this.core.store;
  }

  start() {
    this.stopped = false;
    this.recover();
    this.timer = setInterval(() => this.pump(), 400);
    this.pump();
    this.startSettleLoop();
  }

  /**
   * 平台渠道的对账循环：任务记录里的「实际消耗」来自账号流水，
   * 流水可能晚到很久（甚至上次退出前没回来），所以定期补一次。
   */
  private startSettleLoop() {
    if (this.settleTimer) clearInterval(this.settleTimer);
    this.settleTimer = setInterval(() => {
      void settlePoints(this.core)
        .then((jobs) => jobs.forEach((j) => this.core.events.emit({ type: 'job', job: j })))
        .catch(() => {});
    }, SETTLE_POLL_MS);
    this.settleTimer.unref?.();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.settleTimer) clearInterval(this.settleTimer);
    this.timer = null;
    this.settleTimer = null;
    for (const ac of this.running.values()) ac.abort();
  }

  /* ---------------- 持久化与推送 ---------------- */

  private save(job: Job) {
    this.store.jobs.put(job);
    this.core.events.emit({ type: 'job', job });
  }

  /* ---------------- 创建 ---------------- */

  private siblings(model: ModelInfo) {
    return this.core.models().filter((m) => m.channel === model.channel);
  }

  private buildJob(body: CreateJobBody, source: Job['source'], keyId?: string): { job: Job; model: ModelInfo } {
    if (!this.store.projects.get(body.ws)) throw new HttpError(400, '项目不存在');
    const model = this.core.modelById(body.model);
    if (!model) {
      if (body.model.startsWith('cloud:') && !this.core.loggedIn) {
        throw new HttpError(403, '还没有登录账号', '登录后才能用平台点数生成；也可以在「模型与价格 · 自定义渠道」填自己的 Key');
      }
      throw new HttpError(400, '模型不存在', '到「模型与价格」里刷新模型列表');
    }
    if (model.type !== body.type) throw new HttpError(400, `${model.name} 不是${TYPES[body.type].name}模型`);
    if (model.status !== 'on') throw new HttpError(400, `${model.name} 当前不可用`, '换一个模型再试');
    const prompt = (body.prompt || '').trim();
    if (!prompt) throw new HttpError(400, '提示词为空', '至少描述主体与用途');
    const { type, ws, negative, refs, name, divergeAxis, platform, fromCvsId, model: _m, prompt: _p, ...params } = body;
    const inputs = refs || [];
    if (type === 'video') {
      const plan = planVideoRefs(inputs, params, model);
      if (plan.error) throw new HttpError(400, plan.error);
    } else if (type === 'image' && (inputs.length > MAX_REFS || inputs.some((ref) => ref.kind === 'video'))) {
      throw new HttpError(400, `图像任务最多接收 ${MAX_REFS} 张参考图片`);
    }
    const job: Job = {
      ...params,
      id: uid('j'),
      name: name || autoName(type, prompt, params.count, params.dur),
      type,
      ws,
      model: model.id,
      prompt,
      negative: negative || undefined,
      refs: inputs,
      cost: unitPrice(type, params, model),
      /* 平台渠道不按本地价扣点：记下计费方式与预估，实际消耗在完成后从账号流水对上 */
      ...(model.usageBilling
        ? { usageBilling: true, pointsEst: estPoints(type, params, model) ?? undefined }
        : {}),
      status: 'queued',
      queueNote: '即将开始',
      createdAt: Date.now(),
      results: [],
      divergeAxis,
      platform,
      fromCvsId,
      source,
      keyId,
    };
    return { job, model };
  }

  /** 创建一批任务（发散 / 适配按方向逐个建）。总价超出余额时整批拒绝 */
  createMany(bodies: CreateJobBody[], source: Job['source'] = 'web', keyId?: string): Job[] {
    if (!bodies.length) throw new HttpError(400, '没有要创建的任务');
    const built = bodies.map((b) => this.buildJob(b, source, keyId));
    for (const { model } of built) {
      const routeErr = this.core.routeError(model);
      if (routeErr) throw new HttpError(403, routeErr);
    }
    if (built.length > 1) {
      const batch = uid('b');
      for (const { job } of built) job.batch = batch;
    }
    const out: Job[] = [];
    for (const { job, model } of built) {
      job.fail = validateJob(job.type, job, model, this.siblings(model)) || undefined;
      if (job.fail) {
        /* 参数校验不通过：直接记一条失败任务，不提交云端，方便「修复 → 重试」 */
        job.status = 'failed';
        delete job.queueNote;
        this.save(job);
        this.core.events.notice('warn', '任务未通过参数校验', `${job.fail.code} · ${job.fail.reason}`);
      } else {
        this.save(job);
      }
      out.push(job);
    }
    this.refreshNotes();
    this.pump();
    return out;
  }

  create(body: CreateJobBody, source: Job['source'] = 'web', keyId?: string) {
    return this.createMany([body], source, keyId)[0];
  }

  /* ---------------- 取消 / 重试 / 修复 ---------------- */

  cancel(id: string) {
    const job = this.store.jobs.get(id);
    if (!job) throw new HttpError(404, '任务不存在');
    if (job.status !== 'queued' && job.status !== 'running') throw new HttpError(400, '只能取消排队中或生成中的任务');
    const ac = this.running.get(id);
    job.status = 'canceled';
    delete job.eta;
    delete job.queueNote;
    job.finishedAt = Date.now();
    if (ac) {
      ac.abort();
      this.running.delete(id);
      const model = this.core.modelForRun(job.model);
      if (model) void this.core.providerOf(model).cancel?.(job);
    }
    this.save(job);
    /* 平台渠道：已提交的任务即使取消也照样计费，实际消耗仍然要靠流水对回来 */
    if (job.usageBilling && job.upstreamTaskId) this.settleLater();
    this.refreshNotes();
    return { job, refunded: job.cost > 0 };
  }

  private requeue(job: Job, note: string) {
    const model = this.core.modelForRun(job.model);
    if (!model) throw new HttpError(400, '模型不存在', '到「设置」里刷新模型列表');
    const fail = validateJob(job.type, job, model, this.siblings(model));
    if (fail) throw new HttpError(400, fail.reason, fail.fix);
    job.status = 'queued';
    job.progress = 0;
    job.queueNote = note;
    delete job.fail;
    delete job.eta;
    delete job.upstreamTaskId;
    delete job.startedAt;
    delete job.finishedAt;
    delete job.durText;
    /* 重跑是另一次运行：累计消耗保留，只重置「这次运行」的对账窗口与待结算提示 */
    job.runStartedAt = Date.now();
    delete job.pointsNote;
    if (job.usageBilling) job.pointsEst = estPoints(job.type, job, model) ?? undefined;
    this.save(job);
    this.refreshNotes();
    this.pump();
    return job;
  }

  retry(id: string) {
    const job = this.store.jobs.get(id);
    if (!job) throw new HttpError(404, '任务不存在');
    if (job.status !== 'failed' && job.status !== 'canceled') throw new HttpError(400, '只有失败或已取消的任务可以重跑');
    const model = this.core.modelForRun(job.model);
    if (model && model.status !== 'on') throw new HttpError(400, `${model.name} 当前不可用`, '用「修复重试」换一个可用模型');
    return this.requeue(job, '重新排队');
  }

  fix(id: string) {
    const job = this.store.jobs.get(id);
    if (!job || !job.fail) throw new HttpError(404, '没有需要修复的失败任务');
    const model = this.core.modelForRun(job.model);
    if (!model) throw new HttpError(400, '模型不存在', '到「设置」里刷新模型列表');
    /* 平台说这个模型没开通：换成同类型第一个可用模型，让「修复重试」真的能继续 */
    let target = model;
    let switched: string | null = null;
    if (model.status !== 'on') {
      const alt = this.siblings(model).find((m) => m.status === 'on' && m.type === model.type);
      if (!alt) throw new HttpError(400, `${model.name} 当前不可用`, '暂时没有其他可用模型：稍后再试，或到「模型与价格」刷新清单');
      job.model = alt.id;
      target = alt;
      switched = `${model.name} → ${alt.name}`;
    }
    const log = applyFix(job, target);
    if (switched) log.unshift(`模型 ${switched}`);
    job.fixLog = log;
    job.fixed = true;
    this.requeue(job, '按建议修复后重新排队');
    return { job, log };
  }

  /** 用户手动移除失败任务：只删本地记录，不涉及点数（失败时已退回） */
  remove(id: string) {
    const job = this.store.jobs.get(id);
    if (!job) throw new HttpError(404, '任务不存在');
    if (job.status !== 'failed') throw new HttpError(400, '只能移除失败的任务', '生成中或已完成的任务记录请保留');
    this.store.jobs.del(id);
    this.core.events.emit({ type: 'job.deleted', id });
    return { ok: true };
  }

  /* ---------------- 调度 ---------------- */

  /** 排队提示：每个渠道各排各的。排在第一位时保留「重新排队」这类说明 */
  private refreshNotes() {
    const queued = this.store.jobs
      .all()
      .filter((j) => j.status === 'queued')
      .sort((a, b) => a.createdAt - b.createdAt);
    const byChannel = new Map<string, number>();
    for (const j of queued) {
      const ch = this.core.modelForRun(j.model)?.channel || 'mock';
      const idx = byChannel.get(ch) || 0;
      byChannel.set(ch, idx + 1);
      const custom = j.queueNote && !/^前面 \d+ 个任务$/.test(j.queueNote);
      const note = idx === 0 ? (custom ? j.queueNote : '即将开始') : `前面 ${idx} 个任务`;
      if (j.queueNote !== note) {
        j.queueNote = note;
        this.save(j);
      }
    }
  }

  pump() {
    if (this.stopped) return;
    const all = this.store.jobs.all();
    const queued = all.filter((j) => j.status === 'queued').sort((a, b) => a.createdAt - b.createdAt);
    if (!queued.length) return;
    for (const provider of this.core.providers()) {
      const runningHere = [...this.running.keys()].filter((id) => {
        const j = this.store.jobs.get(id);
        const m = j && this.core.modelForRun(j.model);
        return m && this.core.providerOf(m) === provider;
      }).length;
      let room = provider.concurrency() - runningHere;
      for (const job of queued) {
        if (room <= 0) break;
        if (this.running.has(job.id)) continue;
        const model = this.core.modelForRun(job.model);
        if (!model) {
          /* 启动初期平台目录还没拉到：先排着，别把已提交的付费任务判成「模型已下架」 */
          if (this.core.catalogPending(job.model)) continue;
          this.failJob(job, new ProviderError('E-MOD-04', '模型不存在或已下架', '到「设置」里刷新模型列表后换一个模型重试'));
          continue;
        }
        if (this.core.providerOf(model) !== provider) continue;
        room -= 1;
        void this.exec(job, model, false);
      }
    }
    this.refreshNotes();
  }

  private ctxFor(job: Job, ac: AbortController): RunContext {
    let lastEmit = 0;
    return {
      signal: ac.signal,
      progress: (p, eta) => {
        if (job.status !== 'running') return;
        job.progress = Math.round(p);
        if (eta) job.eta = eta;
        const now = Date.now();
        if (now - lastEmit > 250 || p >= 100) {
          lastEmit = now;
          this.core.events.emit({ type: 'job', job });
        }
      },
      save: (buf, mime) => this.core.saveMedia(buf, mime),
      resolveRef: (src) => this.core.resolveRef(src),
      note: (message) => {
        job.outputNote = [job.outputNote, message].filter(Boolean).join('。').slice(0, 600);
      },
      setUpstream: (taskId, requestId) => {
        if (taskId) job.upstreamTaskId = taskId;
        if (requestId) job.requestId = requestId;
        this.save(job);
      },
    };
  }

  private async exec(job: Job, model: ModelInfo, resume: boolean) {
    const ac = new AbortController();
    this.running.set(job.id, ac);
    job.status = 'running';
    job.progress = resume ? job.progress || 4 : 4;
    job.startedAt = resume ? job.startedAt || Date.now() : Date.now();
    if (!resume) delete job.outputNote;
    /* 每次（重新）运行都有自己的对账窗口：重跑要能再算一笔 */
    if (!resume || !job.runStartedAt) job.runStartedAt = job.startedAt;
    job.eta = '生成中…';
    delete job.queueNote;
    this.save(job);
    if (!resume) this.core.events.notice('info', '开始生成', `${job.name} · ${model.name}`);
    const provider = this.core.providerOf(model);
    try {
      const ctx = this.ctxFor(job, ac);
      const outs = resume && provider.resume ? await provider.resume(job, model, ctx) : await provider.run(job, model, ctx);
      if (job.status !== 'running') return;
      this.finish(job, outs);
    } catch (e) {
      if (ac.signal.aborted || job.status !== 'running') return;
      this.failJob(job, e);
    } finally {
      this.running.delete(job.id);
      setTimeout(() => this.pump(), 0);
    }
  }

  private failJob(job: Job, e: unknown) {
    const fail =
      e instanceof ProviderError
        ? e.toFail()
        : { code: 'E-UPS-50', reason: `生成失败：${(e as Error)?.message || String(e)}`, fix: '稍后重试' };
    job.status = 'failed';
    job.fail = fail;
    delete job.eta;
    delete job.queueNote;
    job.finishedAt = Date.now();
    this.save(job);
    if (job.usageBilling) this.settleLater();
    const usage = job.usageBilling;
    this.core.events.notice(
      'warn',
      '生成失败',
      `${job.name} · ${fail.reason}${fail.code === 'E-BAL-02' ? '' : usage ? '（平台已受理的任务按实际用量计费，失败不退）' : '（云端已退回本次点数）'}`,
    );
  }

  /**
   * 新一批来了：上一批还在收件箱、没被拖进画布的，自动沉入草稿箱。
   * keepBatch 是正在完成的这批：发散 / 适配一次提交多个任务，先完成的产出不能被后完成的同批任务沉下去，
   * 否则收件箱里永远只剩最后一个方向。
   */
  settleInbox(ws: string, keepBatch?: string) {
    let n = 0;
    for (const r of this.store.results.all()) {
      if (r.home === 'inbox' && r.ws === ws) {
        if (keepBatch && this.store.jobs.get(r.job)?.batch === keepBatch) continue;
        r.home = 'draft';
        this.store.results.put(r);
        this.core.events.emit({ type: 'result', result: r });
        n += 1;
      }
    }
    return n;
  }

  /** 任务结束（成功 / 失败 / 取消）后安排一次账号流水对账，把实际消耗补到任务上 */
  private settleLater() {
    scheduleSettle(this.core, (j) => this.core.events.emit({ type: 'job', job: j }));
  }

  private finish(job: Job, outs: ProviderOutput[]) {
    const now = Date.now();
    const titleBase = job.divergeAxis
      ? `发散 · ${job.divergeAxis}`
      : job.platform
        ? `适配 · ${job.platform}`
        : job.prompt.replace(/\s+/g, ' ').slice(0, 14);
    const tags = resultTags(job);
    const results: Result[] = outs.map((o, i) => ({
      id: uid('r'),
      job: job.id,
      type: job.type,
      ws: job.ws,
      title: o.title || `${titleBase}${outs.length > 1 ? ` #${i + 1}` : ''}`,
      src: o.src,
      thumb: o.thumb,
      mime: o.mime,
      simulated: o.simulated,
      ratio: job.ratio || (job.type === 'video' ? '16:9' : '1:1'),
      model: job.model,
      seed: o.seed ?? 40000 + Math.floor(Math.random() * 50000),
      createdAt: now + i,
      status: 'new',
      tags: job.divergeAxis ? [job.divergeAxis, ...tags].slice(0, 3) : tags,
      dur: job.type === 'image' ? 0 : o.dur ?? job.dur ?? 5,
      cam: job.cam,
      home: 'canvas',
      isNew: true,
    }));
    for (const r of results) this.store.results.put(r);
    const board = this.store.saveBoard(job.ws, placeResults(this.store.board(job.ws), job, results));
    this.core.events.emit({ type: 'board', ws: job.ws, board });
    for (const result of results) this.core.events.emit({ type: 'result', result });
    job.status = 'succeeded';
    job.progress = 100;
    delete job.eta;
    job.finishedAt = now;
    job.durText = durationText(now - (job.startedAt || now));
    job.results = results.map((r) => r.id);
    const requested = job.type === 'image' ? job.count || 1 : 1;
    const short = requested > results.length;
    if (short && !job.outputNote) job.outputNote = '上游返回的可用图片少于请求数量';
    this.save(job);
    if (job.usageBilling) this.settleLater();
    const spent = job.pointsSpent != null ? ` · 消耗 ${job.pointsSpent} 点` : '';
    /* 要了 n 张只回来更少：不算失败（平台按实际用量计费），但说清楚少了几张，别让人以为是界面漏显示 */
    this.core.events.notice(
      short ? 'warn' : 'success',
      short ? '生成完成，产出数量不足' : '生成完成',
      `${job.name} · ${short ? `请求 ${requested} 张，实际 ${results.length} 张 · ${job.outputNote}` : `产出 ${results.length} 项，已排入画布`}${spent}`,
    );
  }

  /* ---------------- 重启恢复 ---------------- */

  private recoverTries = 0;
  private recover() {
    let waiting = false;
    for (const job of this.store.jobs.all()) {
      if (job.status !== 'running' || this.running.has(job.id)) continue;
      const model = this.core.modelForRun(job.model);
      if (!model && this.core.catalogPending(job.model) && this.recoverTries < 150) {
        /* 平台目录还没拉到：稍后再恢复，已有上游任务号的视频不能因此丢掉 */
        waiting = true;
        continue;
      }
      if (!model) {
        this.failJob(job, new ProviderError('E-MOD-04', '模型不存在或已下架', '到「设置」里刷新模型列表后换一个模型重试'));
        continue;
      }
      if (job.type === 'video' && job.upstreamTaskId) {
        /* 上游任务还在：接着查，不重复提交 */
        void this.exec(job, model, true);
      } else {
        this.failJob(job, new ProviderError('E-NET-03', '应用退出时请求还没完成，结果未知', '为避免重复扣费不会自动重试；可在任务记录里重跑'));
      }
    }
    if (waiting) {
      this.recoverTries += 1;
      setTimeout(() => {
        if (!this.stopped) this.recover();
      }, 2000).unref?.();
    }
  }
}

function autoName(type: Job['type'], prompt: string, count?: number, dur?: number) {
  const head = prompt.replace(/\s+/g, ' ').slice(0, 14) || `${TYPES[type].name}生成`;
  return `${head} · ${type === 'image' ? `${count || 1} 张` : `${dur || 5}s`}`;
}
