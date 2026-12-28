import { z } from 'zod';
import { MAX_JOB_BATCH, MAX_VIDEO_JOB_REFS } from '@aigc/shared';

/* 请求体校验：只放行已知字段，客户端塞进来的多余字段一律丢掉 */

const mediaType = z.enum(['image', 'video', 'audio']);

export const refSchema = z.object({
  src: z.string().min(1).max(30_000_000),
  w: z.number().min(0).max(1),
  from: z.enum(['canvas', 'library', 'anchor', 'local']).optional(),
  kind: z.enum(['image', 'video']).optional(),
  rid: z.string().optional(),
  t: z.string().max(200).optional(),
});

export const createJobSchema = z.object({
  type: mediaType,
  ws: z.string().min(1),
  model: z.string().min(1),
  prompt: z.string().max(8000),
  negative: z.string().max(2000).optional(),
  refs: z.array(refSchema).max(MAX_VIDEO_JOB_REFS).default([]),
  name: z.string().max(80).optional(),
  divergeAxis: z.string().max(20).optional(),
  platform: z.string().max(20).optional(),
  fromCvsId: z.string().max(64).optional(),
  ratio: z.string().max(10).optional(),
  count: z.number().int().min(1).max(8).optional(),
  res: z.enum(['1080p', '2k', '4k']).optional(),
  dur: z.number().min(1).max(600).optional(),
  cam: z.string().trim().max(200).optional(),
  vres: z.string().max(10).optional(),
  use: z.enum(['tts', 'music', 'sfx']).optional(),
  voice: z.string().max(20).optional(),
  mood: z.string().max(20).optional(),
  lang: z.string().max(20).optional(),
  seed: z.string().max(20).optional(),
  format: z.string().max(10).optional(),
  fps: z.number().optional(),
  loop: z.boolean().optional(),
  volume: z.number().optional(),
  firstFrame: z.boolean().optional(),
  videoRefMode: z.enum(['frames', 'reference']).optional(),
  refWeight: z.number().optional(),
});

export const createJobsSchema = z.object({ jobs: z.array(createJobSchema).min(1).max(MAX_JOB_BATCH) });

export const patchResultSchema = z.object({
  home: z.enum(['inbox', 'canvas', 'library', 'draft']).optional(),
  status: z.enum(['new', 'adopted', 'fav']).optional(),
  title: z.string().max(120).optional(),
  note: z.string().max(2000).optional(),
  tags: z.array(z.string().max(40)).max(20).optional(),
  isNew: z.boolean().optional(),
});

export const saveEditedSchema = z.object({
  /** 原素材；本地上传的图片没有产出记录，这时必须带 ws（新产出归到该项目） */
  sourceId: z.string().optional(),
  ws: z.string().optional(),
  /** 成品的真实画幅（裁切后和原图不同）；不带就沿用原素材的 */
  ratio: z.string().max(10).optional(),
  title: z.string().max(120),
  tags: z.array(z.string().max(40)).max(10),
  edit: z.object({ css: z.string().max(500).optional(), ops: z.record(z.string(), z.unknown()) }),
  dataUrl: z.string().max(60_000_000).optional(),
  /** 视频字幕：前端用系统字体画好的透明 PNG（data URL），服务端按视频宽度贴在底部 */
  captionPng: z.string().max(8_000_000).optional(),
});

const canvasItem = z
  .object({
    id: z.string().min(1).max(64),
    kind: z.enum(['media', 'web', 'post', 'file', 'draw', 'node', 'text', 'group']),
    x: z.number(),
    y: z.number(),
    memberIds: z.array(z.string().max(64)).max(5000).optional(),
  })
  .passthrough();

export const boardSchema = z.object({
  revision: z.number().int().nonnegative().optional(),
  items: z.array(canvasItem).max(5000),
  links: z.array(z.object({ id: z.string(), from: z.string(), to: z.string(), label: z.string().max(24).optional() })).max(10000),
  view: z.object({ x: z.number(), y: z.number(), k: z.number() }),
  anchor: z
    .object({ cvsId: z.string(), params: z.object({ type: mediaType }).passthrough() })
    .nullable()
    .default(null),
});

export const projectSchema = z.object({ name: z.string().min(1).max(40), dot: z.string().max(20).optional() });

export const aestheticSchema = z.object({
  key: z.string().min(1).max(2000),
  kind: z.enum(['image', 'video', 'audio', 'web']),
  src: z.string().min(1).max(20_000_000),
  url: z.string().max(2000).optional(),
  t: z.string().max(120),
  note: z.string().max(500).optional(),
  tags: z.array(z.string().max(40)).max(10).default([]),
  from: z.string().max(60).optional(),
});

export const postSchema = z.object({
  ws: z.string(),
  title: z.string().max(120),
  body: z.string().max(20000),
  items: z.array(z.string()).max(40),
  platform: z.string().max(20),
  captions: z.record(z.string(), z.string().max(500)).optional(),
});

export const postCopySchema = z.object({
  platform: z.string().max(20),
  title: z.string().max(120).optional(),
  body: z.string().max(20000).optional(),
  images: z.array(z.object({ title: z.string().max(200), prompt: z.string().max(2000).optional(), caption: z.string().max(500).optional() })).max(40),
});

/* 临时测试：除了账号服务已开通的档位，也允许直接按点数下单（1 点 = ¥1）。
   这只是内测入口，正式上线前连同前端一起移除。 */
