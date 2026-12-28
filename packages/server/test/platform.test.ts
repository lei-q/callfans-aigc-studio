import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Job } from '@aigc/shared';
import Jimp from 'jimp';
import { appIdOf, pickChatModel, PlatformCatalog, PlatformError, platformChat } from '../src/account/platform';
import { buildApp } from '../src/app';
import { Core } from '../src/core';
import { REF_MAX_EACH_BYTES, platformMediaModels, shrinkReference, videoSize } from '../src/providers/platform';
import type { RunContext } from '../src/providers/types';

/* 平台模型接入的契约测试：模型清单 → 换 key → 调网关。
   全部用本地 stub 的 fetch，不碰真实平台。 */

const cores: Core[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  while (cores.length) cores.pop()!.close();
});

const CATALOG = {
  object: 'list',
  data: [
    { id: 'claude-sonnet-5-anthropic', protocol: 'anthropic', mode: 'chat', pricing: { input_per_million: 0.01, output_per_million: 0.01 } },
    { id: 'glm-cheap', protocol: 'openai', mode: 'chat', pricing: { input_per_million: 0.1, output_per_million: 0.2 } },
    { id: 'deepseek-v4.1-flash-1017', protocol: 'openai', mode: 'chat', pricing: { input_per_million: 0.3, output_per_million: 1.2 } },
    { id: 'not-chat', protocol: 'openai', mode: 'embedding' },
    { id: 'gemini-3-pro-image-preview', protocol: 'openai', mode: 'image_generation', pricing: { input_per_million: 2, output_per_million: 12, per_image: 0.134 } },
    { id: 'veo-4-preview', protocol: 'openai', mode: 'video_generation', pricing: { input_per_million: 1, output_per_million: 5, per_video_second: 0.13, per_video_second_by_resolution: { '720p': 0.13 } } },
    { id: 'qwen-audio-3.0-tts-flash', protocol: 'openai', mode: 'audio_speech', pricing: { per_character: 0.000015 } },
    { id: 'qwen-audio-3.0-asr-flash', protocol: 'openai', mode: 'audio_transcription', pricing: { per_audio_second: 0.000035 } },
  ],
};

/** 清单请求：新接口走账号服务 /public/apps/models，老版本才回退到网关 /models */
const isCatalog = (u: string) => u.includes('/public/apps/models') || u.endsWith('/models');

/** 新清单接口（账号服务 /public/apps/models）的形状：{appId, data:[…]} */
const APP_CATALOG = { appId: 'aigc-studio', data: CATALOG.data };

function jsonRes(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function makeFssCore() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigc-platform-'));
  const core = await Core.create({
    dataDir,
    mode: 'web',
    desktop: false,
    version: 'test',
    memory: true,
    platformPollMs: 1,
    account: { provider: 'fastsso', apiBase: 'http://account.test/api/v1', gatewayBase: 'http://gw.test' },
  });
  cores.push(core);
  return core;
}

function fakeLogin(core: Core) {
  (core.accounts as unknown as { tokens: unknown }).tokens = {
    accessToken: 'at-test',
    refreshToken: 'rt-test',
    expiresAt: Date.now() + 3600_000,
  };
  core.accounts.profile = { id: 'u1', nickname: '测试', createdAt: Date.now() };
}

describe('模型清单与选择', () => {
  it('优先偏好模型，其次按标价取最便宜的 openai 对话模型', () => {
    expect(pickChatModel(CATALOG.data as never)).toBe('deepseek-v4.1-flash-1017');
    const noPreferred = CATALOG.data.filter((m) => m.id !== 'deepseek-v4.1-flash-1017');
    expect(pickChatModel(noPreferred as never)).toBe('glm-cheap');
    expect(pickChatModel([{ id: 'only-anthropic', protocol: 'anthropic', mode: 'chat' }])).toBeNull();
  });

  it('清单缓存 60 秒，同一个 clientId 只拉一次', async () => {
    const fetchMock = vi.fn(async () => jsonRes(200, APP_CATALOG));
    vi.stubGlobal('fetch', fetchMock);
    const cat = new PlatformCatalog(() => ({ gatewayBase: 'http://gw.test', apiBase: 'http://account.test/api/v1', clientId: 'aigc-callfans' }) as never);
    await cat.models();
    await cat.models();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await cat.models(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    /* 请求的是账号服务的按应用清单，且带上 clientId */
    const url = String((fetchMock.mock.calls[0] as unknown[])[0]);
    expect(url).toBe('http://account.test/api/v1/public/apps/models?clientId=aigc-callfans');
  });

  it('用户选的文本模型优先于默认偏好；summary 翻成界面用的字段', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonRes(200, APP_CATALOG)));
    const cat = new PlatformCatalog(() => ({ gatewayBase: 'http://gw.test/', apiBase: 'http://account.test/api/v1', clientId: 'aigc-callfans' }) as never);
    const sum = await cat.summary();
    expect(sum.gatewayBase).toBe('http://gw.test');
    /* 界面据此说明「清单来自本应用目录」 */
    expect(sum.appId).toBe('aigc-studio');
    expect(sum.catalogUrl).toContain('/public/apps/models?clientId=aigc-callfans');
    expect(sum.models.find((m) => m.id === 'glm-cheap')).toMatchObject({
      protocol: 'openai',
      mode: 'chat',
      inputPerMillion: 0.1,
      outputPerMillion: 0.2,
    });
    expect(pickChatModel(sum.models as never, 'glm-cheap')).toBe('glm-cheap');
    /* 媒体模型把按张 / 按秒的价格一起带出来，价目表才能照清单展示 */
    expect(sum.models.find((m) => m.id === 'gemini-3-pro-image-preview')).toMatchObject({ perImage: 0.134 });
    expect(sum.models.find((m) => m.id === 'veo-4-preview')).toMatchObject({ perVideoSecond: 0.13, perVideoSecondByResolution: { '720p': 0.13 } });
    expect(sum.models.find((m) => m.id === 'qwen-audio-3.0-tts-flash')).toMatchObject({ perCharacter: 0.000015 });
    expect(sum.models.find((m) => m.id === 'qwen-audio-3.0-asr-flash')).toMatchObject({ perAudioSecond: 0.000035 });
    /* 选了个清单里没有的模型：退回自动挑 */
    expect(pickChatModel(sum.models as never, 'gone-model')).toBe('deepseek-v4.1-flash-1017');
  });
});

describe('折扣字段', () => {
  it('discount_rate 原样映射成 discountRate；缺失或不合理的值是 null，不编数字', async () => {
    const body = {
      appId: 'aigc-studio',
      data: [
        { id: 'img-a', mode: 'image_generation', pricing: { per_image: 0.04, discount_rate: 0.8 } },
        { id: 'img-b', mode: 'image_generation', pricing: { per_image: 0.04 } },
        { id: 'img-c', mode: 'image_generation', pricing: { per_image: 0.04, discount_rate: 8 } },
        { id: 'img-d', mode: 'image_generation', pricing: { per_image: 0.04, discount_rate: 0 } },
        { id: 'img-e', mode: 'image_generation', pricing: { per_image: 0.04, discount_rate: '0.5' } },
      ],
    };
    vi.stubGlobal('fetch', vi.fn(async () => jsonRes(200, body)));
    const cat = new PlatformCatalog(() => ({ gatewayBase: 'http://gw.test', apiBase: 'http://account.test/api/v1', clientId: 'aigc-callfans' }) as never);
    const sum = await cat.summary();
    const rate = (id: string) => sum.models.find((m) => m.id === id)?.discountRate;
    expect(rate('img-a')).toBe(0.8);
    expect(rate('img-b')).toBeNull();
    expect(rate('img-c')).toBeNull();
    expect(rate('img-d')).toBeNull();
    expect(rate('img-e')).toBeNull();
    /* 折前标价不被折扣改动 */
    expect(sum.models.find((m) => m.id === 'img-a')?.perImage).toBe(0.04);
  });
});

