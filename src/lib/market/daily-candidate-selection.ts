import type { VariantDef } from "./hub.ts";

/**
 * Candidate builders currently implement original style rules only. Keep only originals
 * that actually traded recently; never label a parent's candidate list as a variant's.
 */
export function dailyCandidateStyleIds(
  runningIds: ReadonlySet<string>,
  variants: readonly VariantDef[],
  supportedStyles: readonly string[],
): string[] {
  const supported = new Set(supportedStyles);
  return [...runningIds].filter((id) =>
    supported.has(id) && !variants.some((variant) => variant.id === id),
  );
}
