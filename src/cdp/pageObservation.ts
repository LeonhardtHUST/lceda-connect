/** 页面内观测，不代表操作系统窗口前台，也不能作放行依据。 */
export interface PageObservation {
  visibility: "visible" | "hidden" | null;
  documentHasFocus: boolean | null;
}

/** 限定固定值，既不回显页面文本，也不把缺失当成 false。 */
export function parsePageObservation(value: unknown): PageObservation | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as { visibility?: unknown; documentHasFocus?: unknown };
  const visibility =
    raw.visibility === "visible" || raw.visibility === "hidden" ? raw.visibility : null;
  const documentHasFocus = typeof raw.documentHasFocus === "boolean" ? raw.documentHasFocus : null;
  if (visibility === null && documentHasFocus === null) return undefined;
  return { visibility, documentHasFocus };
}

/** 在同一次 CDP 求值中读两个页面属性；取证失败不得改变既有守卫的结论。 */
export const PAGE_OBSERVATION_JS = String.raw`(() => {
  let visibility = null;
  let documentHasFocus = null;
  try {
    const value = document.visibilityState;
    if (value === 'visible' || value === 'hidden') visibility = value;
  } catch {}
  try {
    const value = document.hasFocus();
    if (typeof value === 'boolean') documentHasFocus = value;
  } catch {}
  return visibility === null && documentHasFocus === null
    ? undefined : { visibility, documentHasFocus };
})()`;
