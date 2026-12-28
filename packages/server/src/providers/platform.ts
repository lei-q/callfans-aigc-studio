import type { AudioUse, Channel, Job, ModelInfo } from '@aigc/shared';
import { estSeconds, imagePrompt, imageSizeOf, planVideoRefs, platformGenerationType, pickVideoResolution, SINGLE_IMAGE_DIRECTION, VIDEO_DUR_DEF, videoResEdge, VOICES } from '@aigc/shared';
import Jimp from 'jimp';
import type { AccountSession } from '../account/session';
import type { PlatformModel } from '../account/platform';
import { GENERATION_TIMEOUT_MS } from '../gatewayHttp';
import { GATEWAY_CUT_STATUSES, PlatformError } from '../account/platform';
import { abortError, sleep } from './sleep';
import { mp3Duration, sniffImageMime } from './treecloud';
import { ProviderError, type Provider, type ProviderOutput, type RunContext } from './types';

/* ============================================================================
   平台生成 Provider：用账号会话里的 LiteLLM 密钥调 https://api.callfansai.com
   - 图片：无参考素材走 POST /v1/images/generations（b64_json 落本机）；
           有参考素材走 POST /v1/images/edits（multipart image[]，最多 4 张）；不自动重试
   - 视频：POST /v1/videos（文生视频用 JSON 传 model / prompt / seconds / size / ratio / resolution；
           有首帧时改用 multipart：网关会忽略 ratio / size，所以在本地把首帧裁成目标画幅后
           用 input_reference 上传，resolution 仍照常透传）
           → 原样保存返回的 id → 每 3–5 秒 GET /v1/videos/{id}（超过 10 分钟不判失败，
             自动延长等待并小字提示耐心等待；60 分钟兜底上限）
           → GET /v1/videos/{id}/content 取 mp4
   - 语音：POST /v1/audio/speech（OpenAI 兼容），二进制音频落本机
   创建成功（200）即已按用量计费，失败也不退：失败后绝不自动重建。
   模型与价格一律以 /models 的 mode 与 pricing 为准。
   ========================================================================== */

/** 生成任务认图片 / 视频 / 语音合成；音频转写和实时语音不是创作能力 */
export function platformMediaType(mode?: string): 'image' | 'video' | 'audio' | null {
  return platformGenerationType(mode);
}

export function platformMediaModelInfo(m: PlatformModel): ModelInfo | null {
  const type = platformMediaType(m.mode);
  if (!type) return null;
  const audio = type === 'audio';
  /* 平台按分辨率分档计价，pricing 的键就是上游真正支持的清晰度档位 */
  const videoRes =
    type === 'video'
      ? Object.keys(m.pricing?.per_video_second_by_resolution || {}).sort((a, b) => videoResEdge(a) - videoResEdge(b))
      : [];
  const usdPerByRes = type === 'video' ? (m.pricing?.per_video_second_by_resolution ?? undefined) : undefined;
  return {
    id: `cloud:${m.id}`,
    name: m.id,
    type,
    /* 实际扣点由平台按用量结算；这里带上美元标价，界面只用来做预估 */
    price: 0,
    basis: type === 'image' ? '张' : type === 'video' ? '秒' : '字',
    status: 'on',
    channel: 'cloud',
    upstream: m.id,
    secPer: 30,
    usageBilling: true,
    usdPer: type === 'image' ? (m.pricing?.per_image ?? undefined) : type === 'video' ? (m.pricing?.per_video_second ?? undefined) : undefined,
    ...(usdPerByRes && Object.keys(usdPerByRes).length ? { usdPerByRes } : {}),
    note: '平台渠道 · 按平台实际用量扣点',
    caps: m.protocol ? [m.protocol] : [],
    limit: audio ? '单条文案 ≤ 4096 字' : '',
    ...(audio ? { uses: ['tts'] as AudioUse[] } : {}),
    /* 平台目录没有时长清单：时长由用户自定义，不虚构上限与下限（上游可能自行取整） */
    ...(type === 'video' && videoRes.length ? { videoRes } : {}),
  };
}

export function platformMediaModels(models: PlatformModel[]): ModelInfo[] {
  return models.map(platformMediaModelInfo).filter((m): m is ModelInfo => !!m);
}

/** 比例 + 短边像素 → `宽x高`（偶数）；size 与首帧裁切共用这一套换算 */
export function ratioSize(ratio: string | undefined, short: number): string {
  const [rw, rh] = (ratio || '16:9').split(':').map(Number);
  const ar = rw && rh ? rw / rh : 16 / 9;
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
  return ar >= 1 ? `${even(short * ar)}x${short}` : `${short}x${even(short / ar)}`;
}

