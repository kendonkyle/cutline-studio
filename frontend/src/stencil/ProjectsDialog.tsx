import { useEffect, useRef, useState } from "react";
import { listProjects, projectThumbUrl, type ProjectSummary } from "../api";

interface Props {
  open: boolean;
  /** The stencil open in the editor, marked in the list. */
  currentId: string | null;
  onOpen: (id: string) => void;
  /** Deletes the stencil (closing it first if it is open); rejects with the reason. */
  onDelete: (id: string) => Promise<void>;
  onClose: () => void;
}

const when = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

/** "My stencils": every saved stencil, newest first, to open or delete. */
export function ProjectsDialog({ open, currentId, onOpen, onDelete, onClose }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [items, setItems] = useState<ProjectSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const ctrl = new AbortController();
    setItems(null);
    setError(null);
    setConfirming(null);
    listProjects(ctrl.signal)
      .then(setItems)
      .catch((err) => {
        if (!ctrl.signal.aborted) setError(`Could not list your stencils: ${err instanceof Error ? err.message : String(err)}`);
      });
    return () => ctrl.abort();
  }, [open]);

  const remove = async (id: string) => {
    setDeleting(id);
    setError(null);
    try {
      await onDelete(id);
      setItems((xs) => xs?.filter((x) => x.id !== id) ?? null);
    } catch (err) {
      setError(`Could not delete it: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDeleting(null);
      setConfirming(null);
    }
  };

  return (
    <dialog ref={ref} className="projects-dialog" aria-labelledby="projects-title" onClose={onClose}
      // a click on the backdrop lands on the dialog element itself
      onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="projects-inner">
        <header>
          <h2 id="projects-title">My stencils</h2>
          <button className="linklike" aria-label="Close" onClick={onClose}>✕</button>
        </header>
        <p className="hint">Every image you open is kept here and saves as you work.</p>
        {error && <p className="projects-error" role="alert">{error}</p>}
        {items === null && !error && <p className="muted">Loading…</p>}
        {items?.length === 0 && <p className="muted">No saved stencils yet. Open an image to start one.</p>}
        {!!items?.length && (
          <ul className="projects-list">
            {items.map((p) => (
              <li key={p.id} className={p.id === currentId ? "current" : ""} data-project={p.id}>
                <button className="project-open" aria-label={`Open ${p.name}`}
                  onClick={() => (p.id === currentId ? onClose() : onOpen(p.id))}>
                  <img src={projectThumbUrl(p.id, p.updated)} alt="" loading="lazy" />
                  <span className="project-name">{p.name}</span>
                  <span className="muted">{when.format(new Date(p.updated))}</span>
                  <span className="muted">{p.width_px} × {p.height_px} px</span>
                  {p.id === currentId && <span className="badge">Open now</span>}
                </button>
                {confirming === p.id ? (
                  <span className="project-confirm">
                    <span>Delete it?</span>
                    <button className="small danger" disabled={deleting === p.id} onClick={() => remove(p.id)}>
                      {deleting === p.id ? "Deleting…" : "Delete"}
                    </button>
                    <button className="small" disabled={deleting === p.id} onClick={() => setConfirming(null)}>Keep</button>
                  </span>
                ) : (
                  <button className="small" aria-label={`Delete ${p.name}`} onClick={() => setConfirming(p.id)}>
                    Delete
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </dialog>
  );
}
