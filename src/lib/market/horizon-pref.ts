/**
 * 资金性质偏好（horizon）——「短线资金 / 长期资金」的选择，持久化到文件。
 *
 * 为什么单独存文件：页面切换用 URL ?horizon= 只在当前链接有效，微信推送脚本
 * 读不到用户在页面上的选择，导致「页面显示定投、推送却喊空仓」的口径分裂。
 * 存到 data/horizon-pref.json 后，页面/推送/进度都读同一份，选择真正贯穿全系统。
 *
 * fail-closed：文件坏了/字段非法 → 返回默认 short（保守，不擅自当成长期资金去做多）。
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export type Horizon = "short" | "long";
const PREF_PATH = () => join(process.env.CHIHENG_DATA_DIR ?? "data", "horizon-pref.json");

export function readHorizonPref(): Horizon {
  try {
    if (!existsSync(PREF_PATH())) return "short";
    const d = JSON.parse(readFileSync(PREF_PATH(), "utf8")) as { horizon?: unknown };
    return d.horizon === "long" ? "long" : "short";
  } catch {
    return "short";
  }
}

export function writeHorizonPref(h: Horizon): void {
  writeFileSync(PREF_PATH(), JSON.stringify({ horizon: h, at: new Date().toISOString() }, null, 2));
}
