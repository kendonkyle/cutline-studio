import { useEffect, useMemo, useState } from "react";
import { buildSvg, exportedLayerCount } from "./layers";
import type { RenderResult } from "./types";

interface DownloadProps {
  projectId: string;
  projectName: string;
  /** The latest render, or null while it isn't current. */
  result: RenderResult | null;
  updating: boolean;
}

const safeFileName = (s: string) => s.trim().replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").replace(/\.svg$/i, "") || "cut-file";

/** Download step: the SVG preview, a File Name, optional Width (mm), and a Blob download. */
export function Download({ projectId, projectName, result, updating }: DownloadProps) {
  const [fileName, setFileName] = useState(projectName);
  const [widthMm, setWidthMm] = useState("");
  useEffect(() => setFileName(projectName), [projectName]);

  const mm = Number(widthMm);
  const width = widthMm.trim() !== "" && Number.isFinite(mm) && mm > 0 ? mm : undefined;
  const svg = useMemo(() => (result ? buildSvg(result, fileName.trim() || projectName, width) : null), [result, fileName, projectName, width]);

  const download = () => {
    if (!svg) return;
    const blob = new Blob([svg], { type: "image/svg+xml" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${safeFileName(fileName || projectName)}.svg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <div className="cut-download">
      <div className="cut-download-head">
        <a href={`#/cut/p/${projectId}`} className="cut-link"><span aria-hidden="true">← </span>Back to editor</a>
        <a href="#/cut" className="cut-link">My Projects</a>
      </div>
      <div className="cut-download-body">
        <div className="cut-download-preview">
          {svg ? (
            // buildSvg escapes every interpolated string (name, path data).
            <div className="cut-download-svg" dangerouslySetInnerHTML={{ __html: svg.replace(/^<\?xml[^>]*>\s*/, "") }} />
          ) : (
            <p className="muted">Preparing your cut file…</p>
          )}
        </div>
        <section className="panel cut-download-form">
          <h2>Download</h2>
          <label className="field">
            <span>File Name</span>
            <input type="text" value={fileName} onChange={(e) => setFileName(e.target.value)} />
          </label>
          <label className="field">
            <span>Width (mm)</span>
            <input type="number" min={1} step="any" placeholder="optional" value={widthMm}
              onChange={(e) => setWidthMm(e.target.value)} />
          </label>
          <p className="hint">
            {result
              ? `${result.width} × ${result.height} px · ${exportedLayerCount(result)} layer path(s)` +
                (width ? ` · ${width} × ${Math.round(((width * result.height) / result.width) * 10) / 10} mm` : "")
              : "Waiting for the latest render…"}
          </p>
          <p className="hint">Leave Width empty to keep pixel units; set it so the SVG carries real-world size.</p>
          <button type="button" className="primary" disabled={!svg || updating} onClick={download}>
            Download SVG
          </button>
          {updating && <p className="hint cut-updating-hint">Updating to your latest edits…</p>}
        </section>
      </div>
    </div>
  );
}
