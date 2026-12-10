/**
 * 已持仓查询（2026-12-10，用户「买过了就不要重复挂」）。
 *
 * 挑战者/记账线早有「已持仓挡」，但买入单推送没接账本——已持有的票天天
 * 又出现在挂单里，等于变相重复建仓。这里从账本读未结持仓的 code 集合，
 * 推送层用它把候选分成「已持有·不重复挂」和「今日可挂」。
 */
import { readUserBook, OWNER_ID } from "@/lib/market/book-file";

type DayShape = {
  trades?: { code?: string; id?: string; exit?: number | null }[];
};

/** 未结持仓的股票 code 集合（六位数字码）。读不到账本返回空集（宁可重复不误杀）。 */
export async function heldCodes(): Promise<Set<string>> {
  const out = new Set<string>();
  try {
    const book = await readUserBook<DayShape>(OWNER_ID);
    for (const d of book.days ?? []) {
      for (const t of d.trades ?? []) {
        if (t.exit != null) continue;
        const code = t.code ?? (t.id ? t.id.replace(/^[a-z]+/i, "") : "");
        if (code) out.add(code);
      }
    }
  } catch {
    /* 账本读不到就不挡——推送宁可重复，不能误杀真信号 */
  }
  return out;
}