export const orderSchema = z
  .object({
    packId: z.string().min(1).max(64).optional(),
    points: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
    channel: z.enum(['huifu', 'wechat', 'alipay']),
    /** 幂等键：网络超时重试要复用同一个值；换档位 / 渠道时换新值 */
    idempotencyKey: z.string().min(8).max(100),
  })
  .refine((v) => (v.packId ? v.points == null : v.points != null), { message: 'packId 与 points 只能填一个' });

/* ---------------- Fast-SSO 注册 / 找回 ---------------- */

const identifier = z.string().min(3).max(200);

/* 2026-11-23 起账号服务强制条款同意：第一步带 acceptedTerms 与两个版本，第二步 consents 带 accepted。
   这里也强制为 true——没勾选就不该发出请求，而不是让它到平台再被 400 */
export const registerStartSchema = z.object({
  identifier,
  acceptedTerms: z.literal(true, { error: '请先勾选并同意服务条款与隐私政策' }),
  termsVersion: z.string().min(1).max(40),
  privacyVersion: z.string().min(1).max(40),
});

export const registerCompleteSchema = z.object({
  challengeId: z.string().min(1).max(100),
  identifier,
  code: z.string().regex(/^\d{6}$/, '验证码是 6 位数字'),
  password: z.string().min(10).max(128),
  displayName: z.string().max(40).optional(),
  consents: z.object({
    accepted: z.literal(true, { error: '请先勾选并同意服务条款与隐私政策' }),
    termsVersion: z.string().min(1).max(40),
    privacyVersion: z.string().min(1).max(40),
    marketing: z.boolean(),
  }),
});

export const forgotSchema = z.object({ identifier });

export const resetPasswordSchema = z.object({
  challengeId: z.string().min(1).max(100),
  identifier,
  code: z.string().regex(/^\d{6}$/, '验证码是 6 位数字'),
  newPassword: z.string().min(10).max(128),
});

const modelPicksSchema = z
  .object({
    text: z.string().max(200).optional(),
    image: z.string().max(200).optional(),
    video: z.string().max(200).optional(),
    audio: z.string().max(200).optional(),
  })
  .optional();

export const settingsSchema = z.object({
  cloud: z.object({ baseUrl: z.union([z.string().url().max(200), z.literal('')]) }).optional(),
  runner: z.object({ concurrency: z.number().int().min(1).max(8) }).optional(),
  direct: z
    .object({
      enabled: z.boolean().optional(),
      baseUrl: z.string().url().max(200).optional(),
      apiKey: z.string().min(8).max(300).optional(),
      clearKey: z.boolean().optional(),
    })
    .optional(),
  channel: z.enum(['cloud', 'direct']).optional(),
  models: z
    .object({
      cloud: modelPicksSchema.optional(),
      direct: modelPicksSchema.optional(),
    })
    .optional(),
  runtime: z
    .object({
      mode: z.enum(['desktop', 'web']).optional(),
      host: z.string().max(100).optional(),
      port: z.number().int().min(1024).max(65535).optional(),
      lan: z.boolean().optional(),
      token: z.string().min(6).max(100).optional(),
      clearToken: z.boolean().optional(),
    })
    .optional(),
});

export const optimizeSchema = z.object({ type: mediaType, prompt: z.string().min(1).max(4000) });

export const agentSchema = z.object({
  mainType: mediaType,
  facts: z.array(z.string().max(500)).max(30),
  prompts: z.array(z.string().max(2000)).max(20),
  nodeTexts: z.array(z.string().max(500)).max(30),
  draft: z.string().max(2000),
});

export const keySchema = z.object({ name: z.string().min(1).max(40).optional(), channel: z.enum(['cloud', 'direct']).optional() });
export const keyPatchSchema = z.object({ on: z.boolean().optional(), name: z.string().min(1).max(40).optional() });

/** 把本地上传的文件登记成产出，之后就能走裁切 / 取帧 / 编辑这些要「产出」的流程 */
export const localResultSchema = z.object({
  src: z.string().regex(/^\/files\/(uploads|media)\//),
  ws: z.string(),
  type: mediaType,
  title: z.string().max(120),
  ratio: z.string().max(10).optional(),
  dur: z.number().min(0).max(36000).optional(),
});

export const videoFrameSchema = z.object({ sourceId: z.string(), t: z.number().min(0).max(36000) });

export const snapshotSchema = z.object({ ws: z.string(), name: z.string().min(1).max(60), auto: z.boolean().optional() });
export const annotationsSchema = z.record(
  z.string().max(64),
  z.array(z.object({ id: z.number(), kind: z.enum(['box', 'brush', 'point']), x: z.number(), y: z.number(), w: z.number(), h: z.number(), pts: z.array(z.tuple([z.number(), z.number()])).max(2000).optional(), text: z.string().max(500) })).max(50),
);

export const linkBodySchema = z.object({ url: z.string().min(8).max(2000) });
export const linkDownloadSchema = z.object({ url: z.string().min(8).max(2000), ws: z.string(), title: z.string().max(120).optional() });
export const transcribeSchema = z.object({ sourceId: z.string(), language: z.string().max(8).optional() });

export const agentPlanSchema = z.object({
  goal: z.string().min(2).max(1000),
  facts: z.array(z.string().max(500)).max(30),
  prompts: z.array(z.string().max(2000)).max(20),
  nodeTexts: z.array(z.string().max(500)).max(30),
  items: z.array(z.object({ id: z.string().max(64), type: z.string().max(10), title: z.string().max(200) })).max(40),
});

export type SaveEdited = z.infer<typeof saveEditedSchema>;
