import { Dashboard } from "./Dashboard";
import { Editor } from "./Editor";
import "./cutfile.css";

/**
 * Cut File Maker routes (hash path, already stripped of "#"):
 *   /cut → Dashboard · /cut/p/<id> → Editor · /cut/p/<id>/download → Download step.
 * The Editor stays mounted (same key) when switching to/from the download step, so the latest
 * render and pending autosave carry over.
 */
export default function CutApp({ route }: { route: string }) {
  const m = /^\/cut\/p\/([^/]+)(\/download)?\/?$/.exec(route);
  return (
    <div className="cut-app">
      {m ? (
        <Editor key={m[1]} id={decodeURIComponent(m[1])} view={m[2] ? "download" : "edit"} />
      ) : (
        <Dashboard />
      )}
    </div>
  );
}
