/**
 * 这个文件是干什么的：
 * 「因子」区的「缩量归因」子页（/factors/attrib）。缩量天数是 |t| 最大、
 * 最有希望的一个因子，但 G3 两段翻脸没过关——这一块解释「为什么没过关」。
 *
 * 你需要知道的：
 * - 2026-10-21 由因子整页拆出（原来是本地状态的页内 tab）。
 * - 归因解释本身不是过关证明，hint 里写明了这个边界。
 */

import { createFileRoute } from "@tanstack/react-router";
import { Frame } from "@/components/screener/nav";
import { StateBlock } from "@/components/state-block";
import { getFactorDiag } from "@/lib/market/quotes.functions";
import { ShrinkFlipPanel } from "@/components/screener/factor-diag-panels";
import type { FactorDiagPayload } from "@/lib/market/factor-runs-file";
import { FactorSectionTabs, messageOf, RERUN_HINT, Section } from "@/components/factor-sections";
import { PixelHeader } from "@/components/pixel-header";
import { PixelSummary } from "@/components/pixel-summary";

export const Route = createFileRoute("/factors/attrib")({
  loader: async () => {
    const diag = await getFactorDiag().catch(
      (e: unknown): FactorDiagPayload => ({
        shrinkFlip: null,
        shrinkBull: null,
        flowProbe: [],
        badLines: 0,
        missing: messageOf(e),
      }),
    );
    return { diag };
  },
  component: FactorAttribPage,
});

function FactorAttribPage() {
  const { diag } = Route.useLoaderData();
  return (
    <Frame wide aside="因子发掘 · 缩量归因" decorHeader={false}>
      <PixelHeader label="FACTORS // ATTRIBUTION" meta="失败归因 · 没过的话坏在哪" />
      <PixelSummary
        label="FACTORS // ATTRIB"
        note="缩量归因 · 有对照才给结论"
        stats={[
          { label: "缩量翻转", value: diag?.shrinkFlip ? "有" : "无", tone: diag?.shrinkFlip ? "up" : "muted", hero: true },
          { label: "缩量牛市对照", value: diag?.shrinkBull ? "有" : "无", tone: diag?.shrinkBull ? "up" : "muted" },
        ]}
      />
      <FactorSectionTabs />
      <Section
        title="缩量天数归因"
        hint="缩量天数是 |t| 最大、最有希望的一个，但 G3 两段翻脸没过关。这一块是「为什么没过关」的解释，它本身不是过关证明。"
      >
        {diag.shrinkFlip ? (
          <ShrinkFlipPanel diag={diag.shrinkFlip} bull={diag.shrinkBull} />
        ) : (
          <div className="px-3.5 py-4">
            <StateBlock
              kind={diag.missing ? "error" : "empty"}
              title={diag.missing ? "归因诊断读取失败" : "归因诊断还没跑"}
              hint={
                diag.missing ??
                `${RERUN_HINT} 这不表示缩量因子未通过；诊断产物缺失时不会给出结论。`
              }
            />
          </div>
        )}
      </Section>
    </Frame>
  );
}
