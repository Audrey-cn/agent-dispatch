import { fileURLToPath } from "node:url";

export function isLocalUiUrl(url: string, options: { devUrl?: string; index: string }): boolean {
  if (options.devUrl) {
    try {
      return new URL(url).origin === new URL(options.devUrl).origin;
    } catch {
      return false;
    }
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === "file:" && fileURLToPath(parsed) === options.index;
  } catch {
    return false;
  }
}