/** 比例 + 清晰度档位 → 平台视频接口的 size（如 1280x720）；档位决定短边 */
export function videoSize(ratio?: string, vres?: string): string {
  return ratioSize(ratio, videoResEdge(vres) || 720);
}

/**
 * 上游 resolution 的写法：参考协议是 720P / 1080P / 2K（大写 P / K）。
 * 之前按小写 768p 传，MiniMax 之类只认大写档位的上游会忽略这个字段，
 * 画幅和清晰度就一起失效了。
 */
export function videoResolutionParam(tier?: string): string | undefined {
  if (!tier) return undefined;
  return tier.toUpperCase();
}

/** 参考图上传的体积上限：上游按 base64 计（膨胀 33%），单张 300KB / 合计 700KB */
export const REF_MAX_EACH_BYTES = 300 * 1024;
export const REF_MAX_TOTAL_BYTES = 700 * 1024;

/** 逐级降质重编码，直到落进目标体积；尺寸本身已经先缩过，这里只调质量 */
const JPEG_QUALITY_STEPS = [82, 74, 66, 58, 50, 42];

/**
 * 把参考图压到上传体积以内。
 *
 * 上游按 base64 后的体积算，比原图大 33%，而且限得比 10MB 严得多——单张 1MB
 * 就可能被拒。这里先把长边缩到不超过 1280（参考图不需要更大），再逐级降质，
 * 直到单张落进 300KB。缩尺寸比降质更影响观感，所以先缩再降。
 *
 * 读不了的格式（罕见 WebP 变体）原样返回：宁可在提交前按体积拦下并给出明确
 * 提示，也不要因为预处理失败把一次正常请求变成错误。
 */
export async function shrinkReference(
  image: { buf: Buffer; mime: string },
  limit = REF_MAX_EACH_BYTES,
): Promise<{ buf: Buffer; mime: string }> {
  if (image.buf.length <= limit) return image;
  let img: Jimp;
  try {
    img = await Jimp.read(image.buf);
  } catch {
    return image;
  }
  /* 透明通道的图转 JPEG 会变黑底，先铺白底 */
  if (typeof (img as unknown as { hasAlpha?: () => boolean }).hasAlpha === 'function' && (img as unknown as { hasAlpha: () => boolean }).hasAlpha()) {
    const flat = new Jimp(img.bitmap.width, img.bitmap.height, 0xffffffff);
    flat.composite(img, 0, 0);
    img = flat;
  }
  scaleLongSide(img, 1280);
  for (const q of JPEG_QUALITY_STEPS) {
    img.quality(q);
    const buf = await img.getBufferAsync(Jimp.MIME_JPEG);
    if (buf.length <= limit) return { buf, mime: 'image/jpeg' };
  }
  /* 最低质量仍超标：长边再砍到 640 试一次，还不行就交给调用方按体积报错 */
  scaleLongSide(img, 640);
  img.quality(JPEG_QUALITY_STEPS[JPEG_QUALITY_STEPS.length - 1]);
  return { buf: await img.getBufferAsync(Jimp.MIME_JPEG), mime: 'image/jpeg' };
}

/** 把长边缩到不超过 edge（已经更小就不放大）；另一边按比例走 */
function scaleLongSide(img: { bitmap: { width: number; height: number }; resize: (w: number, h: number) => unknown }, edge: number) {
  const { width: w, height: h } = img.bitmap;
  if (Math.max(w, h) <= edge) return;
  if (w >= h) img.resize(edge, Jimp.AUTO);
  else img.resize(Jimp.AUTO, edge);
}

/**
 * 把首帧参考图统一裁成目标画幅。
 * 上游在「首帧模式」下会跟随输入图片的比例，所以先把参考图裁成用户选的画幅，
 * 让画幅在两种上游行为下都成立。
 * 同时压成 720–1440 短边的 JPEG，避免大 PNG 触发网关 413。
 */
export async function fitFirstFrame(
  image: { buf: Buffer; mime: string },
  ratio: string,
  tier?: string,
): Promise<{ buf: Buffer; mime: string }> {
  /* 尺寸换算与文本请求共用一套公式；首帧再压到 720–1440 短边，避免大图触发网关 413 */
  const short = Math.min(1440, Math.max(720, videoResEdge(tier) || 720));
  const [w, h] = ratioSize(ratio, short).split('x').map(Number);
  if (!w || !h) return image;
  try {
    const img = await Jimp.read(image.buf);
    img.cover(w, h);
    img.quality(85);
    return { buf: await img.getBufferAsync(Jimp.MIME_JPEG), mime: 'image/jpeg' };
  } catch {
    /* 罕见格式（如 WebP）读不了时退回原图：画幅可能不准，但至少不会因为预处理直接失败 */
    return image;
  }
}

