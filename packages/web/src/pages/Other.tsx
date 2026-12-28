import { useEffect, useState } from 'react';
import type { MediaType, PlatformModelInfo, ToolInfoDto, PlatformModelsReply, UsageRequest, UsageSummary } from '@aigc/shared';
import { DEFAULT_PORT, TYPES, TYPE_KEYS, hostOf, platformGenerationType, platformModeType, round1, timeLabel } from '@aigc/shared';
import { Empty, Icon, TaskIc } from '../components/common';
import { UpdateStatus } from '../components/Update';
import { setState, useStore } from '../store';
import { aestheticAddFile, logout, openDrawer, patchSettings, removeAesthetic } from '../store/actions';
import { balance, modelOf } from '../store/selectors';
import { toast } from '../store/toast';
import { api } from '../lib/api';
import { ToolGuide } from '../components/ToolGuide';
/* ---------------- 审美库 ---------------- */

export function AestheticPage() {
  const s = useStore();
  const all = s.aesthetic;
  const list = all.filter((a) => s.aestheticFilter === 'all' || a.kind === s.aestheticFilter);
  const c = (k: string) => (k === 'all' ? all.length : all.filter((a) => a.kind === k).length);
  return (
    <div className="page">
      <div className="toolbar">
        <div className="page-title-block">
          <span className="page-title">审美库</span>
          <span className="page-sub">{all.length} 件藏品 · 跨项目、跨来源，长期积累你自己的判断标准</span>
        </div>
        <span className="grow" />
        <button className="btn ghost" onClick={() => void aestheticAddFile()}>
          <Icon name="upload" />
          从电脑收藏
        </button>
      </div>
      <div className="aes-note">
        <Icon name="star" />
        <span>
          <b>审美库和素材库不是一回事。</b>
          素材库装这个项目产出的、要交付的东西；审美库装你个人认可的、代表你品味的东西——跨项目、可以是外部内容、长期留着。看得多了，你才知道自己要什么。
        </span>
      </div>
      <div className="lib-filters">
        <span className="of-label">类型</span>
        {(
          [
            ['all', '全部'],
            ['image', '图片'],
            ['video', '视频'],
            ['web', '网页'],
          ] as const
        ).map(([k, n]) => (
          <button key={k} className={`fchip ${s.aestheticFilter === k ? 'on' : ''}`} onClick={() => setState((st) => void (st.aestheticFilter = k))}>
            {n} <i className="num">{c(k)}</i>
          </button>
        ))}
        <span className="grow" />
        <span className="tiny dim">共 {list.length} 件</span>
      </div>
      {list.length ? (
        <div className="aes-grid">
          {list.map((a) => (
            <article key={a.id} className="aes-card">
              <div className="aes-media">
                {a.kind === 'web' && (!a.src || a.src === a.url) ? (
                  <div className="aes-web">
                    <Icon name="globe" />
                    <span>{hostOf(a.url || a.src)}</span>
                  </div>
                ) : /\.(mp4|mov|webm)$/i.test(a.src) ? (
                  <video src={`${a.src}#t=0.1`} muted preload="metadata" />
                ) : (
                  <img src={a.src} alt={a.t} />
                )}
                <div className="aes-shade" />
                <button className="aes-del" title="移出审美库" onClick={() => void removeAesthetic(a.id)}>
                  <Icon name="x" />
                </button>
              </div>
              <div className="aes-body">
                <div className="aes-title" title={a.t}>
                  {a.url ? (
                    <a href={a.url} target="_blank" rel="noreferrer">
                      {a.t}
                    </a>
                  ) : (
                    a.t
                  )}
                </div>
                {a.note && <div className="aes-note-line">{a.note}</div>}
                <div className="aes-meta">
                  {(a.tags || []).slice(0, 2).map((t) => (
                    <span key={t} className="mini-tag">
                      {t}
                    </span>
                  ))}
                  <span className="grow" />
                  <span className="tiny dim">
                    {a.from || '外部收藏'} · {timeLabel(a.createdAt)}
                  </span>
                </div>
              </div>
            </article>
          ))}
        </div>
      ) : (
        <Empty icon="star" title="审美库还是空的" desc="在画板或素材库里点收藏，就会收到这里；也可以直接从电脑收藏图片。" />
      )}
      <div className="table-note">
        <Icon name="link" />
        <span>收藏的外部图片会存一份在本机，原文件删了也还在。</span>
      </div>
    </div>
  );
}