describe('模型清单接口（账号服务 /public/apps/models）', () => {
  const mk = (reply: unknown, status = 200) => {
    const fetchMock = vi.fn(async () => jsonRes(status, reply));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };
  const cat = () =>
    new PlatformCatalog(() => ({ gatewayBase: 'http://gw.test', apiBase: 'http://account.test/api/v1', clientId: 'aigc-callfans' }) as never);

  it('认新接口的 {appId, data} 形状，并记下 appId', async () => {
    mk(APP_CATALOG);
    const models = await cat().models();
    expect(models.map((m) => m.id)).toContain('gemini-3-pro-image-preview');
    const sum = await cat().summary();
    expect(sum.appId).toBe('aigc-studio');
  });

  it('clientId 没登记（404 + code）：如实报错，不悄悄退回旧清单', async () => {
    const fetchMock = mk({ status: 404, code: 'app_client_not_found', message: '客户端未登记为应用：nope' }, 404);
    const err = await cat().models().catch((e) => e);
    expect(err).toBeInstanceOf(PlatformError);
    expect(err.status).toBe(404);
    expect(err.message).toContain('没有登记');
    /* 只打了一次：没有回退去拉网关全量清单 */
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('应用停用（403）：提示到平台启用，而不是「稍后重试」', async () => {
    mk({ status: 403, code: 'app_disabled', message: '应用已停用' }, 403);
    const err = await cat().models().catch((e) => e);
    expect(err.status).toBe(403);
    expect(err.message).toContain('已停用');
  });

  it('老账号服务没有这个端点（404 无 code）时，退回网关全量清单', async () => {
    const fetchMock = vi.fn(async (url: string) =>
      String(url).includes('/public/apps/models') ? jsonRes(404, { status: 404, error: 'Not Found' }) : jsonRes(200, CATALOG),
    );
    vi.stubGlobal('fetch', fetchMock);
    const models = await cat().models();
    expect(models).toHaveLength(CATALOG.data.length);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toBe('http://gw.test/models');
  });

  it('data 不是数组时算格式错误，不当成「没有模型」', async () => {
    mk({ appId: 'aigc-studio', data: 'oops' });
    await expect(cat().models()).rejects.toThrow('格式不对');
  });
});

describe('「模型与价格」的渠道设置', () => {
  it('保存辅助模型；只填 Key 就自动启用自定义渠道；清单接口返回平台模型', async () => {
    const core = await makeFssCore();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => (isCatalog(String(url)) ? jsonRes(200, CATALOG) : jsonRes(200, { data: [] }))),
    );
    const app = await buildApp(core);
    const h = { host: 'localhost', 'x-aigc-client': '1' };

    const patch = await app.inject({ method: 'PATCH', url: '/api/settings', headers: h, payload: { models: { cloud: { text: ' glm-cheap ' } } } });
    expect(patch.statusCode).toBe(200);
    expect(core.store.settings.models.cloud.text).toBe('glm-cheap');

    const cat = await app.inject({ method: 'GET', url: '/api/platform/models', headers: h });
    expect(cat.statusCode).toBe(200);
    expect(cat.json()).toMatchObject({ gatewayBase: 'http://gw.test' });
    expect(cat.json().models).toHaveLength(CATALOG.data.length);

    /* 没有单独的开关：存了 Key 就是启用 */
    const key = await app.inject({ method: 'PATCH', url: '/api/settings', headers: h, payload: { direct: { apiKey: 'sk-tc-test' } } });
    expect(key.statusCode).toBe(200);
    expect(core.store.settings.direct.enabled).toBe(true);
    expect(key.json().settings.direct).toMatchObject({ enabled: true, hasKey: true });

    /* 清掉 Key 同时关闭自定义渠道 */
    const clear = await app.inject({ method: 'PATCH', url: '/api/settings', headers: h, payload: { direct: { clearKey: true } } });
    expect(clear.json().settings.direct).toMatchObject({ enabled: false, hasKey: false });
  });
});

