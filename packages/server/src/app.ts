import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { ZodError } from 'zod';
import type { AestheticItem, Board, OrderDto, PackDto, Post, Project, Result, ServerEvent, UsageRequest, UsageSummary } from '@aigc/shared';
import { POST_PLATFORMS, PROJECT_DOTS, ratioLabel, uid } from '@aigc/shared';
import { enhanceAgent, optimizePrompt, planAgent, postCopy } from './assist';
import { CloudError } from './cloud/client';
import { ConsumerError } from './account/consumer';
import { OidcError } from './account/oidc';
import type { Core } from './core';
import { mimeOfExt } from './core';
import { linkPreview } from './linkPreview';
import { settlePoints } from './points';
import { buildCanvasContext } from './context';
import { probeLink, startDownload, startTranscribe, TaskBook } from './exttasks';
import { allTools, ToolMissing, toolInfo } from './tools';
import { buildContextPack, metaOf, takeSnapshot } from './contextpack';
import { registerOpenApi } from './openapi';
import { uniqueNames, zipStream, ZIP_MAX_BYTES } from './zip';
import { audioFormat, findFfmpeg, RenderError, renderAudio, renderFrame, renderVideo, serial } from './render';
import { HttpError } from './runner';
import { safeEqual, sha256 } from './secrets';
import * as S from './schemas';

