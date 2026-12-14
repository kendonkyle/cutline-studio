import { DEFAULT_ADJUST, type Adjust, type LoadedImage, type Params, type PrintOptions, type ProcessResult } from "./types";

export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
    this.name = "ApiError";
  }
}

export async function errorFrom(res: Response): Promise<ApiError> {
  let msg = `${res.status} ${res.statusText}`;
  try {
    const text = await res.text();
    try {
      const body = JSON.parse(text);
      const detail = body?.detail;
      if (typeof detail === "string") msg = detail;
      else if (Array.isArray(detail))
        msg = detail
          .map((d: { loc?: unknown[]; msg?: string }) =>
            [d.loc?.slice(1).join("."), d.msg].filter(Boolean).join(": "),
          )
          .join("; ");
      else if (text) msg = text;
    } catch {
      if (text) msg = text.slice(0, 300);
    }
  } catch {
    /* ignore */
  }
  return new ApiError(msg, res.status);
}

/** Opens the image and saves it as a new project (image_id is the project id; name from the file). */
export async function uploadImage(file: File): Promise<LoadedImage> {
  const fd = new FormData();
  fd.append("file", file);
  const res = await fetch("/api/image", { method: "POST", body: fd });
  if (!res.ok) throw await errorFrom(res);
  return res.json();
}

// ---------------------------------------------------------------- saved stencils

export interface ProjectSummary {
  id: string;
  name: string;
  /** ISO-8601 UTC. */
  created: string;
  updated: string;
  width_px: number;
  height_px: number;
}

/** What the editor saves: the params plus the per-layer colour and on/off choices (null = auto). */
export interface EditorState {
  params: Params;
  color_overrides: (string | null)[];
  enabled_overrides: (boolean | null)[];
}

export interface Project extends ProjectSummary {
  /** null until the editor first saves. */
  state: EditorState | null;
}

const projectPath = (id: string) => `/api/projects/${encodeURIComponent(id)}`;
const JSON_HEADERS = { "Content-Type": "application/json" };

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) throw await errorFrom(res);
  return res.status === 204 ? (undefined as T) : res.json();
}

export const listProjects = (signal?: AbortSignal) => call<ProjectSummary[]>("/api/projects", { signal });
export const getProject = (id: string, signal?: AbortSignal) => call<Project>(projectPath(id), { signal });
export const renameProject = (id: string, name: string) =>
  call<ProjectSummary>(projectPath(id), { method: "PATCH", headers: JSON_HEADERS, body: JSON.stringify({ name }) });
export const deleteProject = (id: string) => call<void>(projectPath(id), { method: "DELETE" });

/** Keepalive requests (sent while the page closes) may carry at most 64 KB. */
const KEEPALIVE_MAX = 60_000;

/** `keepalive` lets the save outlive the page (when the body is small enough to allow it). */
export function saveProjectState(id: string, state: EditorState, keepalive = false): Promise<ProjectSummary> {
  const body = JSON.stringify(state);
  return call<ProjectSummary>(`${projectPath(id)}/state`, {
    method: "PUT", headers: JSON_HEADERS, body, keepalive: keepalive && body.length < KEEPALIVE_MAX,
  });
}

export const putProjectThumb = (id: string, png: Blob) =>
  call<void>(`${projectPath(id)}/thumb`, { method: "PUT", headers: { "Content-Type": "image/png" }, body: png });

/** `version` (the project's updated time) makes a changed thumbnail a new URL. */
export const projectThumbUrl = (id: string, version: string) =>
  `${projectPath(id)}/thumb.png?v=${encodeURIComponent(version)}`;

/**
 * The photo as processing sees it (long side <= 1500 px), with `adjust` applied; `full` keeps the
 * whole straightened picture, ignoring the crop (for editing it).
 */
export function originalImageUrl(imageId: string, adjust?: Adjust, full = false): string {
  const base = `/api/image/${encodeURIComponent(imageId)}`;
  const q = new URLSearchParams();
  if (adjust && JSON.stringify(adjust) !== JSON.stringify(DEFAULT_ADJUST)) q.set("adjust", JSON.stringify(adjust));
  if (full) q.set("full", "true");
  const qs = q.toString();
  return qs ? `${base}?${qs}` : base;
}

export async function processImage(
  imageId: string,
  params: Params,
  signal?: AbortSignal,
): Promise<ProcessResult> {
  const res = await fetch("/api/process", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ image_id: imageId, params }),
    signal,
  });
  if (!res.ok) throw await errorFrom(res);
  return res.json();
}

export function filenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ""));
    } catch {
      /* fall through */
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(header);
  return plain ? plain[1].trim() : fallback;
}

/** Cut-file formats: one file per sheet (zipped for all), or one combined SVG. */
export type SheetFormat = "svg" | "combined_svg" | "dxf" | "png";

export interface ExportOptions {
  /**
   * svg (default) / dxf / png: one layer's file, or a zip of every enabled sheet.
   * combined_svg: one SVG with every enabled sheet as a group. pdf: print PDF.
   */
  format?: SheetFormat | "pdf";
  print_options?: PrintOptions;
  /** With a layer index: that layer's touch-up sheet. */
  touchup?: boolean;
  /** png only. */
  dpi?: number;
}

function fallbackName(layer: number | null, o: ExportOptions): string {
  const fmt = o.format ?? "svg";
  if (fmt === "combined_svg") return "stencils-combined.svg";
  if (fmt === "pdf") return layer === null ? "stencils.pdf" : `layer-${layer + 1}.pdf`;
  if (layer === null) return fmt === "svg" ? "stencils.zip" : `stencils-${fmt}.zip`;
  return `layer-${layer + 1}${o.touchup ? "-touchup" : ""}.${fmt}`;
}

/**
 * POST /api/export; `layer` null → all enabled layers (zip of SVGs, or one PDF).
 * Triggers a browser download.
 */
export async function exportAndDownload(
  imageId: string,
  params: Params,
  layer: number | null,
  options: ExportOptions = {},
): Promise<string> {
  const res = await fetch("/api/export", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ image_id: imageId, params, layer, ...options }),
  });
  if (!res.ok) throw await errorFrom(res);
  const blob = await res.blob();
  const fallback = fallbackName(layer, options);
  const filename = filenameFromDisposition(res.headers.get("Content-Disposition"), fallback);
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