describe('网关调用', () => {
  it('上游 400 被网关包成 503 时，仍按参数错误解释', async () => {
    /* 真实报文：图像接口的上游拒绝 size，网关按「上游调用失败」回 503，
       上游原文里带着 400 与可照着改的说明。 */
    const body = {
      error: {
        message:
          'litellm.BadRequestError: OpenAIException - {"error":{"code":"invalid_value","message":"Invalid size \'1080x608\'. Width and height must both be divisible by 16.","param":"$","type":"invalid_request_error","upstream":{"http_status":400}}}',
        type: 'bad_request_error',
        code: '503',
      },
    };
    vi.stubGlobal('fetch', vi.fn(async () => jsonRes(503, body)));
    const err = await platformChat({ baseUrl: 'http://gw.test', key: 'sk-x', model: 'm', messages: [{ role: 'user', content: 'hi' }] })
      .then(() => null, (e: Error) => e);

    if (!err) throw new Error('应该抛错');
    expect(err).toMatchObject({ status: 503, upstreamStatus: 400 });
    /* 不能再说成「服务暂时不可用」——用户重试同一个请求只会继续失败 */
    expect(err.message).toContain('模型请求不合法');
    expect(err.message).toContain('divisible by 16');
  });

  it('真正的 5xx（没有上游 4xx）仍按服务故障解释', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonRes(503, { error: { message: 'upstream timed out' } })));
    await expect(platformChat({ baseUrl: 'http://gw.test', key: 'sk-x', model: 'm', messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(
      '暂时不可用',
    );
  });

  it('把 422 讲成积分不足，401 讲成密钥失效', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonRes(422, { error: { message: 'Budget has been exceeded' } })));
    await expect(platformChat({ baseUrl: 'http://gw.test', key: 'sk-x', model: 'm', messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(
      '积分不足',
    );
    vi.stubGlobal('fetch', vi.fn(async () => jsonRes(401, { error: { message: 'bad key' } })));
    await expect(platformChat({ baseUrl: 'http://gw.test', key: 'sk-x', model: 'm', messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(
      '密钥已失效',
    );
  });
});

describe('2026-11-23 接入变更：条款同意、统一 Key、来源标识、3:4、多张', () => {
  const ctxOf = (saved: string[] = []): RunContext => ({
    signal: new AbortController().signal,
    progress: () => {},
    save: async (_b, mime) => {
      saved.push(mime);
      return { src: `/files/media/${saved.length}.png`, mime };
    },
    resolveRef: async () => null,
    setUpstream: () => {},
  });
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');

  it('注册第一步带 acceptedTerms + 两个版本；第二步 consents.accepted 与 X-Client-Id', async () => {
    const core = await makeFssCore();
    const seen: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        seen.push({ url: String(url), headers: (init?.headers || {}) as Record<string, string>, body: JSON.parse(String(init?.body || '{}')) });
        return jsonRes(200, { challengeId: 'c1', channel: 'phone', maskedIdentifier: '138****8000', expiresAt: 'x', resendAfterSeconds: 60 });
      }),
    );
    await core.accounts.registerStart({ identifier: '13800138000', acceptedTerms: true, termsVersion: '2026-10-01', privacyVersion: '2026-10-01' });
    expect(seen[0].url).toBe('http://account.test/api/v1/public/consumer/registrations');
    expect(seen[0].body).toEqual({ identifier: '13800138000', acceptedTerms: true, termsVersion: '2026-10-01', privacyVersion: '2026-10-01' });
    await core.accounts.registerComplete({
      challengeId: 'c1', identifier: '13800138000', code: '123456', password: 'Aa1!aaaaaaaa',
      consents: { accepted: true, termsVersion: '2026-10-01', privacyVersion: '2026-10-01', marketing: false },
    });
    expect(seen[1].url).toContain('/registrations/complete');
    expect((seen[1].body.consents as Record<string, unknown>).accepted).toBe(true);
    expect(seen[1].headers['X-Client-Id']).toBe(core.store.settings.account.clientId);
  });

  it('本机接口：没勾选（acceptedTerms / accepted 不是 true）直接 400，不会发给平台', async () => {
    const { registerStartSchema, registerCompleteSchema } = await import('../src/schemas');
    const start = { identifier: '13800138000', termsVersion: 'v', privacyVersion: 'v' };
    expect(registerStartSchema.safeParse(start).success).toBe(false);
    expect(registerStartSchema.safeParse({ ...start, acceptedTerms: false }).success).toBe(false);
    expect(registerStartSchema.safeParse({ ...start, acceptedTerms: true }).success).toBe(true);
    const done = { challengeId: 'c', identifier: '13800138000', code: '123456', password: 'Aa1!aaaaaaaa', consents: { termsVersion: 'v', privacyVersion: 'v', marketing: false } };
    expect(registerCompleteSchema.safeParse(done).success).toBe(false);
    expect(registerCompleteSchema.safeParse({ ...done, consents: { ...done.consents, accepted: true } }).success).toBe(true);
  });

  it('统一 Key：个人账号取 Key 不带 deviceId / recover；企业员工仍按设备带', async () => {
    for (const mode of ['consumer', 'enterprise'] as const) {
      const core = await makeFssCore();
      fakeLogin(core);
      (core.accounts as unknown as { mode: string }).mode = mode;
      const bodies: unknown[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
          if (String(url).endsWith('/app/llm-keys')) {
            bodies.push(JSON.parse(String(init?.body)));
            return jsonRes(200, { key: 'sk-unified', keyId: 'k1', expiresAt: null, appId: 'aigc-studio' });
          }
          return jsonRes(404, {});
        }),
      );
      expect(await core.accounts.llmKey()).toBe('sk-unified');
      if (mode === 'consumer') expect(bodies[0]).toEqual({});
      else expect(bodies[0]).toMatchObject({ recover: false, deviceId: expect.any(String) });
    }
  });

  it('旧 Key 迁移：个人账号本机留着老的按应用 Key，换成统一主 Key；换失败继续用旧的', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    (core.accounts as unknown as { mode: string }).mode = 'consumer';
    const uid = (core.accounts as unknown as { profile: { id: string } }).profile.id;
    core.store.setLlmKey(uid, core.secrets.encrypt('sk-legacy'));
    let calls = 0;
    let fail = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).endsWith('/app/llm-keys')) {
          calls++;
          return fail ? jsonRes(503, { message: 'down' }) : jsonRes(200, { key: 'sk-unified', keyId: 'k1', expiresAt: null });
        }
        return jsonRes(404, {});
      }),
    );
    expect(await core.accounts.llmKey()).toBe('sk-legacy');
    expect(calls).toBe(1);
    fail = false;
    expect(await core.accounts.llmKey()).toBe('sk-unified');
    expect(core.store.llmKeyIsUnified(uid)).toBe(true);
    expect(await core.accounts.llmKey()).toBe('sk-unified');
    expect(calls).toBe(2);
  });

  it('来源标识只发合规值（^[a-z0-9-]{1,64}$），否则回落 aigc-studio', () => {
    expect(appIdOf('loop')).toBe('loop');
    expect(appIdOf('AIGC Studio')).toBe('aigc-studio');
    expect(appIdOf('x_y')).toBe('aigc-studio');
    expect(appIdOf('a'.repeat(65))).toBe('aigc-studio');
    expect(appIdOf(null)).toBe('aigc-studio');
  });

  it('调网关都带 X-OneCloud-App：生成走 gatewayFetch、对话走 platformChat', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    const headers: Record<string, string>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        if (isCatalog(u)) return jsonRes(200, CATALOG);
        if (u.endsWith('/app/llm-keys')) return jsonRes(200, { key: 'sk-test', keyId: 'k1', expiresAt: null });
        headers.push((init?.headers || {}) as Record<string, string>);
        if (u.endsWith('/v1/images/generations')) return jsonRes(200, { data: [{ b64_json: PNG, media_type: 'image/png' }] });
        return jsonRes(200, { choices: [{ message: { content: 'ok' } }] });
      }),
    );
    const model = platformMediaModels(CATALOG.data as never).find((m) => m.type === 'image')!;
    await core.platformMedia.run({ id: 'j', name: 't', type: 'image', ws: 'w', model: model.id, prompt: 'p', refs: [], ratio: '1:1', count: 1, res: '2k', cost: 0, status: 'running', createdAt: 0, results: [] }, model, ctxOf());
    await core.accounts.chat('glm-cheap', [{ role: 'user', content: 'hi' }]);
    expect(headers).toHaveLength(2);
    for (const h of headers) expect(h['X-OneCloud-App']).toBe('aigc-studio');
  });

  it('3:4：算出的尺寸比例对、宽高都是 16 的倍数，并随 size 发给上游', async () => {
    const { imageSizeOf, RATIOS } = await import('@aigc/shared');
    expect(RATIOS).toContain('3:4');
    for (const res of ['1080p', '2k', '4k'] as const) {
      const [w, h] = imageSizeOf('3:4', res)!.split('x').map(Number);
      expect(w % 16).toBe(0);
      expect(h % 16).toBe(0);
      expect(Math.abs(w / h - 0.75)).toBeLessThan(0.015);
    }
    const core = await makeFssCore();
    fakeLogin(core);
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        if (isCatalog(u)) return jsonRes(200, CATALOG);
        if (u.endsWith('/app/llm-keys')) return jsonRes(200, { key: 'sk-test', keyId: 'k1', expiresAt: null });
        bodies.push(JSON.parse(String(init?.body)));
        return jsonRes(200, { data: [{ b64_json: PNG, media_type: 'image/png' }] });
      }),
    );
    const model = platformMediaModels(CATALOG.data as never).find((m) => m.type === 'image')!;
    await core.platformMedia.run({ id: 'j', name: 't', type: 'image', ws: 'w', model: model.id, prompt: 'p', refs: [], ratio: '3:4', count: 1, res: '2k', cost: 0, status: 'running', createdAt: 0, results: [] }, model, ctxOf());
    expect(bodies[0].size).toBe(imageSizeOf('3:4', '2k'));
    expect(String(bodies[0].prompt)).toContain('画幅 3:4');
  });

  it('gpt-image-2.6-sunburst-c 一次要多张：-c 模型一次最多 2 张，要 3 张拆成两次请求，3 张全部落盘', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    const catalog = { appId: 'aigc-studio', data: [{ id: 'gpt-image-2.6-sunburst-c', protocol: 'openai', mode: 'image_generation', pricing: { per_image: 0.04 } }] };
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        if (isCatalog(u)) return jsonRes(200, catalog);
        if (u.endsWith('/app/llm-keys')) return jsonRes(200, { key: 'sk-test', keyId: 'k1', expiresAt: null });
        const body = JSON.parse(String(init?.body));
        calls.push({ url: u, body });
        return jsonRes(200, { data: Array.from({ length: body.n }, () => ({ b64_json: PNG, media_type: 'image/png' })) });
      }),
    );
    const model = platformMediaModels(catalog.data as never)[0];
    const saved: string[] = [];
    const out = await core.platformMedia.run({ id: 'j', name: 't', type: 'image', ws: 'w', model: model.id, prompt: '海报', refs: [], ratio: '3:4', count: 3, res: '2k', cost: 0, status: 'running', createdAt: 0, results: [] }, model, ctxOf(saved));
    /* -c 模型一次最多稳定回 2 张：要 3 张拆成 n=2 + n=1 两次请求 */
    expect(calls.map((c) => (c.body as { n: number }).n).sort()).toEqual([1, 2]);
    expect(calls[0].body).toMatchObject({ model: 'gpt-image-2.6-sunburst-c' });
    expect(out).toHaveLength(3);
    expect(saved).toHaveLength(3);
  });

  const imageRun = async (modelId: string, count: number, onCall: (body: Record<string, unknown>, form: FormData | null) => Response, withRef = false) => {
    const core = await makeFssCore();
    fakeLogin(core);
    const catalog = { appId: 'aigc-studio', data: [{ id: modelId, protocol: 'openai', mode: 'image_generation', pricing: { per_image: 0.04 } }] };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        if (isCatalog(u)) return jsonRes(200, catalog);
        if (u.endsWith('/app/llm-keys')) return jsonRes(200, { key: 'sk-test', keyId: 'k1', expiresAt: null });
        if (init?.body instanceof FormData || (init?.body && typeof init.body === 'object' && 'getAll' in (init.body as object))) {
          const f = init.body as unknown as FormData;
          return onCall({ n: Number(f.get('n')) }, f);
        }
        return onCall(JSON.parse(String(init?.body)), null);
      }),
    );
    const model = platformMediaModels(catalog.data as never)[0];
    const ctx = ctxOf([]);
    const png = `data:image/png;base64,${PNG}`;
    const job = { id: 'j', name: 't', type: 'image' as const, ws: 'w', model: model.id, prompt: 'p', refs: withRef ? [{ src: 'x', kind: 'image' as const }] : [], ratio: '1:1', count, res: '2k' as const, cost: 0, status: 'running' as const, createdAt: 0, results: [] };
    void png;
    return core.platformMedia.run(job as never, model, { ...ctx, resolveRef: async () => (withRef ? { dataUrl: png, mime: 'image/png' } : null) } as never);
  };
  const imgs = (n: number) => jsonRes(200, { data: Array.from({ length: n }, () => ({ b64_json: PNG, media_type: 'image/png' })) });

  it('sunburst-c 要 4 张：上游每次只肯回 2 张，拆成两次请求后凑齐 4 张（回归：原来只出 2 张）', async () => {
    const ns: number[] = [];
    const out = await imageRun('gpt-image-2.5-sunburst-c', 4, (b) => {
      ns.push(b.n as number);
      return imgs(Math.min(2, b.n as number));
    });
    expect(ns).toEqual([2, 2]);
    expect(out).toHaveLength(4);
  });

  it('非 -c 模型带参考图：编辑接口不认 n>1，一张一次', async () => {
    const ns: number[] = [];
    const out = await imageRun('gpt-image-2.5-flare', 3, (b) => {
      ns.push(b.n as number);
      return imgs(1);
    }, true);
    expect(ns).toEqual([1, 1, 1]);
    expect(out).toHaveLength(3);
  });

  it('非 -c 模型文生图：一次要齐；网关明确拒绝 n 时退化成逐张', async () => {
    const ns: number[] = [];
    const out = await imageRun('gpt-image-2.5-flare', 3, (b) => {
      ns.push(b.n as number);
      if ((b.n as number) > 1) return jsonRes(400, { error: { message: 'Image request parameter is not supported for this model or operation: n' } });
      return imgs(1);
    });
    expect(ns).toEqual([3, 1, 1, 1]);
    expect(out).toHaveLength(3);
  });

  it('拆成多次时一次失败不丢已拿到的图；全部失败才报错', async () => {
    let call = 0;
    const out = await imageRun('gpt-image-2-c', 4, () => (++call === 1 ? imgs(2) : jsonRes(429, { error: { message: 'image_capacity_exceeded' } })));
    expect(out).toHaveLength(2);
    await expect(imageRun('gpt-image-2-c', 4, () => jsonRes(429, { error: { message: 'image_capacity_exceeded' } }))).rejects.toThrow();
  });

  it('要 3 张只回 1 张：任务照常成功，完成通知里说清楚少了几张', async () => {
    const core = await makeFssCore();
    const notes: string[] = [];
    core.events.on((e) => e.type === 'notice' && notes.push(`${e.title} ${e.desc}`));
    const job = { id: 'j-short', name: '海报', type: 'image' as const, ws: core.store.projects.all()[0].id, model: 'm', prompt: 'p', refs: [], ratio: '1:1', count: 3, res: '2k' as const, cost: 0, status: 'running' as const, createdAt: 0, results: [] };
    core.store.jobs.put(job as never);
    (core.runner as unknown as { finish: (j: unknown, o: unknown[]) => void }).finish(job, [{ src: '/files/media/a.png', thumb: '/files/media/a.png', mime: 'image/png' }]);
    expect(core.store.jobs.get('j-short')?.status).toBe('succeeded');
    expect(notes.join('\n')).toContain('请求 3 张，实际 1 张');
    expect(core.store.jobs.get('j-short')?.outputNote).toBeTruthy();
    expect(core.store.board(job.ws).items).toHaveLength(1);
  });
});

