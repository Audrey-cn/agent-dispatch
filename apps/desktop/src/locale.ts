export type DesktopLang = "zh" | "en";

export function isChineseLocale(value: string | null | undefined): boolean {
  if (!value) return false;
  return /^zh(?:[-_.]|$)/i.test(value.trim());
}

export function detectPosixLocale(env: NodeJS.ProcessEnv): string | undefined {
  for (const key of ["LC_ALL", "LC_MESSAGES", "LANG"] as const) {
    const raw = env[key]?.trim();
    if (raw) return raw;
  }
  const languageList = env.LANGUAGE?.trim();
  if (languageList) {
    const first = languageList.split(":").map(part => part.trim()).find(Boolean);
    if (first) return first;
  }
  return undefined;
}

export function resolveDesktopLanguage(
  saved: string | null | undefined,
  env: NodeJS.ProcessEnv,
  systemLocale?: string,
): DesktopLang {
  const normalized = saved?.trim();
  if (normalized === "zh" || normalized === "en") return normalized;
  const posix = detectPosixLocale(env);
  if (posix) return isChineseLocale(posix) ? "zh" : "en";
  if (systemLocale?.trim()) return isChineseLocale(systemLocale) ? "zh" : "en";
  return "en";
}
