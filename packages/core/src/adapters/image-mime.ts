import type { GenAIInlineData } from "../types.js";

// An image block can carry a URL even when its source protocol has no MIME field.
// Keep its media kind for routing without claiming to know the file format.
export const UNKNOWN_IMAGE_MIME = "image/*";

const imageMimeByExtension = new Map([
  ["png", "image/png"], ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"],
  ["webp", "image/webp"], ["gif", "image/gif"], ["avif", "image/avif"],
  ["bmp", "image/bmp"], ["tif", "image/tiff"], ["tiff", "image/tiff"],
  ["heic", "image/heic"], ["heif", "image/heif"], ["svg", "image/svg+xml"],
]);
const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function imageUrlMime(url: string): string {
  const pathname = new URL(url).pathname;
  const extension = /\.([a-z0-9]+)$/i.exec(pathname)?.[1]?.toLowerCase();
  return imageMimeByExtension.get(extension ?? "") ?? UNKNOWN_IMAGE_MIME;
}

export function sniffImageMime(base64Data: string): string | undefined {
  const header = Buffer.from(base64Data.slice(0, 128).replace(/\s/g, "").slice(0, 24), "base64");
  if (header.subarray(0, 8).equals(pngHeader)) return "image/png";
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return "image/jpeg";
  const signature = header.toString("latin1");
  if (signature.startsWith("GIF87a") || signature.startsWith("GIF89a")) return "image/gif";
  if (signature.startsWith("RIFF") && signature.slice(8, 12) === "WEBP") return "image/webp";
  if (signature.slice(4, 8) === "ftyp" && ["avif", "avis"].includes(signature.slice(8, 12))) return "image/avif";
  return undefined;
}

export function normalizeImageMime(declaredMime: string, base64Data: string): string {
  const mime = declaredMime.trim().toLowerCase();
  return mime.startsWith("image/") ? sniffImageMime(base64Data) ?? mime : declaredMime;
}

export function responsesImageData(result: unknown, format: unknown): GenAIInlineData | undefined {
  if (typeof result !== "string" || !result.trim()) return undefined;
  const mimeType = sniffImageMime(result) ?? (typeof format === "string" ? imageMimeByExtension.get(format.toLowerCase()) : undefined);
  return mimeType ? { mimeType, data: result } : undefined;
}
