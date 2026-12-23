/**
 * 这个文件是干什么的：
 * 行情总入口。拉全市场报价、指数和 K 线，并把资金、游资、期指、消息、选股、偏好和规则包成给页面调用的服务。
 *
 * 你需要知道的：
 * 涨跌幅是百分数，正涨负跌。全市场报价大约一分钟缓存，指数大约二十秒。拉失败时能用旧数据就标成过期。
 * 全市场快照和指数走 providers 适配层：腾讯是主源，东方财富是备份，换源会在日志里留一条记录。
 */

import { createServerFn } from "@tanstack/react-start";
import { readRules, writeRules } from "@/lib/market/rules-file";
import { parseRules } from "@/lib/market/rules";
import { readPrefs, writePrefs } from "@/lib/market/prefs-file";
import { parsePrefs } from "@/lib/market/prefs";
import { readBaseline, readFactorDiag, readFactorRuns } from "@/lib/market/factor-runs-file";
import { loadSystemRules } from "@/lib/market/system-rules";
import { sanitizeParams } from "@/lib/market/factor-test-runner";
import { aiStatus, readQueue, runFactorAILoop } from "@/lib/market/factor-queue";
import { loadBacktestRuns } from "@/lib/market/backtest-runs";
import { readAILog } from "@/lib/market/ai-log";
import { profileStatus, readProfiles } from "@/lib/market/ai-profiles";
import type { PaperDay } from "@/lib/paper";
import type { Phase } from "@/lib/market/cycle";
import { loadRelay } from "@/lib/market/sectors";
import { loadNews, loadStockArticles, searchStocks, stockChg, type StockArticle, type StockHit } from "@/lib/market/news";
import { loadFlow } from "@/lib/market/flow";
import { loadHotMoney } from "@/lib/market/hotmoney";
import type { MarginRow } from "@/lib/market/margin";
import { fetchHolders, fetchLifts, upcomingLifts } from "@/lib/market/holder-lift";
import { loadIndexFutures } from "@/lib/market/index-futures";
import { ensureUserBook, readUserBook } from "@/lib/market/book-file";
import { sessionPhase } from "@/lib/market/session";
import type { Bar, IndexQuote, Trend, TrendPoint, Universe } from "@/lib/market/types";
import { fetchIndices, fetchUniverse } from "@/lib/market/providers/index";
import { fetchOverseasKline, fetchOverseasQuote, searchOverseas } from "@/lib/market/providers/overseas";
import { ID_PATTERN, marketOf } from "@/lib/market/markets";
import { ttlOf } from "@/lib/market/fetch-policy";

/**
 * 全市场快照的缓存时间。
 *
 * 原来是 60 秒，但记账脚本每分钟被拉起来一个新进程，进程内的缓存每次都是空的，
 * 于是等于每分钟全量拉一次 5200 多只股票——一个交易日 240 次、百来万条记录。
 * 腾讯的接口会被这种频率顶到 WAF（返回 501），K 线拉不到、结算就卡住。
 *
 * 三分钟足够：这些策略持股 10 个交易日，两次快照之间差三分钟不影响任何判断。
 * 真正需要最新的只有买卖窗口（9:25–9:30 和 14:40–15:00）和补涨冻结那半小时，
 * 那边由 record-journal 显式要求刷新。
 */
/**
 * ⚠️ **不要在 isomorphic 模块里 top-level import node 内置模块**（2026-10-23 实测）：
 * vite 会把 `import { readFile } from "node:fs/promises"` 转成**顶层解构**
 * （`const readFile = __vite__cjsImport0_...["readFile"]`），浏览器里一加载模块
 * 就抛「Module externalized for browser compatibility」——**整站 hydration 崩，
 * 页面能看不能点**（SSR 正常、测试全绿，肉眼极难发现）。
 * 10-16 那次只把顶层**调用**改成惰性，import 还在，症状一样。
 *
 * 所以这里的规矩：**node 内置模块一律函数内动态 import**（客户端不执行这段，
 * 服务端照常）。纯服务端文件才允许顶层 import（且文件名带 .server.ts）。
 */
const fsApi = () => import("node:fs/promises");

/** 读文本文件（服务端专用）。 */
const readText = async (path: string): Promise<string> => {
  const { readFile } = await fsApi();
  return readFile(path, "utf8");
};

/** 写文本文件（服务端专用）。 */
const writeText = async (path: string, data: string): Promise<void> => {
  const { writeFile } = await fsApi();
  await writeFile(path, data);
};

/** 建目录（递归）。 */
const mkdirp = async (dir: string): Promise<void> => {
  const { mkdir } = await fsApi();
  await mkdir(dir, { recursive: true });
};

/**
 * 拼路径。**不用 node:path**（理由同上：顶层 import node:path 也会在客户端崩）。
 * 只处理 POSIX 风格分隔符——本机和部署目标都是 macOS/Linux，够用。
 */
const dataPath = (...parts: string[]): string => [process.cwd(), ...parts].join("/");

/** 取父目录（等价 path.dirname，只处理 POSIX 分隔符）。 */
const parentDir = (path: string): string => path.slice(0, path.lastIndexOf("/"));

const TTL_MS = 3 * 60_000;
const INDEX_TTL_MS = 20_000;
/** 快照落盘的位置。进程内的缓存活不过一次记账，落盘才能跨进程复用。 */
const UNIVERSE_CACHE = () => dataPath("data", "universe-cache.json");
/** K 线接口的请求头。全市场快照和指数已走 providers 适配层（腾讯主、东财备）。 */
const KLINE_HEADERS = {
  "user-agent": "Mozilla/5.0",
  referer: "https://gu.qq.com/",
  accept: "application/json,text/plain,*/*",
};

const INDEX_IDS = ["sh510300", "sh000300", "sh000001", "sz399001", "sz399006", "sh000688"] as const;

let universeCache: { at: number; payload: Universe } | null = null;
let universeInflight: Promise<Universe> | null = null;
let indexCache: { at: number; rows: IndexQuote[] } | null = null;
const klineCache = new Map<string, { at: number; bars: Bar[] }>();
const trendCache = new Map<string, { at: number; trend: Trend }>();

type Snapshot = { at: number; payload: Universe };

async function readSnapshot(): Promise<Snapshot | null> {
  try {
    const text = await readText(UNIVERSE_CACHE());
    const parsed = JSON.parse(text) as Partial<Snapshot>;
    if (typeof parsed?.at !== "number" || !parsed.payload || !Array.isArray(parsed.payload.quotes)) return null;
    return { at: parsed.at, payload: parsed.payload as Universe };
  } catch {
    return null;
  }
}