/** 超过这个时长仍在生成：不判失败，自动延长等待，小字提示用户耐心等待 */
const VIDEO_WAIT_HINT_MS = 10 * 60_000;
/** 兜底上限：任务真挂死（平台一直不报完成 / 失败）时不能永远等下去 */
const VIDEO_TIMEOUT_MS = 60 * 60_000;
const VIDEO_POLL_MS = 4000;

interface ImageReply {
  data?: { b64_json?: string; url?: string; media_type?: string }[];
}

interface VideoReply {
  id?: string;
  status?: string;
  seconds?: number;
  duration?: number;
  error?: { code?: string; message?: string } | string;
}

export class PlatformMediaProvider implements Provider {
  readonly id = 'cloud' as const;

  constructor(
    private readonly deps: {
      accounts: () => AccountSession;
      models: () => ModelInfo[];
      loggedIn: () => boolean;
      concurrency: () => number;
      /** 测试 / 调整轮询间隔 */
      pollMs?: number;
      /** 网关说模型没有可用通道：让上层把它暂时从可选列表里拿掉 */
      onModelDown?: (id: string, reason: string) => void;
      /** 同一个模型又能用了 */
      onModelUp?: (id: string) => void;
    },
  ) {}

  channel(): Channel {
    const ready = this.deps.loggedIn();
    return {
      id: 'cloud',
      name: '平台渠道',
      note: ready ? '平台提供模型，按实际用量扣点' : '登录后用平台点数生成',
      kind: 'cloud',
      ready,
    };
  }

  models(): ModelInfo[] {
    return this.deps.models();
  }

  concurrency() {
    return Math.max(1, Math.min(8, this.deps.concurrency()));
  }

  private get pollMs() {
    return this.deps.pollMs ?? VIDEO_POLL_MS;
  }

  private toProviderError(e: unknown, model?: ModelInfo): ProviderError {
    if (e instanceof ProviderError) return e;
    if (e instanceof PlatformError) {
      /* 上游 4xx 被网关包成 5xx 时按上游状态归类：参数错误要报参数错误，
         否则用户只会对着「服务暂时不可用」反复重试同一个必然失败的请求。 */
      const status = e.status >= 500 && e.upstreamStatus ? e.upstreamStatus : e.status;
      if (status === 422) return new ProviderError('E-BAL-02', '点数余额不足', '到顶栏账号里用支付宝充值');
      if (status === 401) return new ProviderError('E-AUTH-01', e.message || '模型密钥已失效', '重新登录后重试');
      if (status === 429) return new ProviderError('E-RATE-29', e.message, '稍后重试');
      if (status === 400) return new ProviderError('E-PRM-04', e.message, '检查提示词与模型参数后重试');
      if (status === 403) {
        /* 平台把“模型没绑到可用上游”报成 403 GROUP_ROUTING_FAILED；换个模型就能继续，
           所以把原因和下一步说清楚，并让上层把这个模型暂时标成不可用 */
        const noRoute = /GROUP_ROUTING_FAILED|No authorized bound group/i.test(e.message);
        return new ProviderError(
          'E-MOD-06',
          noRoute ? `平台暂时没有为 ${model?.name || '这个模型'} 开通可用通道` : `平台拒绝使用 ${model?.name || '这个模型'}：当前账号没有权限`,
          '换一个模型再试；如果必须用这个模型，请联系平台开通',
        );
      }
      const where = e.trace ? `（${e.trace}）` : '';
      /* 网关 / 代理把长请求切断（502 / 504 / 524）：客户端只看到失败，但平台那边可能已经生成完并计费了
         （LiteLLM 后台是 success）。这时让用户「稍后重试」只会再扣一次费，所以先让他去核对。 */
      if (GATEWAY_CUT_STATUSES.includes(e.status)) {
        return new ProviderError(
          'E-NET-05',
          `平台网关在生成完成前切断了请求${where}：平台那边可能已经生成完毕并计费，只是结果没送回来`,
          '先别重复提交：拿上面的日志 ID 去平台后台核对这次请求是否成功；慢模型需要平台把网关超时调长（nginx proxy_read_timeout / Cloudflare 100 秒上限）',
        );
      }
      if (e.status === 504 || e.code === 'timeout') return new ProviderError('E-NET-05', `${e.message}${where}`, '稍后重试；不要在超时后重复提交');
      return new ProviderError('E-UPS-50', `${e.message || '平台生成失败'}${where}`, '稍后重试；如果反复失败，换一个模型；想核对这次请求，用上面的日志 ID 到平台后台查');
    }
    return new ProviderError('E-UPS-50', `平台生成失败：${(e as Error)?.message || String(e)}`, '稍后重试');
  }

