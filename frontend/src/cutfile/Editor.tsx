import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  ApiError, computeMask, fetchBlob, getProject, imageUrl, isAbort, putPreview, render, saveState, trackWrite, uploadBlob,
} from "./api";
import { Canvas, fitView, zoomAt, ZOOM_MAX, ZOOM_MIN, type DisplayLayer, type Interaction, type View } from "./Canvas";
import { Download } from "./Download";
import { historyReducer, initHistory } from "./history";
import { buildSvg, syncLayers } from "./layers";
import { rgbEq } from "./palette";
import {
  base64ToBlob, blankImage, cloneImage, compositeOver, decodePng, encodePng, floodFill, isEmpty, makeImage,
  rotateCW, stampLine, usedColors, type Rect, type RGBA,
} from "./raster";
import { BackgroundSidebar, PhotoSidebar, type BgTool, type PhotoTool } from "./Sidebar";
import { DEFAULT_STATE, type MaskResult, type ProjectState, type ProjectSummary, type RenderResult, type RGB } from "./types";

type Mode = "photo" | "background";
type RasterKind = "touchups" | "marks";
/** An in-memory raster and the blob hash its content was last committed as. */
interface RasterSlot {
  img: ImageData;
  hash: string | null;
}

const RENDER_DEBOUNCE_MS = 150;
const SAVE_DEBOUNCE_MS = 1000;
const PREVIEW_DEBOUNCE_MS = 1000;
const MARK_FG: RGBA = [0, 255, 0, 255];
const MARK_BG: RGBA = [255, 0, 0, 255];
const CLEAR: RGBA = [0, 0, 0, 0];
const DEFAULT_VIEW: View = { scale: 1, tx: 0, ty: 0, fit: 1 };

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function Editor({ id, view: page }: { id: string; view: "edit" | "download" }) {
  const [project, setProject] = useState<ProjectSummary | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [hist, dispatch] = useReducer(historyReducer, DEFAULT_STATE, initHistory);
  const present = hist.present;
  const stateKey = useMemo(() => JSON.stringify(present), [present]);

  const [result, setResult] = useState<RenderResult | null>(null);
  const [resultKey, setResultKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [mode, setMode] = useState<Mode>("photo");
  const [photoTool, setPhotoTool] = useState<PhotoTool>("brush");
  const [bgTool, setBgTool] = useState<BgTool>("fg");
  const [brushSize, setBrushSize] = useState(6);
  const [touchupColor, setTouchupColor] = useState<RGB>([0, 0, 0]);
  const [touchupsOpen, setTouchupsOpen] = useState(false);
  const [layersOpen, setLayersOpen] = useState(false);
  const [crossfade, setCrossfade] = useState(1);
  const [hoverLayer, setHoverLayer] = useState<number | null>(null);
  const [mask, setMask] = useState<(MaskResult & { key: string }) | null>(null);
  const [maskBusy, setMaskBusy] = useState(false);
  const [touchupColors, setTouchupColors] = useState<RGB[]>([]);
  const [rasterVersion, setRasterVersion] = useState(0);
  const [rastersReady, setRastersReady] = useState(false);
  const [overlayLive, setOverlayLive] = useState(false);
  const [pending, setPending] = useState(0);
  const [renderRetry, setRenderRetry] = useState(0);
  const [view, setView] = useState<View>(DEFAULT_VIEW);

  const viewportRef = useRef<HTMLDivElement>(null);
  const touchCanvasRef = useRef<HTMLCanvasElement>(null);
  const marksCanvasRef = useRef<HTMLCanvasElement>(null);
  const washCanvasRef = useRef<HTMLCanvasElement>(null);
  const touchRef = useRef<RasterSlot | null>(null);
  const marksRef = useRef<RasterSlot | null>(null);
  /**
   * hash → PNG blob for rasters this tab committed or fetched. PNGs (not decoded ImageData) keep
   * memory small; entries no longer referenced by any history state are evicted.
   */
  const blobCache = useRef(new Map<string, Blob>());
  const chainRef = useRef<Promise<void>>(Promise.resolve());
  /** Queued rotations/clears that will replace a raster slot: strokes and fills wait for them. */
  const swapPendingRef = useRef(0);
  const strokeRef = useRef<{ kind: RasterKind; x: number; y: number; rgba: RGBA; radius: number } | null>(null);
  const rasterPngRef = useRef<{ src: string; img: ImageData } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  /** Key of the last state sent to (or loaded from) the server. */
  const requestedKeyRef = useRef<string | null>(null);
  const saveChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const pendingSaveRef = useRef<ProjectState | null>(null);
  const pendingPreviewRef = useRef<string | null>(null);
  /** Latest state including applies made by queued tasks (kept current even after unmount). */
  const liveStateRef = useRef<ProjectState>(present);

  const dims = useMemo(() => {
    if (!project) return null;
    const odd = present.rotations % 2 === 1;
    return odd ? { w: project.height, h: project.width } : { w: project.width, h: project.height };
  }, [project, present.rotations]);
  const dimsRef = useRef(dims);
  dimsRef.current = dims;

  const slotRef = (kind: RasterKind) => (kind === "touchups" ? touchRef : marksRef);
  const bump = useCallback(() => setRasterVersion((v) => v + 1), []);

  useEffect(() => {
    liveStateRef.current = present;
  }, [present]);

  const apply = useCallback((fn: (s: ProjectState) => ProjectState, coalesce?: string) => {
    liveStateRef.current = fn(liveStateRef.current);
    dispatch({ type: "apply", fn, coalesce, now: Date.now() });
  }, []);

  /** Serialised save; saves land on the server in the order they were requested. */
  const persist = useCallback(
    (s: ProjectState, keepalive = false) => {
      requestedKeyRef.current = JSON.stringify(s);
      const p = saveChainRef.current.then(() => saveState(id, s, keepalive));
      saveChainRef.current = p.catch(() => {});
      return trackWrite(p);
    },
    [id],
  );

  /** Serialises raster commits/rotations so their state updates land in stroke order. */
  const enqueue = useCallback((task: () => Promise<void>) => {
    setPending((n) => n + 1);
    chainRef.current = chainRef.current
      .then(task)
      .catch((err) => setError(`Saving your edit failed: ${errMsg(err)}`))
      .finally(() => setPending((n) => n - 1));
  }, []);

  // ------------------------------------------------------------------ load
  useEffect(() => {
    let cancelled = false;
    const ctrl = new AbortController();
    getProject(id, ctrl.signal)
      .then((p) => {
        if (cancelled) return;
        const { state, ...summary } = p;
        const merged: ProjectState = { ...DEFAULT_STATE, ...state };
        requestedKeyRef.current = JSON.stringify(merged);
        liveStateRef.current = merged;
        dispatch({ type: "reset", state: merged });
        setProject(summary);
      })
      .catch((err) => {
        if (cancelled || isAbort(err)) return;
        setLoadError(err instanceof ApiError && err.status === 404 ? "This project doesn't exist (it may have been deleted)." : `Could not open the project: ${errMsg(err)}`);
      });
    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [id]);

  // ------------------------------------------------------------------ rasters ⇄ state hashes
  // Loads rasters when the state's hashes differ from the slots (open, undo, redo). Never runs
  // while edits are queued: those tasks own the slots and keep slot hashes in step with state.
  useEffect(() => {
    if (!dims || pending > 0) return;
    const wanted: [RasterKind, string | null][] = [
      ["touchups", present.touchups],
      ["marks", present.marks],
    ];
    const needs = wanted.filter(([kind, hash]) => {
      const cur = slotRef(kind).current;
      return !(cur && cur.hash === hash && cur.img.width === dims.w && cur.img.height === dims.h);
    });
    if (!needs.length) {
      setRastersReady(true);
      return;
    }
    let cancelled = false;
    if (needs.some(([, hash]) => hash)) setRastersReady(false);
    (async () => {
      const loaded: [RasterKind, RasterSlot][] = [];
      for (const [kind, hash] of needs) {
        if (!hash) {
          loaded.push([kind, { img: blankImage(dims.w, dims.h), hash: null }]);
          continue;
        }
        let blob = blobCache.current.get(hash);
        if (!blob) {
          blob = await fetchBlob(id, hash);
          blobCache.current.set(hash, blob);
        }
        const img = await decodePng(blob);
        if (img.width !== dims.w || img.height !== dims.h) throw new Error(`the stored ${kind} don't match the image size`);
        loaded.push([kind, { img, hash }]);
      }
      if (cancelled) return;
      for (const [kind, slot] of loaded) {
        slotRef(kind).current = slot;
        if (kind === "touchups") setTouchupColors(usedColors(slot.img));
      }
      setRastersReady(true);
      bump();
    })().catch((err) => {
      if (!cancelled) setError(`Could not load your edits: ${errMsg(err)}`);
    });
    return () => {
      cancelled = true;
    };
  }, [id, present.touchups, present.marks, dims, pending, bump]);

  // Drop cached PNGs no history state references any more.
  useEffect(() => {
    const keep = new Set<string>();
    for (const s of [...hist.past, hist.present, ...hist.future]) {
      if (s.touchups) keep.add(s.touchups);
      if (s.marks) keep.add(s.marks);
    }
    for (const k of [...blobCache.current.keys()]) if (!keep.has(k)) blobCache.current.delete(k);
  }, [hist]);

  // ------------------------------------------------------------------ overlay canvases
  const paintCanvas = useCallback((kind: RasterKind, rect?: Rect | null) => {
    const slot = slotRef(kind).current;
    const canvas = kind === "touchups" ? touchCanvasRef.current : marksCanvasRef.current;
    if (!slot || !canvas) return;
    const { img } = slot;
    if (canvas.width !== img.width || canvas.height !== img.height) {
      canvas.width = img.width;
      canvas.height = img.height;
      rect = null;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    if (rect) ctx.putImageData(img, 0, 0, rect.x, rect.y, rect.w, rect.h);
    else ctx.putImageData(img, 0, 0);
  }, []);

  useEffect(() => {
    paintCanvas("touchups");
    paintCanvas("marks");
  }, [rasterVersion, page, mode, project, paintCanvas]);

  // ------------------------------------------------------------------ render
  useEffect(() => {
    if (!project) return;
    const s = present;
    const key = stateKey;
    const timer = window.setTimeout(() => {
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      setBusy(true);
      render(id, s, ctrl.signal)
        .then((res) => {
          if (abortRef.current !== ctrl) return;
          setResult(res);
          setResultKey(key);
          setError(null);
        })
        .catch((err) => {
          if (ctrl.signal.aborted || abortRef.current !== ctrl || isAbort(err)) return;
          // 409 = superseded on the server. Our own newer request aborts this one, so reaching here
          // means another tab rendered this project: try again shortly rather than stay stale.
          if (err instanceof ApiError && err.status === 409) {
            window.setTimeout(() => setRenderRetry((n) => n + 1), 300 + Math.random() * 400);
            return;
          }
          setError(`Rendering failed: ${errMsg(err)}`);
        })
        .finally(() => {
          if (abortRef.current === ctrl) {
            abortRef.current = null;
            setBusy(false);
          }
        });
    }, RENDER_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [id, project, stateKey, renderRetry]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const fresh = result !== null && resultKey === stateKey;
  const updating = !fresh || busy || pending > 0;

  // Hide the raw touchup overlay once a render includes the latest strokes.
  useEffect(() => {
    if (fresh && pending === 0 && !strokeRef.current) setOverlayLive(false);
  }, [fresh, pending]);

  // ------------------------------------------------------------------ autosave + dashboard preview
  useEffect(() => {
    if (!project) return;
    if (requestedKeyRef.current === stateKey) {
      // Back to what the server already has (e.g. undo within the debounce): nothing to save.
      pendingSaveRef.current = null;
      return;
    }
    const s = present;
    pendingSaveRef.current = s;
    const timer = window.setTimeout(() => {
      if (pendingSaveRef.current === s) pendingSaveRef.current = null;
      persist(s).catch((err) => setError(`Autosave failed: ${errMsg(err)}`));
    }, SAVE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [project, stateKey, persist]);

  useEffect(() => {
    // Tab closing: queued uploads can't finish, so send what we have (keepalive).
    const onUnload = () => {
      const s = pendingSaveRef.current;
      if (s) {
        pendingSaveRef.current = null;
        persist(s, true).catch(() => {});
      }
      const svg = pendingPreviewRef.current;
      if (svg) {
        pendingPreviewRef.current = null;
        trackWrite(putPreview(id, svg)).catch(() => {});
      }
    };
    window.addEventListener("beforeunload", onUnload);
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      // Leaving the editor: let queued raster uploads finish (their state changes land in
      // liveStateRef even though this component is gone), then save the final state.
      pendingSaveRef.current = null;
      trackWrite(
        chainRef.current.then(() => {
          const s = liveStateRef.current;
          // requestedKeyRef is null until the project loaded: never save defaults over it.
          if (requestedKeyRef.current !== null && JSON.stringify(s) !== requestedKeyRef.current) return persist(s, true);
        }),
      ).catch(() => {});
      const svg = pendingPreviewRef.current;
      if (svg) {
        pendingPreviewRef.current = null;
        trackWrite(putPreview(id, svg)).catch(() => {});
      }
    };
  }, [id, persist]);

  useEffect(() => {
    if (!project || !result || !fresh) return;
    const svg = buildSvg(result, project.name);
    pendingPreviewRef.current = svg;
    const timer = window.setTimeout(() => {
      if (pendingPreviewRef.current === svg) pendingPreviewRef.current = null;
      trackWrite(putPreview(id, svg)).catch(() => {
        /* the thumbnail is best-effort */
      });
    }, PREVIEW_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [id, project, result, fresh]);

  // ------------------------------------------------------------------ background mask
  const maskKey = `${present.rotations}:${present.marks ?? ""}`;
  useEffect(() => {
    if (mode !== "background" || !project) return;
    if (!present.marks) {
      setMask(null);
      return;
    }
    const ctrl = new AbortController();
    const key = maskKey;
    setMaskBusy(true);
    computeMask(id, present.rotations, present.marks, ctrl.signal)
      .then((m) => setMask({ ...m, key }))
      .catch((err) => {
        if (ctrl.signal.aborted || isAbort(err)) return;
        if (err instanceof ApiError && err.status === 409) return;
        setError(`Finding the boundary failed: ${errMsg(err)}`);
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setMaskBusy(false);
      });
    return () => {
      ctrl.abort();
      setMaskBusy(false);
    };
  }, [id, project, mode, maskKey]);

  const currentMask = mask && mask.key === maskKey ? mask : null;

  // Washed-out overlay where the mask removes pixels.
  useEffect(() => {
    const canvas = washCanvasRef.current;
    if (!canvas) return;
    const clear = () => canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
    if (mode !== "background" || !currentMask?.mask_png) {
      clear();
      return;
    }
    let cancelled = false;
    decodePng(base64ToBlob(currentMask.mask_png))
      .then((m) => {
        if (cancelled) return;
        const out = new Uint8ClampedArray(m.width * m.height * 4);
        for (let i = 0; i < out.length; i += 4) {
          if (m.data[i] < 128) {
            out[i] = 255;
            out[i + 1] = 255;
            out[i + 2] = 255;
            out[i + 3] = 200;
          }
        }
        canvas.width = m.width;
        canvas.height = m.height;
        canvas.getContext("2d")?.putImageData(makeImage(m.width, m.height, out), 0, 0);
      })
      .catch(() => clear());
    return () => {
      cancelled = true;
    };
  }, [currentMask, mode, page]);

  // ------------------------------------------------------------------ view (fit on open / rotate)
  useLayoutEffect(() => {
    if (!dims || page !== "edit") return;
    setView(fitView(viewportRef.current, dims.w, dims.h));
  }, [dims, present.rotations, page]);

  const zoomBy = (factor: number) => {
    const el = viewportRef.current;
    const cx = (el?.clientWidth ?? 0) / 2, cy = (el?.clientHeight ?? 0) / 2;
    setView((v) => zoomAt(v, (v.scale / v.fit) * factor, cx, cy));
  };
  const zoomTo = (z: number) => {
    const el = viewportRef.current;
    const cx = (el?.clientWidth ?? 0) / 2, cy = (el?.clientHeight ?? 0) / 2;
    setView((v) => zoomAt(v, z, cx, cy));
  };

  // ------------------------------------------------------------------ painting
  const commitRaster = useCallback(
    (kind: RasterKind) => {
      const ref = slotRef(kind);
      const slot = ref.current;
      if (!slot) return;
      const snapshot = cloneImage(slot.img);
      const colors = kind === "touchups" ? usedColors(snapshot) : [];
      if (kind === "touchups") setTouchupColors(colors);
      enqueue(async () => {
        let hash: string | null = null;
        if (!isEmpty(snapshot)) {
          const png = await encodePng(snapshot);
          hash = await uploadBlob(id, png);
          blobCache.current.set(hash, png);
        }
        // Slots are only replaced by queued tasks (which run after this one) or by the loader,
        // which waits for the queue — so a replaced slot means this commit is obsolete.
        if (ref.current !== slot) return;
        slot.hash = hash;
        apply((s) =>
          kind === "touchups"
            ? { ...s, touchups: hash, layers: syncLayers(s.layers, s.background_color, s.background_color, colors) }
            : { ...s, marks: hash },
        );
      });
    },
    [id, enqueue, apply],
  );

  /** Strokes and fills wait while a queued rotate/clear is about to replace the slot they'd paint. */
  const canPaint = () => rastersReady && swapPendingRef.current === 0;

  const onStrokeStart = (x: number, y: number) => {
    if (!canPaint()) return;
    let kind: RasterKind;
    let rgba: RGBA;
    if (mode === "photo") {
      if (photoTool === "fill") return;
      kind = "touchups";
      rgba = photoTool === "erase" ? CLEAR : [touchupColor[0], touchupColor[1], touchupColor[2], 255];
    } else {
      kind = "marks";
      rgba = bgTool === "fg" ? MARK_FG : bgTool === "bg" ? MARK_BG : CLEAR;
    }
    const slot = slotRef(kind).current;
    if (!slot) return;
    strokeRef.current = { kind, x, y, rgba, radius: brushSize };
    if (kind === "touchups") setOverlayLive(true);
    paintCanvas(kind, stampLine(slot.img, x, y, x, y, brushSize, rgba));
  };

  const onStrokeMove = (x: number, y: number) => {
    const s = strokeRef.current;
    const slot = s && slotRef(s.kind).current;
    if (!s || !slot) return;
    const rect = stampLine(slot.img, s.x, s.y, x, y, s.radius, s.rgba);
    s.x = x;
    s.y = y;
    paintCanvas(s.kind, rect);
  };

  const onStrokeEnd = () => {
    const s = strokeRef.current;
    if (!s) return;
    strokeRef.current = null;
    commitRaster(s.kind);
  };

  const onFill = async (x: number, y: number) => {
    const res = result;
    const slot = touchRef.current;
    // Fill regions come from the render's colours, so they must reflect the current settings.
    if (mode !== "photo" || !res || !fresh || !slot || !canPaint()) return;
    if (res.width !== slot.img.width || res.height !== slot.img.height) return;
    try {
      let base = rasterPngRef.current?.src === res.raster_png ? rasterPngRef.current.img : null;
      if (!base) {
        base = await decodePng(base64ToBlob(res.raster_png));
        rasterPngRef.current = { src: res.raster_png, img: base };
      }
      if (touchRef.current !== slot || !canPaint() || base.width !== slot.img.width || base.height !== slot.img.height) return;
      if (!floodFill(slot.img, compositeOver(base, slot.img), x, y, touchupColor)) return;
      setOverlayLive(true);
      paintCanvas("touchups");
      commitRaster("touchups");
    } catch (err) {
      setError(`Fill failed: ${errMsg(err)}`);
    }
  };

  // ------------------------------------------------------------------ actions
  const canUndo = hist.past.length > 0 && pending === 0;
  const canRedo = hist.future.length > 0 && pending === 0;
  const undo = useCallback(() => canUndo && dispatch({ type: "undo" }), [canUndo]);
  const redo = useCallback(() => canRedo && dispatch({ type: "redo" }), [canRedo]);

  /** Queue a task that replaces raster slots; painting is blocked until it has run. */
  const enqueueSwap = (task: () => Promise<void>) => {
    swapPendingRef.current += 1;
    enqueue(() =>
      task().finally(() => {
        swapPendingRef.current -= 1;
      }),
    );
  };

  const rotate = () => {
    if (!rastersReady || !dimsRef.current) return;
    enqueueSwap(async () => {
      const next: Partial<Record<RasterKind, RasterSlot>> = {};
      const pngs: [string, Blob][] = [];
      for (const kind of ["touchups", "marks"] as RasterKind[]) {
        const slot = slotRef(kind).current;
        if (!slot) throw new Error("edits are still loading");
        const rotated = rotateCW(slot.img);
        let hash: string | null = null;
        if (!isEmpty(rotated)) {
          const png = await encodePng(rotated);
          hash = await uploadBlob(id, png);
          pngs.push([hash, png]);
        }
        next[kind] = { img: rotated, hash };
      }
      for (const [hash, png] of pngs) blobCache.current.set(hash, png);
      touchRef.current = next.touchups!;
      marksRef.current = next.marks!;
      bump();
      apply((s) => ({ ...s, rotations: (s.rotations + 1) % 4, touchups: next.touchups!.hash, marks: next.marks!.hash }));
    });
  };

  const clearRaster = (kind: RasterKind) => {
    enqueueSwap(async () => {
      const d = dimsRef.current;
      if (!d) return;
      // Uses the image size, not the slot's, so this also recovers a raster that failed to load.
      slotRef(kind).current = { img: blankImage(d.w, d.h), hash: null };
      bump();
      if (kind === "touchups") {
        setTouchupColors([]);
        apply((s) => ({ ...s, touchups: null, layers: syncLayers(s.layers, s.background_color, s.background_color, []) }));
      } else {
        apply((s) => ({ ...s, marks: null }));
      }
    });
  };

  const touchupColorsRef = useRef(touchupColors);
  touchupColorsRef.current = touchupColors;

  const onBackgroundColor = (c: RGB) =>
    apply((s) => ({
      ...s,
      background_color: c,
      layers: syncLayers(s.layers, c, s.background_color, touchupColorsRef.current),
    }));

  const onSlider = (key: "blur" | "edge_contrast" | "threshold" | "remove_speckles", v: number) =>
    apply((s) => ({ ...s, [key]: v }), `slider:${key}`);

  const onMoveLayer = (i: number, dir: 1 | -1) =>
    apply((s) => {
      const j = i + dir;
      if (j < 0 || j >= s.layers.length) return s;
      const layers = [...s.layers];
      [layers[i], layers[j]] = [layers[j], layers[i]];
      return { ...s, layers };
    });
  const onToggleStacked = (i: number) =>
    apply((s) => ({ ...s, layers: s.layers.map((l, k) => (k === i ? { ...l, stacked: !l.stacked } : l)) }));
  const onToggleVisible = (i: number) =>
    apply((s) => ({ ...s, layers: s.layers.map((l, k) => (k === i ? { ...l, visible: !l.visible } : l)) }));

  const onTouchupColor = (c: RGB) => {
    setTouchupColor(c);
    if (photoTool === "erase") setPhotoTool("brush");
  };

  // Keyboard undo/redo.
  useEffect(() => {
    if (page !== "edit") return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "TEXTAREA" || (t.tagName === "INPUT" && (t as HTMLInputElement).type === "text"))) return;
      const k = e.key.toLowerCase();
      if (k === "z" && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if ((k === "z" && e.shiftKey) || k === "y") {
        e.preventDefault();
        redo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [page, undo, redo]);

  // ------------------------------------------------------------------ derived display data
  const displayLayers = useMemo<DisplayLayer[] | null>(() => {
    if (!result || !dims || result.width !== dims.w || result.height !== dims.h) return null;
    const out: DisplayLayer[] = [];
    for (const sl of present.layers) {
      const rl = result.layers.find((l) => rgbEq(l.color, sl.color));
      if (rl) out.push({ color: rl.color, d: rl.d, visible: sl.visible });
    }
    return out;
  }, [result, dims, present.layers]);

  const layerColors = useMemo(() => present.layers.map((l) => l.color), [present.layers]);
  const hoverColor = hoverLayer !== null && present.layers[hoverLayer] ? present.layers[hoverLayer].color : null;

  const interaction: Interaction =
    mode === "background" ? "paint" : !touchupsOpen ? "pan" : photoTool === "fill" ? "fill" : "paint";

  // ------------------------------------------------------------------ render
  const banner = error && (
    <div className="banner error" role="alert">
      <span>{error}</span>
      <button className="linklike" aria-label="Dismiss" onClick={() => setError(null)}>✕</button>
    </div>
  );

  if (loadError) {
    return (
      <div className="cut-editor">
        <div className="banner error" role="alert"><span>{loadError}</span></div>
        <p className="pad"><a className="cut-link" href="#/cut"><span aria-hidden="true">← </span>My Projects</a></p>
      </div>
    );
  }
  if (!project || !dims) {
    return <div className="cut-editor cut-loading muted">Opening project…</div>;
  }

  if (page === "download") {
    return (
      <div className="cut-editor">
        {banner}
        <Download projectId={id} projectName={project.name} result={fresh ? result : null} updating={updating} />
      </div>
    );
  }

  const zoom = view.scale / view.fit;

  return (
    <div className="cut-editor">
      <div className="cut-toolbar">
        <a href="#/cut" className="cut-link"><span aria-hidden="true">← </span>My Projects</a>
        <span className="cut-project-name" title={project.name}>{project.name}</span>
        <span className="cut-toolbar-sep" />
        <button type="button" onClick={undo} disabled={!canUndo} title="Undo (Ctrl/Cmd+Z)">
          <span aria-hidden="true">↶ </span>Undo
        </button>
        <button type="button" onClick={redo} disabled={!canRedo} title="Redo (Shift+Ctrl/Cmd+Z)">
          <span aria-hidden="true">↷ </span>Redo
        </button>
        <button type="button" aria-label="Rotate clockwise" title="Rotate clockwise" onClick={rotate}
          disabled={!rastersReady}>↻</button>
        <span className="cut-toolbar-sep" />
        <div className="cut-zoom">
          <button type="button" aria-label="Zoom out" title="Zoom out" onClick={() => zoomBy(1 / 1.25)}
            disabled={zoom <= ZOOM_MIN + 1e-6}>−</button>
          <input type="range" aria-label="Zoom" min={Math.log(ZOOM_MIN)} max={Math.log(ZOOM_MAX)} step={0.01}
            value={Math.log(zoom)} onChange={(e) => zoomTo(Math.exp(Number(e.target.value)))} />
          <button type="button" aria-label="Zoom in" title="Zoom in" onClick={() => zoomBy(1.25)}
            disabled={zoom >= ZOOM_MAX - 1e-6}>+</button>
          <span className="cut-zoom-readout" aria-hidden="true">{Math.round(zoom * 100)}%</span>
        </div>
        <span className="cut-toolbar-sep" />
        <div className={`cut-crossfade ${mode === "background" ? "disabled" : ""}`}>
          <span aria-hidden="true">Original</span>
          <input type="range" aria-label="Original / Cutout" min={0} max={1} step={0.01} value={crossfade}
            disabled={mode === "background"} onChange={(e) => setCrossfade(Number(e.target.value))} />
          <span aria-hidden="true">Cutout</span>
        </div>
        <span className="cut-toolbar-spacer" />
        {updating && <span className="cut-pill" aria-live="polite">Updating…</span>}
      </div>
      {banner}
      <div className="cut-main">
        {mode === "photo" ? (
          <PhotoSidebar
            state={present}
            result={fresh || (result && dims && result.width === dims.w && result.height === dims.h) ? result : null}
            touchupsOpen={touchupsOpen}
            layersOpen={layersOpen}
            onToggleTouchups={() => setTouchupsOpen((o) => !o)}
            onToggleLayers={() => setLayersOpen((o) => !o)}
            tool={photoTool}
            onTool={setPhotoTool}
            brushSize={brushSize}
            onBrushSize={setBrushSize}
            touchupColor={touchupColor}
            onTouchupColor={onTouchupColor}
            usedColors={layerColors}
            onSlider={onSlider}
            onRemoveBackground={() => {
              setHoverLayer(null);
              setMode("background");
            }}
            onBackgroundColor={onBackgroundColor}
            onEraseAllTouchups={() => clearRaster("touchups")}
            canEraseAll={present.touchups !== null}
            onMoveLayer={onMoveLayer}
            onToggleStacked={onToggleStacked}
            onToggleVisible={onToggleVisible}
            onHoverLayer={setHoverLayer}
            onDownload={() => {
              window.location.hash = `#/cut/p/${id}/download`;
            }}
          />
        ) : (
          <BackgroundSidebar
            tool={bgTool}
            onTool={setBgTool}
            brushSize={brushSize}
            onBrushSize={setBrushSize}
            onStartOver={() => clearRaster("marks")}
            canStartOver={present.marks !== null}
            onDone={() => setMode("photo")}
            maskBusy={maskBusy}
          />
        )}
        <Canvas
          width={dims.w}
          height={dims.h}
          imageHref={imageUrl(id, present.rotations)}
          view={view}
          setView={setView}
          viewportRef={viewportRef}
          mode={mode}
          layers={displayLayers}
          crossfade={crossfade}
          hoverColor={hoverColor}
          maskOutline={currentMask?.mask_outline_d ?? ""}
          interaction={interaction}
          brushSize={brushSize}
          touchCanvasRef={touchCanvasRef}
          marksCanvasRef={marksCanvasRef}
          washCanvasRef={washCanvasRef}
          showTouchOverlay={overlayLive}
          onStrokeStart={onStrokeStart}
          onStrokeMove={onStrokeMove}
          onStrokeEnd={onStrokeEnd}
          onFill={onFill}
        />
      </div>
    </div>
  );
}
