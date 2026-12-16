/**
 * 这个文件是干什么的：
 * 配置文件读写的小工具：原子写（临时文件 + rename）与带分类的 JSON 读。
 *
 * 为什么要有它：
 * - 原先 rules / prefs / challengers / champions / strategy-gates 等都是直接 writeFile，
 *   写到一半崩了会留下半截 JSON；和每分钟新起的记账进程并发写时也可能互相覆盖。
 *   整本账（book-file.ts）早就做了锁 + 版本，这些小配置没跟上。
 * - 读取方经常把「文件不存在」「JSON 损坏」「权限错误」全当「没有配置」，
 *   对配置可以 fail-safe 到默认值，但调用方至少应该能区分这几种情况。
 *
 * ⚠️ 浏览器兼容：本文件会进客户端闭包，node 内置模块只能函数内动态 import，
 * 路径拼接不用 node:path（同 book-file.ts / strategy-gate.ts 的规矩）。
 */

export type ReadJsonResult<T> =
  | { ok: true; data: T }
  | { ok: false; kind: "missing" }
  | { ok: false; kind: "corrupt"; error: string }
  | { ok: false; kind: "io"; error: string };

/** 原子写 JSON：先写同目录临时文件并 fsync，再 rename 覆盖目标。目录不存在会先建好。 */
export async function writeJsonAtomic(path: string, data: unknown, pretty = true): Promise<void> {
  const { mkdir, open, rename, rm } = await import("node:fs/promises");
  const slash = path.lastIndexOf("/");
  const dir = slash > 0 ? path.slice(0, slash) : ".";
  await mkdir(dir, { recursive: true });
  // 临时名带 pid + 随机数：同进程并发协程不会撞名（同 quotes.functions.ts writeSnapshot 的教训）。
  const staged = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  const handle = await open(staged, "w");
  try {
    await handle.writeFile(JSON.stringify(data, null, pretty ? 2 : 0), "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(staged, { force: true }).catch(() => undefined);
    throw error;
  }
  await handle.close();
  await rename(staged, path);
}

/** 读 JSON 并把失败分成三类：missing（不存在）/ corrupt（解析失败）/ io（其它读写错误）。 */
export async function readJsonFile<T = unknown>(path: string): Promise<ReadJsonResult<T>> {
  const { readFile } = await import("node:fs/promises");
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, kind: "missing" };
    return { ok: false, kind: "io", error: error instanceof Error ? error.message : String(error) };
  }
  try {
    return { ok: true, data: JSON.parse(raw) as T };
  } catch (error) {
    return { ok: false, kind: "corrupt", error: error instanceof Error ? error.message : String(error) };
  }
}