  async run(job: Job, model: ModelInfo, ctx: RunContext): Promise<ProviderOutput[]> {
    try {
      const out =
        job.type === 'image'
          ? await this.runImage(job, model, ctx)
          : job.type === 'video'
            ? await this.runVideo(job, model, ctx)
            : job.type === 'audio'
              ? await this.runSpeech(job, model, ctx)
              : (() => {
                  throw new ProviderError('E-MOD-05', '平台渠道暂不支持这个类型', '改用图像、视频或配音');
                })();
      this.deps.onModelUp?.(model.id);
      return out;
    } catch (e) {
      if (ctx.signal.aborted) throw abortError();
      const err = this.toProviderError(e, model);
      if (err.code === 'E-MOD-06') this.deps.onModelDown?.(model.id, '平台没有为该模型配置可用通道');
      throw err;
    }
  }

  async resume(job: Job, model: ModelInfo, ctx: RunContext): Promise<ProviderOutput[]> {
    if (job.type === 'video' && job.upstreamTaskId) {
      try {
        const out = await this.pollVideo(job, model, job.upstreamTaskId, ctx);
        this.deps.onModelUp?.(model.id);
        return out;
      } catch (e) {
        if (ctx.signal.aborted) throw abortError();
        const err = this.toProviderError(e, model);
        if (err.code === 'E-MOD-06') this.deps.onModelDown?.(model.id, '平台没有为该模型配置可用通道');
        throw err;
      }
    }
    throw new ProviderError('E-NET-03', '应用退出时请求还没完成，结果未知', '为避免重复扣费不会自动重试；可在任务记录里重跑');
  }

  private async runImage(job: Job, model: ModelInfo, ctx: RunContext): Promise<ProviderOutput[]> {
    const upstream = model.upstream || model.id.replace(/^cloud:/, '');
    const description = imagePrompt(job.prompt);
    let prompt = description.prompt;
    /* 尺寸是真实接口字段（size），提示词里再写一遍画幅方便上游理解构图 */
    const size = imageSizeOf(job.ratio, job.res);
    if (job.ratio) prompt += `。画幅 ${job.ratio}`;
    if (!description.collage) prompt += `。${SINGLE_IMAGE_DIRECTION}`;
    if (job.negative?.trim()) prompt += `。避免出现：${job.negative.trim()}`;
    const count = Math.max(1, job.count || 1);
    const refs = job.refs.slice(0, 4);
    const chunkSize = imageChunkSize(upstream, count, refs.length > 0);

    /* 有参考素材时走编辑接口：multipart 上传本地原图（image[]），n 是期望张数 */
    if (refs.length) {
      ctx.progress(4, '读取参考素材…');
      const images = (
        await Promise.all(
          refs.map(async (r) => {
            const got = await ctx.resolveRef(r.src);
            return got ? await imageBytes(got) : null;
          }),
        )
      ).filter((x): x is { buf: Buffer; mime: string } => !!x);
      /* 有参考素材却读不全时不要悄悄退回文生图，否则成片和用户预期完全无关 */
      if (images.length !== refs.length) {
        throw new ProviderError('E-PRM-04', '参考素材读取失败，未提交生成', '重新拖入参考图后再试；本次没有提交，不会扣点');
      }
      /* 上游按 base64 算体积并限得比 10MB 严得多：本地先压到单张 300KB，
         合计超 700KB 就在提交前拦下（此时还没计费），而不是等上游 400。 */
      const shrunk = await Promise.all(images.map((im) => shrinkReference(im)));
      const total = shrunk.reduce((n, im) => n + im.buf.length, 0);
      if (total > REF_MAX_TOTAL_BYTES) {
        const kb = Math.round(total / 1024);
        throw new ProviderError(
          'E-PRM-04',
          `参考图合计 ${kb}KB，超过平台 700KB 上限`,
          '减少参考图数量（最多 4 张），或换更简单的图；本次没有提交，不会扣点',
        );
      }
      ctx.progress(6, '提交到平台…');
      /* 编辑接口也带 size：不传时上游按参考图尺寸出图，和用户选的分辨率对不上 */
      const submit = (withSize: boolean, n: number) => {
        const form = new FormData();
        form.append('model', upstream);
        form.append('prompt', prompt);
        form.append('n', String(n));
        if (withSize && size) form.append('size', size);
        shrunk.forEach((im, i) => {
          form.append('image[]', new Blob([im.buf], { type: im.mime }), `reference-${i + 1}.${imageExt(im.mime)}`);
        });
        return this.deps.accounts().gatewayJson<ImageReply>('/v1/images/edits', {
          method: 'POST',
          form,
          signal: ctx.signal,
          timeoutMs: GENERATION_TIMEOUT_MS,
        });
      };
      return this.fanOutImages(count, chunkSize, ctx, async (n) => {
        try {
          return await submit(true, n);
        } catch (e) {
          /* 与文生图同一条原则：只有网关在派发前明确拒绝 size 才去掉它重发 */
          if (!size || !isUnsupportedParam(e, 'size')) throw e;
          return submit(false, n);
        }
      });
    }

    ctx.progress(6, '提交到平台…');
    /* 不传 response_format：部分上游（如 qwen-image 系列）不支持该参数，LiteLLM 会直接报
       UnsupportedParamsError。默认返回结构里 url / b64_json 两种都已在 saveImageReply 处理。

       size 同理：有的上游不认这个参数。先在提交前报错、没有产生扣费时才去掉它重试一次；
       已经提交过（可能已计费）就绝不再提交。 */
    const post = (n: number, withSize: boolean) =>
      this.deps.accounts().gatewayJson<ImageReply>('/v1/images/generations', {
        method: 'POST',
        json: { model: upstream, prompt, n, ...(withSize && size ? { size } : {}) },
        signal: ctx.signal,
        timeoutMs: GENERATION_TIMEOUT_MS,
      });
    return this.fanOutImages(count, chunkSize, ctx, async (n) => {
      try {
        return await post(n, true);
      } catch (e) {
        if (!size || !isUnsupportedParam(e, 'size')) throw e;
        return post(n, false);
      }
    });
  }

