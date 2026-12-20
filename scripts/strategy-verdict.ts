/**
 * 每日刷新全池回测判决（data/strategy-verdicts.json）。
 *
 * 为什么需要它：策略闸门（strategy-gate）线上只靠「最近 20 笔已平仓」的信噪比判决，
 * 而线上一天最多 10 笔、13 天最多 2 个交易日的样本根本测不出慢亏（raw t 把 2 天
 * 当 20 个独立观测）。全池回测 250 天、几百笔的聚类稳健 t 才有统计功效。
 * 本脚本每天收盘后跑一轮全池回测，算出每套策略的信噪比，落盘供闸门读。
 *
 * 用法：
 *   node --experimental-strip-types --import ./scripts/alias.mjs scripts/strategy-verdict.ts
 */

import { spawn } from "node:child_process";
import { readFile, writeFile, mkdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DATA = process.env.CHIHENG_DATA_DIR ?? "data";
const VERDICT_PATH = join(DATA, "strategy-verdicts.json");

type Trade = { exitDate?: string; ret?: number; bench?: number };
type Dump = {
  trades: Record<string, Trade[]>;
  env?: Record<string, unknown> & {
    window?: number;
    stockPoolSize?: number;
    requestedSample?: number;
    sampleSize?: number;
    klineCoverage?: number;
    startDate?: string;
    endDate?: string;
    survivorshipAware?: boolean;
    survivorshipEnabled?: boolean;
    survivorshipListRead?: boolean;
    survivorshipListed?: number;
    survivorshipAdded?: number;
    survivorshipCovered?: number;
    survivorshipReason?: string;
  };
};

/** 跑一轮全池回测（BT_DUMP 落临时文件），返回退出码。 */
function runBacktest(dumpPath: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "--import", "./scripts/alias.mjs", "scripts/backtest.ts"],
      {
        // BT_GENOME=1：把基因组里待判的候选也注册进这轮回测，一次回测判一批。
        // BT_SAMPLE=2646：维持目标全池样本上限；真实证券池逐轮变化，最终数量从 dump 读取，
        // BT_SAMPLE 是目标上限；股票池与行情覆盖量均由本轮 dump 实测后保存。
        // 2026-12-16：线上在跑的两条腿以前都不在这份 dump 里——despair 要 BT_DESPAIR，
        // value-stop10 要 BT_VALUE_STOP。判决文件里没有现役策略是最贵的盲点，这里一并打开。
        env: {
          ...process.env,
          BT_SAMPLE: "2646",
          BT_NO_LOG: "1",
          BT_DUMP: dumpPath,
          BT_GENOME: "1",
          BT_DESPAIR: "1",
          BT_VALUE_STOP: "1",
          BT_DEEP: "1",
        },
        stdio: "inherit",
      },
    );
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

/**
 * 逐笔超额（ret - bench）按平仓日聚类的稳健 t。
 * **实现在 src/lib/market/genome-verdict.ts**（和 scripts/cluster-t.py 同口径，已交叉校验），
 * 这里只做转发——两处各写一份算法迟早会漂，判决和报告对不上时最费时间。
 * clusterT 可能是 null（退化样本：簇只有 1 个、或所有笔的超额完全相同 → 方差算不出来）。
 */
async function clusterT(ts: Trade[]): Promise<{
  clusterT: number | null;
  excess: number;
  n: number;
  days: number;
  halvesSameSign: boolean | null;
} | null> {
  const { clusterTOf, halvesSameSignOf } = await import("@/lib/market/genome-verdict");
  const stat = clusterTOf(ts);
  return stat ? { ...stat, halvesSameSign: halvesSameSignOf(ts) } : null;
}

