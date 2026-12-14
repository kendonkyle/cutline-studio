import { useEffect, useState } from "react";
import StencilApp from "./stencil/StencilApp";
import CutApp from "./cutfile/CutApp";
import PbnApp from "./pbn/PbnApp";

/**
 * Global app bar + app switcher. Routing is by URL hash:
 *   #/stencil (default) · #/stencil/p/<id> · #/cut · #/cut/p/<id> · #/cut/p/<id>/download · #/pbn
 * An empty hash goes to the last-used app (localStorage "app"), else the Stencil Creator.
 *
 * The switcher uses plain links with aria-current — never role="tab" (the stencil E2E counts tabs).
 */
type AppId = "stencil" | "cut" | "pbn";

const STORAGE_KEY = "app";

const APPS: { id: AppId; href: string; label: string; subtitle: string; title: string }[] = [
  { id: "stencil", href: "#/stencil", label: "Stencil Creator", subtitle: "multi-layer spray stencils for ScanNCut", title: "Stencil Creator" },
  { id: "cut", href: "#/cut", label: "Cut File Maker", subtitle: "photo → layered SVG cut file", title: "Cut File Maker" },
  { id: "pbn", href: "#/pbn", label: "Paint by Numbers", subtitle: "photo → numbered paint-by-numbers template", title: "Paint by Numbers" },
];

const isAppId = (v: string | null): v is AppId => APPS.some((a) => a.id === v);

function readLastApp(): AppId {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    return isAppId(v) ? v : "stencil";
  } catch {
    return "stencil";
  }
}

function writeLastApp(app: AppId) {
  try {
    localStorage.setItem(STORAGE_KEY, app);
  } catch {
    /* storage unavailable: nothing to remember */
  }
}

/** Path part of the hash ("#/cut/p/x" → "/cut/p/x"); "" when empty. */
function hashPath(): string {
  const h = window.location.hash.replace(/^#/, "");
  return h.startsWith("/") ? h : h ? `/${h}` : "";
}

function appFor(path: string): AppId | null {
  if (path === "/cut" || path.startsWith("/cut/")) return "cut";
  if (path === "/stencil" || path.startsWith("/stencil/")) return "stencil";
  if (path === "/pbn" || path.startsWith("/pbn/")) return "pbn";
  return null;
}

export default function Shell() {
  const [path, setPath] = useState<string>(() => {
    const p = hashPath();
    const last = readLastApp();
    if (appFor(p) === null && last !== "stencil") {
      window.history.replaceState(null, "", `#/${last}`);
      return `/${last}`;
    }
    return p;
  });

  useEffect(() => {
    const onHash = () => setPath(hashPath());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const app: AppId = appFor(path) ?? "stencil";
  // Keep the stencil and paint-by-numbers apps mounted (hidden) once visited, so switching away
  // keeps their place and undo history. (The Cut File Maker remounts from its saved projects.)
  const [stencilVisited, setStencilVisited] = useState(app === "stencil");
  const [pbnVisited, setPbnVisited] = useState(app === "pbn");
  useEffect(() => {
    writeLastApp(app);
    if (app === "stencil") setStencilVisited(true);
    if (app === "pbn") setPbnVisited(true);
    const meta = APPS.find((a) => a.id === app)!;
    document.title = meta.title;
  }, [app]);

  const active = APPS.find((a) => a.id === app)!;

  return (
    <div className="shell">
      <header className="appbar">
        <span className="appbar-logo" aria-hidden="true">✂</span>
        <nav className="appbar-nav" aria-label="Apps">
          {APPS.map((a) => (
            <a key={a.id} href={a.href} aria-current={a.id === app ? "page" : undefined}
              className={a.id === app ? "active" : ""}>
              {a.label}
            </a>
          ))}
        </nav>
        <span className="muted appbar-sub">{active.subtitle}</span>
      </header>
      <div className="shell-body">
        {(stencilVisited || app === "stencil") && (
          <div className="shell-app" hidden={app !== "stencil"}>
            <StencilApp route={app === "stencil" ? path : null} />
          </div>
        )}
        {app === "cut" && (
          <div className="shell-app">
            <CutApp route={path} />
          </div>
        )}
        {(pbnVisited || app === "pbn") && (
          <div className="shell-app" hidden={app !== "pbn"}>
            <PbnApp />
          </div>
        )}
      </div>
    </div>
  );
}