export interface AppOptions {
  /** 访问口令：桌面模式是每次启动随机生成的会话口令；Web 局域网模式是用户设置的口令 */
  accessToken?: string;
  /** 允许的 Host（局域网模式下放开） */
  lan?: boolean;
  logger?: boolean;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function parseCookies(header?: string) {
  const out: Record<string, string> = {};
  for (const part of (header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const LOGIN_HTML = (msg = '') => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AIGC 创作台 · 访问口令</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#F6F7FB;font:14px -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;color:#171A23}
form{background:#fff;border:1px solid #E6E8EF;border-radius:14px;padding:28px;width:320px;box-shadow:0 10px 30px rgba(20,24,40,.06)}
h1{font-size:17px;margin:0 0 6px}p{color:#5B6275;margin:0 0 16px;font-size:12.5px}
input{width:100%;box-sizing:border-box;border:1px solid #D9DCE6;border-radius:9px;padding:10px 12px;font-size:14px}
button{margin-top:12px;width:100%;border:0;border-radius:9px;padding:10px;background:#4F46E5;color:#fff;font-weight:600;font-size:14px;cursor:pointer}
.err{color:#E11D48;font-size:12px;margin-top:8px}</style></head><body>
<form method="get" action="/login"><h1>AIGC 创作台</h1><p>这台服务开放了局域网访问，需要访问口令。口令在服务端的「设置 · 运行模式」里设置。</p>
<input name="token" type="password" placeholder="访问口令" autofocus/><button>进入</button>${msg ? `<div class="err">${msg}</div>` : ''}</form></body></html>`;

const cloudErr = (e: unknown) => {
  if (e instanceof CloudError) return new HttpError(e.status >= 400 && e.status < 600 ? e.status : 502, e.message, e.requestId ? `请求 ID ${e.requestId}` : undefined);
  return e as HttpError;
};

const accountErr = (e: unknown) => {
  if (e instanceof ConsumerError) {
    const detail = e.fields ? Object.entries(e.fields).map(([k, v]) => `${k}: ${v}`).join('；') : undefined;
    return new HttpError(e.status >= 400 && e.status < 600 ? e.status : 502, e.message, detail);
  }
  if (e instanceof OidcError) return new HttpError(e.status >= 400 && e.status < 600 ? e.status : 502, e.message);
  return e as HttpError;
};

export async function buildApp(core: Core, opts: AppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 80 * 1024 * 1024, trustProxy: false, forceCloseConnections: true });
  await app.register(multipart, { limits: { fileSize: 1024 * 1024 * 1024, files: 20 } });

  /* 平台清单免令牌：启动时预热一次，生成页拿到的模型目录里直接带媒体模型 */
  if (core.provider !== 'mock') {
    void core.platform
      .models()
      .then(() => core.emitModels())
      .catch(() => {});
  }

  /* ---------------- 访问控制 ---------------- */

  const tokenOk = (req: FastifyRequest) => {
    const cookie = parseCookies(req.headers.cookie).aigc_token || '';
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1] || '';
    const given = cookie || bearer;
    if (opts.accessToken) return !!given && safeEqual(given, opts.accessToken);
    const hash = core.store.settings.runtime.tokenHash;
    if (opts.lan && hash) return !!given && safeEqual(sha256(given), hash);
    return true;
  };

  app.addHook('onRequest', async (req, reply) => {
    const url = req.url;
    /* 防 DNS 重绑定：只认本机 Host，局域网模式除外 */
    const host = (req.headers.host || '').replace(/:\d+$/, '');
    if (!opts.lan && !LOOPBACK.has(host)) {
      return reply.code(403).send({ error: '不接受这个 Host 的访问' });
    }
    if (url.startsWith('/openapi/')) return;
    if (url.startsWith('/login')) return;
    if (!tokenOk(req)) {
      if (url.startsWith('/api/')) return reply.code(401).send({ error: '需要访问口令' });
      return reply.code(401).type('text/html; charset=utf-8').send(LOGIN_HTML());
    }
    /* 防 CSRF：写操作必须带自定义头（跨站页面带不上，而我们不开 CORS） */
    if (url.startsWith('/api/') && req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-aigc-client'] !== '1') {
      return reply.code(403).send({ error: '缺少客户端标识' });
    }
  });

  app.get('/login', async (req, reply) => {
    const token = String((req.query as { token?: string }).token || '');
    const ok = opts.accessToken ? safeEqual(token, opts.accessToken) : core.store.settings.runtime.tokenHash ? safeEqual(sha256(token), core.store.settings.runtime.tokenHash) : true;
    if (!ok) return reply.code(401).type('text/html; charset=utf-8').send(LOGIN_HTML(token ? '口令不对' : ''));
    reply.header('Set-Cookie', `aigc_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`);
    return reply.redirect('/');
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message, detail: err.detail, ...((err as { tool?: unknown }).tool ? { tool: (err as { tool?: unknown }).tool } : {}) });
    if (err instanceof ZodError) {
      return reply.code(400).send({ error: '参数不合法', detail: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('；') });
    }
    const e = err as { statusCode?: number; message?: string };
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: e.message });
    core.events.notice('warn', '服务出错了', e.message);
    return reply.code(500).send({ error: e.message || '服务出错了' });
  });

  /* ---------------- 静态资源 ---------------- */

  await app.register(fastifyStatic, { root: core.mediaDir, prefix: '/files/media/', decorateReply: false, maxAge: '30d', immutable: true });
  await app.register(fastifyStatic, { root: core.uploadsDir, prefix: '/files/uploads/', decorateReply: false, maxAge: '30d', immutable: true });
  const webDir = core.opts.webDir && fs.existsSync(path.join(core.opts.webDir, 'index.html')) ? path.resolve(core.opts.webDir) : null;
  if (webDir) {
    await app.register(fastifyStatic, {
      root: webDir,
      prefix: '/',
      wildcard: false,
      decorateReply: false,
      setHeaders(reply, file: string) {
        if (file.endsWith('index.html')) reply.header('Cache-Control', 'no-cache');
      },
    });
    const indexHtml = () => fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
    app.get('/assets/*', async (_req, reply) => reply.code(404).send('Not found'));
    app.setNotFoundHandler(async (req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/files/')) {
        return reply.type('text/html; charset=utf-8').header('Cache-Control', 'no-cache').send(indexHtml());
      }
      return reply.code(404).send({ error: 'Not found' });
    });
  } else {
    app.get('/', async (_req, reply) =>
      reply.type('text/html; charset=utf-8').send('<p style="font-family:sans-serif">AIGC 创作台服务已启动。开发模式下请打开 Vite 地址（默认 http://localhost:5173）。</p>'),
    );
  }

  /* ---------------- 基础 ---------------- */

  app.get('/api/health', async () => ({ ok: true, version: core.opts.version }));
  app.get('/api/bootstrap', async () => core.bootstrap());

  /* 关闭服务时主动结束长连接，否则 close() 会一直等着 */
  const sse = new Set<import('node:http').ServerResponse>();
  app.addHook('onClose', async () => {
    for (const r of sse) r.end();
    sse.clear();
  });

  app.get('/api/events', (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    const send = (e: ServerEvent) => res.write(`data: ${JSON.stringify(e)}\n\n`);
    const off = core.events.on(send);
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
    const end = () => {
      off();
      clearInterval(ping);
    };
    sse.add(res);
    req.raw.on('close', () => {
      end();
      sse.delete(res);
    });
  });

  /* ---------------- 账号（Fast-SSO / Mock 云） ---------------- */

  const fastsso = core.provider === 'fastsso';

  app.get('/api/auth/session', async () => ({ session: core.sessionInfo(), wallet: core.account.wallet }));
  app.post('/api/auth/login', async (req) => {
    const body = (req.body || {}) as { deviceName?: string; mode?: string };
    const mode = body.mode === 'enterprise' ? 'enterprise' : 'consumer';
    return core.account.loginStart(core.opts.desktop ? 'desktop' : 'web', body.deviceName, mode).catch((e) => {
      throw fastsso ? accountErr(e) : cloudErr(e);
    });
  });
  app.post('/api/auth/poll', async () => {
    const r = await core.account.loginPoll().catch((e) => {
      throw fastsso ? accountErr(e) : cloudErr(e);
    });
    if (r.status === 'approved' && !fastsso) {
      core.store.cloudModelsCache = core.session.models;
      core.emitModels();
    }
    return r;
  });
  app.post('/api/auth/cancel', async () => {
    core.account.loginCancel();
    return { ok: true };
  });
  app.post('/api/auth/logout', async () => {
    await core.account.logout();
    core.emitModels();
    return { ok: true };
  });

  /* ---------------- 注册 / 找回密码（Fast-SSO 公开接口） ---------------- */

  const requireFastsso = () => {
    if (!fastsso) throw new HttpError(400, '当前是开发用 Mock 云，不支持应用内注册');
  };

  app.get('/api/account/documents', async () => {
    requireFastsso();
    return core.accounts.documents().catch((e) => {
      throw accountErr(e);
    });
  });
  app.post('/api/account/register/start', async (req) => {
    requireFastsso();
    const body = S.registerStartSchema.parse(req.body);
    return core.accounts.registerStart(body).catch((e) => {
      throw accountErr(e);
    });
  });
  app.post('/api/account/register/complete', async (req) => {
    requireFastsso();
    const body = S.registerCompleteSchema.parse(req.body);
    return core.accounts.registerComplete(body).catch((e) => {
      throw accountErr(e);
    });
  });
  app.post('/api/account/password/forgot', async (req) => {
    requireFastsso();
    const { identifier } = S.forgotSchema.parse(req.body);
    return core.accounts.forgotPassword(identifier).catch((e) => {
      throw accountErr(e);
    });
  });
  app.post('/api/account/password/reset', async (req) => {
    requireFastsso();
    const body = S.resetPasswordSchema.parse(req.body);
    return core.accounts.resetPassword(body).catch((e) => {
      throw accountErr(e);
    });
  });

  /* ---------------- 计费（Fast-SSO / Mock 云） ---------------- */

  app.get('/api/billing/packs', async () => {
    if (fastsso) {
      return {
        packs: await core.accounts.skus().catch((e) => {
          throw accountErr(e);
        }),
      };
    }
    return {
      packs: await core.session.client.request<PackDto[]>('/billing/packs').catch((e) => {
        throw cloudErr(e);
      }),
    };
  });
  app.post('/api/billing/orders', async (req) => {
    const body = S.orderSchema.parse(req.body);
    if (fastsso) {
      const order = await core.accounts.createOrder(body).catch((e) => {
        throw accountErr(e);
      });
      core.events.emit({ type: 'order', order });
      return { order };
    }
    const order = await core.session.client
      .request<OrderDto>('/billing/orders', { json: { packId: body.packId, points: body.points, channel: body.channel } })
      .catch((e) => {
        throw cloudErr(e);
      });
    core.events.emit({ type: 'order', order });
    return { order };
  });
  app.post('/api/billing/orders/:id/prepay', async (req) => {
    const id = (req.params as { id: string }).id;
    if (!fastsso) {
      return {
        order: await core.session.client.request<OrderDto>(`/billing/orders/${encodeURIComponent(id)}`).catch((e) => {
          throw cloudErr(e);
        }),
      };
    }
    const { order } = await core.accounts.prepay(id).catch((e) => {
      throw accountErr(e);
    });
    core.events.emit({ type: 'order', order });
    return { order };
  });
  app.post('/api/billing/orders/:id/cancel', async (req) => {
    const id = (req.params as { id: string }).id;
    if (!fastsso) throw new HttpError(400, '当前是开发用 Mock 云，不支持取消订单');
    const order = await core.accounts.cancelOrder(id).catch((e) => {
      if (e instanceof ConsumerError && e.status === 404) {
        throw new HttpError(404, /order not found/i.test(e.message) ? '订单不存在' : '账号服务还没有上线取消订单接口，请先部署新版 Fast-SSO');
      }
      if (e instanceof ConsumerError && e.status === 409) throw new HttpError(409, '订单已支付或已关闭，不能取消');
      throw accountErr(e);
    });
    core.events.emit({ type: 'order', order });
    return { order };
  });
  app.get('/api/billing/orders/:id', async (req) => {
    const id = (req.params as { id: string }).id;
    if (fastsso) {
      const order = await core.accounts.getOrder(id).catch((e) => {
        throw accountErr(e);
      });
      core.events.emit({ type: 'order', order });
      return { order };
    }
    const order = await core.session.client.request<OrderDto>(`/billing/orders/${encodeURIComponent(id)}`).catch((e) => {
      throw cloudErr(e);
    });
    return { order };
  });
  app.get('/api/billing/orders', async () => {
    if (fastsso) {
      return {
        orders: await core.accounts.listOrders().catch((e) => {
          throw accountErr(e);
        }),
      };
    }
    return {
      orders: await core.session.client.request<OrderDto[]>('/billing/orders').catch((e) => {
        throw cloudErr(e);
      }),
    };
  });
  app.post('/api/billing/wallet/refresh', async () => ({
    wallet: await (fastsso ? core.accounts : core.session).refreshWallet().catch((e) => {
      throw fastsso ? accountErr(e) : cloudErr(e);
    }),
  }));
  app.get('/api/usage/summary', async (req) => {
    /* 平台生成网关尚未接入：账号服务没有按模型的用量明细，返回空汇总 */
    if (fastsso) {
      const q = req.query as { from?: string; to?: string };
      return { from: Number(q.from || 0), to: Number(q.to || Date.now()), requests: 0, points: 0, byModel: [], byDay: [] } satisfies UsageSummary;
    }
    const q = req.query as { from?: string; to?: string };
    const qs = new URLSearchParams();
    if (q.from) qs.set('from', q.from);
    if (q.to) qs.set('to', q.to);
    return core.session.client.request<UsageSummary>(`/usage/summary?${qs}`).catch((e) => {
      throw cloudErr(e);
    });
  });
  app.get('/api/usage/requests', async (req) => {
    if (fastsso) return { items: [], next: undefined };
    const q = req.query as { cursor?: string };
    return core.session.client.request<{ items: UsageRequest[]; next?: string }>(`/usage/requests${q.cursor ? `?cursor=${encodeURIComponent(q.cursor)}` : ''}`).catch((e) => {
      throw cloudErr(e);
    });
  });

  /* ---------------- 任务 ---------------- */

  app.post('/api/jobs', async (req) => {
    const body = S.createJobsSchema.parse(req.body);
    return { jobs: core.runner.createMany(body.jobs, 'web') };
  });
  /* 主动对一次账：任务记录页打开时调用，把「待结算」补成实际消耗 */
  app.post('/api/jobs/settle', async () => {
    const jobs = await settlePoints(core);
    for (const job of jobs) core.events.emit({ type: 'job', job });
    return { settled: jobs.filter((j) => j.pointsSpent != null).length };
  });
  app.post('/api/jobs/:id/cancel', async (req) => core.runner.cancel((req.params as { id: string }).id));
  app.post('/api/jobs/:id/retry', async (req) => ({ job: core.runner.retry((req.params as { id: string }).id) }));
  app.post('/api/jobs/:id/fix', async (req) => core.runner.fix((req.params as { id: string }).id));
  app.delete('/api/jobs/:id', async (req) => core.runner.remove((req.params as { id: string }).id));

  /* ---------------- 产出 ---------------- */

  const emitResult = (r: Result) => {
    core.store.results.put(r);
    core.events.emit({ type: 'result', result: r });
    return r;
  };

  app.patch('/api/results/:id', async (req) => {
    const r = core.store.results.get((req.params as { id: string }).id);
    if (!r) throw new HttpError(404, '产出不存在');
    const body = S.patchResultSchema.parse(req.body);
    if (body.title !== undefined) body.title = body.title.trim() || r.title;
    return { result: emitResult({ ...r, ...body }) };
  });

  app.delete('/api/results/:id', async (req) => {
    const id = (req.params as { id: string }).id;
    const r = core.store.results.get(id);
    if (!r) throw new HttpError(404, '产出不存在');
    core.store.results.del(id);
    for (const j of core.store.jobs.all()) {
      if (j.results.includes(id)) {
        j.results = j.results.filter((x) => x !== id);
        core.store.jobs.put(j);
        core.events.emit({ type: 'job', job: j });
      }
    }
    core.removeMediaIfOrphan(r.src);
    core.events.emit({ type: 'result.deleted', id });
    return { ok: true };
  });

  /** 编辑器「保存为新产出」：原素材不变，生成一条标记为已编辑的新产出 */
  app.post('/api/results/edited', async (req) => {
    const body = S.saveEditedSchema.parse(req.body);
    const found = body.sourceId ? core.store.results.get(body.sourceId) : undefined;
    if (body.sourceId && !found) throw new HttpError(404, '原素材不存在');
    /* 本地上传的图片没有产出记录：从零建一条（只支持图片），归到指定项目 */
    if (!found && !(body.ws && core.store.projects.get(body.ws))) throw new HttpError(400, '没有原素材时需要指定项目');
    if (!found && !body.dataUrl) throw new HttpError(400, '没有原素材时需要带图片数据');
    const src: Result =
      found ||
      ({ id: '', job: null, type: 'image', ws: body.ws!, title: '', src: '', ratio: '1:1', model: 'local', seed: Math.floor(Math.random() * 90000), createdAt: 0, status: 'new', tags: [], dur: 0, home: 'library' } satisfies Result);
    let file = src.src;
    let thumb = src.thumb;
    let mime = src.mime;
    let css = body.edit.css;
    let dur = src.dur;
    if (found && (src.type === 'video' || src.type === 'audio')) {
      /* 视频 / 音频：用 ffmpeg 真渲染，参数烘进新文件（不是只记一份参数） */
      const out = await renderEditedMedia(core, src, body);
      file = out.src;
      mime = out.mime;
      dur = out.dur;
      if (out.thumb) thumb = out.thumb;
      css = undefined;
    } else if (body.dataUrl) {
      const m = /^data:([^;]+);base64,(.+)$/.exec(body.dataUrl);
      if (!m) throw new HttpError(400, '图片数据不合法');
      const saved = await core.saveMedia(Buffer.from(m[2], 'base64'), m[1]);
      file = saved.src;
      thumb = saved.src;
      mime = saved.mime;
      css = undefined;
    }
    const r: Result = {
      ...src,
      id: uid('r'),
      job: null,
      title: body.title,
      src: file,
      thumb,
      mime,
      /* 裁切后画幅变了：按成品的真实比例记，否则徽标、画布排版都还是原图的比例 */
      ratio: body.ratio || src.ratio,
      dur,
      createdAt: Date.now(),
      status: 'new',
      isNew: true,
      tags: body.tags,
      home: 'library',
      edit: { css, ops: body.edit.ops },
    };
    return { result: emitResult(r) };
  });

  /** 本地上传的文件登记成产出（同一个文件只登记一次） */
  app.post('/api/results/local', async (req) => {
    const body = S.localResultSchema.parse(req.body);
    if (!core.store.projects.get(body.ws)) throw new HttpError(404, '项目不存在');
    const file = core.localPathOf(body.src);
    if (!file || !fs.existsSync(file)) throw new HttpError(400, '文件不存在');
    const exist = core.store.results.all().find((r) => r.src === body.src && r.ws === body.ws);
    if (exist) return { result: exist };
    const r: Result = {
      id: uid('r'),
      job: null,
      type: body.type,
      ws: body.ws,
      title: body.title,
      src: body.src,
      mime: mimeOfExt(path.extname(file)),
      ratio: body.ratio || '1:1',
      model: 'local',
      seed: Math.floor(Math.random() * 90000),
      createdAt: Date.now(),
      status: 'new',
      tags: ['本地文件'],
      dur: body.dur ?? 0,
      home: 'canvas',
    };
    return { result: emitResult(r) };
  });

  /** 视频取帧：把某一秒的画面存成一条新的图片产出（原视频不变） */
  app.post('/api/video/frame', async (req) => {
    const body = S.videoFrameSchema.parse(req.body);
    const src = core.store.results.get(body.sourceId);
    if (!src) throw new HttpError(404, '原素材不存在');
    if (src.type !== 'video') throw new HttpError(400, '只有视频可以取帧');
    const ffmpeg = findFfmpeg();
    if (!ffmpeg) throw new HttpError(501, '这台电脑上没有找到 ffmpeg，没法取帧', '安装包自带 ffmpeg；从源码运行时请先安装 ffmpeg，或用环境变量 AIGC_FFMPEG 指定路径');
    const local = core.localPathOf(src.src);
    const input = local ?? (/^https?:\/\//i.test(src.src) ? src.src : null);
    if (!input || (local && !fs.existsSync(local))) throw new HttpError(400, '原素材文件不存在', '可能已被删除，或是只有链接的素材');
    const out = core.newMediaFile('jpg');
    try {
      const f = await serial(() => renderFrame(ffmpeg, input, out.file, body.t));
      const mm = `${Math.floor(f.t / 60)}:${String(Math.floor(f.t % 60)).padStart(2, '0')}`;
      const r: Result = {
        ...src,
        id: uid('r'),
        job: null,
        type: 'image',
        title: `${src.title.replace(/（已编辑）$/, '')} · ${mm} 帧`,
        src: out.src,
        thumb: out.src,
        mime: 'image/jpeg',
        ratio: ratioLabel(f.w, f.h),
        dur: 0,
        createdAt: Date.now(),
        status: 'new',
        isNew: true,
        tags: ['视频取帧'],
        home: 'library',
        edit: undefined,
      };
      return { result: emitResult(r) };
    } catch (e) {
      await fs.promises.unlink(out.file).catch(() => {});
      if (e instanceof RenderError) throw new HttpError(e.status, e.message, e.detail);
      throw e;
    }
  });

  /** 收件箱「全部不收」：当前项目没取用的产出沉入草稿箱 */
  app.post('/api/inbox/:ws/drop', async (req) => ({ count: core.runner.settleInbox((req.params as { ws: string }).ws) }));

  /** 批量下载：把选中的产出打成一个 zip（只打本机已有的文件；GET，浏览器直接当下载处理） */
  app.get('/api/download/zip', async (req, reply) => {
    const q = req.query as { ids?: string; name?: string };
    const ids = [...new Set((q.ids || '').split(',').map((x) => x.trim()).filter(Boolean))].slice(0, 500);
    if (!ids.length) throw new HttpError(400, '没有选中要下载的内容');
    const picked: { name: string; file: string; size: number }[] = [];
    for (const id of ids) {
      const r = core.store.results.get(id);
      const file = r ? core.localPathOf(r.src) : null;
      if (!r || !file || !fs.existsSync(file)) continue;
      picked.push({ name: `${r.title || r.id}${path.extname(file)}`, file, size: fs.statSync(file).size });
    }
    if (!picked.length) throw new HttpError(404, '选中的内容没有可下载的本机文件', '链接素材或已删除的产出没有本机文件');
    const total = picked.reduce((n, p) => n + p.size, 0);
    if (total > ZIP_MAX_BYTES || picked.some((p) => p.size >= 0xffffffff)) throw new HttpError(413, '一次打包太大了', '分几次下载，每次不超过 3.5GB');
    const names = uniqueNames(picked.map((p) => p.name));
    const base = (q.name || `AIGC-${picked.length}项`).replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
    reply.header('Content-Type', 'application/zip');
    reply.header('Content-Disposition', `attachment; filename="download.zip"; filename*=UTF-8''${encodeURIComponent(`${base}.zip`)}`);
    reply.header('X-Zip-Count', String(picked.length));
    reply.header('X-Zip-Skipped', String(ids.length - picked.length));
    return reply.send(zipStream(picked.map((p, i) => ({ name: names[i], file: p.file }))));
  });

  app.get('/api/download', async (req, reply) => {
    const q = req.query as { src?: string; name?: string };
    const file = q.src ? core.localPathOf(q.src) : null;
    if (!file || !fs.existsSync(file)) throw new HttpError(404, '文件不存在');
    const ext = path.extname(file);
    const name = `${(q.name || 'aigc').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80)}${ext}`;
    reply.header('Content-Type', mimeOfExt(ext));
    reply.header('Content-Disposition', `attachment; filename="download${ext}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    return reply.send(fs.createReadStream(file));
  });

  /* ---------------- 画板 ---------------- */

  app.put('/api/boards/:ws', async (req, reply) => {
    const ws = (req.params as { ws: string }).ws;
    if (!core.store.projects.get(ws)) throw new HttpError(404, '项目不存在');
    const board = S.boardSchema.parse(req.body) as unknown as Board;
    const current = core.store.board(ws);
    if (board.revision != null && board.revision !== (current.revision ?? 0)) {
      return reply.code(409).send({ error: '画板有更新', board: current });
    }
    const saved = core.store.saveBoard(ws, board);
    return { ok: true, board: saved };
  });

  /* ---------------- 项目 ---------------- */

  app.post('/api/projects', async (req) => {
    const body = S.projectSchema.parse(req.body);
    const n = core.store.projects.size;
    const p: Project = { id: uid('w'), name: body.name.trim(), dot: body.dot || PROJECT_DOTS[n % PROJECT_DOTS.length], used: 0, createdAt: Date.now() };
    core.store.projects.put(p);
    core.events.emit({ type: 'project', project: p });
    return { project: p, board: core.store.board(p.id) };
  });

  app.patch('/api/projects/:id', async (req) => {
    const p = core.store.projects.get((req.params as { id: string }).id);
    if (!p) throw new HttpError(404, '项目不存在');
    const body = S.projectSchema.partial().parse(req.body);
    const name = body.name?.trim();
    const next = { ...p, ...(name ? { name } : {}), ...(body.dot ? { dot: body.dot } : {}) };
    core.store.projects.put(next);
    core.events.emit({ type: 'project', project: next });
    return { project: next };
  });

  app.delete('/api/projects/:id', async (req) => {
    const id = (req.params as { id: string }).id;
    if (!core.store.projects.get(id)) throw new HttpError(404, '项目不存在');
    if (core.store.projects.size <= 1) throw new HttpError(400, '至少要留一个项目');
    if (core.store.jobs.all().some((j) => j.ws === id && (j.status === 'running' || j.status === 'queued'))) {
      throw new HttpError(400, '这个项目还有进行中的任务', '先取消或等它们完成');
    }
    /* 先删画板：它引用的文件不该把自己的产出文件留成孤儿；别的项目 / 审美库还在引用的由 removeMediaIfOrphan 保留 */
    core.store.boards.del(id);
    for (const r of core.store.results.all().filter((x) => x.ws === id)) {
      core.store.results.del(r.id);
      core.removeMediaIfOrphan(r.src);
      if (r.thumb && r.thumb !== r.src) core.removeMediaIfOrphan(r.thumb);
    }
    for (const j of core.store.jobs.all().filter((x) => x.ws === id)) core.store.jobs.del(j.id);
    for (const p of core.store.posts.all().filter((x) => x.ws === id)) core.store.posts.del(p.id);
    for (const sn of core.store.snapshots.all().filter((x) => x.ws === id)) core.store.snapshots.del(sn.id);
    core.store.setAnnotations(id, {});
    core.store.projects.del(id);
    core.events.emit({ type: 'project.deleted', id });
    return { ok: true };
  });

  /* ---------------- 审美库 / 帖子 ---------------- */

  app.post('/api/aesthetic', async (req, reply) => {
    const body = S.aestheticSchema.parse(req.body);
    const dup = core.store.aesthetic.all().find((a) => a.key === body.key);
    if (dup) return reply.code(409).send({ error: '已经在审美库里了', item: dup });
    const a: AestheticItem = { ...body, id: uid('a'), createdAt: Date.now() };
    core.store.aesthetic.put(a);
    return { item: a };
  });
  app.delete('/api/aesthetic/:id', async (req) => {
    core.store.aesthetic.del((req.params as { id: string }).id);
    return { ok: true };
  });

  app.put('/api/posts/:id', async (req) => {
    const body = S.postSchema.parse(req.body);
    const p: Post = { ...body, id: (req.params as { id: string }).id, updatedAt: Date.now() };
    core.store.posts.put(p);
    return { post: p };
  });
  /** 导出帖子：zip 里是 index.md 和 images/，图片用相对路径，换台电脑也能直接打开（不依赖本机服务地址） */
  app.get('/api/posts/:id/export', async (req, reply) => {
    const p = core.store.posts.get((req.params as { id: string }).id);
    if (!p) throw new HttpError(404, '帖子不存在');
    const plat = POST_PLATFORMS.find((x) => x.k === p.platform);
    const picked = p.items
      .map((rid) => core.store.results.get(rid))
      .filter((r): r is Result => !!r)
      .map((r) => ({ r, file: core.localPathOf(r.src) }))
      .filter((x) => !!x.file && fs.existsSync(x.file));
    const names = uniqueNames(picked.map((x, i) => `${String(i + 1).padStart(2, '0')}-${x.r.title}${path.extname(x.file!)}`));
    const lines = [`# ${p.title || '未命名帖子'}`, ''];
    if (p.body) lines.push(p.body, '');
    if (picked.length) {
      lines.push('---', '');
      picked.forEach((x, i) => {
        const cap = p.captions?.[x.r.id]?.trim() || x.r.note || '';
        lines.push(`![${cap || x.r.title}](images/${encodeURI(names[i])})`);
        if (cap) lines.push(`*${cap}*`);
        lines.push('');
      });
    }
    lines.push('---', `目标平台：${plat ? plat.n : '未指定'} · 配图 ${picked.length} 张${picked.length < p.items.length ? `（另有 ${p.items.length - picked.length} 张没有本机文件，未导出）` : ''}`);
    const base = (p.title || 'post').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
    reply.header('Content-Type', 'application/zip');
    reply.header('Content-Disposition', `attachment; filename="post.zip"; filename*=UTF-8''${encodeURIComponent(`${base}.zip`)}`);
    return reply.send(zipStream([{ name: 'index.md', data: Buffer.from(lines.join('\n'), 'utf8') }, ...picked.map((x, i) => ({ name: `images/${names[i]}`, file: x.file! }))]));
  });
  app.delete('/api/posts/:id', async (req) => {
    core.store.posts.del((req.params as { id: string }).id);
    return { ok: true };
  });

  /* ---------------- 设置 ---------------- */

  const refreshDirect = async () => {
    const s = core.store.settings;
    try {
      const cat = await core.direct.fetchCatalog();
      core.store.directModels = cat;
      s.direct.lastCheck = { ok: true, at: Date.now(), message: `连接正常 · ${cat.models.length} 个生成模型` };
    } catch (e) {
      const err = e as { reason?: string; message?: string };
      s.direct.lastCheck = { ok: false, at: Date.now(), message: err.reason || err.message || '连接失败' };
    }
    core.store.settings = s;
    core.emitModels();
    const pub = core.publicSettings();
    core.events.emit({ type: 'settings', settings: pub });
    return pub;
  };

  app.patch('/api/settings', async (req, reply) => {
    const body = S.settingsSchema.parse(req.body);
    const s = core.store.settings;
    let needDirect = false;
    if (body.cloud?.baseUrl !== undefined) s.cloud.baseUrl = body.cloud.baseUrl.replace(/\/+$/, '');
    if (body.runner?.concurrency) s.runner.concurrency = body.runner.concurrency;
    if (body.direct) {
      const d = body.direct;
      if (d.baseUrl) {
        s.direct.baseUrl = d.baseUrl.replace(/\/+$/, '');
        needDirect = true;
      }
      if (d.clearKey) {
        delete s.direct.keyEnc;
        delete s.direct.keyHint;
        delete s.direct.lastCheck;
        s.direct.enabled = false;
        core.store.directModels = { models: [], chat: [], at: 0 };
      }
      if (d.apiKey) {
        const key = d.apiKey.trim();
        s.direct.keyEnc = core.secrets.encrypt(key);
        s.direct.keyHint = `${key.slice(0, 6)}…${key.slice(-4)}`;
        /* 自定义渠道：配置好 Key 就自动启用，不再单独开关 */
        s.direct.enabled = true;
        needDirect = true;
      }
      if (d.enabled !== undefined) {
        if (d.enabled && !s.direct.keyEnc) throw new HttpError(400, '先填入你自己的 TreeCloud API Key');
        s.direct.enabled = d.enabled;
      }
    }
    if (body.channel) s.channel = body.channel;
    if (body.models) {
      for (const ch of ['cloud', 'direct'] as const) {
        const patch = body.models[ch];
        if (!patch) continue;
        for (const k of ['text', 'image', 'video', 'audio'] as const) {
          if (patch[k] !== undefined) s.models[ch][k] = (patch[k] || '').trim();
        }
      }
    }
    if (body.runtime) {
      const r = body.runtime;
      if (r.port && r.port === (Number(new URL(s.account.redirectUri).port) || 0)) {
        throw new HttpError(400, '这个端口不能用', `${r.port} 是登录回调的专用端口，换一个`);
      }
      if (r.token) {
        s.runtime.tokenHash = sha256(r.token);
        /* 当前浏览器是靠旧口令的 cookie 进来的：换了口令不顺带换 cookie，下一个请求就被锁在外面 */
        if (parseCookies(req.headers.cookie).aigc_token) {
          reply.header('Set-Cookie', `aigc_token=${encodeURIComponent(r.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`);
        }
      }
      if (r.clearToken) delete s.runtime.tokenHash;
      if (r.lan && !s.runtime.tokenHash) throw new HttpError(400, '开放局域网访问前，先设置访问口令');
      core.writeLaunch({
        ...(r.mode ? { mode: r.mode } : {}),
        ...(r.port ? { port: r.port } : {}),
        ...(r.lan !== undefined ? { lan: r.lan, host: r.lan ? '0.0.0.0' : '127.0.0.1' } : {}),
      });
    }
    core.store.settings = s;
    if (body.cloud?.baseUrl !== undefined && core.provider === 'mock') {
      /* 云端地址变了：重新探测；已登录的话重建事件流 */
      const probe = await core.session.probe();
      if (probe.ok && !core.session.loggedIn) await core.session.restore();
      core.events.emit({ type: 'session', session: core.sessionInfo() });
    }
    if (needDirect && s.direct.keyEnc) return { settings: await refreshDirect() };
    core.emitModels();
    const pub = core.publicSettings();
    core.events.emit({ type: 'settings', settings: pub });
    return { settings: pub };
  });

  app.post('/api/settings/direct/refresh', async () => {
    if (!core.store.settings.direct.keyEnc) throw new HttpError(400, '先填入你自己的 TreeCloud API Key');
    return { settings: await refreshDirect() };
  });

  /** 平台渠道的模型清单（免令牌），供「模型与价格」展示与选择辅助模型 */
  app.get('/api/platform/models', async (req) => {
    const force = String((req.query as { refresh?: string }).refresh || '') === '1';
    try {
      const reply = await core.platform.summary(force);
      /* 清单变了：媒体模型目录跟着更新（生成页不用等刷新） */
      core.emitModels();
      return reply;
    } catch (e) {
      throw new HttpError(502, (e as Error).message || '平台模型清单暂时不可用');
    }
  });

  const probeAccount = async () => {
    const probe = await core.accounts.probe(true);
    if (probe.ok && core.accounts.loggedIn) {
      await core.accounts.refreshWallet().catch(() => {});
      await core.accounts.refreshChannels().catch(() => {});
    }
    core.events.emit({ type: 'session', session: core.sessionInfo() });
    return { ok: probe.ok, message: probe.message, meta: probe.meta };
  };

  app.post('/api/settings/account/refresh', probeAccount);

  app.post('/api/settings/cloud/refresh', async () => {
    if (core.provider === 'fastsso') return probeAccount();
    const probe = await core.session.probe();
    if (probe.ok && core.session.loggedIn) {
      await core.session.refreshWallet().catch(() => {});
      await core.session.refreshModels().catch(() => {});
      core.store.cloudModelsCache = core.session.models;
      core.emitModels();
    }
    core.events.emit({ type: 'session', session: core.sessionInfo() });
    return { ok: probe.ok, message: probe.message, meta: probe.meta };
  });

  app.put('/api/ui', async (req) => {
    const body = (req.body || {}) as Record<string, unknown>;
    core.store.ui = { ...core.store.ui, ...body };
    return { ok: true };
  });

  /* ---------------- 文件 / 链接预览 ---------------- */

  app.post('/api/files', async (req) => {
    const out = [];
    for await (const part of req.files()) {
      const buf = await part.toBuffer();
      const ext = path.extname(part.filename || '').toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 8) || '.bin';
      const name = `${uid('u')}${ext}`;
      await fs.promises.writeFile(path.join(core.uploadsDir, name), buf);
      out.push({ url: `/files/uploads/${name}`, name: part.filename, size: buf.length, mime: part.mimetype });
    }
    if (!out.length) throw new HttpError(400, '没有收到文件');
    return { files: out };
  });

  app.get('/api/link-preview', async (req) => {
    const url = String((req.query as { url?: string }).url || '');
    if (!/^https?:\/\//i.test(url)) throw new HttpError(400, '不是有效的链接');
    try {
      return await linkPreview(core, url);
    } catch (e) {
      return { url, error: (e as Error).message };
    }
  });

  /* ---------------- 提示词辅助（走真实模型路由） ---------------- */

  app.post('/api/assist/optimize', async (req) => {
    const body = S.optimizeSchema.parse(req.body);
    return optimizePrompt(core, body.type, body.prompt);
  });
  app.post('/api/assist/post-copy', async (req) => {
    const body = S.postCopySchema.parse(req.body);
    return postCopy(core, body);
  });
  app.post('/api/assist/plan', async (req) => planAgent(core, S.agentPlanSchema.parse(req.body)));
  app.post('/api/assist/agent', async (req) => {
    const body = S.agentSchema.parse(req.body);
    return { enhanced: await enhanceAgent(core, body) };
  });

  /* ---------------- 本机外部工具：状态 / 链接下载 / 转写 ---------------- */

  const tasks = new TaskBook();
  app.addHook('onClose', async () => tasks.stopAll());
  /** 缺工具：501 + 工具信息（界面据此展示安装指引）；其余错误照常 */
  const toolGuard = async <T>(fn: () => Promise<T> | T): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ToolMissing) throw Object.assign(new HttpError(501, e.message, '需要先在这台电脑上安装它'), { tool: toolInfo(e.tool) });
      throw e;
    }
  };

  app.get('/api/tools', async () => ({ tools: allTools() }));
  app.post('/api/link/probe', async (req) => toolGuard(() => probeLink(S.linkBodySchema.parse(req.body).url)));
  app.post('/api/link/download', async (req) => {
    const b = S.linkDownloadSchema.parse(req.body);
    return toolGuard(() => ({ task: tasks.view(startDownload(core, tasks, b).id) }));
  });
  app.post('/api/transcribe', async (req) => {
    const b = S.transcribeSchema.parse(req.body);
    return toolGuard(() => ({ task: tasks.view(startTranscribe(core, tasks, b).id) }));
  });
  for (const base of ['/api/link/download', '/api/transcribe']) {
    app.get(`${base}/:id`, async (req) => {
      const t = tasks.view((req.params as { id: string }).id);
      if (!t) throw new HttpError(404, '任务不存在或已过期');
      return { task: t };
    });
    app.post(`${base}/:id/cancel`, async (req) => ({ ok: tasks.cancel((req.params as { id: string }).id) }));
  }

  /* ---------------- 项目快照 / 批注 / 上下文包 ---------------- */

  app.get('/api/snapshots', async (req) => {
    const ws = String((req.query as { ws?: string }).ws || '');
    return { snapshots: core.store.snapshots.all().filter((s) => s.ws === ws).sort((a, b) => b.createdAt - a.createdAt).map(metaOf) };
  });
  app.post('/api/snapshots', async (req) => {
    const b = S.snapshotSchema.parse(req.body);
    return { snapshot: metaOf(takeSnapshot(core, b.ws, b.name, !!b.auto)) };
  });
  app.delete('/api/snapshots/:id', async (req) => {
    core.store.snapshots.del((req.params as { id: string }).id);
    return { ok: true };
  });
  /** 恢复：另存为一个新项目（快照里的元素原样复制），当前画布不动 */
  app.post('/api/snapshots/:id/restore', async (req) => {
    const snap = core.store.snapshots.get((req.params as { id: string }).id);
    if (!snap) throw new HttpError(404, '快照不存在');
    const src = core.store.projects.get(snap.ws);
    const n = core.store.projects.size;
    const p: Project = { id: uid('w'), name: `${src?.name || '项目'} · 快照 ${snap.name}`.slice(0, 40), dot: PROJECT_DOTS[n % PROJECT_DOTS.length], used: 0, createdAt: Date.now() };
    core.store.projects.put(p);
    core.store.saveBoard(p.id, { items: snap.board.items, links: snap.board.links, anchor: snap.board.anchor, view: { x: 40, y: 40, k: 1 } });
    core.events.emit({ type: 'project', project: p });
    return { project: p, board: core.store.board(p.id) };
  });
  app.get('/api/annotations', async () => ({ annotations: core.store.annotations() }));
  app.put('/api/annotations/:ws', async (req) => {
    const ws = (req.params as { ws: string }).ws;
    if (!core.store.projects.get(ws)) throw new HttpError(404, '项目不存在');
    core.store.setAnnotations(ws, S.annotationsSchema.parse(req.body));
    return { ok: true };
  });
  app.get('/api/projects/:id/context-pack', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const p = core.store.projects.get(id);
    if (!p) throw new HttpError(404, '项目不存在');
    const base = (p.name || 'project').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40);
    reply.header('Content-Type', 'application/zip');
    reply.header('Content-Disposition', `attachment; filename="context.zip"; filename*=UTF-8''${encodeURIComponent(`${base}-上下文包.zip`)}`);
    return reply.send(buildContextPack(core, id, `${req.protocol}://${req.headers.host}`));
  });