/* ---------------- 用量与账单 ---------------- */

function UsageSection({ loggedIn }: { loggedIn: boolean }) {
  const s = useStore();
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [reqs, setReqs] = useState<UsageRequest[]>([]);
  useEffect(() => {
    if (!loggedIn) return;
    api
      .get<UsageSummary>('/api/usage/summary')
      .then(setUsage)
      .catch(() => setUsage(null));
    api
      .get<{ items: UsageRequest[] }>('/api/usage/requests')
      .then((r) => setReqs(r.items))
      .catch(() => setReqs([]));
  }, [loggedIn]);
  /* 账号中心渠道不提供本地用量汇总：不要显示恒为 0 的合计，每个任务的消耗在「任务记录」里 */
  if (s.settings?.account.provider === 'fastsso') {
    return (
      <div className="catalog-sec">
        <div className="catalog-sec-name">用量与账单</div>
        <div className="table-note">
          <Icon name="coins" />
          <span>每个任务实际消耗的点数以平台流水为准，在「任务记录」里按任务查看；充值与订单在账号抽屉里。</span>
        </div>
      </div>
    );
  }
  return (
    <div className="catalog-sec">
      <div className="catalog-sec-name">用量与账单</div>
      <div className="card table-card">
        <div className="key-head">
          <span>时间</span>
          <span>模型</span>
          <span>用量</span>
          <span className="th-right">消耗</span>
        </div>
        {loggedIn ? (
          reqs.slice(0, 30).map((u) => (
            <div key={u.id} className="key-row">
              <span className="num">{timeLabel(u.at)}</span>
              <span>{modelOf(s, `cloud:${u.model}`).name || u.model}</span>
              <span className="tiny dim">
                {u.tokens?.image ? `${u.tokens.image} 张` : u.videoSeconds ? `${u.videoSeconds} 秒` : u.ttsChars ? `${u.ttsChars} 字` : u.tokens ? `${u.tokens.input || 0}/${u.tokens.output || 0} tokens` : '—'}
              </span>
              <span className="right num">{u.points} 点</span>
            </div>
          ))
        ) : (
          <div className="key-row">
            <span className="tiny dim">登录后查看调用日志与 token 用量（由云端记录）。</span>
          </div>
        )}
        {loggedIn && (
          <div className="key-row key-sum">
            <span className="tiny dim">近 7 天合计</span>
            <span />
            <span className="num tiny dim">{usage?.requests ?? 0} 次</span>
            <span className="right num">{usage?.points ?? 0} 点</span>
          </div>
        )}
      </div>
      <div className="table-note">
        <Icon name="shield" />
        <span>网页与 API 共用这一份点数；调用失败不扣费；同时排队与生成中的 API 任务超过 8 个返回 429。按量计费，没有月费与最低消费。</span>
      </div>
    </div>
  );
}

/** 本机工具：ffmpeg（随包）/ yt-dlp / whisper（不随包，没装时给安装指引） */
function ToolsSection() {
  const [tools, setTools] = useState<ToolInfoDto[] | null>(null);
  const load = () => void api.get<{ tools: ToolInfoDto[] }>('/api/tools').then((r) => setTools(r.tools)).catch(() => setTools([]));
  useEffect(load, []);
  return (
    <div className="catalog-sec settings-tools">
      <div className="catalog-sec-name">本机工具</div>
      <div className="card set-card">
        {(tools || []).map((t) => (
          <div key={t.name} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div className="snap-row">
              <div className="grow">
                <b>{t.title}</b> <span className="tiny dim">用于{t.purpose}</span>
                <div className="tiny dim">{t.found ? t.path : t.badEnv ? `${t.env} 指向的文件不存在` : '未安装'}</div>
              </div>
              <span className={`chip ${t.found ? 'success' : 'warn'}`}>
                <span className="cdot" />
                {t.found ? '已就绪' : '需要安装'}
              </span>
              <button className="btn sm ghost" onClick={load}>
                重新检测
              </button>
            </div>
            {!t.found && <ToolGuide tool={t} onFound={load} />}
          </div>
        ))}
      </div>
    </div>
  );
}

