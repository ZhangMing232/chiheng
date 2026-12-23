/** 纯文本 PushPlus 消息的共用分区排版。只整理展示，不改内容含义。 */
export type PushSection = {
  title: string;
  lines: readonly string[];
};

/**
 * 统一短消息层级：可选摘要在前，分区标题独立成行，区块之间留空行，结尾说明单独收口。
 * 空行会被部分客户端压缩，所以标题仍用括号明确标识。
 */
export function renderPushSections(input: {
  intro?: readonly string[];
  sections: readonly PushSection[];
  footer?: readonly string[];
}): string {
  const blocks: string[] = [];
  const intro = input.intro?.filter(Boolean).join("\n");
  if (intro) blocks.push(intro);

  for (const section of input.sections) {
    const content = section.lines.filter(Boolean).join("\n");
    blocks.push(content ? `【${section.title}】\n${content}` : `【${section.title}】`);
  }

  const footer = input.footer?.filter(Boolean).join("\n");
  if (footer) blocks.push(footer);
  return blocks.join("\n\n");
}

/** Markdown 的单换行通常会被渲染成空格；为保留既有字段行，用 CommonMark 硬换行。 */
export function preserveMarkdownLineBreaks(body: string): string {
  return body.replace(/(?<!\n)\n(?!\n)/g, "  \n");
}