describe('平台媒体模型与生成', () => {
  it('清单里的 image_generation / video_generation / audio_speech 变成可生成的模型，转写、聊天与 embedding 不混进来', () => {
    const models = platformMediaModels(CATALOG.data as never);
    expect(models.map((m) => [m.id, m.type, m.upstream, m.usageBilling])).toEqual([
      ['cloud:gemini-3-pro-image-preview', 'image', 'gemini-3-pro-image-preview', true],
      ['cloud:veo-4-preview', 'video', 'veo-4-preview', true],
      ['cloud:qwen-audio-3.0-tts-flash', 'audio', 'qwen-audio-3.0-tts-flash', true],
    ]);
    expect(models.find((m) => m.type === 'audio')?.uses).toEqual(['tts']);
    /* 时长由用户自定义，不再声明平台没公布的下限 */
    expect(models.find((m) => m.id === 'cloud:veo-4-preview')).toMatchObject({ videoRes: ['720p'] });
    expect(models.find((m) => m.id === 'cloud:veo-4-preview')!.minDur).toBeUndefined();
    expect(videoSize('16:9', '720p')).toBe('1280x720');
    expect(videoSize('9:16', '1080p')).toBe('1080x1920');
    /* 竖版短边按档位取，长边按画幅推——画幅只由 ratio 决定 */
    expect(videoSize('9:16', '768p')).toBe('768x1366');
    expect(videoSize('9:16', '2k')).toBe('1440x2560');
  });

  it('图片：POST /v1/images/generations，b64_json 落盘，只请求一次', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    const calls: { url: string; auth?: string; body?: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        calls.push({ url: u, auth: (init?.headers as Record<string, string> | undefined)?.Authorization, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (isCatalog(u)) return jsonRes(200, CATALOG);
        if (u.endsWith('/app/llm-keys')) return jsonRes(200, { key: 'sk-test', keyId: 'k1', expiresAt: null });
        if (u.endsWith('/v1/images/generations')) {
          return jsonRes(200, { data: [{ b64_json: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'), media_type: 'image/png' }] });
        }
        return jsonRes(404, { error: { message: 'unexpected' } });
      }),
    );
    const model = platformMediaModels(CATALOG.data as never).find((m) => m.type === 'image')!;
    const job = {
      id: 'j1', name: 't', type: 'image' as const, ws: 'w1', model: model.id, prompt: '一杯咖啡', refs: [],
      ratio: '1:1', count: 1, res: '2k' as const, cost: 0, status: 'running' as const, createdAt: 0, results: [],
    };
    const saved: string[] = [];
    const ctx: RunContext = {
      signal: new AbortController().signal,
      progress: () => {},
      save: async (_buf, mime) => {
        saved.push(mime);
        return { src: '/files/media/x.png', mime };
      },
      resolveRef: async () => null,
      setUpstream: () => {},
    };
    const out = await core.platformMedia.run(job, model, ctx);
    expect(out).toHaveLength(1);
    expect(saved).toEqual(['image/png']);
    const req = calls.filter((c) => c.url.endsWith('/v1/images/generations'));
    expect(req).toHaveLength(1);
    expect(req[0].auth).toBe('Bearer sk-test');
    expect(req[0].body).toMatchObject({ model: 'gemini-3-pro-image-preview', n: 1 });
    expect(req[0].body).not.toHaveProperty('response_format');
    /* size 是真实接口字段：比例 + 档位算出的像素，宽高都必须能被 16 整除 */
    expect(req[0].body!.size).toBe('2048x2048');
  });

  it('图片：size 的宽高都能被 16 整除（上游会拒绝 1080x608 这类尺寸）', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        if (isCatalog(u)) return jsonRes(200, CATALOG);
        if (u.endsWith('/app/llm-keys')) return jsonRes(200, { key: 'sk-test', keyId: 'k1', expiresAt: null });
        if (u.endsWith('/v1/images/generations')) {
          bodies.push(JSON.parse(String(init?.body)));
          return jsonRes(200, { data: [{ b64_json: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'), media_type: 'image/png' }] });
        }
        return jsonRes(404, { error: { message: 'unexpected' } });
      }),
    );
    const model = platformMediaModels(CATALOG.data as never).find((m) => m.type === 'image')!;
    const ctx: RunContext = {
      signal: new AbortController().signal,
      progress: () => {},
      save: async (_buf, mime) => ({ src: '/x', mime }),
      resolveRef: async () => null,
      setUpstream: () => {},
    };
    for (const [ratio, res] of [['16:9', '1080p'], ['9:16', '1080p'], ['4:5', '4k']] as const) {
      const job = {
        id: `j-${ratio}`, name: 't', type: 'image' as const, ws: 'w1', model: model.id, prompt: '海报', refs: [],
        ratio, count: 1, res, cost: 0, status: 'running' as const, createdAt: 0, results: [],
      };
      await core.platformMedia.run(job, model, ctx);
      const size = String(bodies[bodies.length - 1].size);
      const [w, h] = size.split('x').map(Number);
      expect(w % 16, `${ratio} ${res} 宽：${size}`).toBe(0);
      expect(h % 16, `${ratio} ${res} 高：${size}`).toBe(0);
      expect(size).not.toBe('1080x608');
      expect(size).not.toBe('608x1080');
    }
  });

  it('图片：网关 / 代理在生成完成前切断请求（504）：报出现场和日志 ID，提示先核对再重试，且只提交一次', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    let n = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = String(url);
        if (isCatalog(u)) return jsonRes(200, CATALOG);
        if (u.endsWith('/app/llm-keys')) return jsonRes(200, { key: 'sk-test', keyId: 'k1', expiresAt: null });
        if (u.endsWith('/v1/images/generations')) {
          n += 1;
          return new Response('<html><head><title>504 Gateway Time-out</title></head><body><center><h1>504 Gateway Time-out</h1></center><hr><center>nginx</center></body></html>', {
            status: 504,
            headers: { 'content-type': 'text/html', server: 'nginx', 'x-litellm-call-id': '67e85875-cca5-4181-a50e-3ca4efa1c6d3' },
          });
        }
        return jsonRes(404, { error: { message: 'unexpected' } });
      }),
    );
    const model = platformMediaModels(CATALOG.data as never).find((m) => m.type === 'image')!;
    const job = { id: 'j-cut', name: 't', type: 'image' as const, ws: 'w1', model: model.id, prompt: '海报', refs: [], ratio: '1:1', count: 1, res: '2k' as const, cost: 0, status: 'running' as const, createdAt: 0, results: [] };
    const ctx: RunContext = { signal: new AbortController().signal, progress: () => {}, save: async (_b, mime) => ({ src: '/x', mime }), resolveRef: async () => null, setUpstream: () => {} };
    const err = await core.platformMedia.run(job, model, ctx).then(() => null, (e: { code: string; reason?: string; message?: string; fix?: string }) => e);
    expect(err).toMatchObject({ code: 'E-NET-05' });
    const text = `${err!.reason ?? ''}${err!.message ?? ''}`;
    expect(text).toContain('可能已经生成完毕并计费');
    expect(text).toContain('HTTP 504');
    expect(text).toContain('日志 ID 67e85875-cca5-4181-a50e-3ca4efa1c6d3');
    expect(text).toContain('nginx');
    expect(err!.fix).toContain('先别重复提交');
    expect(n).toBe(1); /* 绝不自动重发：重发会再计一次费 */
  });

  it('traceOf：Cloudflare 524 与 LiteLLM 日志 ID', async () => {
    const { traceOf } = await import('../src/account/platform');
    const res = new Response('error code: 524', { status: 524, headers: { 'cf-ray': 'abc123-HKG', 'x-request-id': 'req-1' } });
    expect(traceOf(res, 101_400)).toBe('HTTP 524 · 等了 101s · 经过 Cloudflare（abc123-HKG） · 日志 ID req-1');
  });

  it('图片：网关明确不认识 size 时，去掉它重发一次；超时之类绝不重发', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    let n = 0;
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        if (isCatalog(u)) return jsonRes(200, CATALOG);
        if (u.endsWith('/app/llm-keys')) return jsonRes(200, { key: 'sk-test', keyId: 'k1', expiresAt: null });
        if (u.endsWith('/v1/images/generations')) {
          bodies.push(JSON.parse(String(init?.body)));
          n += 1;
          /* 第一次点名 size 不支持；第二次（不带 size）正常返回 */
          if (n === 1) return jsonRes(400, { error: { message: "UnsupportedParamsError: unsupported parameter 'size'", code: 'invalid_request_error' } });
          return jsonRes(200, { data: [{ b64_json: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'), media_type: 'image/png' }] });
        }
        return jsonRes(404, { error: { message: 'unexpected' } });
      }),
    );
    const model = platformMediaModels(CATALOG.data as never).find((m) => m.type === 'image')!;
    const job = {
      id: 'j-fallback', name: 't', type: 'image' as const, ws: 'w1', model: model.id, prompt: '海报', refs: [],
      ratio: '1:1', count: 1, res: '2k' as const, cost: 0, status: 'running' as const, createdAt: 0, results: [],
    };
    const ctx: RunContext = {
      signal: new AbortController().signal,
      progress: () => {},
      save: async (_buf, mime) => ({ src: '/x', mime }),
      resolveRef: async () => null,
      setUpstream: () => {},
    };
    const out = await core.platformMedia.run(job, model, ctx);
    expect(out).toHaveLength(1);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toHaveProperty('size');
    expect(bodies[1]).not.toHaveProperty('size');
  });

  it('图片：有参考素材时走 /v1/images/edits，multipart 上传 image[]，不退化成文生图', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    const calls: { url: string; form?: FormData }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        calls.push({ url: u, form: init?.body instanceof FormData ? init.body : undefined });
        if (isCatalog(u)) return jsonRes(200, CATALOG);
        if (u.endsWith('/app/llm-keys')) return jsonRes(200, { key: 'sk-test', keyId: 'k1', expiresAt: null });
        if (u.endsWith('/v1/images/edits')) {
          return jsonRes(200, { data: [{ b64_json: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') }] });
        }
        return jsonRes(404, { error: { message: 'unexpected' } });
      }),
    );
    const model = platformMediaModels(CATALOG.data as never).find((m) => m.type === 'image')!;
    const job = {
      id: 'j5', name: 't', type: 'image' as const, ws: 'w1', model: model.id, prompt: '保留主体，把背景改成雪山', refs: [
        { src: '/files/uploads/a.png', w: 0.6 },
        { src: '/files/uploads/b.png', w: 0.4 },
      ],
      ratio: '1:1', count: 2, res: '2k' as const, cost: 0, status: 'running' as const, createdAt: 0, results: [],
    };
    const saved: string[] = [];
    const ctx: RunContext = {
      signal: new AbortController().signal,
      progress: () => {},
      save: async (_buf, mime) => {
        saved.push(mime);
        return { src: '/files/media/e.png', mime };
      },
      resolveRef: async (src) => ({ dataUrl: `data:image/png;base64,${Buffer.from(`img:${src}`).toString('base64')}`, mime: 'image/png' }),
      setUpstream: () => {},
    };
    const out = await core.platformMedia.run(job, model, ctx);
    /* 非 -c 模型的编辑接口不认 n>1（gemini-3-pro 直接 400）：要 2 张就一张一次，发两次 */
    expect(out).toHaveLength(2);
    expect(saved).toEqual(['image/png', 'image/png']);
    const edits = calls.filter((c) => c.url.endsWith('/v1/images/edits'));
    expect(edits).toHaveLength(2);
    const edit = edits[0];
    expect(edit.form).toBeTruthy();
    expect(edit.form!.get('model')).toBe('gemini-3-pro-image-preview');
    expect(edit.form!.get('n')).toBe('1');
    expect(String(edit.form!.get('prompt'))).toContain('保留主体');
    expect(String(edit.form!.get('prompt'))).toContain('画幅 1:1');
    const files = edit.form!.getAll('image[]');
    expect(files).toHaveLength(2);
    expect((files[0] as File).name).toBe('reference-1.png');
    expect((files[0] as File).type).toBe('image/png');
    expect((files[1] as File).name).toBe('reference-2.png');
    expect(calls.some((c) => c.url.endsWith('/v1/images/generations'))).toBe(false);
  });

  it('图片：参考素材读不出来时拒绝提交，不偷偷退回文生图', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    const fetchMock = vi.fn(async (url: string) => (isCatalog(String(url)) ? jsonRes(200, CATALOG) : jsonRes(404, { error: { message: 'unexpected' } })));
    vi.stubGlobal('fetch', fetchMock);
    const model = platformMediaModels(CATALOG.data as never).find((m) => m.type === 'image')!;
    const job = {
      id: 'j6', name: 't', type: 'image' as const, ws: 'w1', model: model.id, prompt: '改成雪山', refs: [{ src: '/files/uploads/a.png', w: 0.6 }],
      ratio: '1:1', count: 1, res: '2k' as const, cost: 0, status: 'running' as const, createdAt: 0, results: [],
    };
    const ctx = {
      signal: new AbortController().signal,
      progress: () => {},
      save: async (_buf: Buffer, mime: string) => ({ src: '/x', mime }),
      resolveRef: async () => null,
      setUpstream: () => {},
    } as RunContext;
    await expect(core.platformMedia.run(job, model, ctx)).rejects.toThrow('参考素材读取失败');
    expect(fetchMock.mock.calls.some((c) => /\/v1\/images\/(generations|edits)$/.test(String(c[0])))).toBe(false);
  });

  it('参考图体积：上传前压到单张 300KB 以内，base64 后仍安全', async () => {
    /* 造一张大 PNG：真实照片的复杂度，压缩后应远小于上限 */
    const big = new Jimp(2000, 1500);
    big.scan(0, 0, 2000, 1500, function (x, y, idx) {
      const base = Math.round(128 + 80 * Math.sin(x / 200) * Math.cos(y / 150));
      this.bitmap.data[idx] = Math.min(255, base + ((x % 7) + (y % 5)) * 2);
      this.bitmap.data[idx + 1] = Math.min(255, base + 15);
      this.bitmap.data[idx + 2] = Math.max(0, base - 20);
      this.bitmap.data[idx + 3] = 255;
    });
    const png = await big.getBufferAsync(Jimp.MIME_PNG);
    expect(png.length).toBeGreaterThan(REF_MAX_EACH_BYTES);
    const out = await shrinkReference({ buf: png, mime: 'image/png' });
    expect(out.mime).toBe('image/jpeg');
    expect(out.buf.length).toBeLessThanOrEqual(REF_MAX_EACH_BYTES);
    /* base64 膨胀 33%，压缩后仍要在上游 1MB 以内 */
    expect(Math.ceil((out.buf.length * 4) / 3)).toBeLessThan(1024 * 1024);
    /* 长边不超过 1280：参考图不需要更大 */
    const back = await Jimp.read(out.buf);
    expect(Math.max(back.bitmap.width, back.bitmap.height)).toBeLessThanOrEqual(1280);
  });

  it('参考图体积：已经够小的图原样返回，不做无谓重编码', async () => {
    const small = await new Jimp(320, 240, 0x3366ffff).getBufferAsync(Jimp.MIME_JPEG);
    const out = await shrinkReference({ buf: small, mime: 'image/jpeg' });
    expect(out.buf.length).toBe(small.length);
    expect(out.mime).toBe('image/jpeg');
  });

  it('参考图合计超 700KB：提交前拦下，不产生扣费', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    const fetchMock = vi.fn(async (url: string) =>
      isCatalog(String(url)) ? jsonRes(200, CATALOG) : jsonRes(200, { data: [{ b64_json: Buffer.from([0x89, 0x50]).toString('base64') }] }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const model = platformMediaModels(CATALOG.data as never).find((m) => m.type === 'image')!;
    /* 1 像素棋盘最难压：压到 300KB 以内后每张仍约 280KB，4 张合计会超 700KB */
    const busy = await Promise.all(
      Array.from({ length: 4 }, async () => {
        const img = new Jimp(1400, 1000);
        img.scan(0, 0, 1400, 1000, function (x, y, idx) {
          const v = (x + y) & 1 ? 255 : 0;
          this.bitmap.data[idx] = v;
          this.bitmap.data[idx + 1] = v;
          this.bitmap.data[idx + 2] = v;
          this.bitmap.data[idx + 3] = 255;
        });
        return img.getBufferAsync(Jimp.MIME_PNG);
      }),
    );
    const job = {
      id: 'j-bulk', name: 't', type: 'image' as const, ws: 'w1', model: model.id, prompt: '合成背景',
      refs: busy.map((_, i) => ({ src: `/files/uploads/n${i}.png`, w: 0.5 })),
      ratio: '1:1', count: 1, res: '2k' as const, cost: 0, status: 'running' as const, createdAt: 0, results: [],
    };
    const ctx = {
      signal: new AbortController().signal,
      progress: () => {},
      save: async (_buf: Buffer, mime: string) => ({ src: '/x', mime }),
      resolveRef: async (src: string) => {
        const i = Number(/n(\d+)/.exec(src)?.[1] || 0);
        return { dataUrl: `data:image/png;base64,${busy[i].toString('base64')}`, mime: 'image/png' };
      },
      setUpstream: () => {},
    } as RunContext;
    await expect(core.platformMedia.run(job, model, ctx)).rejects.toThrow('超过平台 700KB 上限');
    /* 一次都没有提交到上游：拦在本地，不扣费 */
    expect(fetchMock.mock.calls.some((c) => /\/v1\/images\/edits$/.test(String(c[0])))).toBe(false);
  });

  it('文生视频：走 JSON，创建时传 seconds / size / ratio / resolution', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    let polls = 0;
    const urls: string[] = [];
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        urls.push(u);
        if (typeof init?.body === 'string') bodies.push(JSON.parse(init.body));
        if (isCatalog(u)) return jsonRes(200, CATALOG);
        if (u.endsWith('/app/llm-keys')) return jsonRes(200, { key: 'sk-test', keyId: 'k1', expiresAt: null });
        if (u.endsWith('/v1/videos')) return jsonRes(200, { id: 'vid1', status: 'queued' });
        if (u.endsWith('/v1/videos/vid1/content')) return new Response(Buffer.from('mp4-bytes'), { status: 200, headers: { 'Content-Type': 'video/mp4' } });
        if (u.endsWith('/v1/videos/vid1')) {
          polls += 1;
          return jsonRes(200, polls < 2 ? { id: 'vid1', status: 'in_progress' } : { id: 'vid1', status: 'completed', seconds: 5 });
        }
        return jsonRes(404, { error: { message: 'unexpected' } });
      }),
    );
    const model = platformMediaModels(CATALOG.data as never).find((m) => m.type === 'video')!;
    const job = {
      id: 'j2', name: 't', type: 'video' as const, ws: 'w1', model: model.id, prompt: '海边日落', refs: [],
      ratio: '16:9', dur: 5, vres: '720p', cost: 0, status: 'running' as const, createdAt: 0, results: [],
    };
    const ctx: RunContext = {
      signal: new AbortController().signal,
      progress: () => {},
      save: async (_buf, mime) => ({ src: '/files/media/x.mp4', mime }),
      resolveRef: async () => null,
      setUpstream: (id) => {
        expect(id).toBe('vid1');
      },
    };
    const out = await core.platformMedia.run(job, model, ctx);
    expect(out).toHaveLength(1);
    expect(out[0].mime).toBe('video/mp4');
    /* 纯文生视频走 JSON：画幅与清晰度分开传，且不带 size（size 会和 resolution 打架） */
    const body = bodies.find((b) => b.model === 'veo-4-preview')!;
    expect(body).toMatchObject({ seconds: '5', ratio: '16:9', resolution: '720P' });
    expect(body).not.toHaveProperty('size');
    expect(urls.some((u) => u.endsWith('/v1/videos/vid1/content'))).toBe(true);
  });

  it('Seedance 与 Wan 多张图按各自的网关协议上传，参考视频在计费接口前拦截', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    const body: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (isCatalog(url)) return jsonRes(200, CATALOG);
      if (url.endsWith('/app/llm-keys')) return jsonRes(200, { key: 'sk-test', keyId: 'k1', expiresAt: null });
      if (url.endsWith('/v1/videos')) {
        body.push(JSON.parse(String(init?.body)));
        return jsonRes(200, { id: 'multi', status: 'queued' });
      }
      if (url.endsWith('/v1/videos/multi')) return jsonRes(200, { id: 'multi', status: 'completed', seconds: 3 });
      if (url.endsWith('/v1/videos/multi/content')) return new Response('mp4', { headers: { 'Content-Type': 'video/mp4' } });
      return jsonRes(404, { error: { message: 'unexpected' } });
    }));
    const model = platformMediaModels(CATALOG.data as never).find((item) => item.type === 'video')!;
    const dataUrl = await (await Jimp.create(640, 480, 0xff2244ff)).getBase64Async(Jimp.MIME_PNG);
    const ctx: RunContext = {
      signal: new AbortController().signal, progress: () => {}, setUpstream: () => {},
      save: async (_buf, mime) => ({ src: '/files/media/test.mp4', mime }),
      resolveRef: async () => ({ dataUrl, mime: 'image/png' }),
    };
    const job: Job = {
      id: 'test', name: 't', type: 'video', ws: 'w1', model: model.id, prompt: '街景',
      count: 1, status: 'running', cost: 0, createdAt: 0, results: [], ratio: '4:3', cam: '低机位推进',
      videoRefMode: 'reference', refs: Array.from({ length: 5 }, (_, i) => ({ src: `/files/uploads/img${i}.png`, w: 0.6 })),
    };
    await core.platformMedia.run(job, { ...model, upstream: 'seedance-2.0' }, ctx);
    expect(body[0]).toMatchObject({ ratio: '4:3', prompt: '街景，运镜：低机位推进', content: Array(5).fill({ type: 'image_url', role: 'reference_image' }) });
    await core.platformMedia.run({ ...job, videoRefMode: 'frames', refs: job.refs.slice(0, 2) }, { ...model, upstream: 'wan3.0-video' }, ctx);
    expect(body[1]).toMatchObject({ ratio: '4:3', media: [{ type: 'first_frame' }, { type: 'last_frame' }] });
    await expect(core.platformMedia.run({ ...job, refs: [{ src: '/files/uploads/example.mp4', kind: 'video', w: 0.6 }] }, { ...model, upstream: 'wan3.0-video' }, ctx)).rejects.toThrow('尚未开放参考视频提交');
    expect(body).toHaveLength(2);
  });

  it('视频超过 10 分钟仍在生成：不判失败，自动延长等待并小字提示耐心等待', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    /* 用可控时钟把「已等待 11 分钟」演出来，不真等 */
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let polls = 0;
    const etas: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = String(url);
        if (isCatalog(u)) return jsonRes(200, CATALOG);
        if (u.endsWith('/app/llm-keys')) return jsonRes(200, { key: 'sk-test', keyId: 'k1', expiresAt: null });
        if (u.endsWith('/v1/videos')) return jsonRes(200, { id: 'vid-slow', status: 'queued' });
        if (u.endsWith('/v1/videos/vid-slow/content')) return new Response(Buffer.from('mp4'), { status: 200, headers: { 'Content-Type': 'video/mp4' } });
        if (u.endsWith('/v1/videos/vid-slow')) {
          polls += 1;
          if (polls === 2) now += 11 * 60_000;
          return jsonRes(200, { id: 'vid-slow', status: polls < 3 ? 'in_progress' : 'completed', seconds: 5 });
        }
        return jsonRes(404, { error: { message: 'unexpected' } });
      }),
    );
    const model = platformMediaModels(CATALOG.data as never).find((m) => m.type === 'video')!;
    const job = {
      id: 'j-slow', name: 't', type: 'video' as const, ws: 'w1', model: model.id, prompt: '慢工出细活', refs: [],
      ratio: '16:9', dur: 5, vres: '720p', cost: 0, status: 'running' as const, createdAt: 0, results: [],
    };
    const ctx: RunContext = {
      signal: new AbortController().signal,
      progress: (_p, eta) => {
        if (eta) etas.push(eta);
      },
      save: async (_buf, mime) => ({ src: '/files/media/x.mp4', mime }),
      resolveRef: async () => null,
      setUpstream: () => {},
    };
    const out = await core.platformMedia.run(job, model, ctx);
    expect(out).toHaveLength(1);
    expect(etas.some((s) => s.includes('已自动延长等待') && s.includes('11 分钟') && s.includes('耐心等待'))).toBe(true);
  });

  it('视频到 60 分钟兜底上限才判超时失败', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    let now = Date.now();
    /* 时钟要往前拨 61 分钟，别让登录态先过期 */
    (core.accounts as unknown as { tokens: { expiresAt: number } }).tokens.expiresAt = now + 24 * 3600_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let polls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = String(url);
        if (isCatalog(u)) return jsonRes(200, CATALOG);
        if (u.endsWith('/app/llm-keys')) return jsonRes(200, { key: 'sk-test', keyId: 'k1', expiresAt: null });
        if (u.endsWith('/v1/videos')) return jsonRes(200, { id: 'vid-stuck', status: 'queued' });
        if (u.endsWith('/v1/videos/vid-stuck')) {
          polls += 1;
          if (polls === 2) now += 61 * 60_000;
          return jsonRes(200, { id: 'vid-stuck', status: 'in_progress' });
        }
        return jsonRes(404, { error: { message: 'unexpected' } });
      }),
    );
    const model = platformMediaModels(CATALOG.data as never).find((m) => m.type === 'video')!;
    const job = {
      id: 'j-stuck', name: 't', type: 'video' as const, ws: 'w1', model: model.id, prompt: '挂死任务', refs: [],
      ratio: '16:9', dur: 5, vres: '720p', cost: 0, status: 'running' as const, createdAt: 0, results: [],
    };
    const ctx: RunContext = {
      signal: new AbortController().signal,
      progress: () => {},
      save: async (_buf, mime) => ({ src: '/files/media/x.mp4', mime }),
      resolveRef: async () => null,
      setUpstream: () => {},
    };
    await expect(core.platformMedia.run(job, model, ctx)).rejects.toMatchObject({ code: 'E-NET-05', message: expect.stringContaining('60 分钟') });
  });

  it('竖版 9:16：只传 ratio + resolution，不同时传 size', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    let polls = 0;
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        if (typeof init?.body === 'string') {
          try {
            bodies.push(JSON.parse(init.body));
          } catch {
            /* multipart 不是 JSON */
          }
        }
        if (isCatalog(u)) return jsonRes(200, CATALOG);
        if (u.endsWith('/app/llm-keys')) return jsonRes(200, { key: 'sk-test', keyId: 'k1', expiresAt: null });
        if (u.endsWith('/v1/videos')) return jsonRes(200, { id: 'vid9', status: 'queued' });
        if (u.endsWith('/v1/videos/vid9/content')) return new Response(Buffer.from('mp4'), { status: 200, headers: { 'Content-Type': 'video/mp4' } });
        if (u.endsWith('/v1/videos/vid9')) {
          polls += 1;
          return jsonRes(200, { id: 'vid9', status: polls < 2 ? 'in_progress' : 'completed', seconds: 3 });
        }
        return jsonRes(404, { error: { message: 'unexpected' } });
      }),
    );
    const model = platformMediaModels(CATALOG.data as never).find((m) => m.type === 'video')!;
    const job = {
      id: 'j9', name: 't', type: 'video' as const, ws: 'w1', model: model.id, prompt: '竖版短片', refs: [],
      ratio: '9:16', dur: 3, vres: '720p', cost: 0, status: 'running' as const, createdAt: 0, results: [],
    };
    const ctx: RunContext = {
      signal: new AbortController().signal,
      progress: () => {},
      save: async (_buf, mime) => ({ src: '/files/media/x.mp4', mime }),
      resolveRef: async () => null,
      setUpstream: () => {},
    };
    await core.platformMedia.run(job, model, ctx);
    const body = bodies.find((b) => b.model === 'veo-4-preview')!;
    expect(body).toMatchObject({ ratio: '9:16', resolution: '720P', seconds: '3' });
    expect(body).not.toHaveProperty('size');
  });

  it('视频带首帧：multipart 上传裁成目标画幅的 input_reference，resolution 照常透传', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    const catalog = {
      ...CATALOG,
      data: [
        ...CATALOG.data,
        { id: 'minimax-h3', protocol: 'openai', mode: 'video_generation', pricing: { per_video_second_by_resolution: { '2k': 0.2, '768p': 0.1 } } },
      ],
    };
    let polls = 0;
    const forms: FormData[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        if (init?.body instanceof FormData) forms.push(init.body);
        if (isCatalog(u)) return jsonRes(200, catalog);
        if (u.endsWith('/app/llm-keys')) return jsonRes(200, { key: 'sk-test', keyId: 'k1', expiresAt: null });
        if (u.endsWith('/v1/videos')) return jsonRes(200, { id: 'vid-mini', status: 'queued' });
        if (u.endsWith('/v1/videos/vid-mini/content')) return new Response(Buffer.from('mp4-bytes'), { status: 200, headers: { 'Content-Type': 'video/mp4' } });
        if (u.endsWith('/v1/videos/vid-mini')) {
          polls += 1;
          return jsonRes(200, polls < 2 ? { id: 'vid-mini', status: 'queued' } : { id: 'vid-mini', status: 'completed', seconds: 4 });
        }
        return jsonRes(404, { error: { message: 'unexpected' } });
      }),
    );
    const model = platformMediaModels(catalog.data as never).find((m) => m.upstream === 'minimax-h3')!;
    expect(model).toMatchObject({ videoRes: ['768p', '2k'] });
    const job = {
      id: 'j4', name: 't', type: 'video' as const, ws: 'w1', model: model.id, prompt: '挥舞兵器', refs: [{ src: 'ref.png', w: 1 }],
      ratio: '9:16', dur: 3, vres: '720p', cam: '推近', loop: true, negative: '模糊', fps: 30, firstFrame: true,
      cost: 0, status: 'running' as const, createdAt: 0, results: [],
    };
    const refPng = await new Jimp(200, 200, 0xff00ffff).getBufferAsync(Jimp.MIME_PNG);
    const ctx: RunContext = {
      signal: new AbortController().signal,
      progress: () => {},
      save: async (_buf, mime) => ({ src: '/files/media/x.mp4', mime }),
      resolveRef: async () => ({ dataUrl: `data:image/png;base64,${refPng.toString('base64')}`, mime: 'image/png' }),
      setUpstream: () => {},
    };
    const out = await core.platformMedia.run(job, model, ctx);
    expect(out).toHaveLength(1);
    const form = forms[0];
    expect(form).toBeTruthy();
    const entries = Object.fromEntries(form.entries()) as Record<string, string | File>;
    expect(entries.model).toBe('minimax-h3');
    expect(entries.ratio).toBe('9:16');
    /* 档位用大写：小写 768p 会被 MiniMax 这类上游忽略，画幅随之失效 */
    expect(entries.resolution).toBe('768P');
    /* 不同时传 size：它会和 resolution 打架，导致画幅回落到 16:9 */
    expect(entries).not.toHaveProperty('size');
    /* 时长是用户自定义值：3 秒原样透传，上游自己取整 */
    expect(entries.seconds).toBe('3');
    const first = entries.input_reference as File;
    expect(first.type).toBe('image/jpeg');
    expect(first.name).toBe('first-frame.jpg');
    /* multipart 下画幅靠本地裁图保证：竖版就是竖版，短边按落到的档位（768p）取 */
    const framed = await Jimp.read(Buffer.from(await first.arrayBuffer()));
    expect([framed.bitmap.width, framed.bitmap.height]).toEqual([768, 1366]);
    expect(entries.prompt).toContain('运镜：推近');
    expect(entries.prompt).toContain('首尾可无缝循环');
    expect(entries.prompt).toContain('避免：模糊');
    expect(entries).not.toHaveProperty('fps');
  });

  it('语音：POST /v1/audio/speech，音频落盘，音色走共享映射', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    const calls: { url: string; auth?: string; body?: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        calls.push({ url: u, auth: (init?.headers as Record<string, string> | undefined)?.Authorization, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (isCatalog(u)) return jsonRes(200, CATALOG);
        if (u.endsWith('/app/llm-keys')) return jsonRes(200, { key: 'sk-test', keyId: 'k1', expiresAt: null });
        if (u.endsWith('/v1/audio/speech')) return new Response(Buffer.from('ID3fake-mp3'), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
        return jsonRes(404, { error: { message: 'unexpected' } });
      }),
    );
    const model = platformMediaModels(CATALOG.data as never).find((m) => m.type === 'audio')!;
    const job = {
      id: 'j3', name: 't', type: 'audio' as const, ws: 'w1', model: model.id, prompt: '你好，欢迎使用创作台。', refs: [],
      use: 'tts' as const, voice: 'lan', dur: 30, cost: 0, status: 'running' as const, createdAt: 0, results: [],
    };
    const saved: string[] = [];
    const ctx: RunContext = {
      signal: new AbortController().signal,
      progress: () => {},
      save: async (_buf, mime) => {
        saved.push(mime);
        return { src: '/files/media/x.mp3', mime };
      },
      resolveRef: async () => null,
      setUpstream: () => {},
    };
    const out = await core.platformMedia.run(job, model, ctx);
    expect(out).toHaveLength(1);
    expect(out[0].mime).toBe('audio/mpeg');
    expect(saved).toEqual(['audio/mpeg']);
    const req = calls.filter((c) => c.url.endsWith('/v1/audio/speech'));
    expect(req).toHaveLength(1);
    expect(req[0].auth).toBe('Bearer sk-test');
    expect(req[0].body).toMatchObject({ model: 'qwen-audio-3.0-tts-flash', voice: 'nova', response_format: 'mp3', input: '你好，欢迎使用创作台。' });
  });

  it('语音：音乐 / 音效用途没有平台模型时明确报不支持，不发请求', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    const fetchMock = vi.fn(async (url: string) => (isCatalog(String(url)) ? jsonRes(200, CATALOG) : jsonRes(200, { key: 'sk-test' })));
    vi.stubGlobal('fetch', fetchMock);
    const model = platformMediaModels(CATALOG.data as never).find((m) => m.type === 'audio')!;
    const job = {
      id: 'j4', name: 't', type: 'audio' as const, ws: 'w1', model: model.id, prompt: '一段音乐', refs: [],
      use: 'music' as const, dur: 30, cost: 0, status: 'running' as const, createdAt: 0, results: [],
    };
    const ctx = {
      signal: new AbortController().signal,
      progress: () => {},
      save: async (_buf: Buffer, mime: string) => ({ src: '/x', mime }),
      resolveRef: async () => null,
      setUpstream: () => {},
    } as RunContext;
    await expect(core.platformMedia.run(job, model, ctx)).rejects.toThrow('暂不支持音乐');
    expect(fetchMock.mock.calls.some((c) => String(c[0]).endsWith('/v1/audio/speech'))).toBe(false);
  });

  it('图像 size 被上游拒绝（网关包成 503）：照样去掉 size 重发一次，并报参数错误', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const posts: { hasSize: boolean }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        if (isCatalog(u)) return jsonRes(200, CATALOG);
        if (u.endsWith('/app/llm-keys')) return jsonRes(200, { key: 'sk-test', keyId: 'k1', expiresAt: null });
        if (u.endsWith('/v1/images/generations')) {
          const body = JSON.parse(String(init?.body || '{}')) as { size?: string };
          posts.push({ hasSize: !!body.size });
          /* 第一次带 size 被上游拒；去掉后成功。上游原文里的 400 就是判定依据 */
          if (body.size) {
            return jsonRes(503, {
              error: {
                message: `litellm.BadRequestError: OpenAIException - {"error":{"code":"invalid_value","message":"Invalid size '${body.size}'. Width and height must both be divisible by 16.","param":"$","type":"invalid_request_error","upstream":{"http_status":400}}}`,
                code: '503',
              },
            });
          }
          return jsonRes(200, { data: [{ b64_json: png.toString('base64'), media_type: 'image/png' }] });
        }
        return jsonRes(404, { error: { message: 'unexpected' } });
      }),
    );
    await core.platform.models();
    const model = core.models().find((m) => m.type === 'image')!;
    const job = {
      id: 'jsize', name: 't', type: 'image' as const, ws: 'w1', model: model.id, prompt: '一杯咖啡', refs: [],
      ratio: '16:9', count: 1, res: '1080p' as const, cost: 0, status: 'running' as const, createdAt: 0, results: [],
    };
    const ctx = {
      signal: new AbortController().signal,
      progress: () => {},
      save: async (_buf: Buffer, mime: string) => ({ src: '/x', mime }),
      resolveRef: async () => null,
      setUpstream: () => {},
    } as RunContext;

    await core.platformMedia.run(job, model, ctx);
    expect(posts).toEqual([{ hasSize: true }, { hasSize: false }]);
  });

  it('图像 size 被拒但无法重发成功时，报参数错误而不是「稍后重试」', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = String(url);
        if (isCatalog(u)) return jsonRes(200, CATALOG);
        if (u.endsWith('/app/llm-keys')) return jsonRes(200, { key: 'sk-test', keyId: 'k1', expiresAt: null });
        if (u.endsWith('/v1/images/generations')) {
          return jsonRes(503, {
            error: {
              message: `litellm.BadRequestError: OpenAIException - {"error":{"code":"invalid_value","message":"Invalid size '1072x608'. Width and height must both be divisible by 16.","param":"$","type":"invalid_request_error","upstream":{"http_status":400}}}`,
              code: '503',
            },
          });
        }
        return jsonRes(404, { error: { message: 'unexpected' } });
      }),
    );
    await core.platform.models();
    const model = core.models().find((m) => m.type === 'image')!;
    const job = {
      id: 'jsize2', name: 't', type: 'image' as const, ws: 'w1', model: model.id, prompt: '一杯咖啡', refs: [],
      ratio: '16:9', count: 1, res: '1080p' as const, cost: 0, status: 'running' as const, createdAt: 0, results: [],
    };
    const ctx = {
      signal: new AbortController().signal,
      progress: () => {},
      save: async (_buf: Buffer, mime: string) => ({ src: '/x', mime }),
      resolveRef: async () => null,
      setUpstream: () => {},
    } as RunContext;

    const err = await core.platformMedia.run(job, model, ctx).then(
      () => null,
      (e: { code: string; reason: string; fix: string }) => e,
    );
    if (!err) throw new Error('应该失败');
    expect(err.code).toBe('E-PRM-04');
    expect(err.reason).toContain('模型请求不合法');
    expect(err.fix).toContain('检查提示词与模型参数');
  });

  it('模型没有可用通道：403 变成可执行的提示，并暂时从可选列表里隐藏', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = String(url);
        if (isCatalog(u)) return jsonRes(200, CATALOG);
        if (u.endsWith('/app/llm-keys')) return jsonRes(200, { key: 'sk-test', keyId: 'k1', expiresAt: null });
        if (u.endsWith('/v1/images/generations')) {
          return jsonRes(403, {
            error: {
              message: 'litellm.APIError: APIError: OpenAIException - {"code":"GROUP_ROUTING_FAILED","message":"No authorized bound group supports this request"}',
              type: 'permission_error',
              code: '403',
            },
          });
        }
        return jsonRes(404, { error: { message: 'unexpected' } });
      }),
    );
    await core.platform.models();
    const model = core.models().find((m) => m.type === 'image')!;
    const job = {
      id: 'j403', name: 't', type: 'image' as const, ws: 'w1', model: model.id, prompt: '一杯咖啡', refs: [],
      ratio: '1:1', count: 1, res: '2k' as const, cost: 0, status: 'running' as const, createdAt: 0, results: [],
    };
    const ctx = {
      signal: new AbortController().signal,
      progress: () => {},
      save: async (_buf: Buffer, mime: string) => ({ src: '/x', mime }),
      resolveRef: async () => null,
      setUpstream: () => {},
    } as RunContext;

    const err = await core.platformMedia.run(job, model, ctx).then(
      () => null,
      (e: { code: string; reason: string; fix: string }) => e,
    );
    if (!err) throw new Error('应该返回 E-MOD-06');
    expect(err).toMatchObject({ code: 'E-MOD-06' });
    expect(err.reason).toContain('没有为');
    expect(err.fix).toContain('换一个模型');

    const after = core.models().find((m) => m.id === model.id)!;
    expect(after.status).toBe('off');
    expect(after.note).toContain('没有开通');

    /* 已经下掉的模型不能再「原样重试」 */
    core.store.jobs.put({ ...job, status: 'failed', fail: { code: 'E-MOD-06', reason: err.reason, fix: err.fix } });
    expect(() => core.runner.retry('j403')).toThrow(/当前不可用/);
  });

  it('修复重试：模型被平台下掉时自动换成同类型可用模型', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    const catalog2 = {
      ...CATALOG,
      data: [...CATALOG.data, { id: 'gpt-image-2', protocol: 'openai', mode: 'image_generation', pricing: { per_image: 0.03 } }],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = String(url);
        if (isCatalog(u)) return jsonRes(200, catalog2);
        if (u.endsWith('/app/llm-keys')) return jsonRes(200, { key: 'sk-test', keyId: 'k1', expiresAt: null });
        if (u.endsWith('/v1/images/generations')) return jsonRes(400, { error: { message: 'Image request rejected' } });
        return jsonRes(404, { error: { message: 'unexpected' } });
      }),
    );
    await core.platform.models();
    const gem = core.models().find((m) => m.id === 'cloud:gemini-3-pro-image-preview')!;
    core.markModelDown(gem.id, '平台没有为该模型配置可用通道');
    expect(core.modelById(gem.id)!.status).toBe('off');

    const job: Job = {
      id: 'jfix', name: '海报 · 1 张', type: 'image', ws: 'w1', model: gem.id, prompt: '海报', refs: [],
      ratio: '1:1', count: 1, res: '2k', cost: 0, status: 'failed', createdAt: Date.now() - 1000, results: [],
      fail: { code: 'E-MOD-06', reason: '平台暂时没有为该模型开通可用通道', fix: '换一个模型再试' },
    };
    core.store.jobs.put(job);
    const { job: next, log } = core.runner.fix(job.id);
    expect(next.model).toBe('cloud:gpt-image-2');
    expect(log[0]).toContain('→');
  });
});