  /**
   * 要 count 张：按 chunkSize 拆成几次请求（并发 2），不要一次塞满。
   * 平台的 `-c` 多上游模型一次最多稳定回 2 张（要 4 张只回 2 张），拆开后每次都在能力范围内。
   * 网关明确拒绝 n（400 unsupported n，派发前校验、没有计费）时，改成逐张请求。
   * 某一次失败不影响其他次已经拿到的图；全部失败才报错。拿到的比要的少，由 runner 的完成通知说明。
   */
  private async fanOutImages(
    count: number,
    chunkSize: number,
    ctx: RunContext,
    send: (n: number) => Promise<ImageReply>,
  ): Promise<ProviderOutput[]> {
    const one = async (n: number): Promise<ProviderOutput[]> => {
      try {
        const images = await this.saveImageReply(await send(n), n, ctx);
        if (images.length < n) ctx.note?.(`单次请求 ${n} 张，上游返回 ${images.length} 张可用图片`);
        return images;
      } catch (e) {
        if (n > 1 && isUnsupportedParam(e, 'n')) {
          const outs: ProviderOutput[] = [];
          let firstFailure: unknown;
          for (let i = 0; i < n; i++) {
            try {
              outs.push(...(await this.saveImageReply(await send(1), 1, ctx)));
            } catch (error) {
              if (ctx.signal.aborted) throw error;
              firstFailure ??= error;
              ctx.note?.(`逐张生成失败：${this.toProviderError(error).reason}`);
            }
          }
          if (!outs.length) throw firstFailure ?? e;
          return outs;
        }
        throw e;
      }
    };
    const sizes: number[] = [];
    for (let left = count; left > 0; left -= chunkSize) sizes.push(Math.min(chunkSize, left));
    if (sizes.length === 1) return one(sizes[0]);

    const results: ProviderOutput[][] = sizes.map(() => []);
    const errors: unknown[] = [];
    let next = 0;
    let done = 0;
    const worker = async () => {
      while (next < sizes.length) {
        const i = next++;
        try {
          results[i] = await one(sizes[i]);
        } catch (e) {
          if (ctx.signal.aborted) throw e;
          errors.push(e);
        }
        done++;
        ctx.progress(Math.min(90, 10 + Math.round((done / sizes.length) * 80)), `已完成 ${done}/${sizes.length} 批`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(IMAGE_CONCURRENCY, sizes.length) }, worker));
    const outs = results.flat();
    if (!outs.length) throw errors[0] ?? new ProviderError('E-UPS-51', '平台没有返回图片', '换个描述或模型再试；如果已被计费请联系支持');
    if (errors.length) ctx.note?.(`${errors.length} 批请求失败：${this.toProviderError(errors[0]).reason}`);
    return outs;
  }

  /** 生成 / 编辑接口的返回结构一致：b64_json 或 url，统一落盘 */
  private async saveImageReply(reply: ImageReply, requested: number, ctx: RunContext): Promise<ProviderOutput[]> {
    const data = reply.data || [];
    if (!data.length) throw new ProviderError('E-UPS-51', '平台没有返回图片', '换个描述或模型再试；如果已被计费请联系支持');

    const outs: ProviderOutput[] = [];
    for (const d of data) {
      if (outs.length >= requested) break;
      try {
        const source = d.b64_json ? { buf: Buffer.from(d.b64_json, 'base64'), mime: d.media_type } : d.url ? await download(d.url, ctx.signal) : null;
        if (!source?.buf.length) continue;
        const mime = d.media_type || source.mime;
        const saved = await ctx.save(source.buf, mime?.startsWith('image/') ? mime : sniffImageMime(source.buf));
        outs.push({ src: saved.src, thumb: saved.src, mime: saved.mime });
      } catch (error) {
        if (ctx.signal.aborted) throw error;
        ctx.note?.(`有图片未能下载或保存：${(error as Error).message}`);
      }
    }
    if (!outs.length) throw new ProviderError('E-UPS-51', '平台返回的图片无法读取', '重跑一次；持续失败请联系支持');
    return outs;
  }

