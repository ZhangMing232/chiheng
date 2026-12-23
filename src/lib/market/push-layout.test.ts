import test from "node:test";
import assert from "node:assert/strict";
import { renderPushSections, preserveMarkdownLineBreaks } from "./push-layout.ts";

test("纯文本推送统一分区标题和留白，且忽略空行字段", () => {
  assert.equal(
    renderPushSections({
      intro: ["交易日 2026-12-22", ""],
      sections: [
        { title: "观察名单", lines: ["甲 600000", "乙 000001"] },
        { title: "验证口径", lines: ["次日收盘结算"] },
      ],
      footer: ["数据缺失时不补值"],
    }),
    "交易日 2026-12-22\n\n【观察名单】\n甲 600000\n乙 000001\n\n【验证口径】\n次日收盘结算\n\n数据缺失时不补值",
  );
});

test("空区块保留标题，避免误读成缺少整个分区", () => {
  assert.equal(renderPushSections({ sections: [{ title: "今日候选", lines: [] }] }), "【今日候选】");
});

test("Markdown 单换行转硬换行，段落空行仍保留", () => {
  assert.equal(preserveMarkdownLineBreaks("标题\n字段一\n字段二\n\n下一组"), "标题  \n字段一  \n字段二\n\n下一组");
});
