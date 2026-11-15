import { useCallback, useEffect, useRef, useState } from "react";
import { createProject, deleteProject, imageUrl, listProjects, previewUrl, renameProject, writesSettled } from "./api";
import type { ProjectSummary } from "./types";

const ACCEPTED_TYPES = ["image/jpeg", "image/png", "image/gif"];
const ACCEPTED_EXT = /\.(jpe?g|png|gif)$/i;
const DROP_UNSUPPORTED =
  "It looks like you tried to drop a file that is not supported. Images must be .jpg, .jpeg, .png, or .gif.";
const PASTE_UNSUPPORTED = "It looks like you tried to paste something that is not an image.";
const DELETE_CONFIRM = "Are you sure you want to delete this project? This action cannot be undone.";

const isAccepted = (f: File) => ACCEPTED_TYPES.includes(f.type) || ACCEPTED_EXT.test(f.name);

export const openProject = (id: string) => {
  window.location.hash = `#/cut/p/${id}`;
};

function formatDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function Dashboard() {
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    try {
      await writesSettled();
      setProjects(await listProjects());
    } catch (err) {
      setError(`Could not load projects: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const upload = useCallback(async (file: File) => {
    setNotice(null);
    setError(null);
    setUploading(true);
    try {
      const p = await createProject(file);
      openProject(p.id);
    } catch (err) {
      setError(`Upload failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setUploading(false);
    }
  }, []);

  // Paste anywhere on the page.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      const items = Array.from(e.clipboardData?.items ?? []);
      const file = items.find((i) => i.kind === "file" && i.type.startsWith("image/"))?.getAsFile();
      e.preventDefault();
      if (file) upload(file);
      else setNotice(PASTE_UNSUPPORTED);
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [upload]);

  // Drag & drop anywhere on the page.
  useEffect(() => {
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
    const onOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setDragOver(true);
    };
    const onLeave = (e: DragEvent) => {
      if (e.relatedTarget === null) setDragOver(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setDragOver(false);
      const f = e.dataTransfer?.files?.[0];
      if (f && isAccepted(f)) upload(f);
      else setNotice(DROP_UNSUPPORTED);
    };
    window.addEventListener("dragover", onOver);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [upload]);

  const onRename = async (p: ProjectSummary) => {
    const name = window.prompt("New name for project", p.name);
    if (name === null || !name.trim() || name.trim() === p.name) return;
    try {
      await renameProject(p.id, name.trim());
      await refresh();
    } catch (err) {
      setError(`Rename failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const onDelete = async (p: ProjectSummary) => {
    if (!window.confirm(DELETE_CONFIRM)) return;
    try {
      await deleteProject(p.id);
      setProjects((list) => list?.filter((x) => x.id !== p.id) ?? list);
      await refresh();
    } catch (err) {
      setError(`Delete failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <div className={`cut-dashboard ${dragOver ? "drag-over" : ""}`}>
      {error && (
        <div className="banner error" role="alert">
          <span>{error}</span>
          <button className="linklike" aria-label="Dismiss" onClick={() => setError(null)}>✕</button>
        </div>
      )}
      <div className="cut-dashboard-inner">
        <h1>My Projects</h1>
        <section className="panel cut-upload">
          <h2>Step 1: Upload Your Photo</h2>
          <button type="button" className="primary cut-upload-button" disabled={uploading}
            onClick={() => fileRef.current?.click()}>
            {uploading ? "Uploading…" : "Upload New Image"}
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) upload(f);
            }}
          />
          <p className="hint">You can also drag and drop or paste an image onto this page.</p>
          {notice && <p className="cut-notice">{notice}</p>}
        </section>

        {projects === null ? (
          <p className="muted">Loading projects…</p>
        ) : projects.length === 0 ? (
          <p className="muted">No projects yet. Upload a photo to get started.</p>
        ) : (
          <ul className="cut-project-grid">
            {projects.map((p) => (
              <li key={p.id} className="project-card panel">
                <a className="cut-card-open" href={`#/cut/p/${p.id}`} title={`Open ${p.name}`}>
                  <span className="cut-card-thumb">
                    <img
                      src={previewUrl(p.id, p.updated)}
                      alt=""
                      draggable={false}
                      onError={(e) => {
                        const img = e.currentTarget;
                        const fallback = imageUrl(p.id, 0);
                        if (!img.src.endsWith(fallback)) img.src = fallback;
                      }}
                    />
                  </span>
                  <span className="cut-card-name">{p.name}</span>
                  <span className="cut-card-date muted">{formatDate(p.updated)}</span>
                </a>
                <div className="cut-card-actions">
                  <button type="button" className="small" onClick={() => onRename(p)}>Rename</button>
                  <button type="button" className="small" onClick={() => onDelete(p)}>Delete</button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
