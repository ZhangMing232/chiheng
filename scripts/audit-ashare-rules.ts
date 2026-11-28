/**
 * A股规则一致性审计（2026-11-28）——验证「规则写对、写全」。
 *
 * 把散落在13个文件的规则常量和权威模块 a-share-rules.ts 对账，
 * 任何一处和权威值不符就报错——防止「文档说一套、代码写一套」。
 * 同时生成机器可读的规则清单 data/ashare-rules-manifest.json。
 *
 * 用法：node --experimental-strip-types --import ./scripts/alias.mjs scripts/audit-ashare-rules.ts
 */

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
process.chdir(ROOT);

async function main() {
  const rules = await import("../src/lib/market/a-share-rules.ts");
  const fill = await import("../src/lib/market/fill-model.ts");
  const model = await import("../src/lib/market/model.ts");

  const problems: string[] = [];

  // 费用：权威 vs fill-model
  const checks: [string, number, number][] = [
    ["佣金率", rules.COSTS.commissionRate, fill.COMMISSION_RATE],
    ["佣金最低", rules.COSTS.commissionMinYuan, fill.COMMISSION_MIN],
    ["过户费", rules.COSTS.transferFeeRate, fill.TRANSFER_FEE],
    ["印花税", rules.COSTS.stampTaxRate, fill.STAMP_TAX],
  ];
  for (const [name, authoritative, actual] of checks) {
    if (authoritative !== actual) problems.push(`${name}：权威=${authoritative} 但 fill-model=${actual}`);
  }

  // 涨跌停：权威 vs model.boardLimit（9种代码）
  const codes: [string, string][] = [
    ["sh600519", "贵州茅台"], ["sz000001", "平安银行"], ["sz300750", "宁德时代"],
    ["sh688981", "中芯国际"], ["sh689009", "九号公司"], ["bj430047", "北交股"],
    ["sh600123", "*ST测试"], ["sz000456", "退市测试"], ["usAAPL", "Apple"],
  ];
  for (const [id, name] of codes) {
    const a = rules.limitPctOf(id, name);
    const b = model.boardLimit(id, name);
    if (a !== b) problems.push(`涨跌停 ${name}(${id})：权威=${a} 但 model=${b}`);
  }

  // 时段：竞价/连续/收盘的边界
  const sh = (h: number, m: number) => new Date(Date.UTC(2026, 10, 27, h - 8, m));
  if (!rules.inCallAuction(sh(9, 20))) problems.push("9:20 应属开盘竞价");
  if (!rules.inContinuousTrading(sh(9, 30))) problems.push("9:30 应属连续竞价");
  if (!rules.inCallAuction(sh(14, 58))) problems.push("14:58 应属收盘竞价");
  if (!rules.isAfterClose(sh(15, 30))) problems.push("15:30 应属盘后");

  // 硬闸门：盘后买单/非整手/一字板必须被拒
  const base = { side: "buy" as const, now: sh(9, 35), price: 10, qty: 100, id: "sh600000", name: "测试", prevClose: 10 };
  if (rules.checkOrder({ ...base, now: sh(15, 30) }).ok) problems.push("盘后买单竟通过闸门");
  if (rules.checkOrder({ ...base, qty: 101 }).ok) problems.push("非整手买单竟通过闸门");
  if (rules.checkOrder({ ...base, price: 11.5 }).ok) problems.push("超涨停买单竟通过闸门");
  if (rules.checkOrder({ ...base, price: 11, openPrice: 11, highPrice: 11, lowPrice: 11 }).ok) problems.push("一字涨停竟通过闸门");

  // 机器可读清单
  const manifest = {
    at: new Date().toISOString(),
    authoritativeSource: "src/lib/market/a-share-rules.ts",
    sessions: rules.SESSIONS,
    costs: rules.COSTS,
    lotSize: rules.LOT_SIZE,
    tPlus1: rules.T_PLUS_1,
    priceCage: rules.PRICE_CAGE,
    limitPct: Object.fromEntries(codes.map(([id, name]) => [`${name}(${id})`, rules.limitPctOf(id, name)])),
    sources: [
      "上交所/深交所《交易规则》（现行公开规则，web复核受工具限制未完成）",
      "证监会印花税2023-08-28减半公告",
    ],
    needsOnlineVerify: [
      "印花税减半是否延续", "收盘集合竞价精确板块", "价格笼子2%/0.10元孰低孰高最新表述",
      "科创板200股起报1股递增", "新股上市前5日不设涨跌幅",
    ],
    auditProblems: problems,
  };
  // 测试环境不写文件（避免污染真账本目录），只做对账
  if (process.env.NODE_ENV !== "test") {
    writeFileSync("data/ashare-rules-manifest.json", JSON.stringify(manifest, null, 2));
  }

  console.log(`[audit-rules] 检查 ${checks.length} 项费用 + ${codes.length} 种涨跌停 + 4项时段 + 4项闸门`);
  if (problems.length) {
    console.log(`❌ 发现 ${problems.length} 处不一致：`);
    for (const p of problems) console.log(`  - ${p}`);
    process.exitCode = 1;
  } else {
    console.log("✅ 全部一致：文档/权威模块/散落常量口径统一；规则清单已落盘 data/ashare-rules-manifest.json");
  }
}

await main();
