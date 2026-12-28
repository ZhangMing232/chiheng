/**
 * 武器身份证 + 天气匹配（2026-12-27）
 * 每件武器标注适合/禁用天气、历史证据、失效条件。证据不足明示，不编。
 */
import type { WeatherState } from "./weather.ts";
export interface Weapon {
  id: string; name: string;
  enableIn: WeatherState[]; disableIn: WeatherState[];
  evidence: string; proven: boolean;
  invalidation: string; maxPositionPct: number;
}
export const WEAPONS: Weapon[] = [
  { id: "value-defense", name: "低估值防守", enableIn: ["防守未出清", "趋势下行", "震荡"], disableIn: ["狂热顶"],
    evidence: "唯一实盘为正 +0.5%，本质银行 beta，不承诺", proven: false,
    invalidation: "低估值 regime 60 交易日确认窗未满，证据被推翻即停", maxPositionPct: 30 },
  { id: "theme-leader", name: "题材非涨停龙头", enableIn: ["趋势上行", "震荡"], disableIn: ["防守未出清", "恐慌底", "趋势下行"],
    evidence: "题材涨停≥10 次日 +0.4~0.77%（已验证）；追三连板 -3.71% 已证伪", proven: false,
    invalidation: "宽度<40% 或炸板率≥30% 即停", maxPositionPct: 40 },
  { id: "rebound-hold12", name: "rebound-hold12", enableIn: ["恐慌底"], disableIn: ["趋势下行", "防守未出清"],
    evidence: "已转正后回吐，解冻后均值-0.30%，账本跟踪中", proven: false,
    invalidation: "采样满 12 笔后判决，不过闸淘汰", maxPositionPct: 20 },
  { id: "policy-bottom", name: "政策托底跟随", enableIn: ["防守未出清", "恐慌底"], disableIn: ["狂热顶"],
    evidence: "待验假设：财政货币齐发力+国家队稳市时低估值先行（上周银行+2.47%居首）；影子跑满60信号日扣成本判决，与低估值相关>0.7不重复计仓", proven: false,
    invalidation: "政策密度降或银行连续3日跑输大盘即停", maxPositionPct: 20 },
  { id: "breadth-reversal", name: "宽度冰点反转", enableIn: ["恐慌底"], disableIn: ["趋势上行", "狂热顶"],
    evidence: "待验假设：上涨占比<15%且衍生品平静时次日反弹概率高；影子跑满60次扣成本判决", proven: false,
    invalidation: "QVIX分位>70或PCR>1.0（真恐慌）不启用", maxPositionPct: 0 },
  { id: "margin-divergence", name: "融资背离", enableIn: ["震荡", "趋势上行"], disableIn: ["防守未出清", "恐慌底"],
    evidence: "待验假设：融资3日转正+宽度>50%确认进攻；影子跑满60信号日扣成本判决，与低估值相关>0.7不重复计仓", proven: false,
    invalidation: "融资再转负即停", maxPositionPct: 25 },
  { id: "deep-valley", name: "深谷", enableIn: [], disableIn: ["趋势上行","震荡","趋势下行","恐慌底","狂热顶","防守未出清"],
    evidence: "定义已确认：深跌+MA60下方+KDJ(18,3,3)低位金叉+MACD低位金叉+放量买，KDJ/MACD高位死叉卖；回测落差待对", proven: false,
    invalidation: "影子跑60信号日扣成本不过闸淘汰；单笔止损-8%", maxPositionPct: 0 },
];
export function matchWeapons(state: WeatherState) {
  return {
    enabled: WEAPONS.filter(w => w.enableIn.includes(state) && !w.disableIn.includes(state)),
    disabled: WEAPONS.filter(w => w.disableIn.includes(state)),
  };
}

/** 因子类别→适合天气：供弹时按天气过滤。 */
export const FACTOR_WEATHER: Record<string, WeatherState[]> = {
  动量: ["趋势上行", "震荡"], 反转: ["恐慌底", "防守未出清"],
  波动率: ["震荡", "狂热顶"], 量能: ["趋势上行", "震荡"],
  形态: ["趋势上行", "震荡", "防守未出清"], 规模: ["防守未出清", "趋势下行"],
};
export function factorFitsWeather(category: string, state: WeatherState): boolean {
  return (FACTOR_WEATHER[category] ?? []).includes(state);
}