  private async runSpeech(job: Job, model: ModelInfo, ctx: RunContext): Promise<ProviderOutput[]> {
    if (job.use && job.use !== 'tts') {
      throw new ProviderError(
        'E-CAP-01',
        `平台暂不支持${job.use === 'music' ? '音乐' : '音效'}生成`,
        '平台目前提供语音合成；把用途切到「配音」后再试',
      );
    }
    const text = job.prompt.trim();
    if (!text) throw new ProviderError('E-PRM-04', '配音文案是空的', '写下要朗读的文案后再试');
    const voice = VOICES.find((v) => v.k === job.voice)?.upstream || 'alloy';
    const upstream = model.upstream || model.id.replace(/^cloud:/, '');
    ctx.progress(8, '提交到平台…');
    const got = await this.deps.accounts().gatewayBytes('/v1/audio/speech', {
      method: 'POST',
      json: { model: upstream, input: text.slice(0, 4096), voice, response_format: 'mp3', speed: 1 },
      signal: ctx.signal,
      timeoutMs: 300_000,
    });
    if (!got.buf.length) throw new ProviderError('E-UPS-55', '平台返回了空音频', '换一段文案再试；如果已被计费请联系支持');
    ctx.progress(96, '保存音频…');
    const mime = got.mime.startsWith('audio/') ? got.mime.split(';')[0].trim() : 'audio/mpeg';
    const saved = await ctx.save(got.buf, mime);
    const dur = mp3Duration(got.buf) || Math.max(1, Math.round(text.length / 4.5));
    return [{ src: saved.src, mime: saved.mime, dur }];
  }

  private async runVideo(job: Job, model: ModelInfo, ctx: RunContext): Promise<ProviderOutput[]> {
    const upstream = model.upstream || model.id.replace(/^cloud:/, '');
    let prompt = job.prompt.trim();
    const camera = job.cam?.trim();
    if (camera) prompt += camera === '固定' ? '，固定机位' : `，运镜：${camera}`;
    if (job.loop) prompt += '，首尾可无缝循环';
    if (job.negative?.trim()) prompt += `。避免：${job.negative.trim()}`;
    /* 时长是用户自定义的整秒；上游会自行取整或截到自己的档位，这里不做本地猜测 */
    const seconds = String(Math.max(1, Math.round(job.dur || VIDEO_DUR_DEF)));
    const tier = pickVideoResolution(job.vres, model.videoRes);
    const ratio = job.ratio || '16:9';
    /* 画幅与清晰度分开传，且不传 size：
       - 文档 §6.3：同传 size 与 resolution 时以档位为准，而 720P / 1080P / 2K 不含宽高比，
         上游会退回默认 16:9 —— 这正是「选 9:16 出 16:9」的直接原因；
       - 实测画幅丢失时还会随机落到 768x768 / 2560x1440，说明 size 与 resolution 在互相打架。
       按文档 §6.2 的写法只给 `resolution` + `ratio`，两者互补、互不覆盖。 */
    const resolution = tier ? videoResolutionParam(tier) : undefined;
    const plan = planVideoRefs(job.refs, job, model);
    if (plan.error) throw new ProviderError('E-PRM-04', plan.error, '调整模型或参考素材后再试');
    // LiteLLM 的 Seedance / Wan 视频入口在创建时按输出时长计费，当前拒绝 reference_video。
    if (plan.items.some(({ role }) => role === 'reference_video')) {
      throw new ProviderError('E-CAP-01', '平台网关尚未开放参考视频提交', '可以保留已上传的视频；这次请改用参考图片，待平台开通视频参考计费后可直接使用');
    }
    ctx.progress(3, '提交到平台…');
    const base: Record<string, string> = {
      model: upstream,
      prompt,
      seconds,
      ratio,
      ...(resolution ? { resolution } : {}),
    };
    let created: VideoReply;
    if (plan.items.length === 1 && plan.mode === 'frames') {
      const ref = await ctx.resolveRef(plan.items[0].ref.src);
      const image = ref?.mime.startsWith('image/') ? await imageBytes(ref) : null;
      if (!image) throw new ProviderError('E-PRM-04', '首帧图片读取失败，未提交生成', '重新添加图片后再试');
      /* 首帧模式下上游会跟随参考图比例，所以先按所选画幅裁好再上传，双重保证画幅 */
      const framed = await fitFirstFrame(image, ratio, tier);
      const form = new FormData();
      for (const [k, v] of Object.entries(base)) form.append(k, v);
      form.append('input_reference', new Blob([framed.buf], { type: framed.mime }), 'first-frame.jpg');
      created = await this.deps.accounts().gatewayJson<VideoReply>('/v1/videos', {
        method: 'POST',
        form,
        signal: ctx.signal,
        timeoutMs: 130_000,
      });
    } else {
      const json: Record<string, unknown> = { ...base };
      if (plan.items.length) {
        const images = await Promise.all(plan.items.map(async ({ ref, role }, index) => {
          const source = await ctx.resolveRef(ref.src);
          if (!source?.mime.startsWith('image/')) {
            throw new ProviderError('E-PRM-04', `第 ${index + 1} 张参考图片无法读取`, '重新添加图片后再试');
          }
          const bytes = await imageBytes(source);
          if (!bytes) throw new ProviderError('E-PRM-04', `第 ${index + 1} 张参考图片无法读取`, '重新添加图片后再试');
          const prepared = plan.mode === 'frames' ? await fitFirstFrame(bytes, ratio, tier) : await shrinkReference(bytes);
          return { role, url: `data:${prepared.mime};base64,${prepared.buf.toString('base64')}` };
        }));
        if (plan.profile.family === 'seedance') {
          json.content = images.map(({ role, url }) => ({ type: 'image_url', image_url: { url }, role }));
        } else if (/wan[-_.]?2[-_.]6/i.test(upstream)) {
          throw new ProviderError('E-CAP-01', '当前平台接口未开放 Wan 2.6 的多素材参数', '改用 Wan 2.7 参考生视频或 Seedance 2 系列');
        } else if (plan.profile.family === 'wan') {
          json.media = images.map(({ role, url }) => ({ type: role, url }));
        }
      }
      created = await this.deps.accounts().gatewayJson<VideoReply>('/v1/videos', {
        method: 'POST',
        json,
        signal: ctx.signal,
        timeoutMs: 130_000,
      });
    }
    const id = created?.id;
    if (!id) throw new ProviderError('E-UPS-52', '平台没有返回视频任务 ID', '稍后重试；如果已被计费请联系支持');
    job.upstreamTaskId = id;
    ctx.setUpstream(id);
    return this.pollVideo(job, model, id, ctx);
  }