  /** MCP 服务脚本在哪：安装包里是 resources/mcp/index.mjs，源码运行时是 packages/mcp/index.mjs；找不到就是 null */
  app.get('/api/mcp/info', async () => {
    const candidates = [path.resolve(__dirname, '..', 'mcp', 'index.mjs'), path.resolve(__dirname, '..', '..', 'mcp', 'index.mjs'), path.resolve(__dirname, '..', '..', '..', 'mcp', 'index.mjs')];
    return { path: candidates.find((c) => fs.existsSync(c)) || null };
  });

  /** 网页右键「复制画布上下文给 Agent」用：和 OpenAPI 同一份内容，只是走网页自己的会话鉴权 */
  app.get('/api/canvas/context', async (req) => {
    const ws = String((req.query as { ws?: string }).ws || '');
    return buildCanvasContext(core, ws, `${req.protocol}://${req.headers.host}`);
  });

  /* ---------------- 本地 API Key（OpenAPI 鉴权用） ---------------- */

  const emitApi = () => core.events.emit({ type: 'api', apiKeys: core.store.apiKeys.all().map(({ hash: _h, ...k }) => k) });

  app.post('/api/keys', async (req) => {
    const body = S.keySchema.parse(req.body || {});
    const secret = `sk-local-${crypto.randomBytes(18).toString('hex')}`;
    const n = core.store.apiKeys.size + 1;
    const k = {
      id: uid('k'),
      name: body.name || `新 Key ${n}`,
      channel: (body.channel || 'cloud') as 'cloud' | 'direct',
      masked: `${secret.slice(0, 13)}······${secret.slice(-3)}`,
      createdAt: Date.now(),
      on: true,
      hash: sha256(secret),
    };
    core.store.apiKeys.put(k);
    emitApi();
    const { hash: _h, ...pub } = k;
    return { key: pub, secret };
  });
  app.patch('/api/keys/:id', async (req) => {
    const k = core.store.apiKeys.get((req.params as { id: string }).id);
    if (!k) throw new HttpError(404, 'Key 不存在');
    const body = S.keyPatchSchema.parse(req.body);
    core.store.apiKeys.put({ ...k, ...body });
    emitApi();
    return { ok: true };
  });
  app.delete('/api/keys/:id', async (req) => {
    core.store.apiKeys.del((req.params as { id: string }).id);
    emitApi();
    return { ok: true };
  });