async function main() {
  console.log("回测判决刷新开始...\n");
  // 2026-12-16：先把「已过 6 关的因子」翻译成 spec 候选（组合搜索，不依赖 AI）。
  // 幂等：已有同因子候选不会重复写（id + 近亲校验兜底）。
  try {
    const { readQueue } = await import("@/lib/market/factor-queue");
    const { searchFromFactors } = await import("@/lib/market/factor-search");
    const { entries } = await readQueue();
    const passed = entries
      .filter((e) => e.status === "passed")
      .map((e) => ({ id: e.id, name: e.name, expr: e.expr, direction: e.direction, rationale: e.rationale }));
    // 组合搜索 opt-in（2026-12-18）：默认只跑单因子阈值网格，保持既有行为不变。
    // 想开启受控 pair/triple 组合时显式设 FACTOR_COMBINATIONS=1（或直接传 combinations:true）。
    const { result, wrote } = await searchFromFactors(passed, {
      write: true,
      combinations: process.env.FACTOR_COMBINATIONS === "1",
    });
    console.log(
      `[factor-search] 已过 6 关因子 ${passed.length} 个 → 单因子/受控组合候选 ${result.accepted.length} 个` +
        `${wrote ? "（已写回 genome）" : "（无新增）"}，拒 ${result.rejected.length} 个\n`,
    );
  } catch (e) {
    console.error("[factor-search] 失败（不影响判决）:", e instanceof Error ? e.message : String(e));
  }
  const dumpPath = join(tmpdir(), `chiheng-verdict-${Date.now()}.json`);
  const code = await runBacktest(dumpPath);
  if (code !== 0) {
    console.error(`回测退出码 ${code}，判决不更新（保留上一份 strategy-verdicts.json）`);
    process.exit(code);
  }
  let dump: Dump;
  try {
    dump = JSON.parse(await readFile(dumpPath, "utf8")) as Dump;
  } catch (e) {
    console.error("回测 dump 读失败:", e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
  await unlink(dumpPath).catch(() => {});

  const runMeta = dump.env;
  if (
    !runMeta ||
    !Number.isInteger(runMeta.window) || runMeta.window! <= 0 ||
    !Number.isInteger(runMeta.stockPoolSize) || runMeta.stockPoolSize! <= 0 ||
    !Number.isInteger(runMeta.sampleSize) || runMeta.sampleSize! <= 0 ||
    !Number.isInteger(runMeta.klineCoverage) || runMeta.klineCoverage! <= 0 ||
    typeof runMeta.startDate !== "string" || typeof runMeta.endDate !== "string"
  ) {
    console.error("回测 dump 缺少实际样本范围元数据，拒绝写入可能误导的策略判决");
    process.exit(1);
  }

  const strategies: Record<string, {
    clusterT: number;
    excess: number;
    n: number;
    days: number;
    halvesSameSign: boolean | null;
  }> = {};
  for (const [key, ts] of Object.entries(dump.trades)) {
    const s = await clusterT(ts);
    // clusterT 为 null = 退化样本（簇只有 1 天 / 所有笔超额完全相同），方差算不出来。
    // **不静默丢掉**——大声说出来，让人知道这条策略这轮没有可用判决。
    if (!s) {
      console.error(`  ⚠️ ${key}：信噪比算不出来（退化样本），本轮不记判决`);
      continue;
    }
    if (s.clusterT == null) {
      console.error(`  ⚠️ ${key}：信噪比算不出来（${s.days} 个平仓日 / 超额无方差），本轮不记判决`);
      continue;
    }
    strategies[key] = {
      clusterT: s.clusterT,
      excess: s.excess,
      n: s.n,
      days: s.days,
      halvesSameSign: s.halvesSameSign,
    };
  }

  const { DEEP_VALLEY_RULE_VERSION } = await import("@/lib/market/deep-valley");
  const out = {
    at: new Date().toISOString(),
    lookback: runMeta.window,
    universe: runMeta.stockPoolSize,
    requestedSample: runMeta.requestedSample ?? null,
    sampleSize: runMeta.sampleSize,
    klineCoverage: runMeta.klineCoverage,
    startDate: runMeta.startDate,
    endDate: runMeta.endDate,
    survivorshipAware: dump.env?.survivorshipAware === true,
    deepValleyRuleVersion: DEEP_VALLEY_RULE_VERSION,
    strategies,
  };
  await mkdir(DATA, { recursive: true });
  await writeFile(VERDICT_PATH, JSON.stringify(out, null, 2));

  // 深谷只有在当前规则版本的全池证据过了完整回测门槛后，才进入纸面验证。
  // 老的 strategy-verdicts 文件没有 deepValleyRuleVersion / halvesSameSign，不能录取。
  try {
    const row = strategies.deepValley;
    if (row && row.halvesSameSign != null) {
      const {
        readDeepValleyPaperState,
        startDeepValleyPaper,
        writeDeepValleyPaperState,
      } = await import("@/lib/market/deep-valley-paper");
      const { genomeFamilyIdOf, readGenome } = await import("@/lib/market/strategy-genome");
      const existing = await readDeepValleyPaperState();
      const genome = await readGenome();
      const activePaperFamilies = new Set(
        genome.list
          .filter((candidate) => candidate.status === "promoted" && candidate.paperStatus === "running")
          .map((candidate) => genomeFamilyIdOf(candidate)),
      ).size;
      const admitted = startDeepValleyPaper(existing, out.at, {
        ruleVersion: DEEP_VALLEY_RULE_VERSION,
        runAt: out.at,
        trades: row.n,
        exitDays: row.days,
        excessPp: row.excess * 100,
        clusteredT: row.clusterT,
        halvesSameSign: row.halvesSameSign,
        activePaperFamilies,
      });
      if (!existing && admitted) {
        await writeDeepValleyPaperState(admitted);
        console.log(`深谷 MA5 v1：本次全池回测通过，已录取独立纸面验证（${row.n} 笔 / ${row.days} 个平仓日；录取前已有 ${activePaperFamilies} 个纸面家族）`);
      } else if (!existing) {
        console.log(`深谷 MA5 v1：本次全池回测未录取纸面验证（${row.n} 笔 / ${row.days} 个平仓日 / clusterT ${row.clusterT.toFixed(2)} / 前后同向 ${row.halvesSameSign} / 超额 ${(row.excess * 100).toFixed(2)}pp / 已运行家族 ${activePaperFamilies}）`);
      }
    }
  } catch (e) {
    console.error("深谷纸面录取状态更新失败（不影响正式策略判决）:", e instanceof Error ? e.message : String(e));
  }

  // 2026-12-16：同一份 dump 再多算一层「能不能往实盘走」的证据。
  // 判决文件保持原形状（策略闸只读 clusterT/n/days），新报告单独落盘供页面展示。
  // 不另跑回测，不另外编数据——所有数字都来自这一轮 dump。
  try {
    const { buildEvidenceReport } = await import("@/lib/market/money-path-evidence");
    const { writeJsonAtomic } = await import("@/lib/market/json-file");
    // 2026-12-18：这一轮回测有没有做幸存者偏差校正，由回测 dump 的 env 如实带过来
    // （BT_SURVIVORSHIP=1 且退市名单读到了才是 true）。不许默认 true——没校正就是没校正。
    const survivorshipAware = dump.env?.survivorshipAware === true;
    const report = buildEvidenceReport(dump.trades, {
      at: out.at,
      lookback: out.lookback,
      universe: out.universe,
      survivorshipAware,
      survivorship: {
        enabled: dump.env?.survivorshipEnabled === true,
        listRead: dump.env?.survivorshipListRead === true,
        listed: Number(dump.env?.survivorshipListed ?? 0),
        added: Number(dump.env?.survivorshipAdded ?? 0),
        covered: Number(dump.env?.survivorshipCovered ?? 0),
      },
      sensitivityGroups: { "value-stop10": ["value-stop8", "value-stop12"] },
    });
    await writeJsonAtomic(join(DATA, "evidence-report.json"), report);
    console.log(
      `证据报告已落盘：纸面候选 ${report.counts.paperCandidates}/${report.counts.total}，` +
        `可上真钱 ${report.counts.actionable}` +
        `${survivorshipAware ? "（幸存者偏差已校正）" : "（幸存者偏差未校正，后者应为 0）"}`,
    );
  } catch (e) {
    // 证据报告是旁路产物，算不出来不能把已经跑成的判决也废掉——但要大声说。
    console.error(`  ⚠️ 证据报告没写成（不影响策略判决）：${e instanceof Error ? e.message : String(e)}`);
  }

  console.log("回测判决已落盘：");
  for (const [k, v] of Object.entries(strategies).sort((a, b) => a[1].clusterT - b[1].clusterT)) {
    const flag = v.clusterT <= -2 ? " ← 判负（闸门会停用）" : "";
    console.log(`  ${k.padEnd(12)} clusterT=${v.clusterT >= 0 ? "+" : ""}${v.clusterT.toFixed(2)}  excess=${(v.excess * 100).toFixed(2)}pp  n=${v.n} days=${v.days}${flag}`);
  }

  await writeGenomeVerdicts(dump.trades);
}

/**
 * 基因组候选的判决回写（2026-11-05 补上最后一块拼图）。
 *
 * 为什么必须有：GenomeStatus 里的 promoted / rejected / tombstone 没人写的话，
 * 基因组文件就只进不出——AI 提一批 spec 永远停在 proposed，没人判、没人知道哪套死了，
 * 近亲封禁也学不到「什么死过」。轨道变成只进不出的队列。
 *
 * 判决门槛 = 白皮书 §4：聚类 |t| ≥ 2 **且**前后同向。
 * 样本不够 / 回测没跑成 → 只说「还没结论」，状态留在 testing，不当死了处理。
 */
async function writeGenomeVerdicts(trades: Record<string, Trade[]>): Promise<void> {
  const genomeKeys = Object.keys(trades).filter((k) => k.startsWith("genome_"));
  if (genomeKeys.length === 0) return;
  const { readGenome, writeGenome } = await import("@/lib/market/strategy-genome");
  const { applyGenomeVerdict, judgeGenomeVerdict, verdictFromTrades, halvesMeanExcessOf } = await import("@/lib/market/genome-verdict");
  const file = await readGenome();
  let list = file.list;
  for (const key of genomeKeys) {
    const specId = key.slice("genome_".length);
    const ts = trades[key];
    const input = verdictFromTrades(ts);
    const outcome = judgeGenomeVerdict(input);
    list = applyGenomeVerdict(list, specId, input);
    const halves = halvesMeanExcessOf(ts);
    const h1 = halves?.first ?? null;
    const h2 = halves?.second ?? null;
    console.log(
      `  基因组判决 ${specId}：${outcome.status}｜${outcome.reason}` +
        `（按平仓日等权：前半 ${h1 == null ? "?" : (h1 * 100).toFixed(2)}pp / 后半 ${h2 == null ? "?" : (h2 * 100).toFixed(2)}pp）`,
    );
  }
  await writeGenome({ list });
  console.log(`  基因组判决已写回 data/strategy-genome.json`);
}

main().catch((e) => {
  console.error("回测判决刷新失败:", e instanceof Error ? e.message : String(e));
  process.exit(1);
});