/** 落盘要先写临时文件再改名：两个进程同时写的话，直接覆盖会把文件写成半截。 */
async function writeSnapshot(snapshot: Snapshot): Promise<void> {
  const target = UNIVERSE_CACHE();
  // 临时名带 pid **和随机数**：只带 pid 的话，同一个进程里两个并发协程
  // （比如两个请求同时触发拉快照）会算出同一个临时名，一个 rename 成功后
  // 另一个 ENOENT——写失败会被下面 catch 吞掉，表现为「这分钟没刷新」而不是报错。
  const staged = `${target}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    await mkdirp(parentDir(target));
    await writeText(staged, JSON.stringify(snapshot));
    await (await fsApi()).rename(staged, target);
  } catch {
    // 缓存写不进去不算错，最多是下一分钟多拉一次
    await (await fsApi()).rm(staged, { force: true }).catch(() => undefined);
  }
}

/**
 * 拉全市场 A 股报价。refresh 为 true 时忽略缓存重拉。
 *
 * 三层：进程内 → 落盘 → 真拉。落盘这层是为了跨进程复用：记账脚本每分钟起一个新进程，
 * 只靠进程内缓存的话等于没有缓存。返回的 Universe 带 asOf（快照时间）和 source，
 * 页面上要把「数据源 · 多久前」显示出来——主源降级时策略会静默不出票，
 * 那天就是靠翻日志才定位到的。
 */
async function loadUniverseInner(refresh: boolean): Promise<Universe> {
  const now = Date.now();
  if (!refresh && universeCache && now - universeCache.at < TTL_MS) {
    return universeCache.payload;
  }
  if (!refresh && universeInflight) return universeInflight;
  const run = (async () => {
    // 落盘快照也够新就不去打扰腾讯了
    if (!refresh) {
      const disk = await readSnapshot();
      if (disk && now - disk.at < TTL_MS) {
        universeCache = disk;
        return disk.payload;
      }
    }
    try {
      const payload = await fetchUniverse();
      const snapshot: Snapshot = { at: payload.asOf, payload };
      universeCache = snapshot;
      void writeSnapshot(snapshot);
      return payload;
    } catch {
      // 拉不到就用旧的：进程内的优先，再退到落盘的，并标成过期让页面能提示
      if (universeCache) return { ...universeCache.payload, stale: true };
      const disk = await readSnapshot();
      if (disk) {
        universeCache = disk;
        return { ...disk.payload, stale: true };
      }
      throw new Error("行情暂时拉不下来，请稍后再刷新");
    }
  })();
  universeInflight = run;
  try {
    return await run;
  } finally {
    universeInflight = null;
  }
}

/** 绝望底仓因子跟着行情快照走（2026-12-14）：所有 loadUniverse 消费方自动带 df。 */
export async function loadUniverse(refresh: boolean): Promise<Universe> {
  const u = await loadUniverseInner(refresh);
  try {
    const { enrichQuotesWithDespair } = await import("./despair-factors.ts");
    await enrichQuotesWithDespair(u.quotes as never);
  } catch {
    /* 因子富化失败不挡行情 */
  }
  return u;
}

/** 拉几只常用指数和沪深300ETF 的现价。返回名称、价格、涨跌额和涨跌幅（百分数）。主源腾讯，挂了自动换东方财富；都失败时尽量用上次结果。 */
export async function loadIndices(): Promise<IndexQuote[]> {
  if (indexCache && Date.now() - indexCache.at < INDEX_TTL_MS) return indexCache.rows;
  try {
    const rows = await fetchIndices(INDEX_IDS);
    indexCache = { at: Date.now(), rows };
    return rows;
  } catch {
    if (indexCache) return indexCache.rows;
    return [];
  }
}

/**
 * 拉一只股票最近约 120 根**不复权**日 K。id 是 sh、sz 或 bj 加六位代码。返回日期、开高低收和成交量。
 *
 * 这里必须是原始价，不能要前复权。账上记的买入价、止损价、卖出价都是当时用
 * 真实报价算出来的（未复权口径），结算时拿的 K 线得和它们同口径。用前复权的话，
 * 持仓期间一旦除权除息或高送转，K 线整段被往下调，而买入价不动，于是「跌到止损」
 * 会被提前触发，一笔真实亏掉一半的仓位被记成只亏了几个点。实测 10 送 10 的情形：
 * 股价从 10 元腰斩到 5 元，前复权口径下被算成 -3.0%（按止损价 9.7 成交）。
 *
 * 不复权带来的另一个问题在 exitFill 里解决了：除权日那天相对昨收会突然腰斩，
 * 单看跌幅会被误判成跌停封死而跳过。跌停最多只能跌 limitPct，超出这个幅度
 * 就一定不是跌停，所以那边按跌幅先把这种情况挡掉。
 */
export async function loadKline(id: string): Promise<{ id: string; bars: Bar[] }> {
  // 港/美（M1/M2）走东财港美行情域，和 A 股腾讯域完全分开；缓存口径相同。
  if (marketOf(id) !== "a") {
    const bars = await fetchOverseasKline(id);
    return { id, bars };
  }
  const hit = klineCache.get(id);
  if (hit && Date.now() - hit.at < ttlOf("kline")) return { id, bars: hit.bars };
  const url = `https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=${id},day,,,120`;
  const res = await fetch(url, {
    headers: KLINE_HEADERS,
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error("K 线暂时拉不下来");
  const body = (await res.json()) as {
    data?: Record<string, { qfqday?: string[][]; day?: string[][] }>;
  };
  const node = body.data?.[id];
  // 只认不复权 day（见函数头：账本是原始价口径，前复权会把除权日算成止损）。
  // 原先写 `qfqday ?? day`，一旦上游把 qfqday 也返回就会静默切到复权价；
  // 现在即使只有 qfqday 也拒绝使用，宁可报错让调用方按「拿不到 K 线」处理。
  const rows = node?.day ?? [];
  if (rows.length === 0 && Array.isArray(node?.qfqday) && node.qfqday.length > 0) {
    throw new Error("K 线只返回了前复权数据（qfqday），拒绝使用：账本口径必须是不复权");
  }
  const bars: Bar[] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const o = Number(row[1]);
    const c = Number(row[2]);
    const h = Number(row[3]);
    const l = Number(row[4]);
    const v = Number(row[5]);
    if (![o, c, h, l].every(Number.isFinite)) continue;
    bars.push({ date: row[0] ?? "", o, c, h, l, v: Number.isFinite(v) ? v : 0 });
  }
  klineCache.set(id, { at: Date.now(), bars });
  if (klineCache.size > 40) {
    const oldest = klineCache.keys().next().value;
    if (oldest) klineCache.delete(oldest);
  }
  return { id, bars };
}

/**
 * 拉一只指数最近一个交易日的分钟走势（分时）。腾讯同一个行情域名的 day/query 接口，
 * 返回 "HHMM 价格 成交量 累计成交额" 的分钟行。取最后一天（今天；盘前则是上一交易日），
 * 昨收优先取当天的 prec，没有就用快照行情里的昨收。画大盘分时用，约 30 秒缓存。
 */
export async function loadTrend(id: string): Promise<Trend> {
  const hit = trendCache.get(id);
  if (hit && Date.now() - hit.at < 30_000) return hit.trend;
  const url = `https://web.ifzq.gtimg.cn/appstock/app/day/query?code=${id}`;
  const res = await fetch(url, {
    headers: KLINE_HEADERS,
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error("分时暂时拉不下来");
  const body = (await res.json()) as {
    data?: Record<
      string,
      {
        data?: Array<{ date?: string; data?: string[]; prec?: string }>;
        qt?: Record<string, string[]>;
      }
    >;
  };
  const node = body.data?.[id];
  const days = node?.data ?? [];
  const last = days[days.length - 1];
  if (!last?.data || last.data.length < 2) throw new Error("分时暂时没有数据");
  const points: TrendPoint[] = [];
  for (const line of last.data) {
    const [time, price] = (line ?? "").split(" ");
    const value = Number(price);
    if (!/^\d{4}$/.test(time ?? "") || !Number.isFinite(value)) continue;
    points.push({ time, price: value });
  }
  if (points.length < 2) throw new Error("分时暂时没有数据");
  const qtRow = node?.qt?.[id];
  const prevClose = Number(last.prec ?? qtRow?.[4] ?? "");
  const trend: Trend = {
    id,
    date: last.date ?? "",
    prevClose: Number.isFinite(prevClose) && prevClose > 0 ? prevClose : null,
    points,
  };
  trendCache.set(id, { at: Date.now(), trend });
  if (trendCache.size > 8) {
    const oldest = trendCache.keys().next().value;
    if (oldest) trendCache.delete(oldest);
  }
  return trend;
}

function readRefresh(data: unknown): { refresh: boolean } {
  if (
    typeof data === "object" &&
    data !== null &&
    "refresh" in data &&
    (data as { refresh?: unknown }).refresh === true
  ) {
    return { refresh: true };
  }
  return { refresh: false };
}

/** 给页面用的全市场报价。可传 refresh: true 强制刷新。 */
export const getUniverse = createServerFn({ method: "GET" })
  .validator(readRefresh)
  .handler(async ({ data }) => loadUniverse(data.refresh));

/** 全市场涨跌分布（总览页用）。只回计数，不把几千只票塞给客户端（避免 SSR HTML 膨胀）。 */
export const getBreadth = createServerFn({ method: "GET" }).handler(async () => {
  const { limitTag } = await import("@/lib/market/model");
  const { bucketKey } = await import("@/lib/market/slim-universe");
  const universe = await loadUniverse(false);
  let up = 0;
  let down = 0;
  let flat = 0;
  let limitUp = 0;
  let limitDown = 0;
  // 分桶（效果图直方图）走共享口径 bucketKey；家数计数保持原有 chg>0 口径不动。
  const buckets = { upLimit: 0, gt7: 0, p5_7: 0, p3_5: 0, p0_3: 0, flat: 0, n0_3: 0, n3_5: 0, n5_7: 0, lt7: 0, downLimit: 0 };
  for (const q of universe.quotes) {
    const chg = q.chg ?? 0;
    if (chg > 0) up += 1;
    else if (chg < 0) down += 1;
    else flat += 1;
    const tag = limitTag(q);
    if (tag === "涨停") limitUp += 1;
    else if (tag === "跌停") limitDown += 1;
    buckets[bucketKey(chg, tag)] += 1;
  }
  return { up, down, flat, limitUp, limitDown, buckets, total: universe.quotes.length, asOf: universe.asOf, source: universe.source };
});

/** 小机问答（对话档）。POST { q, history } → { ok, answer } 或 { ok:false, error }。
 *  history 是这轮之前的对话（仅作 AI 上下文，不重复落盘）；本轮问答成功后按用户存档。 */
export const askButler = createServerFn({ method: "POST" })
  .validator((data: unknown) => {
    const d = typeof data === "object" && data !== null ? data : {};
    const q = typeof (d as { q?: unknown }).q === "string" ? (d as { q: string }).q.trim() : "";
    if (!q) throw new Error("问题不能为空");
    const raw = Array.isArray((d as { history?: unknown }).history) ? (d as { history: unknown[] }).history : [];
    const history = raw
      .filter((x): x is { role: "user" | "butler"; text: string } => {
        if (typeof x !== "object" || x === null) return false;
        const r = (x as { role?: unknown }).role;
        const t = (x as { text?: unknown }).text;
        return (r === "user" || r === "butler") && typeof t === "string";
      })
      .slice(-32) // 守住上下文窗口：最多带 16 轮（32 条）历史
      .map((x) => ({ role: x.role, text: x.text.slice(0, 4000) }));
    return { q, history };
  })
  .handler(async ({ data }) => {
    // 总开关硬闸：off 时连问答档都不许发出去（服务端判决，不靠 UI 隐藏）。
    const { isAgentOn } = await import("@/lib/market/agent-jobs");
    if (!(await isAgentOn())) {
      return { ok: false as const, error: "小机已被总开关停用——去 /ai 概览页打开「小机在岗」再聊" };
    }
    const { askButler } = await import("@/lib/market/butler");
    const { requireUserId } = await import("@/lib/auth/verify.server");
    const { appendMessages } = await import("@/lib/market/conversation-store");
    try {
      const userId = await requireUserId();
      const answer = await askButler(data.q, { history: data.history });
      // 落盘：本轮用户提问 + 小机回答。失败不影响本轮回答，但要照实说。
      await appendMessages(userId, [
        { role: "user", text: data.q },
        { role: "butler", text: answer },
      ]).catch(() => {});
      return { ok: true as const, answer };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });

/** 读本人（按用户隔离）的小机对话历史。没有 = 空数组，不报错。 */
export const getButlerHistory = createServerFn({ method: "GET" }).handler(async () => {
  const { requireUserId } = await import("@/lib/auth/verify.server");
  const { loadHistory } = await import("@/lib/market/conversation-store");
  return loadHistory(await requireUserId());
});

/** 清空本人的小机对话。 */
export const clearButlerHistory = createServerFn({ method: "POST" }).handler(async () => {
  const { requireUserId } = await import("@/lib/auth/verify.server");
  const { clearHistory } = await import("@/lib/market/conversation-store");
  await clearHistory(await requireUserId());
  return { ok: true as const };
});

/** 自媒体文案生成。POST { kind, platform } → { ok, text }。kind 见 studio.ts 的 StudioKind。 */
export const generateStudioCaption = createServerFn({ method: "POST" })
  .validator((data: unknown) => {
    const d = data as { genre?: unknown; topic?: unknown; platform?: unknown; extra?: unknown };
    const genres = ["ranking", "hotmoney", "event", "recap", "sentiment"] as const;
    const topics = ["stockVersus", "sectorVersus", "seats", "news", "daily", "ladder"] as const;
    const genre = (genres as readonly string[]).includes(String(d?.genre)) ? (d?.genre as (typeof genres)[number]) : "ranking";
    const topic = (topics as readonly string[]).includes(String(d?.topic)) ? (d?.topic as (typeof topics)[number]) : "stockVersus";
    return {
      genre,
      topic,
      platform: d?.platform === "wechat" ? ("wechat" as const) : ("douyin" as const),
      // 用户自己补的观点（可选，融进文案不抢戏）。截断防滥用。
      extra: typeof d?.extra === "string" ? d.extra.slice(0, 200) : "",
    };
  })
  .handler(async ({ data }) => {
    // 2026-11-16 修（ai-poster.ts 注释自认的洞）：文案生成也烧主人的接口额度，
    // 必须和 AI 海报/设计沟通同口径——只有主人账号能跑，不然任何登录用户
    // 都能消耗主人的 DeepSeek 额度。
    const { requirePrincipal } = await import("@/lib/auth/verify.server");
    const { isOwner } = await requirePrincipal();
    if (!isOwner) return { ok: false as const, error: "AI 文案只有主人账号能生成（烧的是主人的接口额度）" };
    const { generateCaption } = await import("@/lib/market/studio");
    try {
      return { ok: true as const, text: await generateCaption(data.genre, data.topic, data.platform, data.extra) };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });

/** 给页面用的指数行情。没有参数。 */
export const getIndices = createServerFn({ method: "GET" }).handler(async () => loadIndices());

/** 给页面用的回测运行记录。读本地 JSONL，只能在服务端跑（客户端导航时 loader 会在浏览器执行）。 */
export const getBacktestRuns = createServerFn({ method: "GET" }).handler(async () => loadBacktestRuns());

/** 给页面用的指数分时走势。id 限常用指数，例如 sh000001。 */
export const getTrend = createServerFn({ method: "GET" })
  .validator((data: unknown) => {
    const id =
      typeof data === "object" && data !== null && "id" in data && typeof (data as { id?: unknown }).id === "string"
        ? (data as { id: string }).id
        : "";
    if (!(INDEX_IDS as readonly string[]).includes(id)) throw new Error("只支持常用指数的分时");
    return { id };
  })
  .handler(async ({ data }) => loadTrend(data.id));

/** 给页面用的接力选股。按现在是不是尾盘、以及今天的日期去取名单。 */
export const getRelay = createServerFn({ method: "GET" }).handler(async () => {
  const phase = sessionPhase();
  return loadRelay(phase.tailHalf, phase.date);
});

/** 给页面用的 7x24 快讯。没有参数。 */
export const getNews = createServerFn({ method: "GET" }).handler(async () => loadNews());

function countTone(articles: StockArticle[], tone: StockArticle["tone"]): number {
  return articles.filter((item) => item.tone === tone).length;
}

/** 给页面用的个股消息。q 是代码或名称时搜一只并带上资讯；不传 q 时看账上还没卖的持仓，最多 8 只。 */
export const getSymbolNews = createServerFn({ method: "GET" })
  .validator((data: unknown) => {
    const q =
      typeof data === "object" && data !== null && "q" in data && typeof (data as { q?: unknown }).q === "string"
        ? (data as { q: string }).q.trim().slice(0, 20)
        : "";
    return { q };
  })
  .handler(async ({ data }) => {
    if (data.q) {
      let searchFailed = false;
      let articlesFailed = false;
      const matches = await searchStocks(data.q).catch(() => {
        searchFailed = true;
        return [] as StockHit[];
      });
      const picked = matches[0] ?? null;
      const articles = picked
        ? await loadStockArticles(picked.id).catch(() => {
            articlesFailed = true;
            return [] as StockArticle[];
          })
        : [];
      const chg = picked ? ((await stockChg([picked.id])).get(picked.id) ?? null) : null;
      return {
        q: data.q,
        matches,
        picked: picked ? { ...picked, chg } : null,
        articles,
        searchFailed,
        articlesFailed,
        groups: [] as { id: string; name: string; code: string; chg: number | null; articles: StockArticle[] }[],
      };
    }
    let days: { trades?: { id?: string; code?: string; name?: string; exit?: number | null }[] }[] = [];
    try {
      const { requireUserId } = await import("@/lib/auth/verify.server");
      const userId = await requireUserId();
      await ensureUserBook(userId);
      const book = await readUserBook<{ trades?: { id?: string; code?: string; name?: string; exit?: number | null }[] }>(userId);
      days = book.days;
    } catch {
      days = [];
    }
    const held: { id: string; name: string; code: string }[] = [];
    const seen = new Set<string>();
    for (const day of days) {
      for (const trade of day.trades ?? []) {
        if (trade.exit != null || !trade.id || seen.has(trade.id)) continue;
        seen.add(trade.id);
        held.push({ id: trade.id, name: trade.name || trade.id, code: trade.code || trade.id.slice(2) });
        if (held.length >= 8) break;
      }
      if (held.length >= 8) break;
    }
    const groups = await Promise.all(
      held.map(async (trade) => ({
        ...trade,
        articles: (await loadStockArticles(trade.id).catch(() => [] as StockArticle[])).slice(0, 8),
      })),
    );
    const moves = await stockChg(groups.map((group) => group.id));
    const withChg = groups
      .map((group) => ({ ...group, chg: moves.get(group.id) ?? null }))
      .sort((a, b) => countTone(b.articles, "bad") - countTone(a.articles, "bad"));
    return {
      q: "",
      matches: [] as StockHit[],
      picked: null,
      articles: [] as StockArticle[],
      searchFailed: false,
      articlesFailed: false,
      groups: withChg,
    };
  });

/** 给页面用的资金账。没有参数。金额在账里是万元。 */
export const getFlow = createServerFn({ method: "GET" }).handler(async () => loadFlow());

/** 给页面用的龙虎榜席位。没有参数。净额是万元。 */
export const getHotMoney = createServerFn({ method: "GET" }).handler(async () => loadHotMoney());

/** 两融个股明细（D3）。读 data/risk/margin-latest.json 产物，读不到带 why 不编造。 */
export const getMargin = createServerFn({ method: "GET" }).handler(async () => {
  try {
    const text = await readText(dataPath("data", "risk", "margin-latest.json"));
    const parsed = JSON.parse(text) as { date: string; rows: MarginRow[]; missing: number; fetchedAt: string };
    return { ...parsed, why: null as string | null };
  } catch (error) {
    return {
      date: "",
      rows: [] as MarginRow[],
      missing: 0,
      fetchedAt: null,
      why: `两融快照读不到（${(error as Error).message}）。先跑 node --experimental-strip-types --import ./scripts/alias.mjs scripts/fetch-margin.ts`,
    };
  }
});

/** 股东户数最近几期（D4）。id 带 sh/sz/bj 前缀，这里剥掉。拉不到抛错，页面降级。 */
export const getHolders = createServerFn({ method: "GET" })
  .validator((data: unknown) => {
    if (
      typeof data !== "object" ||
      data === null ||
      !("id" in data) ||
      typeof (data as { id?: unknown }).id !== "string" ||
      !/^(sh|sz|bj)\d{6}$/.test((data as { id: string }).id)
    ) {
      throw new Error("无效的股票代码");
    }
    return { id: (data as { id: string }).id };
  })
  .handler(async ({ data }) => fetchHolders(data.id.replace(/^(sh|sz|bj)/, "")));

/** 未来 90 天解禁（D4）。今天按服务器时钟算。 */
export const getLifts = createServerFn({ method: "GET" })
  .validator((data: unknown) => {
    if (
      typeof data !== "object" ||
      data === null ||
      !("id" in data) ||
      typeof (data as { id?: unknown }).id !== "string" ||
      !/^(sh|sz|bj)\d{6}$/.test((data as { id: string }).id)
    ) {
      throw new Error("无效的股票代码");
    }
    return { id: (data as { id: string }).id };
  })
  .handler(async ({ data }) => {
    const rows = await fetchLifts(data.id.replace(/^(sh|sz|bj)/, ""));
    return upcomingLifts(rows, new Date().toISOString().slice(0, 10));
  });

/** 给页面用的股指期货持仓。没有参数。单位是手。 */
export const getIndexFutures = createServerFn({ method: "GET" }).handler(async () => loadIndexFutures());

/**
 * 顶栏全局搜索（⌘K）。按名称或六位代码在全市场里找，最多 8 条。
 * 空查询直接回空，不拉行情——省得每次点开下拉都去请求一遍。
 * 港/美（M1/M2）：A 股名单里没有它们，字母/五位数字查询另走东财联想接口合并进来。
 */
export const getQuickSearch = createServerFn({ method: "GET" })
  .validator((data: unknown) => {
    const q =
      typeof data === "object" && data !== null && "q" in data && typeof (data as { q?: unknown }).q === "string"
        ? (data as { q: string }).q.trim().slice(0, 20)
        : "";
    return { q };
  })
  .handler(async ({ data }) => {
    const empty = { matches: [] as { id: string; code: string; name: string; chg: number | null }[] };
    if (!data.q) return empty;
    const universe = await loadUniverse(false).catch(() => null);
    const needle = data.q.toLowerCase();
    const aMatches = (universe?.quotes ?? [])
      .filter((quote) => quote.name.toLowerCase().includes(needle) || quote.code.includes(needle))
      .slice(0, 8)
      .map((quote) => ({ id: quote.id, code: quote.code, name: quote.name, chg: quote.chg }));
    // 字母或五位数字才可能是港美股代码/拼音，中文两字以上也可能是港股名（腾讯→腾讯控股）。
    // 联想接口失败静默降级成纯 A 股结果，不让整个搜索挂掉。
    const overseasLooks = /^[A-Za-z.]{1,6}$/.test(data.q) || /^\d{5}$/.test(data.q) || /^[\u4e00-\u9fff]{2,}$/.test(data.q);
    if (!overseasLooks) return { matches: aMatches };
    const overseas = await searchOverseas(data.q).catch(() => []);
    const seen = new Set(aMatches.map((m) => m.id));
    const overseasMatches = overseas
      .filter((hit) => !seen.has(hit.id))
      .slice(0, 8 - aMatches.length)
      .map((hit) => ({ id: hit.id, code: hit.code, name: `${hit.name}（${hit.market === "hk" ? "港股" : "美股"}）`, chg: null as number | null }));
    return { matches: [...aMatches, ...overseasMatches] };
  });

/** 给页面用的日 K。传入 { id }，id 形状见 markets.ts:ID_PATTERN（A 股 sh/sz/bj + 六位，港 hk + 五位，美 us + 字母代码）。 */
export const getKline = createServerFn({ method: "GET" })
  .validator((data: unknown) => {
    if (
      typeof data !== "object" ||
      data === null ||
      !("id" in data) ||
      typeof (data as { id?: unknown }).id !== "string"
    ) {
      throw new Error("无效的股票代码");
    }
    const id = (data as { id: string }).id;
    if (!ID_PATTERN.test(id)) throw new Error("无效的股票代码");
    return { id };
  })
  .handler(async ({ data }) => loadKline(data.id));

/** 港/美股报价（M1/M2）。东财港美行情域，拉不到带 why 让页面降级，不编造。 */
export const getOverseasQuote = createServerFn({ method: "GET" })
  .validator((data: unknown) => {
    if (
      typeof data !== "object" ||
      data === null ||
      !("id" in data) ||
      typeof (data as { id?: unknown }).id !== "string" ||
      marketOf((data as { id: string }).id) === "a"
    ) {
      throw new Error("无效的港美股代码");
    }
    return { id: (data as { id: string }).id };
  })
  .handler(async ({ data }) => {
    const quote = await fetchOverseasQuote(data.id).catch(() => null);
    return { quote, why: quote ? null : "港美股行情暂时拉不下来，稍后再试" };
  });

/** 读本机记录器状态。返回上次记录时间 at（毫秒，没有是 null）和是否正常 ok。 */
export const getRecorder = createServerFn({ method: "GET" }).handler(async () => {
  try {
    const text = await readText(dataPath("data", "recorder.json"));
    const parsed = JSON.parse(text) as { at?: unknown; ok?: unknown };
    return {
      at: typeof parsed.at === "number" ? parsed.at : null,
      ok: parsed.ok !== false,
    };
  } catch {
    return { at: null as number | null, ok: true };
  }
});

/**
 * 读当前用户的卖出提醒（顶栏铃铛 + Toast 的数据源）。
 *
 * data/sell-alerts.json 是记账进程的去重账本：每行 `用户id:日期:股票id:原因`，
 * 保证同一笔只提醒一次。这里没有"时间戳"，顺序就是记账顺序，新的在队尾。
 * 页面拿回去后按"已读水位"（最后一条的 key）切未读，水位存在浏览器里。
 * 原因：stop 止损 / target 目标价 / time 到期。
 */
export const getSignalLogCodes = createServerFn({ method: "GET" })
  .inputValidator((date: unknown) => (typeof date === "string" ? date : ""))
  .handler(async ({ data: date }: { data: string }) => {
    try {
      const { readSignals } = await import("@/lib/market/signal-log");
      const log = readSignals();
      if (log.missing) return { codes: null as string[] | null, why: log.missing };
      const codes = [
        ...new Set(
          log.rows
            .filter((row) => !date || row.tradingDate === date)
            .map((row) => row.code.replace(/^(sh|sz|bj)/i, "").trim())
            .filter(Boolean),
        ),
      ];
      return { codes, why: null as string | null };
    } catch (err) {
      return { codes: null as string[] | null, why: (err as Error).message };
    }
  });

export const getSellAlerts = createServerFn({ method: "GET" }).handler(async () => {
  const empty = { alerts: [] as SellAlert[] };
  try {
    const { requireUserId } = await import("@/lib/auth/verify.server");
    const userId = await requireUserId();
    const text = await readText(dataPath("data", "sell-alerts.json"));
    const parsed = JSON.parse(text) as { sells?: unknown };
    if (!Array.isArray(parsed.sells)) return empty;
    const mine = parsed.sells.filter(
      (key): key is string => typeof key === "string" && key.startsWith(`${userId}:`),
    );
    if (mine.length === 0) return empty;
    // 带上股票名和卖出价：去账本里按 日期+id 找这笔成交。
    const book = await readUserBook<PaperDay>(userId).catch(() => null);
    const alerts = mine.slice(-20).reverse().map((key) => {
      const [, date = "", id = "", reason = ""] = key.split(":");
      const trade = book?.days.find((day) => day.date === date)?.trades.find((item) => item.id === id);
      return {
        key,
        date,
        id,
        reason: reason === "stop" ? "止损" : reason === "target" ? "目标价" : reason === "time" ? "到期" : reason,
        name: trade?.name ?? null,
        exit: trade?.exit ?? null,
      };
    });
    return { alerts };
  } catch {
    return empty;
  }
});

export type SellAlert = {
  /** 去重账本里的原值，当"已读水位"用：存最后一条的 key。 */
  key: string;
  date: string;
  id: string;
  reason: string;
  name: string | null;
  exit: number | null;
};

export type NavPoint = {
  date: string;
  /** 等权逐笔净值：1 + 所有笔平均收益（record-journal.ts 里定义，两边别各说各话）。 */
  nav: number;
  /** 沪深300 对首个记录交易日归一。index 缺失的旧点为 null，图上断开。 */
  benchmark: number | null;
};

/** 净值曲线。读不到文件/没登录都算空数组，页面显示空态而不是报错。 */
export const getNavHistory = createServerFn({ method: "GET" }).handler(async () => {
  const empty = { points: [] as NavPoint[] };
  try {
    const { requireUserId } = await import("@/lib/auth/verify.server");
    const userId = await requireUserId();
    const text = await readText(dataPath("data", "nav-history.json"));
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const mine = parsed[userId];
    if (!Array.isArray(mine)) return empty;
    const raw = mine as { date?: unknown; nav?: unknown; index?: unknown }[];
    // benchmark 在读取方对首个有 index 的点归一，写入方只记原始点位。
    const first = raw.find((p) => typeof p.index === "number" && p.index > 0);
    const firstIndex = first && typeof first.index === "number" ? first.index : null;
    const points = raw
      .filter((p) => typeof p.date === "string" && typeof p.nav === "number")
      .map((p) => {
        const index = typeof p.index === "number" && p.index > 0 ? p.index : null;
        return {
          date: p.date as string,
          nav: p.nav as number,
          benchmark: firstIndex != null && index != null ? index / firstIndex : null,
        };
      });
    return { points };
  } catch {
    return empty;
  }
});

/**
 * 读当前登录用户的交易日记。
 *
 * personal 表示是不是本人账本。why 是拿不到的原因——**必须带回去**：
 * 早先这里 catch 里直接返回空账本，页面于是回退去显示浏览器本地那份账，
 * 而本机那份是空的，于是出现「账本全是 0、当前持有 0 只」，看着像数据丢了。
 * 实际上服务端账本好好地在那儿（2026-10-05 查：2 天 71 笔），只是没登录到。
 * 页面要能说清「这是空账，因为拿不到你服务端的账」，就得知道原因。
 */
export const getServerJournal = createServerFn({ method: "GET" }).handler(async () => {
  try {
    const { requireUserId } = await import("@/lib/auth/verify.server");
    const userId = await requireUserId();
    await ensureUserBook(userId);
    const book = await readUserBook<PaperDay>(userId);
    return { days: book.days, personal: true as const, why: null as string | null };
  } catch (error) {
    // 记一条日志。静默返回空账本是 2026-10-05 下午查了三轮才定位到的原因：
    // 页面上只看到「当前持有 0 只」，服务端这边一点线索都没有。
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[journal] 服务端账本读不到：${message}`);
    const denied = /unauthorized|unauthenticated|401/i.test(message);
    return {
      days: [] as PaperDay[],
      personal: false as const,
      why: denied ? "没登录或登录状态过期" : message || "读服务端账本失败",
    };
  }
});

/** 读选股规则。读不到文件就用默认规则。 */
export const getRules = createServerFn({ method: "GET" }).handler(async () => readRules());

/** 保存选股规则。区间要左边小于右边，填不完整会报错。选股条件变了，版本号加一。 */
export const saveRules = createServerFn({ method: "POST" })
  .validator((data: unknown) => {
    const parsed = parseRules(data);
    if (!parsed) throw new Error("规则填得不完整，区间要左边小于右边");
    return parsed;
  })
  .handler(async ({ data }) => writeRules(data));

/** 读页面偏好（策略、板块、价位、市值）。读不到就用默认。 */
export const getPrefs = createServerFn({ method: "GET" }).handler(async () => {
  const { requireUserId } = await import("@/lib/auth/verify.server");
  return readPrefs(await requireUserId());
});

/** 保存页面偏好。填不对会报错。 */
export const savePrefs = createServerFn({ method: "POST" })
  .validator((data: unknown) => {
    const parsed = parsePrefs(data);
    if (!parsed) throw new Error("偏好没填对");
    return parsed;
  })
  .handler(async ({ data }) => {
    const { requireUserId } = await import("@/lib/auth/verify.server");
    return writePrefs(await requireUserId(), data);
  });

// ── 预警微信推送（PushPlus）配置 ─────────────────────────────
// 推送只在记账进程为主人账号发声时触发，所以配置也只许主人动。
// token 是密钥：服务端只回「是否已配置 + 末四位」，完整值永远不出服务端。

const pushConfigPath = () => dataPath("data", "push-config.json");

async function readPushToken(): Promise<string | null> {
  try {
    const parsed = JSON.parse(await readText(pushConfigPath()));
    return typeof parsed.token === "string" && parsed.token.trim() ? parsed.token.trim() : null;
  } catch {
    return null;
  }
}

/** 推送配置状态。谁都能调（铃铛人人可见），非主人只回 allowed: false。 */
export const getPushStatus = createServerFn({ method: "GET" }).handler(async () => {
  const { requirePrincipal } = await import("@/lib/auth/verify.server");
  const { isOwner } = await requirePrincipal();
  if (!isOwner) return { allowed: false as const, configured: false, tail: null as string | null };
  const token = await readPushToken();
  return { allowed: true as const, configured: token != null, tail: token ? token.slice(-4) : null };
});

/** 保存/清除 PushPlus token。传空字符串 = 清除，回到只发 Mac 通知。 */export const savePushConfig = createServerFn({ method: "POST" })
  .validator((data: unknown) => {
    if (typeof data !== "object" || data == null || typeof (data as { token?: unknown }).token !== "string") {
      throw new Error("token 没填对");
    }
    return { token: (data as { token: string }).token.trim() };
  })
  .handler(async ({ data }) => {
    const { requirePrincipal } = await import("@/lib/auth/verify.server");
    const { isOwner } = await requirePrincipal();
    if (!isOwner) throw new Error("只有主人账号能改推送配置");
    await mkdirp(dataPath("data"));
    await writeText(pushConfigPath(), JSON.stringify({ token: data.token }, null, 2));
    return { ok: true as const, configured: data.token !== "", tail: data.token ? data.token.slice(-4) : null };
  });

// ── AI 因子管理（/factors 页的「AI 因子管理」区块）────────────────
// AI 只许提议因子进待验队列：表达式进 factor-expr 白名单编译器，不碰判决逻辑、
// 不碰持仓下单。apiKey 是密钥：服务端只回尾四位，完整值不出服务端。
// factor-queue 有 node:fs——和 factor-runs-file 一样只活在这条 server fn 里，别打进组件。

/** 待验队列（AI/人工预登记的因子 + 淘汰状态）。 */
export const getFactorQueue = createServerFn({ method: "GET" }).handler(async () => readQueue());

/** 大脑页接口档案状态：档案列表（key 只回尾号）+ 启用中那套 + 自动进化开关。谁都能调，非主人只回 allowed: false。 */
export const getAIStatus = createServerFn({ method: "GET" }).handler(async () => {
  const { requirePrincipal } = await import("@/lib/auth/verify.server");
  const { readAIPrefs } = await import("@/lib/market/ai-prefs");
  const { getActiveConfig } = await import("@/lib/market/ai-profiles");
  const { isOwner } = await requirePrincipal();
  const [prefs, profiles] = await Promise.all([readAIPrefs(), readProfiles()]);
  const { fallbackCandidates } = await import("@/lib/market/factor-queue");
  const base = {
    autoEvolve: prefs.autoEvolve,
    activeId: profiles.activeId,
    profiles: profiles.profiles.map(profileStatus),
    // 主备切换链（和 callAIWithFallback 同一个纯函数，不另写一遍）：主档案超时/
    // 报错按这个顺序自动切，封顶两个。只回名字+模型，key 照旧不出服务端。
    fallbackOrder: fallbackCandidates(profiles).map((c) => {
      const p = profiles.profiles.find((x) => x.id === c.profileId);
      return p ? `${p.name}（${p.model}）` : c.profileId;
    }),
    ...(await aiStatus(await getActiveConfig(profiles))),
  };
  if (!isOwner) return { allowed: false as const, ...base };
  return { allowed: true as const, ...base };
});

/** 新建/更新接口档案。id 空 = 新建；apiKey 留空 = 保留旧 key。 */
export const saveAIProfile = createServerFn({ method: "POST" })
  .validator((data: unknown) => {
    const d = data as {
      id?: unknown;
      name?: unknown;
      baseUrl?: unknown;
      apiKey?: unknown;
      model?: unknown;
      pricePromptPerM?: unknown;
      priceCompletionPerM?: unknown;
    };
    if (typeof d?.name !== "string" || typeof d?.baseUrl !== "string" || typeof d?.apiKey !== "string" || typeof d?.model !== "string") {
      throw new Error("档案没填对（name / baseUrl / apiKey / model 都要是字符串）");
    }
    const optPrice = (v: unknown): string | undefined => {
      if (v === undefined || v === null) return undefined;
      if (typeof v !== "string") throw new Error("单价要是字符串（元/百万 tokens），不填就不算费用");
      return v;
    };
    return {
      id: typeof d.id === "string" && d.id ? d.id : undefined,
      name: d.name,
      baseUrl: d.baseUrl,
      apiKey: d.apiKey,
      model: d.model,
      pricePromptPerM: optPrice(d.pricePromptPerM),
      priceCompletionPerM: optPrice(d.priceCompletionPerM),
    };
  })
  .handler(async ({ data }) => {
    const { requirePrincipal } = await import("@/lib/auth/verify.server");
    const { upsertProfile, writeProfiles } = await import("@/lib/market/ai-profiles");
    const { isOwner } = await requirePrincipal();
    if (!isOwner) throw new Error("只有主人账号能改 AI 接口档案");
    const result = upsertProfile(await readProfiles(), data, new Date().toISOString());
    if (!result.ok) throw new Error(result.error);
    await writeProfiles(result.file);
    return { ok: true as const, profile: profileStatus(result.profile), activeId: result.file.activeId };
  });

/** 删除接口档案。删掉启用中的那套后 activeId 清空（闭环停在未配置）。 */
export const deleteAIProfile = createServerFn({ method: "POST" })
  .validator((data: unknown) => {
    const d = data as { id?: unknown };
    if (typeof d?.id !== "string" || !d.id) throw new Error("id 缺失");
    return { id: d.id };
  })
  .handler(async ({ data }) => {
    const { requirePrincipal } = await import("@/lib/auth/verify.server");
    const { removeProfile, writeProfiles } = await import("@/lib/market/ai-profiles");
    const { isOwner } = await requirePrincipal();
    if (!isOwner) throw new Error("只有主人账号能改 AI 接口档案");
    const file = removeProfile(await readProfiles(), data.id);
    await writeProfiles(file);
    return { ok: true as const, activeId: file.activeId };
  });

/** 启用某套档案（闭环立刻切到它）；传 null 停用全部。 */
export const setActiveAIProfile = createServerFn({ method: "POST" })
  .validator((data: unknown) => {
    const d = data as { id?: unknown };
    if (d?.id !== null && typeof d?.id !== "string") throw new Error("id 必须是字符串或 null");
    return { id: d.id };
  })
  .handler(async ({ data }) => {
    const { requirePrincipal } = await import("@/lib/auth/verify.server");
    const { setActiveProfile, writeProfiles } = await import("@/lib/market/ai-profiles");
    const { isOwner } = await requirePrincipal();
    if (!isOwner) throw new Error("只有主人账号能改 AI 接口档案");
    const file = setActiveProfile(await readProfiles(), data.id);
    await writeProfiles(file);
    return { ok: true as const, activeId: file.activeId };
  });

/** 从 OpenAI 兼容接口拉模型清单（/models），给弹窗里的模型下拉用。Ollama 的 {models:[{name}]} 和 OpenAI 的 {data:[{id}]} 都认。 */
export const listAIModels = createServerFn({ method: "POST" })
  .validator((data: unknown) => {
    const d = data as { baseUrl?: unknown; apiKey?: unknown };
    if (typeof d?.baseUrl !== "string" || typeof d?.apiKey !== "string") throw new Error("baseUrl / apiKey 没填对");
    return { baseUrl: d.baseUrl.trim().replace(/\/+$/, ""), apiKey: d.apiKey.trim() };
  })
  .handler(async ({ data }) => {
    const { requirePrincipal } = await import("@/lib/auth/verify.server");
    const { isOwner } = await requirePrincipal();
    if (!isOwner) throw new Error("只有主人账号能拉模型清单");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15_000);
    try {
      const res = await fetch(`${data.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${data.apiKey}` },
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`接口 HTTP ${res.status}`);
      const body = (await res.json()) as { data?: { id?: string }[]; models?: { name?: string }[] };
      const ids = [...(body.data ?? []).map((m) => m.id), ...(body.models ?? []).map((m) => m.name)].filter((v): v is string => typeof v === "string" && v.length > 0);
      return { ok: true as const, models: [...new Set(ids)].slice(0, 200) };
    } finally {
      clearTimeout(timer);
    }
  });

/** 测一个接口通不通：最小一轮对话 + 计时 + 按填的单价算本次费用。不入 ai-log（不算进化轮）。 */
export const testAIProfile = createServerFn({ method: "POST" })
  .validator((data: unknown) => {
    const d = data as { baseUrl?: unknown; apiKey?: unknown; model?: unknown; pricePromptPerM?: unknown; priceCompletionPerM?: unknown };
    if (typeof d?.baseUrl !== "string" || typeof d?.apiKey !== "string" || typeof d?.model !== "string") {
      throw new Error("baseUrl / apiKey / model 没填对");
    }
    const optPrice = (v: unknown): number | null => {
      if (v === undefined || v === null || v === "") return null;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) throw new Error("单价要是非负数");
      return n;
    };
    return {
      baseUrl: d.baseUrl.trim(),
      apiKey: d.apiKey.trim(),
      model: d.model.trim(),
      pricePromptPerM: optPrice(d.pricePromptPerM),
      priceCompletionPerM: optPrice(d.priceCompletionPerM),
    };
  })
  .handler(async ({ data }) => {
    const { requirePrincipal } = await import("@/lib/auth/verify.server");
    const { isOwner } = await requirePrincipal();
    if (!isOwner) throw new Error("只有主人账号能测接口");
    const { callAI } = await import("@/lib/market/factor-queue");
    const started = Date.now();
    try {
      await callAI(
        { baseUrl: data.baseUrl.replace(/\/+$/, ""), apiKey: data.apiKey, model: data.model },
        "连通性测试：只回复 ok 两个字母。",
        { layer: "test", trigger: "test", pricePromptPerM: data.pricePromptPerM, priceCompletionPerM: data.priceCompletionPerM },
      );
      return { ok: true as const, ms: Date.now() - started };
    } catch (error) {
      return { ok: false as const, ms: Date.now() - started, error: error instanceof Error ? error.message : String(error) };
    }
  });

/**
 * AI 额度闸（design/MEMBERSHIP.md §四）：非主人按 plan 限每日次数，过闸先记账再跑。
 * 计数按上海自然日；失败的调用也计（刷重试不免费）。主人（admin）无限、不计。
 */
/** 统一总开关硬闸（2026-11-15 全仓复检补）：所有会产生 AI 调用的入口都先过这一句。
 *  fail-closed：读不到/损坏/明确关闭一律拒绝，不在没把握时花钱。 */
async function assertAgentOn(): Promise<void> {
  const { isAgentOn } = await import("@/lib/market/agent-jobs");
  if (!(await isAgentOn())) {
    throw new Error("小机已被总开关停用——去 /ai 概览页打开「小机在岗」再使用");
  }
}

async function aiGate(user: { userId: string; isOwner: boolean; plan: string | null }, kind: "evolve" | "diagnose"): Promise<void> {
  // 总开关先闸：主人也一样，off 时任何进化/诊断调用都不许发出去。
  await assertAgentOn();
  if (user.isOwner) return;
  const { assertAIQuota, bumpAIQuota } = await import("@/lib/auth/quota");
  const { shanghaiDate } = await import("@/lib/market/session");
  const today = shanghaiDate();
  await assertAIQuota(user, kind, today);
  await bumpAIQuota(user.userId, kind, today);
}

/** 让 AI 跑一轮闭环：读最近判决 → 提议新因子 → 校验后进队列。 */
export const runFactorAI = createServerFn({ method: "POST" }).handler(async () => {
  const { requirePrincipal } = await import("@/lib/auth/verify.server");
  const { userId, isOwner, plan } = await requirePrincipal();
  await aiGate({ userId, isOwner, plan }, "evolve");
  const { FACTORS } = await import("@/lib/market/factors");
  return runFactorAILoop({
    readRows: readFactorRuns,
    existingFactors: FACTORS.map((f) => ({ id: f.id, name: f.name })),
  });
});

// ── 策略层 AI 管理（/positions 策略追踪页的「AI 挑战者」面板）────
// AI 只许提名挑战者（出场参数旋钮），转正/淘汰由 record-journal 里预先登记的
// Welch 判决说了算。配置和因子层共用同一份 data/ai-config.json。

/** 挑战者名单 + 各策略当前冠军参数。 */
export const getChallengers = createServerFn({ method: "GET" }).handler(async () => {
  const { readChallengers, readChampions, loadChallengerRule } = await import("@/lib/market/challenger");
  const [chal, champions, rule] = await Promise.all([readChallengers(), readChampions(), loadChallengerRule()]);
  // 真实规则一起返回（2026-11-14）：面板上原先硬编码「30 笔 / t≥1.5 / 淘汰 t≤-2」，
  // 而实际规则是 minTrades=12 / rejectT=-1.5——文案和事实对不上，用户会被误导。
  // 阈值是运行时数据（可被 challenger-rule.json 覆盖），必须读出来渲染，不许写死。
  return { list: chal.list, champions, rule };
});

/** 因子死因档案（最近 100 条，新的在前）。UI 升级 2026-10：进化页 ⓘ 点开可见判决依据。 */
export const getTombstones = createServerFn({ method: "GET" }).handler(async () => {
  const { readTombstones } = await import("@/lib/market/factor-tombstones");
  return (await readTombstones()).slice(0, 100);
});

/**
 * 策略基因组的候选 + 策略层的全池回测判决（策略基因组页 / 因子页「因子→策略的去向」用）。
 *
 * 为什么要有这个读口：这两份数据（data/strategy-genome.json 和
 * data/strategy-verdicts.json）之前**只有服务端在读**——策略闸靠前者决定停不停用某套策略，
 * 但「AI 到底在提什么、判得对不对」在界面上一个字都看不到。用户没法监督 AI 提了什么、
 * 判得对不对，这跟「AI 只有请求权」的前提是矛盾的：看不见就谈不上监督。
 *
 * 读不到就返回空（不编数）：没有基因组候选是正常状态（还没提过）。
 */
export const getGenomeView = createServerFn({ method: "GET" }).handler(async () => {
  const { readGenome } = await import("@/lib/market/strategy-genome");
  const { readBacktestVerdicts } = await import("@/lib/market/strategy-gate");
  const { readEvidenceReport } = await import("@/lib/market/money-path-evidence");
  const [file, verdicts, evidence] = await Promise.all([readGenome(), readBacktestVerdicts(), readEvidenceReport()]);
  return { candidates: file.list, strategyVerdicts: verdicts, evidence };
});

/** 深谷 MA5 v1 独立纸面判决状态；没有开始的实验返回 null。 */
export const getDeepValleyPaperView = createServerFn({ method: "GET" }).handler(async () => {
  const { readDeepValleyPaperState } = await import("@/lib/market/deep-valley-paper");
  return readDeepValleyPaperState();
});

/**
 * 失败归因数据（失败归因页用）：逐笔亏损按退出原因分 cause + 挑战者判决归因。
 * 读不到账本/没有亏损 → summary.losses=0、verdicts=[]，不编造。
 */
export const getLossAttribution = createServerFn({ method: "GET" }).handler(async () => {
  const { readUserBook, OWNER_ID } = await import("@/lib/market/book-file");
  const { attributeTradeLoss, summarizeTradeLosses, readChallengerVerdicts } = await import("@/lib/market/loss-attrib");
  type BookTrade = {
    id: string;
    name?: string;
    entry?: number;
    exit?: number | null;
    stop?: number;
    target?: number;
    style?: string;
    variant?: string;
    exitReason?: string;
    /** 2026-10-28 回填时写下的来源标记；缺 = 记账当场记的原始记录。 */
    exitReasonSource?: string;
    /** 日线撮合还是盘中快照——分辨「跳空」和「盘中滑点」要用。 */
    exitKind?: "intraday" | "daily";
  };
  const book = await readUserBook<{ trades?: BookTrade[] }>(OWNER_ID).catch(() => null);
  // 排除所有独立纸面策略（strategyId）与前瞻腿，真实亏损归因不混研究样本。
  const trades = (book?.days ?? []).flatMap((day) => day.trades ?? []).filter((t) => {
    const x = t as BookTrade & { strategyId?: string | null };
    return !x.strategyId && x.variant !== "foresight";
  });
  const attribs = trades.map((t) => attributeTradeLoss(t)).filter((x): x is NonNullable<typeof x> => x != null);
  return {
    summary: summarizeTradeLosses(attribs),
    verdicts: await readChallengerVerdicts(),
  };
});

/** 待人工确认的核心规则变更 + 最近审计。 */
/**
 * 规则改动的效果回验（2026-11-14）：把「改完到底有没有用」摆到 /ai 页。
 *
 * 为什么单独一个 serverFn 而不是塞进 getPendingRuleChanges：回验结果是
 * **后验事实**（改完 10 个交易日后才知道），和「待批 / 审计」这种即时状态
 * 不是一类东西，读法也不同（按 at+key 关联）。放一起会让那个接口语义发糊。
 *
 * 只读；读不到返回空数组 + 原因，不编。
 */
export const getRuleChangeEffects = createServerFn({ method: "GET" }).handler(async () => {
  try {
    const { readRuleChangeEffects } = await import("@/lib/market/rule-change-effect");
    return { effects: await readRuleChangeEffects(), why: null as string | null };
  } catch (err) {
    return { effects: [], why: (err as Error).message };
  }
});

export const getPendingRuleChanges = createServerFn({ method: "GET" }).handler(async () => {
  const { readPendingRuleChanges, readRuleChangeLog } = await import("@/lib/market/optimize");
  return { pending: await readPendingRuleChanges(), log: (await readRuleChangeLog()).slice(0, 30) };
});

/** 人工批准一条核心规则变更（owner 专属）。 */
export const applyRuleChange = createServerFn({ method: "POST" })
  .validator((data: { id: string }) => data)
  .handler(async ({ data }) => {
    const { requirePrincipal } = await import("@/lib/auth/verify.server");
    const { isOwner } = await requirePrincipal();
    if (!isOwner) return { ok: false as const, error: "只有主人能改判决规则" };
    const { applyPendingRuleChange } = await import("@/lib/market/optimize");
    const item = await applyPendingRuleChange(data.id);
    return item ? { ok: true as const, item } : { ok: false as const, error: "没找到这条待确认（可能已处理）" };
  });

/** 人工驳回一条核心规则变更（owner 专属）。 */
export const rejectRuleChange = createServerFn({ method: "POST" })
  .validator((data: { id: string }) => data)
  .handler(async ({ data }) => {
    const { requirePrincipal } = await import("@/lib/auth/verify.server");
    const { isOwner } = await requirePrincipal();
    if (!isOwner) return { ok: false as const, error: "只有主人能改判决规则" };
    const { rejectPendingRuleChange } = await import("@/lib/market/optimize");
    const item = await rejectPendingRuleChange(data.id);
    return item ? { ok: true as const, item } : { ok: false as const, error: "没找到这条待确认（可能已处理）" };
  });

/** 在跑挑战者各自攒到的已平仓样本数（每侧目标数由运行时规则 minTrades 决定，当前值见 challenger-rule.json）。和记账进程同一个分桶口径。 */
export const getChallengerSamples = createServerFn({ method: "GET" }).handler(async () => {
  const { OWNER_ID, readUserBook } = await import("@/lib/market/book-file");
  const { bucketReturns, CHALLENGER_BENCHMARK_KEY, loadChallengerRule, readChallengers } = await import("@/lib/market/challenger");
  const rule = await loadChallengerRule();
  const book = await readUserBook<{ date?: string; signalTime?: string; trades: { entry?: number; exit?: number | null; style?: string; variant?: string }[] }>(OWNER_ID).catch(() => null);
  // 2026-11-17 D-RESUME：解冻变体（experiment-allowlist 点名）的判决样本从
  // 解冻日起重新计数——预登记口径，旧笔是先验、混进去会带 10 月反弹段的选择偏差。
  let exemptVariants = new Set<string>();
  let resumeSince: string | null = null;
  try {
    const { readFile } = await fsApi();
    const allow = JSON.parse(await readFile("data/experiment-allowlist.json", "utf8")) as { variants?: unknown; at?: string };
    if (Array.isArray(allow.variants)) exemptVariants = new Set(allow.variants.filter((v): v is string => typeof v === "string"));
    resumeSince = allow.at ?? null;
  } catch { /* 无文件=无豁免 */ }
  // 截断桶（解冻变体用）+ 全量桶（冠军对照、非豁免变体用）
  const bucketsSince = resumeSince ? bucketReturns(book?.days ?? [], resumeSince) : null;
  const bucketsAll = bucketReturns(book?.days ?? []);
  const { list } = await readChallengers();
  const counts: Record<string, { n: number; target: number; champN: number }> = {};
  for (const c of list) {
    // 2026-12-15：promoted 变体仍在独立建仓，样本进度照显示（面板行要读 counts）。
    if (c.status !== "running" && c.status !== "promoted") continue;
    const key = `${c.style}:${c.id}`;
    // D-RESUME 解冻变体：n 从解冻日起算（预登记）；冠军对照与其他变体：全量
    const n = exemptVariants.has(c.id) && bucketsSince
      ? (bucketsSince.get(key) ?? []).length
      : (bucketsAll.get(key) ?? []).length;
    counts[c.id] = {
      n,
      target: rule.minTrades,
      // Welch 判决是双样本检验：挑战者和冠军两边各攒够 minTrades 才判，单边够数不算数。
      // 2026-12-18：变体独立、不属于母体，对照与判决共用现役基准（不再按 c.style:champion）。
      champN: (bucketsAll.get(CHALLENGER_BENCHMARK_KEY) ?? []).length,
    };
  }
  return counts;
});

/** 挑战者参数敏感度报告（VT3 判决旁路评估）：按 id 索引，判决落地时由记账进程写入。 */
export const getChallengerRobustness = createServerFn({ method: "GET" }).handler(async () => {
  const { readRobustness } = await import("@/lib/market/challenger-robust");
  const { list } = await readRobustness();
  const byId: Record<string, (typeof list)[number]> = {};
  for (const r of list) byId[r.id] = r;
  return byId;
});

/** 让 AI 提名一轮挑战者：校验通过的直接 running，记账进程当天开始并行攒样本。 */
export const runStrategyAI = createServerFn({ method: "POST" }).handler(async () => {
  const { requirePrincipal } = await import("@/lib/auth/verify.server");
  const { userId, isOwner, plan } = await requirePrincipal();
  await aiGate({ userId, isOwner, plan }, "evolve");
  const { runStrategyAILoop } = await import("@/lib/market/strategy-ai");
  return runStrategyAILoop();
});

/** 一键完整进化：全局诊断（观察）→ 因子层 → 策略层，各层各自记账（ai-log）。诊断的建议本轮就进两层 prompt。 */
export const runEvolve = createServerFn({ method: "POST" }).handler(async () => {
  const { requirePrincipal } = await import("@/lib/auth/verify.server");
  const { userId, isOwner, plan } = await requirePrincipal();
  await aiGate({ userId, isOwner, plan }, "evolve");
  const { runEvolveLoop } = await import("@/lib/market/evolve");
  const { FACTORS } = await import("@/lib/market/factors");
  return runEvolveLoop(
    { readRows: readFactorRuns, existingFactors: FACTORS.map((f) => ({ id: f.id, name: f.name })) },
    "manual",
    // 生产路径：四层都跑真的。基因组层要显式声明 allowRealGenome（漏注入假实现时
    // 编排会抛错，别偷偷调真接口——见 evolve.ts 的说明）。
    { allowRealGenome: true },
  );
});

/** AI 运行账本（自我进化历史）。非主人只回 allowed: false。 */
export const getAILog = createServerFn({ method: "GET" }).handler(async () => {
  const { requirePrincipal } = await import("@/lib/auth/verify.server");
  const { isOwner } = await requirePrincipal();
  if (!isOwner) return { allowed: false as const, entries: [] as Awaited<ReturnType<typeof readAILog>> };
  return { allowed: true as const, entries: await readAILog() };
});

// ── AI 大脑诊断层（agent-loop.ts，design/AI-BRAIN.md 方案 A 第一步）──
// 只诊断不行动：读整个账本出报告，规则变更只生成请求给人拍板。

/** 最近一次全局诊断报告（agent-diagnosis.json）。非主人回 null。 */
export const getAgentDiagnosis = createServerFn({ method: "GET" }).handler(async () => {
  const { requirePrincipal } = await import("@/lib/auth/verify.server");
  const { isOwner } = await requirePrincipal();
  if (!isOwner) return null;
  const { readAgentDiagnosis } = await import("@/lib/market/agent-loop");
  return readAgentDiagnosis();
});

/** 手动跑一轮全局诊断：结果落 agent-diagnosis.json + ai-log（layer=agent）。 */
export const runAgentDiagnose = createServerFn({ method: "POST" }).handler(async () => {
  const { requirePrincipal } = await import("@/lib/auth/verify.server");
  const { userId, isOwner, plan } = await requirePrincipal();
  await aiGate({ userId, isOwner, plan }, "diagnose");
  const { runAgentDiagnosis } = await import("@/lib/market/agent-loop");
  return runAgentDiagnosis("manual");
});

// ── Vibe-Trading MCP 工具矿山（vt-tools.ts，design/AI-BRAIN.md 方案 B）──
// 74 个只读研究工具，stdio 子进程随用随起；shell 工具 VT 侧默认就不注册。

/** VT 工具矿山状态（在线 / 工具数 / 清单）。非主人回 allowed: false。带 5 分钟缓存。 */
export const getVTToolsStatus = createServerFn({ method: "GET" }).handler(async () => {
  const { requirePrincipal } = await import("@/lib/auth/verify.server");
  const { isOwner } = await requirePrincipal();
  if (!isOwner) return { allowed: false as const };
  const { probeVtTools } = await import("./vt-tools.ts");
  return { allowed: true as const, status: await probeVtTools() };
});

/** token 用量账（监控控制台）。非主人只回 allowed: false。 */
export const getAIUsage = createServerFn({ method: "GET" }).handler(async () => {
  const { requirePrincipal } = await import("@/lib/auth/verify.server");
  const { readAIUsage, usageStats } = await import("@/lib/market/ai-usage");
  const { readProfiles } = await import("@/lib/market/ai-profiles");
  const { referencePriceOf } = await import("@/lib/market/ai-prices");
  const { shanghaiDate } = await import("@/lib/market/session");
  const { isOwner } = await requirePrincipal();
  if (!isOwner) return { allowed: false as const, entries: [], stats: null };
  const entries = await readAIUsage();
  // 历史未计价条目的现价估算：先按条目记的 profileId 找档案现价（模型名对得上
  // 才用——换过模型的档案，旧模型的账不能套新价），对不上再查内置参考价目表。
  const profiles = (await readProfiles().catch(() => ({ activeId: null, profiles: [] as never[] }))).profiles as {
    id: string; model: string; pricePromptPerM: number | null; priceCompletionPerM: number | null;
  }[];
  const stats = usageStats(entries, shanghaiDate(), (entry) => {
    const profile = profiles.find((p) => p.id === entry.profileId);
    if (profile && profile.model === entry.model && (profile.pricePromptPerM != null || profile.priceCompletionPerM != null)) {
      return { prompt: profile.pricePromptPerM ?? 0, completion: profile.priceCompletionPerM ?? 0 };
    }
    return referencePriceOf(entry.model);
  });
  return { allowed: true as const, entries, stats };
});

/** 决策者记分牌（decision-ledger.ts）：AI 提议 vs 人工登记的过关/淘汰对照。 */
export const getDecisionLedger = createServerFn({ method: "GET" }).handler(async () => {
  const { requirePrincipal } = await import("@/lib/auth/verify.server");
  const { readDecisionLedger } = await import("@/lib/market/decision-ledger");
  const { isOwner } = await requirePrincipal();
  if (!isOwner) return { allowed: false as const, ledger: null };
  return { allowed: true as const, ledger: await readDecisionLedger() };
});

/**
 * 闸门面板（system-rules.ts）：五组判据的当前值。挑战者那组读 data/challenger-rule.json
 * 的实际生效值（优化循环/人工审批可能已改过），其余四组仍是常量。
 */
export const getSystemRules = createServerFn({ method: "GET" }).handler(async () => ({
  groups: await loadSystemRules(),
}));

/**
 * 按页面选的参数跑一轮因子检验（BT_FACTOR 分支）。owner 专属——它会写
 * factor-runs.jsonl 和待验队列，不是看看就完的事。可调的只有四个采样参数，
 * 判据和注册表碰不到（factor-test-runner.ts 文件头写了纪律）。
 */
export const runFactorTest = createServerFn({ method: "POST" })
  .validator((data: unknown) => sanitizeParams(data))
  .handler(async ({ data }) => {
    const { requirePrincipal } = await import("@/lib/auth/verify.server");
    const { isOwner } = await requirePrincipal();
    if (!isOwner) throw new Error("只有主人账号能发起因子检验");
    const { runFactorTest: run } = await import("@/lib/market/factor-test-runner");
    return run(data);
  });

/** 保存 AI 偏好开关（目前只有 autoEvolve：收盘后每天自动跑一轮进化）。 */
export const saveAIPrefs = createServerFn({ method: "POST" })
  .validator((data: unknown) => {
    const d = data as { autoEvolve?: unknown };
    if (typeof d?.autoEvolve !== "boolean") throw new Error("autoEvolve 必须是布尔");
    return { autoEvolve: d.autoEvolve };
  })
  .handler(async ({ data }) => {
    // 总开关：off 时不许通过偏好开关把自动进化重新打开（否则总闸形同虚设）。
    const { isAgentOn } = await import("@/lib/market/agent-jobs");
    if (data.autoEvolve && !(await isAgentOn())) {
      return { ok: false as const, autoEvolve: false, error: "小机已被总开关停用——先在 /ai 概览页打开「小机在岗」" };
    }
    const { requirePrincipal } = await import("@/lib/auth/verify.server");
    const { writeAIPrefs } = await import("@/lib/market/ai-prefs");
    const { resetBreaker } = await import("@/lib/market/evolve-breaker");
    const { isOwner } = await requirePrincipal();
    if (!isOwner) throw new Error("只有主人账号能改 AI 开关");
    await writeAIPrefs(data);
    // 重新打开自动进化 = 人来看过了。清零熔断计数、解除断电记录，
    // 不然下一轮还在「已熔断」的旧账上计。
    if (data.autoEvolve) await resetBreaker();
    return { ok: true as const, autoEvolve: data.autoEvolve };
  });

// ── 因子研究页（/factors）的三个数据源 ──────────────────────────
// 这三条读的都是 data/backtest/ 下的本地产物。data/ 在 .gitignore 里，
// 线上和新机器必然读不到——所以读不到要带回 why，让页面说「还没跑」并给重跑命令，
// 绝不能返回空集合冒充「0 个因子」。

/** 最近一次因子 6 关判决。 */
/** 6 关判决。可传 batch（批次索引，0=最旧，缺省/负数=最新）回看任意一批。 */
export const getFactorRuns = createServerFn({ method: "GET" })
  .validator((data: unknown) => {
    const b = typeof data === "object" && data !== null && "batch" in data ? (data as { batch?: unknown }).batch : undefined;
    return { batch: typeof b === "number" && Number.isInteger(b) ? b : -1 };
  })
  .handler(async ({ data }) => readFactorRuns(data.batch));


/** 缩量天数归因 + 资金流探路。 */
export const getFactorDiag = createServerFn({ method: "GET" }).handler(async () => readFactorDiag());

/** 回测基线原文（纯文本，不做任何解析）。 */
export const getFactorBaseline = createServerFn({ method: "GET" }).handler(async () => readBaseline());

// ── 策略级自动闸门状态（data/strategy-gates.json）────────────────
// 记账进程按 STRATEGY_GATE（strategy-gate.ts，预先登记的标准）判决后落盘，
// 这里只读不改。选股页左侧面板用它给被停用的策略挂「已停用 / 假释中」标记——
// 不然那套策略只是「永远没有票」，看起来像坏了。

/** 一套策略的闸门状态。reason 是判决那天的依据原文。 */
export type StrategyGate = {
  state: "disabled" | "paroled";
  since: string;
  cooldownDays: number;
  strikes: number;
  reason: string;
};

export const getStrategyGates = createServerFn({ method: "GET" }).handler(async () => {
  try {
    const text = await readText(dataPath("data", "strategy-gates.json"));
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { gates: parsed as Record<string, StrategyGate> };
    }
  } catch {
    // 没有文件 = 没有策略被停用，正常。
  }
  return { gates: {} as Record<string, StrategyGate> };
});

// ── 策略竞技场：自然语言 → 因子表达式 ──────────────────────────────────────

/**
 * 用 DSH 把人的自然语言翻译成 factor-expr 表达式。
 * 前端传 { q: "我想找低位放量的票" }，后端编译、验证、返回。
 */
export const expressNaturalLanguage = createServerFn({ method: "POST" })
  .validator((data: unknown) => {
    const d = data as { q?: unknown };
    if (typeof d?.q !== "string" || !d.q.trim()) throw new Error("请先描述选股思路");
    return { q: d.q.slice(0, 400) };
  })
  .handler(async ({ data }) => {
    const { callDSH } = await import("@/lib/market/chiheng-dsh-client");
    const { validateFactorExpr, FACTOR_EXPR_VARS, FACTOR_EXPR_FUNCS } = await import("@/lib/market/factor-expr");

    const system = [
      "你是一个精确的量化因子翻译器。用户用自然语言描述选股思路，你输出一个数值因子表达式。",
      "因子值越大=越值得买入。不要写比较表达式（如 > < ==）。",
      "",
      `允许的变量：${FACTOR_EXPR_VARS.join(", ")}`,
      `允许的函数：${FACTOR_EXPR_FUNCS.join(", ")}。运算符：+ - * / ( )`,
      "只输出单行表达式本身。不解释、不输出JSON。",
      "",
      "典型映射：",
      "- d20/d60/d10/d5 是涨跌幅，正则涨，负则跌。d60* -1 把跌得多的票排前面",
      "- volRatio 是量比，volShrink 是缩量",
      "- std20/std60 是波动率，低波动=安全",
      "- 想「放量攻击」：volRatio 大 → 因子值大",
      "- 想「超跌+缩量」：abs(d60)*volShrink 大 → 因子值大",
    ].join("\n");

    const text = await callDSH(`用户说：「${data.q}」。对应的因子表达式是：`, { system });

    // 编译验证
    const result = validateFactorExpr(text.trim());
    if (!result.ok) return { ok: false as const, error: `表达式编译失败: ${result.error}。DSH给出的原文:「${text}」` };

    return { ok: true as const, expr: text.trim() };
  });

// ── 竞技场信号数据（server function，客户端可安全调）──────────────────────

export interface SignalCandidate {
  id: string; code: string; name: string; strategy: string;
  buyPrice: number; score: number; reason: string;
}

/**
 * 挂单到底成交了没有。
 * 「给了挂单价」不等于「买到了」——挂价是限价（短线腿＝昨收），
 * 当天最低价没碰到它，就是一张废单。页面必须说清楚，不能让人以为已经持有。
 */
export interface SignalFill {
  status: "filled" | "missed" | "pending";
  /** 实际成交价：限价买单＝开盘更低就按开盘，否则按挂单价 */
  fillPrice: number | null;
  /** 当日最低价（判定触价的依据，写出来让人能自己核） */
  low: number | null;
  note: string;
}
export interface SignalReviewed extends SignalCandidate {
  auctionPrice: number | null; auctionGap: number | null;
  verdict: "ok" | "warn" | "skip"; verdictReason: string;
  /** generate-signals.ts 2026-11-09 起给候选打两腿标记；旧文件没有，故可选。 */
  leg?: "long" | "short";
  holdDays?: number;
  stop?: number;
  target?: number;
  /** 由当日 K 线判定：成交 / 未触价 / K 线还没更新 */
  fill?: SignalFill;
  /**
   * 报给你的下单价 + 为什么是这个价。
   * 容忍度跟着该股近 5 日平均振幅走（0.5×振幅，夹在 1%~5%），不是固定百分比——
   * 银行股振幅 1.2% 高开 2% 就该放弃，中际旭创振幅 8% 高开 2% 只是正常呼吸。
   * 口径与 scripts/lib/signal-legs.ts 的 orderPriceOf 一致（那边是推送用）。
   */
  order?: {
    price: number | null;
    skipReason: string | null;
    basis: string;
    tolerance: number;
  };
}

/** 收盘初筛候选信号。 */
export const getSignalCandidates = createServerFn({ method: "GET" }).handler(async () => {
  try {
    const { readFile } = await import("node:fs/promises");
    const p = dataPath("data", "signals", "candidates.json");
    const raw = await readFile(p, "utf8");
    const parsed = JSON.parse(raw) as { date: string; signals: SignalCandidate[] };
    return { date: parsed.date, signals: parsed.signals ?? [] };
  } catch (e) {
    // candidates.json 由收盘初筛脚本生成，当天还没跑时读不到（ENOENT）是预期内，不刷日志
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT")
      console.error("getSignalCandidates 读文件失败:", e instanceof Error ? e.message : String(e));
    return { date: "", signals: [] as SignalCandidate[] };
  }
});

export type ThemeHeatItem = {
  name: string;
  /** 概念板成员数 */
  n: number;
  /** 涨停家数 */
  limitUp: number;
  /** 平均涨幅 % */
  avg: number;
  up: number;
  down: number;
  /** 龙头（板内涨幅最高的非涨停股） */
  leader: { id?: string; name: string; chg: number } | null;
};

/** 题材热度榜（theme-heat.ts 每天 15:10 生成 data/theme-heat.json）。 */
/** 大盘温度计：沪深300 vs MA20 的三态判定（详见 src/lib/market/regime-thermometer.ts）。
 *  数据源 data/index-closes.json（腾讯K线，每日 15:45 resume-progress 刷新）。 */
export const getRegimeThermometer = createServerFn({ method: "GET" }).handler(async () => {
  try {
    const { readFile } = await import("node:fs/promises");
    const closes = JSON.parse(await readFile("data/index-closes.json", "utf8")) as { date: string; close: number }[];
    const { todayRegime } = await import("./regime-thermometer.ts");
    const t = todayRegime(closes);
    if (!t) return null;
    // 顺便回看最近 3 天的状态变化（转仓提示用）
    const all = (await import("./regime-thermometer.ts")).computeRegime(closes);
    const recent = all.slice(-4).map((d) => ({ date: d.date, regime: d.regime }));
    const regimeChanged = recent.length >= 2 && recent[recent.length - 2].regime !== recent[recent.length - 1].regime;
    return { ...t, recent, regimeChanged };
  } catch {
    return null;
  }
});

/**
 * 首页「在跑策略 · 收益」：**全部从账本实测**，不再读 daily-candidates.json。
 *
 * 2026-12-14 改（用户「这些数据为什么不是互通的」）：
 * 原来「哪些策略在跑」读 daily-candidates.json 的写死名单（rebound/trend/value 三个原版），
 * 战绩却已从账本实算——同一块里两份数据源。结果漏掉 4 个在跑的变体
 * （变体是 record-journal 挑战者管道自己扫的，不写 daily-candidates.json），
 * 反倒列着两个早已停跑的原版（中期反转 10-28 停、趋势回踩 09-30 停）。
 *
 * 现在口径唯一：**近 5 个交易日账本真在下单的策略**才算在跑，
 * 和账本总览的策略榜用同一个 buildStrategyBoard + 同一个状态登记簿。
 */
export type StrategyPerf = {
  id: string;
  /** 策略名（变体显示变体自己的名字，如「低估值·止损放宽」）。 */
  name: string;
  /** 账本笔数（该策略全部） */
  n: number;
  /** 已平仓笔数 */
  closed: number;
  /** 未平仓笔数 */
  holding: number;
  /** 胜率（0~1） */
  winRate: number | null;
  /** 累计收益（小数，0.05 = 5%） */
  cumRet: number | null;
  /** 平均每笔收益（小数） */
  avgRet: number | null;
  /** 近 5 个交易日开了几笔 */
  recentN: number;
  /** 最后一笔的日期 */
  lastDay: string;
  /** 状态：运行中 / 空转 / 已停 / 已淘汰 */
  state: string;
  /** 变体改了哪些参数 */
  params: string;
};
export const getStrategyPerf = createServerFn({ method: "GET" }).handler(async (): Promise<{
  date: string;
  perfs: StrategyPerf[];
} | null> => {
  try {
    const { readFile } = await import("node:fs/promises");
    const { buildStrategyBoard } = await import("./hub");
    const { buildLifecycle } = await import("./strategy-lifecycle");
    const { runningStrategyIds } = await import("./running-strategy-ids");
    const { readUserBook } = await import("./book-file");
    const { readGenome } = await import("./strategy-genome");
    const { rowReturn } = await import("./positions");
    const { requireUserId } = await import("@/lib/auth/verify.server");

    // 与 getServerJournal 同口径：读当前登录用户的账本，不是硬编码 dev-user。
    const userId = await requireUserId();
    const book = await readUserBook<{ date: string; trades: unknown[] }>(userId);
    const genome = await readGenome().catch(() => ({ list: [] }));
    let variants: { id: string; style: string; name?: string; status?: string; holdDays?: number; stopPct?: number; targetPct?: number }[] = [];
    try {
      variants = JSON.parse(await readFile(dataPath("data", "challengers.json"), "utf8")).list ?? [];
    } catch { /* 读不到就退化成「母策略名·变体id」 */ }
    let gates: Record<string, { state?: string; reason?: string; since?: string }> = {};
    try {
      gates = JSON.parse(await readFile(dataPath("data", "strategy-gates.json"), "utf8"));
    } catch { /* 没有闸门文件 = 没有策略被停用 */ }

    // 2026-12-18 修（要求2/3）：首页「在跑策略 · 收益」只反映真实跟单账户。
    // 独立纸面策略（strategyId）写在同一个账本文件里，但属研究账，混进来会让
    // 纸面实验以「在跑策略」的身份出现在现役策略榜上（数据泄露）。
    const followDays = (book.days ?? []).map((d) => ({
      ...d,
      trades: (d.trades as { strategyId?: string | null; variant?: string | null }[]).filter(
        (t) => !t.strategyId && t.variant !== "foresight",
      ),
    }));
    const days = followDays as never;
    const board = buildStrategyBoard(days, variants, rowReturn);
    const lifecycle = buildLifecycle(days, variants, gates, 5, genome.list);

    // 近 5 个交易日各策略开了几笔——「在跑」的唯一判据（账本实测，不信配置）。
    const sorted = [...followDays].sort((a, b) => a.date.localeCompare(b.date));
    const recentIds = runningStrategyIds(followDays as never);
    const recentBy = new Map<string, number>();
    for (const d of sorted.slice(-5)) {
      for (const t of d.trades as { style?: string; variant?: string | null; strategyId?: string }[]) {
        const id = t.strategyId || t.variant || t.style || "未标";
        if (recentIds.has(id)) recentBy.set(id, (recentBy.get(id) ?? 0) + 1);
      }
    }

    const byId = new Map(lifecycle.map((l) => [l.id, l]));
    const perfs: StrategyPerf[] = board
      .filter((s) => (recentBy.get(s.id) ?? 0) > 0)
      .map((s) => ({
        id: s.id,
        name: s.name,
        n: s.n,
        closed: s.closed,
        holding: s.holding,
        winRate: s.winRate,
        cumRet: s.cumRet,
        avgRet: s.avgRet,
        recentN: recentBy.get(s.id) ?? 0,
        lastDay: s.lastDay,
        state: byId.get(s.id)?.state ?? "运行中",
        params: s.params,
      }))
      // 近 5 日开仓多的排前面——那才是真的活跃。
      .sort((a, b) => b.recentN - a.recentN);

    return { date: sorted.at(-1)?.date ?? "", perfs };
  } catch {
    return null;
  }
});

/** 资金性质偏好（短线/长期）——页面切换写入，推送读取，口径统一。 */
export const getHorizonPref = createServerFn({ method: "GET" }).handler(async (): Promise<"short" | "long"> => {
  const { readHorizonPref } = await import("./horizon-pref.ts");
  return readHorizonPref();
});
export const setHorizonPref = createServerFn({ method: "POST" })
  .validator((d: unknown): { horizon: "short" | "long" } => {
    const h = (d as { horizon?: unknown })?.horizon;
    return { horizon: h === "long" ? "long" : "short" };
  })
  .handler(async ({ data }) => {
    const { writeHorizonPref } = await import("./horizon-pref.ts");
    writeHorizonPref(data.horizon);
    return { ok: true, horizon: data.horizon };
  });

/** 定投计划（scripts/dca-plan.ts，不复权口径IRR年化+回撤+滚动3年）。 */
export type DcaPlanRow = {
  code: string; name: string; years: number;
  annualPct: number | null; maxDrawdownPct: number;
  rolling3yWorstPct: number | null; rolling3yBestPct: number | null;
  invested: number; finalValue: number;
};
export const getDcaPlan = createServerFn({ method: "GET" }).handler(async (): Promise<{
  method: string; warning: string; plans: DcaPlanRow[];
} | null> => {
  try {
    const { readFile } = await import("node:fs/promises");
    const d = JSON.parse(await readFile(dataPath("data", "dca-plan.json"), "utf8")) as {
      method?: string; warning?: string; plans?: DcaPlanRow[];
    };
    return { method: d.method ?? "", warning: d.warning ?? "", plans: d.plans ?? [] };
  } catch {
    return null;
  }
});

/** 日频判决闸门结果（scripts/daily-signal-gate.ts，t≥2 才过）。 */
export type DailySignal = {
  date: string;
  verdict: string;
  passed: { name: string; t: number; meanPct: number; n: number }[];
};
export const getDailySignal = createServerFn({ method: "GET" }).handler(async (): Promise<DailySignal | null> => {
  try {
    const { readFile } = await import("node:fs/promises");
    const d = JSON.parse(await readFile(dataPath("data", "daily-signal.json"), "utf8")) as {
      date?: string; verdict?: string; passed?: { name: string; t: number; meanPct: number; n: number }[];
    };
    return { date: d.date ?? "", verdict: d.verdict ?? "", passed: d.passed ?? [] };
  } catch {
    return null;
  }
});

/** 打板信号（scripts/daban-scan.ts 盘中每天推 1 条唯一信号）。 */
export type DabanPick = {
  name: string;
  code: string;
  price: number;
  stat: string;
  sealFund: number | null;
  industry: string;
};
export const getDabanSignals = createServerFn({ method: "GET" }).handler(async (): Promise<{
  at: string;
  date: string;
  kind: string | null;
  pick: DabanPick | null;
} | null> => {
  try {
    const { readFile } = await import("node:fs/promises");
    const raw = await readFile(dataPath("data", "signals", "daban-signals.json"), "utf8");
    const parsed = JSON.parse(raw) as { at: string; date: string; kind?: string; pick?: DabanPick };
    return { at: parsed.at, date: parsed.date, kind: parsed.kind ?? null, pick: parsed.pick ?? null };
  } catch {
    return null;
  }
});

export const getThemeHeat = createServerFn({ method: "GET" }).handler(async () => {
  try {
    const { readFile } = await import("node:fs/promises");
    const p = dataPath("data", "theme-heat.json");
    const raw = await readFile(p, "utf8");
    const parsed = JSON.parse(raw) as { date: string; hot: ThemeHeatItem[] };
    return { date: parsed.date, hot: parsed.hot ?? [] };
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT")
      console.error("getThemeHeat 读文件失败:", e instanceof Error ? e.message : String(e));
    return { date: "", hot: [] as ThemeHeatItem[] };
  }
});

export type LimitUpReason = {
  code: string;
  name: string;
  primary_concept: string;
  theme: string;
  reason: string;
  source: string;
};
export type SectorReason = { title: string; reason: string; date: string };
export type LimitUpReasonsPayload = {
  date: string;
  reasons: Record<string, LimitUpReason>;
  sectors: Record<string, SectorReason[]>;
};

/**
 * 按日期读涨停原因（盯盘回看用）。和上面的 getLimitUpReasons 分工：
 * 那个永远读「最近一次采到的」，这个只读指定那天，读不到就返回空 date + 空表，
 * 页面要写「这天没采到原因原文」，不许拿别的日子的原因冒充。
 */
export const getLimitUpReasonsForDay = createServerFn({ method: "GET" })
  .validator((input: unknown): { date: string } => {
    const v = (input ?? {}) as Record<string, unknown>;
    return { date: typeof v.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v.date) ? v.date : "" };
  })
  .handler(async ({ data }): Promise<LimitUpReasonsPayload> => {
    if (!data.date) return { date: "", reasons: {}, sectors: {} };
    try {
      const { readFile } = await import("node:fs/promises");
      const raw = await readFile(dataPath("data", "history", "limit-up-reasons", `${data.date}.json`), "utf8");
      const parsed = JSON.parse(raw) as LimitUpReasonsPayload;
      return { date: parsed.date ?? data.date, reasons: parsed.reasons ?? {}, sectors: parsed.sectors ?? {} };
    } catch {
      return { date: "", reasons: {}, sectors: {} };
    }
  });

/** 涨停原因（fetch-limit-up-reason.ts 每天收盘后采，转发韭研公社/开盘啦）。 */
export const getLimitUpReasons = createServerFn({ method: "GET" }).handler(async (): Promise<LimitUpReasonsPayload> => {
  try {
    const { readFile, readdir } = await import("node:fs/promises");
    const dir = dataPath("data", "history", "limit-up-reasons");
    const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(".json")).sort();
    if (files.length === 0) return { date: "", reasons: {}, sectors: {} };
    const raw = await readFile(`${dir}/${files[files.length - 1]}`, "utf8");
    const parsed = JSON.parse(raw) as LimitUpReasonsPayload;
    return { date: parsed.date ?? "", reasons: parsed.reasons ?? {}, sectors: parsed.sectors ?? {} };
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT")
      console.error("getLimitUpReasons 读文件失败:", e instanceof Error ? e.message : String(e));
    return { date: "", reasons: {}, sectors: {} };
  }
});

export type RegulatoryRow = {
  code: string;
  name: string;
  streak: string;
  dev: number;
  threshold: number;
  level: "已达" | "临近" | "正常";
};
export type RegulatoryPayload = { date: string; rows: RegulatoryRow[] };

/** 监管异动雷达（regulatory-radar.ts 收盘后算，纯计算零外部源）。 */
export const getRegulatoryRadar = createServerFn({ method: "GET" }).handler(async (): Promise<RegulatoryPayload> => {
  try {
    const { readFile, readdir } = await import("node:fs/promises");
    const dir = dataPath("data", "history", "regulatory");
    const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(".json")).sort();
    if (files.length === 0) return { date: "", rows: [] };
    const raw = await readFile(`${dir}/${files[files.length - 1]}`, "utf8");
    const parsed = JSON.parse(raw) as RegulatoryPayload;
    return { date: parsed.date ?? "", rows: parsed.rows ?? [] };
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT")
      console.error("getRegulatoryRadar 读文件失败:", e instanceof Error ? e.message : String(e));
    return { date: "", rows: [] };
  }
});

export type IntelCard = {
  title: string;
  time: string;
  importance: number;
  theme: string;
  summary: string;
  reason: string;
  benefits: string[];
  stocks: string[];
};
export type IntelPayload = { date: string; cards: IntelCard[]; annGroups: { name: string; count: number }[]; annTotal: number };

/** 市场情报（fetch-market-intel.ts 采集，转发弈盘 yipanai hotspot 公开接口）。 */
export const getMarketIntel = createServerFn({ method: "GET" }).handler(async (): Promise<IntelPayload> => {
  try {
    const { readFile, readdir } = await import("node:fs/promises");
    const dir = dataPath("data", "history", "market-intel");
    const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(".json")).sort();
    if (files.length === 0) return { date: "", cards: [], annGroups: [], annTotal: 0 };
    const raw = await readFile(`${dir}/${files[files.length - 1]}`, "utf8");
    const parsed = JSON.parse(raw) as IntelPayload;
    return { date: parsed.date ?? "", cards: parsed.cards ?? [], annGroups: parsed.annGroups ?? [], annTotal: parsed.annTotal ?? 0 };
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT")
      console.error("getMarketIntel 读文件失败:", e instanceof Error ? e.message : String(e));
    return { date: "", cards: [], annGroups: [], annTotal: 0 };
  }
});

export type RotationRow = {
  name: string;
  limitUp: number;
  avgChg: number;
  chg5d: number;
  avgLimitUp5d: number;
  rot: "加速" | "减速" | "平稳";
};
export type RotationPayload = { date: string; rows: RotationRow[] };

/** 题材轮动（theme-rotation.ts 收盘后算，自算零外部源）。 */
export const getThemeRotation = createServerFn({ method: "GET" }).handler(async (): Promise<RotationPayload> => {
  try {
    const { readFile, readdir } = await import("node:fs/promises");
    const dir = dataPath("data", "history", "theme-rotation");
    const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(".json")).sort();
    if (files.length === 0) return { date: "", rows: [] };
    const raw = await readFile(`${dir}/${files[files.length - 1]}`, "utf8");
    const parsed = JSON.parse(raw) as RotationPayload;
    return { date: parsed.date ?? "", rows: parsed.rows ?? [] };
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT")
      console.error("getThemeRotation 读文件失败:", e instanceof Error ? e.message : String(e));
    return { date: "", rows: [] };
  }
});

export type LadderRow = { id: string; name: string; streak: number; seal?: number; breaks?: number };
export type Ladder3DayPayload = {
  dates: string[];
  ladder: Record<string, Record<string, LadderRow[]>>;
  promotion: Record<string, Record<string, { total: number; promoted: number }>>;
};

/** 连板天梯 3 日（ladder-3day.ts 从 K 线算，含晋级率）。 */
export const getLadder3Day = createServerFn({ method: "GET" }).handler(async (): Promise<Ladder3DayPayload> => {
  try {
    const { readFile } = await import("node:fs/promises");
    const raw = await readFile(dataPath("data", "history", "ladder", "latest.json"), "utf8");
    const parsed = JSON.parse(raw) as Ladder3DayPayload;
    return { dates: parsed.dates ?? [], ladder: parsed.ladder ?? {}, promotion: parsed.promotion ?? {} };
  } catch {
    return { dates: [], ladder: {}, promotion: {} };
  }
});

export type CycleSeriesPayload = {
  date: string;
  series: Array<{
    date: string;
    limitUp: number;
    ladder: number;
    maxStreak: number;
    byTier: Record<string, number>;
    up: number;
    down: number;
    eqReturn: number;
    n: number;
    temp: number;
    phase: Phase;
    tempDelta5: number;
  }>;
  meta: { source: string; note: string; generatedAt: string } | null;
};

/**
 * 情绪周期序列（scripts/cycle-history.ts 从 K 线缓存算出来的那 260 天）。
 * 只读落盘文件，不在请求里算——那要扫 5000 个 K 线文件，SSR 会卡死。
 */
export const getCycleSeries = createServerFn({ method: "GET" }).handler(async (): Promise<CycleSeriesPayload> => {
  try {
    const { readFile } = await import("node:fs/promises");
    const raw = await readFile(dataPath("data", "history", "cycle", "series.json"), "utf8");
    const parsed = JSON.parse(raw) as {
      series?: CycleSeriesPayload["series"];
      source?: string;
      note?: string;
      generatedAt?: string;
    };
    const series = parsed.series ?? [];
    return {
      date: series[series.length - 1]?.date ?? "",
      series,
      meta:
        parsed.source || parsed.note
          ? { source: parsed.source ?? "", note: parsed.note ?? "", generatedAt: parsed.generatedAt ?? "" }
          : null,
    };
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT")
      console.error("getCycleSeries 读文件失败:", e instanceof Error ? e.message : String(e));
    return { date: "", series: [], meta: null };
  }
});

export type BriefPayload = {
  date: string;
  generatedAt: string;
  sealed: boolean;
  reasonDate: string;
  totalLimitUp: number;
  scoring: { version: number; terms: string[]; note: string };
  themes: Array<{
    name: string;
    code: string;
    members: number;
    limitUp: number;
    lift: number;
    maxStreak: number;
    leader: string;
    note: string;
    catalyst: { title: string; date: string; reason: string } | null;
    stocks: Array<{
      id: string;
      code: string;
      name: string;
      streak: number;
      sealFund: number;
      score: number;
      scoreParts: { label: string; value: string }[];
    }>;
  }>;
};

/**
 * 题材前瞻简报（scripts/brief-build.ts 生成）。
 * 只读落盘文件：算一次要扫概念成分股 + 行情 + 涨停池 + 原因，不该放在请求里。
 */
export const getBrief = createServerFn({ method: "GET" }).handler(async (): Promise<BriefPayload | null> => {
  try {
    const { readFile, readdir } = await import("node:fs/promises");
    const dir = dataPath("data", "history", "brief");
    const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(".json")).sort();
    if (files.length === 0) return null;
    const raw = await readFile(`${dir}/${files[files.length - 1]}`, "utf8");
    return JSON.parse(raw) as BriefPayload;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT")
      console.error("getBrief 读文件失败:", e instanceof Error ? e.message : String(e));
    return null;
  }
});

export type StockDetailPayload = {
  id: string;
  name: string;
  kline: { date: string; c: number }[];
  limitUps: string[];
  concept: string;
  reason: string;
  regulatory: { dev: number; threshold: number; level: string } | null;
};
/** 个股弹层：K线/涨停史/题材/监管异动（点天梯里的票时拉）。 */
export const getStockDetail = createServerFn({ method: "GET" })
  .validator((input: unknown): { id: string; name: string } => {
    const v = (input ?? {}) as Record<string, unknown>;
    return {
      id: typeof v.id === "string" && /^(sh|sz|bj)\d{6}$/.test(v.id) ? v.id : "",
      name: typeof v.name === "string" ? v.name.trim() : "",
    };
  })
  .handler(async ({ data }): Promise<StockDetailPayload> => {
    const empty: StockDetailPayload = { id: data.id, name: data.name, kline: [], limitUps: [], concept: "", reason: "", regulatory: null };
    const { readFile } = await import("node:fs/promises");
    // 名称 → id（hotmoney/intel 只给名字）
    let id = data.id;
    if (!id && data.name) {
      try {
        const uni = JSON.parse(await readFile(dataPath("data", "universe-cache.json"), "utf8")) as { payload?: { quotes?: { id: string; name: string }[] } };
        id = uni.payload?.quotes?.find((q) => q.name === data.name)?.id ?? "";
      } catch { /* skip */ }
    }
    if (!id) return { ...empty, id: "" };
    data = { ...data, id };
    let name = "";
    try {
      const uni = JSON.parse(await readFile(dataPath("data", "universe-cache.json"), "utf8")) as { payload?: { quotes?: { id: string; name: string }[] } };
      name = uni.payload?.quotes?.find((q) => q.id === data.id)?.name ?? "";
    } catch { /* skip */ }
    // K 线近 60 日
    let kline: { date: string; c: number }[] = [];
    let limitUps: string[] = [];
    try {
      const kl = JSON.parse(await readFile(dataPath("data", "backtest", "kline", `${data.id}.json`), "utf8")) as { date: string; c: number }[];
      kline = kl.slice(-60).map((b) => ({ date: b.date, c: b.c }));
      const thr = data.id.startsWith("sz30") || data.id.startsWith("sh68") ? 0.195 : 0.095;
      for (let i = 1; i < kl.length; i += 1) {
        if (kl[i - 1].c > 0 && kl[i].c / kl[i - 1].c - 1 >= thr) limitUps.push(kl[i].date);
      }
      limitUps = limitUps.slice(-10).reverse();
    } catch { /* skip */ }
    // 监管异动
    let regulatory: StockDetailPayload["regulatory"] = null;
    try {
      const { readdir } = await import("node:fs/promises");
      const dir = dataPath("data", "history", "regulatory");
      const files = (await readdir(dir)).filter((f) => f.endsWith(".json")).sort();
      if (files.length) {
        const reg = JSON.parse(await readFile(`${dir}/${files[files.length - 1]}`, "utf8")) as { rows: { code: string; dev: number; threshold: number; level: string }[] };
        const row = reg.rows?.find((r) => r.code === data.id);
        if (row) regulatory = { dev: row.dev, threshold: row.threshold, level: row.level };
      }
    } catch { /* skip */ }
    // 涨停原因（key 是裸代码）
    let concept = "";
    let reason = "";
    try {
      const { readdir } = await import("node:fs/promises");
      const dir = dataPath("data", "history", "limit-up-reasons");
      const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(".json")).sort();
      if (files.length) {
        const rs = JSON.parse(await readFile(`${dir}/${files[files.length - 1]}`, "utf8")) as { reasons: Record<string, { primary_concept?: string; reason?: string }> };
        const bare = data.id.replace(/^(sh|sz|bj)/, "");
        concept = rs.reasons?.[bare]?.primary_concept ?? "";
        reason = rs.reasons?.[bare]?.reason ?? "";
      }
    } catch { /* skip */ }
    return { ...empty, name, kline, limitUps, regulatory, concept, reason };
  });

export type ThemeMember = { id: string; name: string; chg: number | null; price: number | null; limitUp: boolean };
export type ThemeMembersPayload = { name: string; members: ThemeMember[]; total: number };

/** 题材成分股（本地 concepts.json + universe 缓存，零外部请求）。 */
export const getThemeMembers = createServerFn({ method: "GET" })
  .validator((input: unknown): { name: string } => {
    const v = (input ?? {}) as Record<string, unknown>;
    return { name: typeof v.name === "string" ? v.name : "" };
  })
  .handler(async ({ data }): Promise<ThemeMembersPayload> => {
    if (!data.name) return { name: "", members: [], total: 0 };
    const { readFile } = await import("node:fs/promises");
    let members: string[] = [];
    let total = 0;
    try {
      const cj = JSON.parse(await readFile(dataPath("data", "backtest", "concepts.json"), "utf8")) as {
        boards?: { name: string; members: string[] }[];
      };
      const boards = cj.boards ?? [];
      // 精确匹配优先，再前缀匹配
      const exact = boards.find((b) => b.name === data.name);
      const fuzzy = exact ?? boards.find((b) => b.name.includes(data.name) || data.name.includes(b.name));
      if (fuzzy) {
        members = fuzzy.members.filter((m) => /^(sh|sz|bj)\d{6}$/.test(m));
        total = members.length;
      }
    } catch {
      return { name: data.name, members: [], total: 0 };
    }
    // universe 缓存拿名称/涨跌/现价
    const quoteOf = new Map<string, { name: string; chg: number | null; price: number | null }>();
    try {
      const uni = JSON.parse(await readFile(dataPath("data", "universe-cache.json"), "utf8")) as {
        payload?: { quotes?: { id: string; name: string; chg: number | null; price: number | null }[] };
      };
      for (const q of uni.payload?.quotes ?? []) quoteOf.set(q.id, { name: q.name, chg: q.chg, price: q.price });
    } catch { /* skip */ }
    const out: ThemeMember[] = [];
    for (const id of members) {
      const q = quoteOf.get(id);
      if (!q) continue;
      const thr = id.startsWith("sz30") || id.startsWith("sh68") ? 19.5 : 9.5;
      out.push({ id, name: q.name, chg: q.chg, price: q.price, limitUp: (q.chg ?? 0) >= thr });
    }
    out.sort((a, b) => Math.abs(b.chg ?? 0) - Math.abs(a.chg ?? 0));
    return { name: data.name, members: out, total };
  });

/** 竞价审核结果。 */
export const getSignalReviewed = createServerFn({ method: "GET" }).handler(async () => {
  try {
    const { readFile } = await import("node:fs/promises");
    const p = dataPath("data", "signals", "reviewed.json");
    const raw = await readFile(p, "utf8");
    const parsed = JSON.parse(raw) as { date: string; ok: number; warn: number; skip: number; signals: SignalReviewed[] };
    // 成交判定：拿当天这根日 K 判「挂价有没有被碰到」。
    //   开盘价 ≤ 挂价 → 按开盘价成交（限价买单买到更便宜的）
    //   最低价 ≤ 挂价 → 按挂单价成交
    //   否则 → 未成交，附上全天最低价让人自己核
    const { readFile: rf } = await import("node:fs/promises");
    const signals = await Promise.all(
      (parsed.signals ?? []).map(async (sig): Promise<SignalReviewed> => {
        try {
          const barsRaw = JSON.parse(await rf(dataPath("data", "backtest", "kline", `${sig.id}.json`), "utf8")) as
            | { date: string; o: number; c: number; h: number; l: number }[]
            | { bars: { date: string; o: number; c: number; h: number; l: number }[] };
          const bars = Array.isArray(barsRaw) ? barsRaw : barsRaw.bars;
          const bar = bars.find((b) => b.date === parsed.date);
          if (!bar) {
            return {
              ...sig,
              order: (() => {
                const au = sig.auctionPrice;
                const tol = 0.02;
                const ok = au == null || !(au > 0) || au <= sig.buyPrice * (1 + tol);
                return {
                  price: ok ? (au ?? sig.buyPrice) : null,
                  skipReason: ok ? null : `竞价 ${au} 比昨收 ${sig.buyPrice} 高 ${(((au! - sig.buyPrice) / sig.buyPrice) * 100).toFixed(1)}%，没有 K 线按默认 2%——超出就不追`,
                  basis: "没有 K 线，按默认 2%",
                  tolerance: tol,
                };
              })(),
              fill: { status: "pending", fillPrice: null, low: null, note: "当天的 K 线还没更新（15:10 之后才有），暂时判不了" },
            };
          }
          // 判定用**实际报给你的下单价**：有竞价价就按竞价价（那是能成交的价），
          // 没有才退回挂价。拿昨收限价去判「成交没有」会得出大量假未成交。
          // 该股近 5 日平均振幅 → 今天能容忍多高的高开
          const past = bars.filter((b) => b.date < parsed.date).slice(-5);
          const atrVals = past.map((b) => (b.c > 0 ? (b.h - b.l) / b.c : 0)).filter((v) => v > 0);
          const atrPct = atrVals.length >= 3 ? atrVals.reduce((a, b) => a + b, 0) / atrVals.length : null;
          const tol = atrPct == null ? 0.02 : Math.min(0.05, Math.max(0.01, atrPct * 0.5));
          const basis =
            atrPct == null
              ? "没有 K 线，按默认 2%"
              : `近5日振幅 ${(atrPct * 100).toFixed(1)}%，容忍 ${(tol * 100).toFixed(1)}%`;
          const au = sig.auctionPrice;
          let orderPrice: number | null = null;
          let skipReason: string | null = null;
          if (au == null || !(au > 0)) {
            orderPrice = sig.buyPrice;
          } else if (au <= sig.buyPrice * (1 + tol)) {
            orderPrice = au;
          } else {
            skipReason = `竞价 ${au} 比昨收 ${sig.buyPrice} 高 ${(((au - sig.buyPrice) / sig.buyPrice) * 100).toFixed(1)}%，${basis}——超出就不追`;
          }
          const order = { price: orderPrice == null ? null : Math.round(orderPrice * 100) / 100, skipReason, basis, tolerance: tol };

          if (order.price == null) {
            return { ...sig, order };
          }
          if (bar.o <= order.price) {
            return { ...sig, order, fill: { status: "filled", fillPrice: bar.o, low: bar.l, note: `开盘 ${bar.o} 已低于下单价 ${order.price}，按开盘价成交` } };
          }
          if (bar.l <= order.price) {
            return { ...sig, order, fill: { status: "filled", fillPrice: order.price, low: bar.l, note: `盘中最低 ${bar.l} 触到下单价 ${order.price}，按下单价成交` } };
          }
          return { ...sig, order, fill: { status: "missed", fillPrice: null, low: bar.l, note: `全天最低 ${bar.l}，没碰到下单价 ${order.price}，这张单没成交` } };
        } catch {
          return { ...sig, fill: { status: "pending", fillPrice: null, low: null, note: "K 线缺失，判不了成交" } };
        }
      }),
    );
    return { date: parsed.date, ok: parsed.ok ?? 0, warn: parsed.warn ?? 0, skip: parsed.skip ?? 0, signals, issue: null as string | null };
  } catch (e) {
    // reviewed.json 由竞价审核脚本生成，当天还没跑时读不到（ENOENT）是预期内，不刷日志
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT")
      console.error("getSignalReviewed 读文件失败:", e instanceof Error ? e.message : String(e));
    const issue = code === "ENOENT"
      ? "今天的竞价审核名单尚未生成。"
      : e instanceof SyntaxError
        ? "竞价审核名单格式无效，无法读取。"
        : "竞价审核名单读取失败，暂不能确认今天是否有信号。";
    return { date: "", ok: 0, warn: 0, skip: 0, signals: [] as SignalReviewed[], issue };
  }
});

// ── 短线形态台账（收盘后 15:35 由 scan-short-forms.ts 生成）────────────────

export interface ShortFormStat {
  samples: number;
  fillable: number;
  fillRate: number | null;
  avgR1: number | null;
  avgR2: number | null;
  winR1: number | null;
}
export interface ShortFormsCoverage {
  klineFiles: number;
  usableFiles: number;
  targetDate: string | null;
  atDate: number;
  stale: number;
  tdxLatestDate: string | null;
  tdxRows: number;
  latestDate: string | null;
  latestSource: string;
}
export interface ShortFormsData {
  generatedFor: string;
  date: string | null;
  source: string;
  coverage: ShortFormsCoverage | null;
  caveats: string[];
  forms: Record<string, ShortFormStat>;
  latest: Record<string, { id: string; code: string; close: number; forms: string[] }[]>;
  unavailable?: string;
}

/** 形态台账：只作观察，不给买卖建议。文件还没生成时明确写「未生成」，不拿空数组冒充。 */
export const getShortForms = createServerFn({ method: "GET" }).handler(async (): Promise<ShortFormsData> => {
  const empty: ShortFormsData = {
    generatedFor: "", date: null, source: "", coverage: null, caveats: [], forms: {}, latest: {},
    unavailable: "台账还没生成：每天 15:35 收盘后自动跑。",
  };
  try {
    const { readFile } = await import("node:fs/promises");
    const [s, l] = await Promise.all([
      readFile(dataPath("data", "signals", "forms", "summary.json"), "utf8"),
      readFile(dataPath("data", "signals", "forms", "latest.json"), "utf8"),
    ]);
    const summary = JSON.parse(s) as { generatedFor?: string; coverage?: ShortFormsCoverage; caveats?: string[]; forms?: Record<string, ShortFormStat> };
    const latest = JSON.parse(l) as { date?: string; source?: string; coverage?: ShortFormsCoverage; forms?: ShortFormsData["latest"] };
    return {
      generatedFor: summary.generatedFor ?? "",
      date: latest.date ?? null,
      source: latest.source ?? "",
      coverage: { ...(summary.coverage ?? {}), ...(latest.coverage ?? {}) } as ShortFormsCoverage,
      caveats: summary.caveats ?? [],
      forms: summary.forms ?? {},
      latest: latest.forms ?? {},
    };
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT")
      console.error("getShortForms 读文件失败:", e instanceof Error ? e.message : String(e));
    return empty;
  }
});

// ── 信号跟踪：次日涨跌统计 ────────────────────────────────────────────

export interface SignalTrackSummary {
  signalDate: string;
  trackedDate: string;
  totalSignals: number;
  tracked: number;
  wins: number;
  losses: number;
  winRate: number;
  avgWinPct: number;
  avgLossPct: number;
  plRatio: number;
  byStrategy: Record<string, { count: number; wins: number; losses: number; avgChg: number }>;
}

export interface SignalTrackItem {
  id: string; code: string; name: string; strategy: string;
  buyPrice: number; score: number; reason: string;
  prevClose: number | null; nextClose: number | null; nextOpen: number | null;
  chgPct: number | null; isWin: boolean | null; source: string;
}

/** 信号次日涨跌跟踪。 */
export const getSignalTracking = createServerFn({ method: "GET" }).handler(async () => {
  try {
    const { readFile } = await import("node:fs/promises");
    const p = dataPath("data", "signals", "tracking.json");
    const raw = await readFile(p, "utf8");
    const parsed = JSON.parse(raw) as { signalDate: string; trackedDate: string; summary: SignalTrackSummary; signals: SignalTrackItem[] };
    return parsed;
  } catch (e) {
    // tracking.json 收盘后才由信号跟踪脚本生成（15:00 后），当天还没跑时读不到（ENOENT）是预期内，不刷日志
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT")
      console.error("getSignalTracking 读文件失败:", e instanceof Error ? e.message : String(e));
    return { signalDate: "", trackedDate: "", summary: null as SignalTrackSummary | null, signals: [] as SignalTrackItem[] };
  }
});

/** 用户自定义策略（策略管理页）。字段和页面 UserStrategy 保持一致。 */
export interface UserStrategy {
  id: string; name: string; expr: string; direction: 1 | -1; holdDays: number;
  stopPct: number | null; targetPct: number | null; note: string; source: "ai" | "manual"; createdAt: string;
}

/**
 * 读用户自定义策略列表。放在 server function 里，因为浏览器没有 node:fs——
 * 页面以前直接在 queryFn 里 import("node:fs/promises")，浏览器会走 catch 返回空数组，
 * 列表永远空着（2026-10-28 修）。
 */
export const getUserStrategies = createServerFn({ method: "GET" }).handler(async (): Promise<UserStrategy[]> => {
  try {
    const { readFile } = await import("node:fs/promises");
    const raw = await readFile(dataPath("data", "strategies", "user-defined.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error("策略清单格式无效：需要一个策略数组");
    return parsed as UserStrategy[];
  } catch (error) {
    // 首次使用还没有文件属于正常空态；权限、磁盘或 JSON 问题要交给页面显示错误，
    // 不要把「读失败」伪装成「还没有策略」。
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
});

/** 覆盖式保存用户自定义策略列表。POST 一个完整数组。 */
export const saveUserStrategies = createServerFn({ method: "POST" })
  .validator((data: unknown) => {
    if (!Array.isArray(data)) throw new Error("策略列表必须是数组");
    return data as UserStrategy[];
  })
  .handler(async ({ data }) => {
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(dataPath("data", "strategies"), { recursive: true });
    await writeFile(dataPath("data", "strategies", "user-defined.json"), JSON.stringify(data, null, 2));
  });

// ── 常驻 agent（「小机」）管理区（2026-11-14，用户拍板全操作 + 预算闸门）──
// 默认待命：没有派活就没有进程、零消耗。三个口子：手动派活 / 定时任务（下轮）/
// 主动建议（只能进工单等人批）。全操作权限配 DSH_PERMISSION_MODE + .env key。

/** agent 管理面板的数据：账本 + 预算 + 是否有任务在跑。非主人回 allowed:false + 开关状态（只读，不暴露账本）。 */
export const getAgentJobs = createServerFn({ method: "GET" }).handler(async () => {
  const { requirePrincipal } = await import("@/lib/auth/verify.server");
  const { readAgentJobs, readAgentBudget, DEFAULT_BUDGET, readMasterSwitch } = await import("@/lib/market/agent-jobs");
  const master = await readMasterSwitch();
  const { isOwner } = await requirePrincipal();
  if (!isOwner) return { allowed: false as const, master, jobs: [], budget: null };
  return { allowed: true as const, master, jobs: await readAgentJobs(), budget: await readAgentBudget().catch(() => DEFAULT_BUDGET) };
});

/** 派一次活（manual）：预算闸 → spawn headless → 回填账本。 */
export const dispatchAgentJob = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const d = input as { task?: unknown };
    const task = typeof d?.task === "string" ? d.task.trim() : "";
    if (!task) throw new Error("任务描述是空的");
    if (task.length > 2000) throw new Error("任务描述太长（>2000 字），拆成几步派");
    return { task };
  })
  .handler(async ({ data }) => {
  const { requirePrincipal } = await import("@/lib/auth/verify.server");
  const { isOwner } = await requirePrincipal();
  if (!isOwner) return { ok: false as const, error: "只有主人能派活" };
  // 总开关（口子①）：off 时手动派活也拒——一个开关管全部三个口子。
  const { readMasterSwitch } = await import("@/lib/market/agent-jobs");
  if (!(await readMasterSwitch()).enabled) {
    return { ok: false as const, error: "小机已被总开关停用——去 /ai/agent 页顶部打开再派" };
  }
  const task = String(data.task ?? "").trim();
  if (!task) return { ok: false as const, error: "任务描述是空的" };
  if (task.length > 2000) return { ok: false as const, error: "任务描述太长（>2000 字），拆成几步派" };
  const { readAgentJobs, readAgentBudget, appendAgentJob, updateAgentJob } = await import("@/lib/market/agent-jobs");
  const { runAgentTask } = await import("@/lib/market/agent-runner");
  const budget = await readAgentBudget();
  const jobsForGate = await readAgentJobs();
  const result = await runAgentTask({
    task,
    trigger: "manual",
    budget,
    jobsForGate,
    onRejected: async (reason) => {
      const { readPushToken, sendPushPlus } = await import("@/lib/market/push");
      const { notePushSend } = await import("@/lib/market/push-delivery");
      const startedAt = new Date().toISOString();
      const hasToken = Boolean(await readPushToken());
      const sent = hasToken ? await sendPushPlus("小机派活被预算闸拦下", reason).catch(() => false) : false;
      await notePushSend({
        task: "system-alert",
        startedAt,
        sent,
        hasToken,
        category: "AI 派活预算闸提醒",
      });
    },
    onStarted: async (job) => {
      await appendAgentJob(job);
    },
    onFinished: async (finished) => {
      await updateAgentJob(finished.at, finished);
    },
  });
  return { ok: result.ok, answer: result.answer, error: result.error, tokens: result.tokens };
});
/** 改预算（主人拍板）。写入 agent-budget.json，立即生效。 */
export const saveAgentBudget = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const d = input as Partial<{ perTaskCny: unknown; perDayCny: unknown; perMonthCny: unknown }>;
    const nums = [d?.perTaskCny, d?.perDayCny, d?.perMonthCny];
    if (nums.some((n) => typeof n !== "number" || !Number.isFinite(n) || n <= 0)) {
      throw new Error("预算必须是正数");
    }
    if ((d.perDayCny as number) < (d.perTaskCny as number) || (d.perMonthCny as number) < (d.perDayCny as number)) {
      throw new Error("预算档位要递增：单任务 ≤ 单日 ≤ 单月");
    }
    return { perTaskCny: d.perTaskCny as number, perDayCny: d.perDayCny as number, perMonthCny: d.perMonthCny as number };
  })
  .handler(async ({ data }) => {
    const { requirePrincipal } = await import("@/lib/auth/verify.server");
    const { isOwner } = await requirePrincipal();
    if (!isOwner) return { ok: false as const, error: "只有主人能改预算" };
    const { writeAgentBudget } = await import("@/lib/market/agent-jobs");
    await writeAgentBudget({ perTaskCny: data.perTaskCny, perDayCny: data.perDayCny, perMonthCny: data.perMonthCny });
    return { ok: true as const };
  });

/** 小机桌宠的状态源：把任务账本算成五档状态（sleep/calling/done/error）。
 *  纯读取；桌宠只是渲染器，没数据就显示睡觉——页面不编状态。 */
export const getAgentState = createServerFn({ method: "GET" }).handler(async () => {
  const { requirePrincipal } = await import("@/lib/auth/verify.server");
  const { isOwner } = await requirePrincipal();
  if (!isOwner) return { allowed: false as const, state: null };
  const { readAgentJobs, readMasterSwitch } = await import("@/lib/market/agent-jobs");
  const master = await readMasterSwitch();
  // 总开关 off = 小机「下岗」：桌宠降级为灰态，不再显示任务状态（账本还在，岗位页可查）。
  if (!master.enabled) {
    return { allowed: true as const, master, state: { state: "off" as const, detail: "小机已被总开关停用", runningTask: null, lastCost: null, jobsToday: 0 } };
  }
  const jobs = await readAgentJobs();
  const now = Date.now();
  const running = jobs.find((j) => j.status === "running");
  const lastDone = [...jobs].reverse().find((j) => j.status === "ok" && j.endedAt);
  const lastError = [...jobs].reverse().find((j) => j.status === "error" || j.status === "budget-killed");
  // 状态机（agent-pet.tsx 侧做超时降级）：running 且账本 10 分钟没回填 = 疑似中断。
  // 实际上账本只有进程结束才回填——所以 running 超过 10 分钟一律按「疑似中断」报。
  let state: "sleep" | "calling" | "done" | "error" = "sleep";
  let detail: string | null = null;
  if (running) {
    const mins = Math.round((now - new Date(running.at).getTime()) / 60_000);
    if (mins > 10) {
      state = "error";
      detail = `卡住了 · ${mins} 分钟没动静（疑似中断，去 /ai/agent 看账本）`;
    } else {
      state = "calling";
      detail = `任务中 · ${mins} 分钟：${running.task.slice(0, 40)}`;
    }
  } else if (lastError && lastDone && new Date(lastError.endedAt ?? lastError.at) > new Date(lastDone.endedAt ?? lastDone.at)) {
    state = "error";
    detail = lastError.error?.slice(0, 80) ?? "上次任务失败";
  } else if (lastDone) {
    const doneAge = now - new Date(lastDone.endedAt ?? lastDone.at).getTime();
    if (doneAge < 30 * 60_000) {
      state = "done";
      detail = `本轮完成 · 花了 ¥${(lastDone.cost?.cny ?? 0).toFixed(2)}（${Math.round(doneAge / 60_000)} 分钟前）`;
    }
  }
  return {
    allowed: true as const,
    master,
    state: {
      state,
      detail,
      runningTask: running?.task ?? null,
      lastCost: lastDone?.cost?.cny ?? null,
      jobsToday: jobs.filter((j) => j.at.slice(0, 10) === new Date(now).toISOString().slice(0, 10)).length,
    },
  };
});

// ── 定时任务清单 + 建议工单（口子②③，2026-11-14）──

/** 任务清单 + 工单收件箱（/ai/agent 页的「自动化」区）。 */
export const getAgentSchedules = createServerFn({ method: "GET" }).handler(async () => {
  const { requirePrincipal } = await import("@/lib/auth/verify.server");
  const { isOwner } = await requirePrincipal();
  if (!isOwner) return { allowed: false as const, schedules: [], proposals: [] };
  const { readAgentSchedules, readAgentProposals } = await import("@/lib/market/agent-schedules");
  return { allowed: true as const, schedules: await readAgentSchedules(), proposals: await readAgentProposals() };
});

/** 改一条任务（开关/小时/预算）。主人专属。 */
export const saveAgentSchedule = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const d = input as { id?: unknown; enabled?: unknown; hourLocal?: unknown; budgetCny?: unknown };
    if (typeof d?.id !== "string" || !d.id) throw new Error("id 缺失");
    if (typeof d.enabled !== "boolean") throw new Error("enabled 必须是布尔");
    if (typeof d.hourLocal !== "number" || d.hourLocal < 0 || d.hourLocal > 23) throw new Error("hourLocal 必须是 0-23");
    if (typeof d.budgetCny !== "number" || d.budgetCny <= 0) throw new Error("budgetCny 必须是正数");
    return { id: d.id, enabled: d.enabled, hourLocal: d.hourLocal, budgetCny: d.budgetCny };
  })
  .handler(async ({ data }) => {
    const { requirePrincipal } = await import("@/lib/auth/verify.server");
    const { isOwner } = await requirePrincipal();
    if (!isOwner) return { ok: false as const, error: "只有主人能改任务清单" };
    const { readAgentSchedules, writeAgentSchedules } = await import("@/lib/market/agent-schedules");
    const list = await readAgentSchedules();
    const next = list.map((s) => (s.id === data.id ? { ...s, enabled: data.enabled, hourLocal: data.hourLocal, budgetCny: data.budgetCny } : s));
    await writeAgentSchedules(next);
    return { ok: true as const };
  });

/** 批准/驳回一条建议工单。批准 = 生成一条预填好的派活草稿（主人再去岗位页点发送）。 */
export const decideAgentProposal = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const d = input as { id?: unknown; decision?: unknown };
    if (typeof d?.id !== "string" || !d.id) throw new Error("id 缺失");
    if (d.decision !== "approved" && d.decision !== "dismissed") throw new Error("decision 只能是 approved/dismissed");
    return { id: d.id, decision: d.decision as "approved" | "dismissed" };
  })
  .handler(async ({ data }) => {
    const { requirePrincipal } = await import("@/lib/auth/verify.server");
    const { isOwner } = await requirePrincipal();
    if (!isOwner) return { ok: false as const, error: "只有主人能批工单" };
    const { readAgentProposals, writeAgentProposalsFile, decideProposal } = await import("@/lib/market/agent-schedules");
    const list = await readAgentProposals();
    const { list: next, changed } = decideProposal(list, data.id, data.decision);
    if (!changed) return { ok: false as const, error: "工单不存在或已决定过" };
    await writeAgentProposalsFile(next);
    return { ok: true as const };
  });

/** 小机总开关（主人专属）：off = 三个口子全部拒活，桌宠降级灰态。 */
export const setAgentMasterSwitch = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const d = input as { enabled?: unknown };
    if (typeof d?.enabled !== "boolean") throw new Error("enabled 必须是布尔");
    return { enabled: d.enabled };
  })
  .handler(async ({ data }) => {
    const { requirePrincipal } = await import("@/lib/auth/verify.server");
    const { isOwner } = await requirePrincipal();
    if (!isOwner) return { ok: false as const, error: "只有主人能动总开关" };
    const { writeMasterSwitch } = await import("@/lib/market/agent-jobs");
    await writeMasterSwitch(data.enabled);
    return { ok: true as const };
  });