/* ---------------- 模型与价格 ---------------- */

const usd = (n: number | null | undefined) =>
  n == null ? '—' : `$${n >= 10 ? Math.round(n) : n >= 0.1 ? Number(n.toFixed(2)) : Number(n.toPrecision(2))}`;

const ctxLabel = (n: number | null | undefined) => (n == null ? '—' : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));

/** 折扣：只显示平台真的返回了的 discount_rate（0.8 → 8 折）；没返回就明说，不自己推导 */
export const discountText = (rate: number | null | undefined) => (rate == null ? '折扣率未返回' : rate >= 1 ? '无折扣' : `${Math.round(rate * 100) / 10} 折`);

/** 上游标价：对话按百万 token，图像按张，视频按秒（分辨率档位另起一行） */
function priceOf(m: PlatformModelInfo) {
  return (
    <span className="plat-price-wrap">
      {priceBase(m)}
      <span className={`tiny ${m.discountRate == null ? 'dim' : 'plat-discount'}`}>{discountText(m.discountRate)}</span>
    </span>
  );
}

function priceBase(m: PlatformModelInfo) {
  const t = modeType(m.mode);
  if (t === 'image' && m.perImage != null) {
    return (
      <span className="plat-price">
        <span>
          {usd(m.perImage)} <i className="dim">/ 张</i>
        </span>
      </span>
    );
  }
  if (t === 'video') {
    const tiers = Object.entries(m.perVideoSecondByResolution || {});
    return (
      <span className="plat-price">
        <span>{m.perVideoSecond != null ? `${usd(m.perVideoSecond)} / 秒` : '—'}</span>
        {tiers.length > 0 && <span className="tiny dim">{tiers.map(([k, v]) => `${k} ${usd(v)}`).join(' · ')}</span>}
      </span>
    );
  }
  if (t === 'audio') {
    return (
      <span className="plat-price">
        <span>
          {m.perCharacter != null ? `${usd(m.perCharacter)} / 字` : m.perAudioSecond != null ? `${usd(m.perAudioSecond)} / 秒` : '—'}
        </span>
      </span>
    );
  }
  return (
    <span className="plat-price">
      <span>
        输入 {usd(m.inputPerMillion)} · 输出 {usd(m.outputPerMillion)} <i className="dim">/ 百万</i>
      </span>
    </span>
  );
}

/** 平台清单的 mode → 界面里的类型；平台用的是 image_generation / video_generation 这类写法 */
const modeType = platformModeType;

/** 平台渠道的模型清单（免令牌接口，运行时拉取） */
function usePlatformCatalog() {
  const [cat, setCat] = useState<PlatformModelsReply | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const load = async (force = false) => {
    setBusy(true);
    setErr('');
    try {
      setCat(await api.get<PlatformModelsReply>(`/api/platform/models${force ? '?refresh=1' : ''}`));
    } catch (e) {
      setErr((e as Error).message || '模型清单读取失败');
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void load();
  }, []);
  return { cat, err, busy, reload: load };
}

