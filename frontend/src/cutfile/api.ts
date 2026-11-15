import type { MaskResult, Project, ProjectState, ProjectSummary, RenderResult } from "./types";

/** Typed client for /api/cut (see the spec's API contract). */
const BASE = "/api/cut";

export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
    this.name = "ApiError";
  }
}

async function errorFrom(res: Response): Promise<ApiError> {
  let msg = `${res.status} ${res.statusText}`;
  try {
    const text = await res.text();
    try {
      const detail = JSON.parse(text)?.detail;
      if (typeof detail === "string") msg = detail;
      else if (Array.isArray(detail))
        msg = detail
          .map((d: { loc?: unknown[]; msg?: string }) => [d.loc?.slice(1).join("."), d.msg].filter(Boolean).join(": "))
          .join("; ");
      else if (text) msg = text.slice(0, 300);
    } catch {
      if (text) msg = text.slice(0, 300);
    }
  } catch {
    /* ignore */
  }
  return new ApiError(msg, res.status);
}

async function req(path: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(`${BASE}${path}`, init);
  if (!res.ok) throw await errorFrom(res);
  return res;
}

async function json<T>(path: string, init?: RequestInit): Promise<T> {
  return (await req(path, init)).json();
}

const pid = (id: string) => `/projects/${encodeURIComponent(id)}`;
const JSON_HEADERS = { "Content-Type": "application/json" };

/**
 * Writes fired while leaving the editor (final autosave, dashboard thumbnail). The dashboard waits
 * for them before listing, so it shows the latest name/date/preview.
 */
let pendingWrites: Promise<unknown> = Promise.resolve();
export function trackWrite<T>(p: Promise<T>): Promise<T> {
  pendingWrites = Promise.allSettled([pendingWrites, p]);
  return p;
}
export const writesSettled = (): Promise<void> => pendingWrites.then(() => undefined);

export function isAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

export const listProjects = () => json<ProjectSummary[]>("/projects");

export function createProject(file: File | Blob, name?: string): Promise<Project> {
  const fd = new FormData();
  fd.append("file", file, file instanceof File ? file.name : "pasted.png");
  if (name) fd.append("name", name);
  return json<Project>("/projects", { method: "POST", body: fd });
}

export const getProject = (id: string, signal?: AbortSignal) => json<Project>(pid(id), { signal });

export const renameProject = (id: string, name: string) =>
  json<Project>(pid(id), { method: "PATCH", headers: JSON_HEADERS, body: JSON.stringify({ name }) });

export async function deleteProject(id: string): Promise<void> {
  await req(pid(id), { method: "DELETE" });
}

/** PUT state. `keepalive` lets a final save survive page unload / navigation. */
export const saveState = (id: string, state: ProjectState, keepalive = false) =>
  json<Project>(`${pid(id)}/state`, { method: "PUT", headers: JSON_HEADERS, body: JSON.stringify(state), keepalive });

export const imageUrl = (id: string, rot = 0) => `${BASE}${pid(id)}/image?rot=${rot}`;

export async function uploadBlob(id: string, png: Blob): Promise<string> {
  const res = await json<{ hash: string }>(`${pid(id)}/blobs`, {
    method: "POST",
    headers: { "Content-Type": "image/png" },
    body: png,
  });
  return res.hash;
}

export const blobUrl = (id: string, hash: string) => `${BASE}${pid(id)}/blobs/${encodeURIComponent(hash)}`;

export async function fetchBlob(id: string, hash: string, signal?: AbortSignal): Promise<Blob> {
  return (await req(`${pid(id)}/blobs/${encodeURIComponent(hash)}`, { signal })).blob();
}

/** POST render. 409 {"detail":"superseded"} when a newer render for the project arrived. */
export const render = (id: string, state: ProjectState, signal?: AbortSignal) =>
  json<RenderResult>(`${pid(id)}/render`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(state), signal });

export const computeMask = (id: string, rotations: number, marks: string | null, signal?: AbortSignal) =>
  json<MaskResult>(`${pid(id)}/mask`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ rotations, marks }),
    signal,
  });

export async function putPreview(id: string, svg: string): Promise<void> {
  await req(`${pid(id)}/preview`, { method: "PUT", headers: { "Content-Type": "image/svg+xml" }, body: svg });
}

export const previewUrl = (id: string, version?: string) =>
  `${BASE}${pid(id)}/preview.svg${version ? `?v=${encodeURIComponent(version)}` : ""}`;
