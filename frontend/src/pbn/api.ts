import { errorFrom, filenameFromDisposition } from "../api";
import type { UploadResult } from "../types";
import type { ExportKind, PbnParams, PbnResult, PbnStyle } from "./types";

export async function uploadImage(file: File): Promise<UploadResult> {
  const fd = new FormData();
  fd.append("file", file);
  const res = await fetch("/api/pbn/image", { method: "POST", body: fd });
  if (!res.ok) throw await errorFrom(res);
  return res.json();
}

export function originalImageUrl(imageId: string): string {
  return `/api/pbn/image/${encodeURIComponent(imageId)}`;
}

export async function processImage(imageId: string, params: PbnParams, signal?: AbortSignal): Promise<PbnResult> {
  const res = await fetch("/api/pbn/process", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ image_id: imageId, params }),
    signal,
  });
  if (!res.ok) throw await errorFrom(res);
  return res.json();
}

const FALLBACK_NAMES: Record<ExportKind, string> = {
  template: "paint-by-numbers-template.svg",
  painted: "paint-by-numbers-painted.svg",
  palette: "paint-by-numbers-palette.csv",
  zip: "paint-by-numbers.zip",
};

/** POST /api/pbn/export and trigger a browser download. Resolves to the file name. */
export async function exportAndDownload(
  imageId: string,
  params: PbnParams,
  style: PbnStyle,
  kind: ExportKind,
): Promise<string> {
  const res = await fetch("/api/pbn/export", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ image_id: imageId, params, style, kind }),
  });
  if (!res.ok) throw await errorFrom(res);
  const blob = await res.blob();
  const filename = filenameFromDisposition(res.headers.get("Content-Disposition"), FALLBACK_NAMES[kind]);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return filename;
}