export function ModelsPage() {
  const s = useStore();
  const st = s.settings;
  const [q, setQ] = useState('');
  const { cat, err: catErr, busy: catBusy, reload } = usePlatformCatalog();
  if (!st) return null;
  const loggedIn = !!s.session?.loggedIn;

  const setModel = (t: 'text' | MediaType, id: string) =>
    void patchSettings({ models: { cloud: { [t]: id } } }, id ? '默认模型已更新' : '已改为自动选择');

  /* 平台清单按 mode 分组：chat 是文本模型，image_generation 等是各类型的生成模型 */
  const platOf = (t: 'chat' | MediaType) =>
    (cat?.models || []).filter((m) => (t === 'chat' ? modeType(m.mode) === 'chat' : platformGenerationType(m.mode) === t));
  const kw = q.trim().toLowerCase();
  const platList = (cat?.models || []).filter((m) => !kw || m.id.toLowerCase().includes(kw));
  /* 底部清单里标出当前选中的默认模型（媒体模型按 cloud:<id> 存） */
  const pickedOf = (m: PlatformModelInfo) => {
    const t = modeType(m.mode);
    if (t === 'chat') return st.models.cloud.text;
    if (t) return st.models.cloud[t];
    return '';
  };
  const isPicked = (m: PlatformModelInfo) => pickedOf(m) === m.id || pickedOf(m) === `cloud:${m.id}`;
  const typeLabel = (m: PlatformModelInfo) => {
    const t = modeType(m.mode);
    return t === 'image' ? '图像' : t === 'video' ? '视频' : t === 'audio' ? '音频' : '';
  };
  const textOptions = platOf('chat');
  const textPick = st.models.cloud.text;

  return (
    <div className="page">
      <div className="toolbar">
        <div className="page-title-block">
          <span className="page-title">模型与价格</span>
          <span className="page-sub">
            按次计费，没有订阅 · 1 点 = ¥1 · {loggedIn ? `当前余额 ${balance(s)} 点` : '登录后显示余额'}
          </span>
        </div>
        <span className="grow" />
        {s.session?.accountMode !== 'enterprise' && (
          <button className="btn primary" onClick={() => openDrawer('topup')}>
            <Icon name="coins" />
            充值点数
          </button>
        )}
      </div>

      <div className="catalog-sec">
        <div className="catalog-sec-name">渠道</div>
        <div className="set-grid">
          <div className="set-choice on">
            <TaskIc icon="cpu" cls="violet" />
            <span>
              <b>平台渠道</b>
              <span>{st.account.gatewayBase || 'https://api.callfansai.com'} · 用账号点数，模型与价格由平台提供</span>
            </span>
            <span className="chip success">
              <span className="cdot" />
              使用中
            </span>
          </div>
        </div>
      </div>

      {/* 文本模型 */}
      <div className="catalog-sec">
        <div className="catalog-sec-name">文本模型</div>
        <div className="card set-card">
          <div className="form-row">
            <span className="form-label">提示词助手</span>
            <select
              className="form-select"
              value={textOptions.some((m) => m.id === textPick) ? textPick : ''}
              onChange={(e) => setModel('text', e.target.value)}
              disabled={!textOptions.length}
            >
              <option value="">自动选择</option>
              {textOptions.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.id}
                </option>
              ))}
            </select>
          </div>
          <div className="set-actions">
            <span className="grow" />
            {catErr ? (
              <span className="chip danger">
                <span className="cdot" />
                {catErr}
              </span>
            ) : cat ? (
              <span className="chip success">
                <span className="cdot" />
                {platOf('chat').length} 个文本模型 · {timeLabel(cat.at)}
              </span>
            ) : (
              <span className="chip neutral">
                <span className="cdot" />
                读取中…
              </span>
            )}
          </div>
          <div className="tiny dim">提示词助手与 Agent 用平台对话模型，按点数计费。</div>
        </div>
      </div>

      {TYPE_KEYS.map((t) => (
        <ModelSection key={t} t={t} platform={platOf(t)} platformErr={catErr} picked={st.models.cloud[t]} onPick={(id) => setModel(t, id)} />
      ))}

      <UsageSection loggedIn={loggedIn} />

      {/* 模型价格：长表放页面最下方，前面的渠道与默认模型配置不被挤走 */}
      <div className="catalog-sec">
        <div className="catalog-sec-name">模型价格</div>
        <div className="card set-card">
          <div className="set-actions">
            <button className="btn ghost" disabled={catBusy} onClick={() => void reload(true)}>
              <Icon name="refresh" />
              {catBusy ? '读取中…' : '刷新清单'}
            </button>
            <input className="form-input plat-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索模型…" />
            <span className="grow" />
            {catErr ? (
              <span className="chip danger">
                <span className="cdot" />
                {catErr}
              </span>
            ) : cat ? (
              <span className="chip neutral">
                <span className="cdot" />
                {platList.length} / {cat.models.length} 个模型
              </span>
            ) : (
              <span className="chip neutral">
                <span className="cdot" />
                读取中…
              </span>
            )}
          </div>
          <div className="tiny dim">
            上游标价：对话模型按美元 / 百万 token，图像按张、视频按秒列出（视频再按清晰度分档）；生成时按平台实际用量扣点。
            {cat?.appId
              ? `清单来自平台按应用下发的模型目录（应用 ${cat.appId}），只包含本应用能调用的模型`
              : `清单来自 ${cat?.gatewayBase || st.account.gatewayBase || 'https://api.callfansai.com'}/models`}
            ，免令牌、缓存 1 分钟；实际扣费以平台账本为准。
          </div>
        </div>
        <div className="card table-card plat-table">
          <div className="key-head">
            <span>模型</span>
            <span>上下文</span>
            <span>上游标价</span>
          </div>
          {platList.map((m) => (
            <div key={m.id} className={`key-row ${isPicked(m) ? 'on' : ''}`}>
              <span className="kr-name">
                {m.id}
                {typeLabel(m) && <span className="cap-chip">{typeLabel(m)}</span>}
                {m.protocol && <span className="cap-chip">{m.protocol}</span>}
              </span>
              <span className="t2">{ctxLabel(m.contextWindow)}</span>
              {priceOf(m)}
            </div>
          ))}
          {!platList.length && (
            <div className="key-row">
              <span className="tiny dim">{catErr ? '模型清单暂时读不到，稍后点上面的「刷新清单」重试。' : cat ? '没有匹配的模型。' : '读取中…'}</span>
            </div>
          )}
        </div>
      </div>

      <div className="table-note">
        <Icon name="shield" />
        <span>点数不足时任务不会提交；生成失败的点数原路退回。实际扣费以平台账本为准。</span>
      </div>
    </div>
  );
}

