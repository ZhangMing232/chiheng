/** 记账心跳在全局状态条和设置页共用的判定口径。 */
export type RecorderStatus = "normal" | "stale" | "failed" | "missing";

export const RECORDER_STALE_MS = 5 * 60_000;

export function recorderStatusOf(
  recorder: { at: number | null; ok: boolean } | null | undefined,
  now: number,
): RecorderStatus {
  if (recorder?.at == null) return "missing";
  if (!recorder.ok) return "failed";
  if (now - recorder.at >= RECORDER_STALE_MS) return "stale";
  return "normal";
}

export function recorderStatusLabel(status: RecorderStatus): string {
  switch (status) {
    case "normal": return "正常";
    case "stale": return "心跳过期";
    case "failed": return "进程异常";
    case "missing": return "尚无记录";
  }
}

export function recorderStatusDisplay(
  status: RecorderStatus,
  readState: "loading" | "ready" | "error",
): string {
  if (readState === "loading") return "读取中";
  if (readState === "error") return "读取失败";
  return recorderStatusLabel(status);
}
