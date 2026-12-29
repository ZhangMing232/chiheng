/**
 * 赤轨 · 全权投顾信号与跟单卖出引擎（按 min 模式：给指令、喊买卖、自己迭代方法）
 *
 * 用法（由 home-server 定时调用）：
 *   --morning    开盘前推送「今日买入指令 + 持仓处理指令」
 *   --close      收盘推送「当日成交结算 + 明日卖出/持仓指令 + 累计跟单收益」
 *   （默认每轮都会顺带检查止损止盈卖出触发）
 *
 * 设计原则：
 * - 给 min 看的推送只说人话、只有买卖指令，不解释模型参数。
 * - 跟单账本 data/min-copy-positions.json 严格模拟「按挂买价成交、到价卖出」，逐笔记录真实扣费盈亏。
 * - 支持多信号源：当前接入【ETF趋势轮动 + 沪深300/上证50极端超跌5日修复】；新方法验证过关后加入信号源即可。
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { sendPushPlus } from "@/lib/market/push";

type Pos = {
  id: string; code: string; name: string;
  openPrice: number; entryLimit: number; shares: number; amount: number;
  buyDate: string; stop: number; target: number; maxHoldDays: number;
  reason: string; status: "pending" | "open" | "closed";
  exitPrice?: number; exitDate?: number | string; exitReason?: string; pnlPct?: number;
};
type Book = { positions: Pos[]; capital: number; singlePct: number };
const DATA = process.env.CHIHENG_DATA_DIR ?? "data";
const BOOK_FILE = `${DATA}/min-copy-positions.json`;

const KLINE_HEADERS = { "User-Agent": "Mozilla/5.0", Referer: "https://gu.qq.com/" };

async function fetchQuotes(ids: string[]) {
  // 腾讯实时报价接口（返回 GBK 字符串，Node fetch 文本解码中文需用 TextDecoder gbk 或直接只取数字字段）
  const url = `https://qt.gtimg.cn/q=${ids.join(",")}`;
  if (!ids.length) return {};
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(8000) });
  const buf = await res.arrayBuffer();
  let text = "";
  try { text = new TextDecoder("gbk").decode(buf); } catch { text = new TextDecoder("utf-8").decode(buf); }
  const out: Record<string, { price: number; prevClose: number; open: number; name: string }> = {};
  for (const line of text.split(";")) {
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const code = line.slice(0, eq).trim().replace(/^v_/, "");
    const body = line.slice(eq + 1).replace(/^"|"$/g, "");
    const p = body.split("~");
    if (p.length < 34) continue;
    out[code] = { name: p[1] ?? code, price: Number(p[3]) || 0, prevClose: Number(p[4]) || 0, open: Number(p[5]) || 0 };
  }
  return out;
}

async function fetchDayCloses(id: string, n = 30): Promise<{ date: string; c: number; o: number }[]> {
  const url = `https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=${id},day,,,${n}`;
  const res = await fetch(url, { headers: KLINE_HEADERS, signal: AbortSignal.timeout(8000) });
  const j = (await res.json()) as { data?: Record<string, { day?: string[][] }> };
  return (j.data?.[id]?.day ?? []).map((r) => ({ date: r[0]!, o: Number(r[1]), c: Number(r[2]) }));
}

function todayCN(): string {
  return new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
}

function tradingDaysBetween(fromDate: string, toDate: string, bars: { date: string }[]): number {
  return bars.filter((b) => b.date > fromDate && b.date <= toDate).length;
}

/** 候选信号池（只放当前最硬的模型信号；按用户思路：可换方法但全部归一为买卖指令） */
async function generateSignals(): Promise<Omit<Pos, "id" | "shares" | "status">[]> {
  const out: Omit<Pos, "id" | "shares" | "status">[] = [];
  let mktBelowMA20 = false;
  try {
    const b300 = await fetchDayCloses("sh510300", 25);
    if (b300.length >= 21) {
      const last = b300[b300.length - 1]!;
      const t = todayCN();
      const refIdx = last.date === t ? b300.length - 2 : b300.length - 1;
      const win = b300.slice(refIdx - 19, refIdx + 1);
      const ma20 = win.reduce((a, b) => a + b.c, 0) / win.length;
      mktBelowMA20 = b300[refIdx]!.c < ma20;
    }
  } catch { /* ignore */ }
  const today = todayCN();

  // 1) 极端超跌信号（宽基 ETF 昨日收盘跌幅 ≥ 2% → 今天开盘买，5 日卖出，单仓 15%）
  const indexEtfs = [
    { code: "sh510300", name: "沪深300ETF" },
    { code: "sh510050", name: "上证50ETF" },
  ];
  for (const e of indexEtfs) {
    try {
      const bars = await fetchDayCloses(e.code, 10);
      // bars 最后一条可能是今天盘中 K 线，取昨收（今天的前一根）
      const last = bars[bars.length - 1]!;
      const isIntraday = last.date === today;
      const prev = isIntraday ? bars[bars.length - 2]! : bars[bars.length - 1]!;
      const prev2 = isIntraday ? bars[bars.length - 3]! : bars[bars.length - 2]!;
      const chg = (prev.c / prev2.c - 1) * 100;
      if (chg <= -2.0) {
        out.push({
          code: e.code, name: e.name,
          openPrice: 0, entryLimit: Number((prev.c * 1.0).toFixed(3)),
          amount: 0, buyDate: today, stop: Number((prev.c * 0.96).toFixed(3)),
          target: Number((prev.c * 1.03).toFixed(3)), maxHoldDays: 5,
          reason: `昨日跌 ${chg.toFixed(2)}% 超跌买入`,
        });
      }
    } catch { /* skip */ }
  }

  // 2) 稳健趋势 ETF（酒ETF/消费ETF 趋势持有 + 明确止损目标，供弱市替代纳指停牌空缺）
  // 读取今日赤轨 ETF 轮动目标，转成给 min 的直白买卖指令
  try {
    const latest = JSON.parse(readFileSync(`${DATA}/etf-rotation-native-track.json`, "utf8")) as { nextW: Record<string, number>; status: string };
    if (latest.status === "active") {
      for (const [id, w] of Object.entries(latest.nextW)) {
        // 纳指等跨境停牌问题留给 price>0 过滤，酒/消费直接给
        if (id === "sh513100") continue; // 纳指近期频繁停牌，先不推买入让 min 空等
        const bars = await fetchDayCloses(id, 15);
        const last = bars[bars.length - 1]!;
        const p = last.c;
        // 实盘风控（WB/AG 验证）：大盘低于 MA20 时总权益仓位压半仓，单只也只配 10%；纳指等停牌/高溢价标的跳过
        const defScale = mktBelowMA20 ? 0.5 : 1;
        if (id === "sh513100" || id === "sz159941" || id === "sh513300") continue;
        out.push({
          code: id, name: (id === "sh512690" ? "酒ETF" : id === "sz159928" ? "消费ETF" : id),
          openPrice: 0, entryLimit: Number((p * 0.998).toFixed(3)),
          amount: 0, buyDate: today, stop: Number((p * 0.96).toFixed(3)),
          target: Number((p * 1.08).toFixed(3)), maxHoldDays: 20,
          reason: `趋势轮动主线${mktBelowMA20 ? "（大盘MA20下方减半仓防守）" : ""}`,
          scale: defScale,
        } as any);
      }
    }
  } catch { /* skip */ }

  // 「不要多要精」规则：每天最多 5 只，宁缺毋滥
  const ranked = out.map((x, idx) => ({ ...x, rank: (x.reason.includes("超跌") ? 100 : 60) - idx * 0.01 }))
    .sort((a, b) => b.rank - a.rank)
    .slice(0, 5)
    .map(({ rank, ...rest }) => rest);
  return ranked;
}