  registerOpenApi(app, core);
  return app;
}


/** 视频 / 音频的编辑渲染：返回新文件的地址、时长和（视频的）封面 */
async function renderEditedMedia(core: Core, src: Result, body: S.SaveEdited) {
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) {
    throw new HttpError(501, '这台电脑上没有找到 ffmpeg，没法渲染视频 / 音频', '安装包自带 ffmpeg；从源码运行时请先安装 ffmpeg，或用环境变量 AIGC_FFMPEG 指定路径');
  }
  const local = core.localPathOf(src.src);
  const input = local ?? (/^https?:\/\//i.test(src.src) ? src.src : null);
  if (!input || (local && !fs.existsSync(local))) throw new HttpError(400, '原素材文件不存在', '可能已被删除，或是只有链接的素材');
  const ops = body.edit.ops as Record<string, unknown>;
  const num = (k: string, d: number) => (Number.isFinite(Number(ops[k])) ? Number(ops[k]) : d);
  const made: string[] = [];
  try {
    return await serial(async () => {
      if (src.type === 'video') {
        const video = core.newMediaFile('mp4');
        const cover = core.newMediaFile('jpg');
        made.push(video.file, cover.file);
        let cap: string | undefined;
        if (body.captionPng && String(ops.caption || '').trim()) {
          const m = /^data:image\/png;base64,(.+)$/.exec(body.captionPng);
          if (!m) throw new HttpError(400, '字幕图片不合法');
          cap = path.join(os.tmpdir(), `aigc-cap-${uid('c')}.png`);
          made.push(cap);
          await fs.promises.writeFile(cap, Buffer.from(m[1], 'base64'));
        }
        const r = await renderVideo(
          ffmpeg,
          input,
          video.file,
          cover.file,
          { in: num('in', 0), out: num('out', src.dur || 5), speed: num('speed', 1), mute: !!ops.mute, cover: String(ops.cover || '首帧') },
          cap,
        );
        return { src: video.src, mime: 'video/mp4', dur: r.dur, thumb: cover.src };
      }
      const fmt = audioFormat(path.extname((local || src.src).split('?')[0]));
      const audio = core.newMediaFile(fmt.ext);
      made.push(audio.file);
      const r = await renderAudio(
        ffmpeg,
        input,
        audio.file,
        { in: num('in', 0), out: num('out', src.dur || 30), volume: num('volume', 100), fadeIn: num('fadeIn', 0), fadeOut: num('fadeOut', 0), denoise: !!ops.denoise, norm: !!ops.norm },
        fmt.codec,
      );
      return { src: audio.src, mime: mimeOfExt(fmt.ext), dur: r.dur, thumb: undefined as string | undefined };
    });
  } catch (e) {
    for (const f of made) await fs.promises.unlink(f).catch(() => {});
    if (e instanceof RenderError) throw new HttpError(e.status, e.message, e.detail);
    throw e;
  } finally {
    /* 字幕临时图用完即删（成功时只删它，成品文件要留下） */
    for (const f of made) if (path.basename(f).startsWith('aigc-cap-')) await fs.promises.unlink(f).catch(() => {});
  }
}