describe('账号会话：换一次 key 之后一直复用', () => {
  it('key 加密落在本机，第二次不再交换；对话带上 Bearer', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    const calls: { url: string; auth?: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
        calls.push({ url: String(url), auth });
        if (String(url).endsWith('/app/llm-keys')) return jsonRes(200, { key: 'sk-test-123', keyId: 'k1', expiresAt: null, appId: 'aigc-studio' });
        return jsonRes(200, { choices: [{ message: { content: ' 好的 ' } }] });
      }),
    );
    expect(await core.accounts.llmKey()).toBe('sk-test-123');
    expect(await core.accounts.llmKey()).toBe('sk-test-123');
    expect(calls.filter((c) => c.url.endsWith('/app/llm-keys'))).toHaveLength(1);
    /* 明文不落库 */
    expect(core.store.llmKeyOf('u1')).toBeTruthy();
    expect(core.store.llmKeyOf('u1')).not.toContain('sk-test-123');
    expect(core.secrets.decrypt(core.store.llmKeyOf('u1'))).toBe('sk-test-123');

    const text = await core.accounts.chat('deepseek-v4.1-flash-1017', [{ role: 'user', content: 'hi' }]);
    expect(text).toBe('好的');
    expect(calls.at(-1)!.url).toBe('http://gw.test/v1/chat/completions');
    expect(calls.at(-1)!.auth).toBe('Bearer sk-test-123');
    /* consumer token 不发给网关 */
    expect(calls.at(-1)!.auth).not.toContain('at-test');
  });

  it('企业员工：409 litellm_key_exists 带 recover 补发一次；再次 409 就上报服务端信息（个人账号是统一 Key，没有这个流程）', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    (core.accounts as unknown as { mode: string }).mode = 'enterprise';
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonRes(409, { code: 'litellm_key_exists', message: '已有模型密钥' }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(core.accounts.llmKey()).rejects.toThrow('已有模型密钥');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const bodies = fetchMock.mock.calls.map((c) => JSON.parse(String(c[1]?.body)) as { recover?: boolean });
    expect(bodies.map((b) => b.recover)).toEqual([false, true]);
  });

  it('网关 401 时丢本地副本，只重换一次', async () => {
    const core = await makeFssCore();
    fakeLogin(core);
    let exchanged = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).endsWith('/app/llm-keys')) {
          exchanged += 1;
          return jsonRes(200, { key: `sk-${exchanged}`, keyId: 'k', expiresAt: null });
        }
        if (exchanged === 1) return jsonRes(401, { error: { message: 'revoked' } });
        return jsonRes(200, { choices: [{ message: { content: 'ok' } }] });
      }),
    );
    expect(await core.accounts.chat('m', [{ role: 'user', content: 'hi' }])).toBe('ok');
    expect(exchanged).toBe(2);
    expect(core.secrets.decrypt(core.store.llmKeyOf('u1'))).toBe('sk-2');
  });
});