function loadBook(): Book {
  if (existsSync(BOOK_FILE)) return JSON.parse(readFileSync(BOOK_FILE, "utf8"));
  return { positions: [], capital: 100000, singlePct: 0.2 };
}

function saveBook(b: Book) {
  writeFileSync(BOOK_FILE, JSON.stringify(b, null, 2));
}

export async function runAdvisorTick(mode: "morning" | "close" | "tick") {
  const today = todayCN();
  const book = loadBook();
  // 把所有涉及的标的现价拉回来
  const active = book.positions.filter((p) => p.status === "open" || p.status === "pending");
  const quotes = await fetchQuotes(active.map((p) => p.code));

  const sellMsgs: string[] = [];
  // 1) 检查已成交持仓卖出信号
  for (const p of book.positions) {
    if (p.status === "open") {
      const q = quotes[p.code];
      if (!q || !q.price) continue;
      // 持有交易日计数（按天数粗算用自然日/1.4 或直接按到期天，这里用交易日函数精确算）
      let holdDays = 1;
      try {
        const bars = await fetchDayCloses(p.code, 30);
        holdDays = 1 + tradingDaysBetween(p.buyDate, today, bars);
      } catch { holdDays = Math.floor((Date.parse(today) - Date.parse(p.buyDate)) / 864e5) + 1; }
      let exit: number | null = null;
      let why = "";
      if (q.price <= p.stop) { exit = Math.min(q.price, p.stop); why = "止损卖出"; }
      else if (q.price >= p.target) { exit = p.target; why = "止盈卖出"; }
      else if (holdDays >= p.maxHoldDays) { exit = q.price; why = "到期卖出"; }

      if (exit != null) {
        p.status = "closed";
        p.exitPrice = Number(exit.toFixed(3));
        p.exitDate = today;
        p.exitReason = why;
        p.pnlPct = Math.round(((exit / p.openPrice - 1) * 100 - 0.02) * 100) / 100;
        sellMsgs.push(`🔴 卖出 ${p.name}（${p.code}）：现价/委托 ${exit.toFixed(3)} 元（${why}，买入 ${p.openPrice}，这笔 ${p.pnlPct >= 0 ? "+" : ""}${p.pnlPct}%）`);
      }
    }
  }

  // 2) 检查挂单买入指令是否已到价成交（pending → open）
  const fillMsgs: string[] = [];
  for (const p of book.positions) {
    if (p.status === "pending") {
      if (p.buyDate !== today) { p.status = "closed"; p.exitReason = "挂单当日未到价未成交"; continue; }
      const q = quotes[p.code];
      if (!q || !q.price) continue;
      // 现价跌破挂买价则按挂买价或现价成交（取低者保守按挂买价）
      if (q.price <= p.entryLimit) {
        p.status = "open";
        p.openPrice = p.entryLimit;
        fillMsgs.push(`🟢 成交提醒：${p.name}（${p.code}）已到挂买价 ${p.entryLimit.toFixed(3)} 附近，按计划持有，止损 ${p.stop}、目标 ${p.target}。`);
      }
    }
  }

  saveBook(book);

  // 3) morning/close 生成新的今日买入指令并推送
  const pushParts: string[] = [];
  if (sellMsgs.length) pushParts.push("【一、立即卖出】\n" + sellMsgs.join("\n"));
  if (fillMsgs.length) pushParts.push("【持仓动态】\n" + fillMsgs.join("\n"));

  if (mode === "morning" || mode === "close") {
    const todayBoughtIds = new Set(book.positions.filter((p) => p.buyDate === today || (p.status === "open" && p.buyDate === today)).map((p) => p.code));
    const openCodes = new Set(book.positions.filter((p) => p.status === "open" || p.status === "pending").map((p) => p.code));
    const sigs = await generateSignals();
    const newBuys: string[] = [];
    for (const s of sigs) {
      if (openCodes.has(s.code) || todayBoughtIds.has(s.code)) continue;
      // 同一标的一天最多推一次
      const sameDay = book.positions.find((p) => p.code === s.code && p.buyDate === today);
      if (sameDay) continue;
      const sc = (s as any).scale ?? 1;
      const perAmount = Math.round(book.capital * (s.reason.includes("超跌") ? 0.2 : book.singlePct * sc));
      const shares = Math.floor(perAmount / s.entryLimit / 100) * 100;
      const pos: Pos = {
        ...s, id: `${today}-${s.code}`, shares, amount: shares * s.entryLimit, status: "pending",
      };
      book.positions.push(pos);
      openCodes.add(s.code);
      const verb = mode === "morning" ? "开盘挂限价买入" : "下一开盘日挂单买入";
      newBuys.push(`🟢 ${s.name}（${s.code.replace(/^(sh|sz)/, "")}）：${verb}价 ${s.entryLimit.toFixed(3)} 元，买 ${shares} 股（约 ¥${Math.round(pos.amount)}），止损 ${s.stop} 元 / 目标 ${s.target} 元（${s.reason}，买入后由我们盯盘通知你卖）`);
    }
    if (newBuys.length) pushParts.push(`【${mode === "morning" ? "一、今日精选买入（少而精）" : "二、次日精选买入"}】共 ${Math.min(newBuys.length, 5)} 只（宁缺毋滥，不超 5 只）\n` + newBuys.slice(0, 5).join("\n\n"));

    // 汇总当前持仓怎么操作
    const stillOpen = book.positions.filter((p) => p.status === "open");
    if (stillOpen.length) {
      const holdLines = stillOpen.map((p) => {
        const q = quotes[p.code];
        const fp = q && q.price ? ((q.price / p.openPrice - 1) * 100 - 0.02).toFixed(2) : "0";
        return `  · ${p.name}：继续持有（止损 ${p.stop} / 目标 ${p.target}，目前浮 ${Number(fp) >= 0 ? "+" : ""}${fp}%）`;
      });
      pushParts.push("【持仓继续拿住】\n" + holdLines.join("\n"));
    }

    if (!sellMsgs.length && !newBuys.length && !stillOpen.length) {
      pushParts.push("【今日精选】**今天没有（0 只）**。没有达到买入标准的标的，不硬凑数，今天空仓/持仓观望不动。出买点我们再喊你。");
    } else if (mode === "morning") {
      pushParts.push("📌 说明：上面标的挂限价单等回踩，不到价不买、不追高；买入后止损/止盈由赤轨盘中实时监控，触发时微信通知你卖。");
    }

    // 统计已平仓跟单总战绩
    const closed = book.positions.filter((p) => p.status === "closed" && typeof p.pnlPct === "number");
    if (closed.length) {
      const avg = closed.reduce((s, p) => s + (p.pnlPct ?? 0), 0) / closed.length;
      const win = closed.filter((p) => (p.pnlPct ?? 0) > 0).length / closed.length * 100;
      pushParts.push(`【跟单账本】累计已卖 ${closed.length} 笔，胜率 ${win.toFixed(0)}%，平均每笔扣费 ${avg >= 0 ? "+" : ""}${avg.toFixed(2)}%。`);
    }

    saveBook(book);
    const body = pushParts.join("\n\n");
    writeFileSync(`${DATA}/advisor-latest-push.txt`, body, "utf8");
    return body;
  }

  // tick 模式：只有发生了新卖出/成交才推送微信提醒（盘中实时监控）
  if (pushParts.length) {
    const body = pushParts.join("\n\n");
    writeFileSync(`${DATA}/advisor-latest-push.txt`, body, "utf8");
    return body;
  }
  return null;
}

async function main() {
  const arg = process.argv.find((a) => ["--morning", "--close", "--tick"].includes(a));
  const mode = arg === "--morning" ? "morning" : arg === "--close" ? "close" : "tick";
  const body = await runAdvisorTick(mode);
  const shouldPush = process.argv.includes("--push") || process.env.PUSH_ADVISOR === "1";
  if (body && shouldPush) {
    const title = mode === "morning" ? "赤轨今日买卖指令" : mode === "close" ? "赤轨收盘结算与明日操作" : "🔔 赤轨盘中卖出/成交提醒";
    const ok = await sendPushPlus(title, body, "txt");
    console.log(`push ${title}: ${ok}`);
  }
  console.log(body ?? "(无新动作)");
}

if (process.argv[1]?.endsWith("advisor-engine.ts")) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