function ModelSection({
  t,
  platform,
  platformErr,
  picked,
  onPick,
}: {
  t: MediaType;
  platform: PlatformModelInfo[];
  platformErr: string;
  picked: string;
  onPick: (id: string) => void;
}) {
  /* 平台渠道的生成模型按 cloud:<id> 路由 */
  const options = platform.map((m) => ({ value: `cloud:${m.id}`, label: m.id }));
  const typeName = TYPES[t].name;

  return (
    <div className="catalog-sec">
      <div className="catalog-sec-name">{typeName}模型</div>
      {/* 只要一个下拉框选模型；完整模型列表统一放在页面最下方「模型价格」 */}
      {!!options.length && (
        <div className="card set-card">
          <div className="form-row">
            <span className="form-label">默认模型</span>
            <select className="form-select" value={options.some((o) => o.value === picked) ? picked : ''} onChange={(e) => onPick(e.target.value)}>
              <option value="">自动选择{`（${options[0].label}）`}</option>
              {options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>
          <div className="tiny dim">平台渠道的模型由平台提供，完整清单与标价见页面最下方「模型价格」。</div>
        </div>
      )}

      {!platform.length ? (
        <div className="table-note">
          <Icon name="clock" />
          <span>{platformErr ? '平台模型清单暂时读不到，稍后到页面最下方「模型价格」点「刷新清单」重试。' : `平台渠道暂未提供${typeName}模型，完整清单见页面最下方「模型价格」。`}</span>
        </div>
      ) : null}
    </div>
  );
}

/* ---------------- 设置 ---------------- */

export function SettingsPage() {
  const s = useStore();
  const st = s.settings;
  const [cloudUrl, setCloudUrl] = useState(st?.cloud.baseUrl || '');
  const [port, setPort] = useState(String(st?.runtime.port || DEFAULT_PORT));
  const [token, setToken] = useState('');
  useEffect(() => {
    if (st) {
      setCloudUrl(st.cloud.baseUrl);
      setPort(String(st.runtime.port));
    }
  }, [st?.cloud.baseUrl, st?.runtime.port]);
  if (!st) return null;
  const loggedIn = !!s.session?.loggedIn;
  const desktop = !!window.aigcDesktop;

  return (
    <div className="page settings-page">
      <div className="toolbar">
        <div className="page-title-block">
          <span className="page-title">设置</span>
          <span className="page-sub">账号、并发与运行模式</span>
        </div>
      </div>

      <div className="catalog-sec">
        <div className="catalog-sec-name">账号</div>
        <div className="card set-card">
          <div className="set-account-row">
            {loggedIn ? (
              <>
                <span className="avatar sm">{(s.session?.profile?.nickname || '账')[0]}</span>
                <div className="grow">
                  <b>{s.session?.profile?.nickname}</b>
                  <span className="tiny dim">
                    {s.session?.accountMode === 'enterprise'
                      ? `${s.session?.tenant?.name || '企业'} 员工 · 余额 ${balance(s)} 点 · 由企业账户结算`
                      : [s.session?.profile?.phoneMasked, `余额 ${balance(s)} 点`, s.wallet?.freeToday ? `今日免费 ${round1(s.wallet.freeToday)} 点` : ''].filter(Boolean).join(' · ')}
                  </span>
                </div>
                {s.session?.accountMode !== 'enterprise' && (
                  <button className="btn primary sm" onClick={() => openDrawer('topup')}>
                    <Icon name="coins" />
                    充值
                  </button>
                )}
                <button className="btn ghost sm" onClick={() => void logout()}>
                  退出登录
                </button>
              </>
            ) : (
              <>
                <div className="grow">
                  <b>还没有登录</b>
                  <span className="tiny dim">{s.session?.cloudReachable ? '登录后点数、订单与用量跟着账号走，换设备不丢。' : s.session?.cloudMessage || '还没有配置云端地址。'}</span>
                </div>
                <button className="btn primary sm" onClick={() => openDrawer('account')}>
                  <Icon name="user" />
                  登录
                </button>
              </>
            )}
          </div>
          {st.account.provider === 'fastsso' ? (
            <>
              <div className="d-card d-card-pad">
                <div className="snap-row">
                  <span className="sk">客户端</span>
                  <span className="sv num">
                    {st.account.clientId}（公共客户端 · PKCE）
                  </span>
                </div>
                <div className="snap-row">
                  <span className="sk">回调地址</span>
                  <span className="sv num">{st.account.redirectUri}</span>
                </div>
              </div>
              <div className="form-row">
                <span className="form-label">连接</span>
                <span className="tiny dim">登录在系统浏览器完成，授权结果由本机回调端口接收；这些值来自构建配置，不在界面里改。</span>
                <button
                  className="btn sm ghost"
                  onClick={() =>
                    void api.post<{ ok: boolean; message: string }>('/api/settings/account/refresh').then(
                      (r) => toast(r.ok ? 'success' : 'warn', r.ok ? '账号服务已连接' : '账号服务连不上', r.message || ''),
                      () => toast('warn', '账号服务连不上', '检查网络或账号服务地址'),
                    )
                  }
                >
                  测试连接
                </button>
              </div>
              <div className="tiny dim">注册、登录、找回密码与充值都由账号服务完成；登录后提示词助手、Agent、图像与视频生成都能用平台模型（按点数 / 实际用量计费）。</div>
            </>
          ) : (
            <>
              <div className="form-row">
                <span className="form-label">云端地址</span>
                <input className="form-input" value={cloudUrl} onChange={(e) => setCloudUrl(e.target.value)} placeholder="https://cloud.example.com（云端上线后填写；开发期可指向本机 Mock 云）" />
                <button
                  className="btn sm ghost"
                  onClick={() =>
                    void patchSettings({ cloud: { baseUrl: cloudUrl.trim() } }).then(async (ok) => {
                      if (!ok) return;
                      const r = await api.post<{ ok: boolean; message: string }>('/api/settings/cloud/refresh').catch(() => null);
                      toast(r?.ok ? 'success' : 'warn', r?.ok ? '云端已连接' : '云端连不上', r?.message || '');
                    })
                  }
                >
                  保存并测试
                </button>
              </div>
              <div className="tiny dim">开发用 Mock 云：登录、充值与模型目录都来自本地 Mock（pnpm --filter @aigc/cloud-mock dev），用于联调和 e2e。</div>
            </>
          )}
        </div>
      </div>

      <div className="catalog-sec">
        <div className="catalog-sec-name">并发数</div>
        <div className="card set-card">
          <div className="form-row">
            <span className="form-label">并发数</span>
            <div className="opt-pills">
              {[1, 2, 3, 4].map((n) => (
                <button key={n} className={`opt-pill ${st.runner.concurrency === n ? 'on' : ''}`} onClick={() => void patchSettings({ runner: { concurrency: n } })}>
                  {n}
                </button>
              ))}
            </div>
          </div>
          <div className="tiny dim">同一时间最多生成几个任务；超出的排进队列，前面的完成后自动开始。</div>
        </div>
      </div>

      <div className="catalog-sec">
        <div className="catalog-sec-name">运行模式</div>
        <div className="set-grid">
          {(
            [
              ['desktop', '桌面应用', '独立窗口运行，数据只在本机。'],
              ['web', 'Web 服务', '在浏览器里使用；可开放给局域网里的其他设备。'],
            ] as const
          ).map(([k, n, desc]) => (
            <button key={k} className={`set-choice ${st.runtime.mode === k ? 'on' : ''}`} onClick={() => void patchSettings({ runtime: { mode: k } }, '运行模式已保存，重启后生效')}>
              <TaskIc icon={k === 'desktop' ? 'box' : 'globe'} cls={k === 'desktop' ? 'blue' : 'violet'} />
              <span>
                <b>{n}</b>
                <span>{desc}</span>
              </span>
              {st.runtime.mode === k && <Icon name="check" />}
            </button>
          ))}
        </div>
        <div className="card set-card">
          <div className="form-row">
            <span className="form-label">Web 端口</span>
            <input
              className="form-input"
              value={port}
              onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))}
              onBlur={() => {
                if (Number(port) === st.runtime.port || Number(port) < 1024) return;
                /* 5781 是登录回调的固定端口，Web 服务占了它就再也登录不了 */
                if (Number(port) === 5781) {
                  toast('warn', '这个端口不能用', '5781 是登录回调专用端口，换一个');
                  setPort(String(st.runtime.port));
                  return;
                }
                void patchSettings({ runtime: { port: Number(port) } }, '端口已保存，重启后生效');
              }}
            />
          </div>
          <div className="form-row">
            <span className="form-label">访问口令</span>
            <input className="form-input" type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder={st.runtime.hasToken ? '已设置，留空不修改' : '开放局域网访问前必须设置，至少 6 位'} />
            <button
              className="btn sm ghost"
              disabled={token.length < 6}
              onClick={() =>
                void patchSettings({ runtime: { token } }, '访问口令已保存').then(() => setToken(''))
              }
            >
              保存口令
            </button>
          </div>
          <div className="form-row">
            <span className="form-label">局域网访问</span>
            <div className="opt-pills">
              <button className={`opt-pill ${st.runtime.lan ? 'on' : ''}`} onClick={() => void patchSettings({ runtime: { lan: true } }, '已开放局域网访问，重启后生效')}>
                开放（0.0.0.0）
              </button>
              <button className={`opt-pill ${!st.runtime.lan ? 'on' : ''}`} onClick={() => void patchSettings({ runtime: { lan: false } }, '已改为仅本机访问，重启后生效')}>
                仅本机
              </button>
            </div>
          </div>
          <div className="set-actions">
            {desktop ? (
              <button className="btn primary" onClick={() => window.aigcDesktop?.relaunch()}>
                <Icon name="refresh" />
                重启应用使设置生效
              </button>
            ) : (
              <span className="tiny dim">Web 模式下修改端口或局域网设置后，需要重启服务（桌面托盘「退出」后重新打开，或重启命令行进程）。</span>
            )}
          </div>
        </div>
      </div>

      <div className="catalog-sec">
        <div className="catalog-sec-name">关于</div>
        <div className="card set-card">
          <div className="snap-row">
            <span className="sk">版本</span>
            <span className="sv num">v{s.app?.version}</span>
          </div>
          <div className="snap-row">
            <span className="sk">更新</span>
            <span className="sv">
              <UpdateStatus />
            </span>
          </div>
          <div className="snap-row">
            <span className="sk">当前运行</span>
            <span className="sv">
              {s.app?.desktop ? '桌面应用' : 'Web 服务'} · {s.app?.platform}
            </span>
          </div>
          <div className="snap-row">
            <span className="sk">数据目录</span>
            <span className="sv">
              <code>{s.app?.dataDir}</code>
              {desktop && s.app?.dataDir && (
                <button
                  className="btn sm ghost"
                  style={{ marginLeft: 8 }}
                  onClick={() => window.aigcDesktop?.openPath(s.app!.dataDir)}
                >
                  打开
                </button>
              )}
            </span>
          </div>
          <div className="snap-row">
            <span className="sk">开源仓库</span>
            <span className="sv">
              <a href="https://github.com/lei-q/callfans-aigc-studio" target="_blank" rel="noreferrer">
                github.com/lei-q/callfans-aigc-studio
              </a>
            </span>
          </div>
        </div>
      </div>
      <ToolsSection />
    </div>
  );
}