  private async pollVideo(job: Job, model: ModelInfo, id: string, ctx: RunContext): Promise<ProviderOutput[]> {
    const t0 = Date.now();
    const deadline = t0 + VIDEO_TIMEOUT_MS;
    const total = estSeconds('video', job, model) * 1000;
    for (;;) {
      if (ctx.signal.aborted) throw abortError();
      let task: VideoReply;
      try {
        task = await this.deps.accounts().gatewayJson<VideoReply>(`/v1/videos/${encodeURIComponent(id)}`, {
          signal: ctx.signal,
          timeoutMs: 30_000,
        });
      } catch (e) {
        if (ctx.signal.aborted) throw abortError();
        /* 轮询瞬断：任务还在平台跑，等一会儿再查 */
        if (e instanceof PlatformError && (e.status === 0 || e.status >= 500) && Date.now() < deadline) {
          await sleep(this.pollMs, ctx.signal).catch(() => {
            throw abortError();
          });
          continue;
        }
        throw e;
      }
      const st = (task.status || '').toLowerCase();
      if (st === 'completed' || st === 'succeeded' || st === 'success' || st === 'done') {
        ctx.progress(96, '下载视频…');
        const got = await this.deps.accounts().gatewayBytes(`/v1/videos/${encodeURIComponent(id)}/content`, {
          signal: ctx.signal,
          timeoutMs: 180_000,
        });
        const meta = /json/i.test(got.mime) ? (JSON.parse(got.buf.toString('utf8') || '{}') as { url?: string; video_url?: string }) : null;
        const video = meta ? await download(meta.url || meta.video_url || '', ctx.signal) : got;
        if (!video.buf.length) throw new ProviderError('E-UPS-53', '平台任务完成但没有返回视频文件', '到平台账单里按任务 ID 核对');
        const saved = await ctx.save(video.buf, video.mime.startsWith('video/') ? video.mime : 'video/mp4');
        return [{ src: saved.src, mime: saved.mime, dur: task.seconds || task.duration || job.dur || 5 }];
      }
      if (st === 'failed' || st === 'error' || st === 'canceled' || st === 'cancelled' || st === 'expired') {
        const err = typeof task.error === 'string' ? task.error : task.error?.message || task.error?.code || st;
        throw new ProviderError(
          'E-UPS-54',
          `平台视频任务${st === 'expired' ? '已过期' : st === 'failed' || st === 'error' ? '失败' : '被取消'}：${err}`,
          '平台创建成功即已按秒计费、失败不退；确认原因后再手动重跑',
        );
      }
      if (Date.now() >= deadline) {
        throw new ProviderError('E-NET-05', '视频生成超过 60 分钟仍未完成', '平台已按秒计费且失败不退；确认后再到任务记录里手动重跑');
      }
      const queued = st === 'queued' || st === 'pending' || st === 'submitted';
      const p = queued ? 6 : Math.min(92, 10 + Math.round(((Date.now() - t0) / total) * 82));
      /* 超过 10 分钟任务仍在进行：多半是上游慢而不是挂了，自动延长等待，
         用进度小字告诉用户已等多久、不必取消重跑（重跑会再次计费） */
      const elapsed = Date.now() - t0;
      const eta =
        elapsed >= VIDEO_WAIT_HINT_MS
          ? `平台${queued ? '排队' : '生成'}中…已等待 ${Math.floor(elapsed / 60_000)} 分钟，已自动延长等待，请耐心等待`
          : queued
            ? '平台排队中…'
            : '平台生成中…';
      ctx.progress(p, eta);
      await sleep(this.pollMs, ctx.signal).catch(() => {
        throw abortError();
      });
    }
  }
}

/** 同时在途的图片请求数：再多会撞上游的 429 image_capacity_exceeded */
const IMAGE_CONCURRENCY = 2;
/** `-c` 多上游模型一次稳定返回的张数上限（实测 n=2 回 2 张，n=4 只回 2 张） */
const MULTI_UPSTREAM_MAX_N = 2;

/**
 * 一次请求要几张：
 * - `-c` 模型：最多 2 张，要得多就拆成几次；
 * - 非 `-c` 模型带参考图（编辑接口）：n>1 会 400，只能一张一次；
 * - 其他（文生图）：一次要齐，网关若拒绝 n 再退化成逐张。
 */
export function imageChunkSize(upstream: string, count: number, editing: boolean): number {
  if (count <= 1) return 1;
  if (/-c$/i.test(upstream)) return MULTI_UPSTREAM_MAX_N;
  return editing ? 1 : count;
}

/**
 * 网关是否明确因为「不认识这个参数」拒了请求。
 * 只认这类错误才敢去掉参数重发：400 是网关在派发上游之前做的校验，没有产生扣费；
 * 超时、5xx 等情况可能已经执行，绝不能重发。
 */
function isUnsupportedParam(e: unknown, param: string): boolean {
  if (!(e instanceof PlatformError)) return false;
  /* 网关会把上游的 400 包成 503 返回，此时 status 是 5xx，但上游状态仍是 400。
     两处都看：真正的 5xx（上游真的挂了）不能重发，只有上游明确拒绝参数才行。 */
  const status = e.status >= 500 && e.upstreamStatus ? e.upstreamStatus : e.status;
  if (status !== 400) return false;
  const msg = e.message || '';
  return /unsupported|unrecognized|unknown|invalid|not support/i.test(msg) && new RegExp(param, 'i').test(msg);
}

/** 参考图可能是本机 data URL，也可能是远程地址；统一取成字节再上传 */
async function imageBytes(ref: { dataUrl: string; mime: string }): Promise<{ buf: Buffer; mime: string } | null> {  const inline = /^data:([^;,]+);base64,(.*)$/.exec(ref.dataUrl);
  if (inline) return { buf: Buffer.from(inline[2], 'base64'), mime: inline[1] };
  if (/^https?:\/\//i.test(ref.dataUrl)) {
    const got = await download(ref.dataUrl);
    return got.buf.length ? got : null;
  }
  return null;
}

/** 上传文件名要带扩展名，按 MIME 生成；未知格式按 png */
function imageExt(mime: string): string {
  const clean = mime.toLowerCase().split(';')[0].trim();
  if (clean === 'image/jpeg' || clean === 'image/jpg') return 'jpg';
  if (clean === 'image/webp') return 'webp';
  if (clean === 'image/gif') return 'gif';
  return 'png';
}

async function download(url: string, signal?: AbortSignal): Promise<{ buf: Buffer; mime: string }> {
  if (!url) throw new ProviderError('E-UPS-53', '平台没有返回视频下载地址', '稍后重试');
  const res = await fetch(url, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(180_000)]) : AbortSignal.timeout(180_000) }).catch((e) => {
    if (signal?.aborted) throw abortError();
    throw new ProviderError('E-NET-04', `结果下载失败：${(e as Error).message}`, '平台媒体地址可能已过期，重跑一次');
  });
  if (!res.ok) throw new ProviderError('E-NET-04', `结果下载失败（HTTP ${res.status}）`, '平台媒体地址可能已过期，重跑一次');
  return { buf: Buffer.from(await res.arrayBuffer()), mime: res.headers.get('content-type') || 'application/octet-stream' };
}
