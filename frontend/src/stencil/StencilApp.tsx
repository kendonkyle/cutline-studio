import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ApiError,
  deleteProject,
  exportAndDownload,
  getProject,
  processImage,
  putProjectThumb,
  renameProject,
  saveProjectState,
  uploadImage,
  type EditorState,
  type Project,
  type SheetFormat,
} from "../api";
import { Controls } from "../components/Controls";
import { DPIS, FORMATS, LayerList } from "../components/LayerList";
import { Preview, type EditTool, type Tab } from "../components/Preview";
import { PrintPanel } from "../components/PrintPanel";
import { Warnings } from "../components/Warnings";
import { planPages, sheetTiles } from "../printLayout";
import { PRESETS, matchingPreset, presetParams } from "./presets";
import { ProjectsDialog } from "./ProjectsDialog";
import { renderText, type TextOptions } from "./text";
import { renderThumb } from "./thumb";
import {
  DEFAULT_ADJUST,
  DEFAULT_BACKGROUND,
  DEFAULT_PARAMS,
  DEFAULT_PRINT,
  type Adjust,
  type Edit,
  type Stroke,
  type LoadedImage,
  type Params,
  type PrintOptions,
  type ProcessResult,
} from "../types";

const DEBOUNCE_MS = 250;
const MAX_UNDO = 100;
/** Autosave waits this long after the last change. */
const SAVE_MS = 800;
/** The "My stencils" picture is redrawn once the preview has settled this long. */
const THUMB_MS = 1500;
const PROJECT_ROUTE = "/stencil/p/";

export type SaveStatus = "saved" | "saving" | "error";

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The editor state as saved (per-layer overrides: null = automatic). */
function editorState(params: Params, colors: (string | undefined)[], enabled: (boolean | undefined)[]): EditorState {
  return {
    params,
    color_overrides: Array.from(colors, (c) => c ?? null),
    enabled_overrides: Array.from(enabled, (e) => e ?? null),
  };
}

/** What the editor shows for an image: its params and per-layer overrides. */
interface Look {
  params: Params;
  colors: (string | undefined)[];
  enabled: (boolean | undefined)[];
}

/** A saved state as the editor's look (defaults fill anything an older save lacks). */
function lookOf(project: Project): Look {
  const st = project.state;
  if (!st) return { params: DEFAULT_PARAMS, colors: [], enabled: [] };
  return {
    params: {
      ...DEFAULT_PARAMS,
      ...st.params,
      adjust: { ...DEFAULT_ADJUST, ...st.params.adjust },
      background: { ...DEFAULT_BACKGROUND, ...st.params.background },
    },
    colors: st.color_overrides.map((c) => c ?? undefined),
    enabled: st.enabled_overrides.map((e) => e ?? undefined),
  };
}

/** Settings carried over to a newly opened image; what belongs to the old picture is dropped. */
const freshParams = (p: Params): Params => ({
  ...p, tone_cuts: null, layers_inverted: null, adjust: DEFAULT_ADJUST, background: DEFAULT_BACKGROUND, edits: [],
});

/** The part of the params that undo / redo restores. */
interface Snap {
  bgStrokes: Stroke[];
  edits: Edit[];
}
const snapOf = (p: Params): Snap => ({ bgStrokes: p.background.strokes, edits: p.edits });
const restore = (p: Params, s: Snap): Params => ({
  ...p,
  background: { ...p.background, strokes: s.bgStrokes },
  edits: s.edits,
});
const EDITS_CLEARED = "Hand edits were cleared: they belonged to the previous layers.";
const PRINT_KEY = "stencil.print";
const EXPORT_KEY = "stencil.export";

/** Cut-file format and PNG DPI: a preference, like the print settings. */
function loadExport(): { format: SheetFormat; dpi: number } {
  try {
    const raw = JSON.parse(localStorage.getItem(EXPORT_KEY) ?? "null");
    if (raw && FORMATS.some((f) => f.id === raw.format) && DPIS.includes(raw.dpi))
      return { format: raw.format, dpi: raw.dpi };
  } catch {
    /* ignore */
  }
  return { format: "svg", dpi: 300 };
}

/** Print settings are a preference: kept across sessions, validated on load. */
function loadPrint(): { options: PrintOptions; showPages: boolean } {
  try {
    const raw = JSON.parse(localStorage.getItem(PRINT_KEY) ?? "null");
    if (raw && typeof raw === "object") {
      const o = { ...DEFAULT_PRINT, ...raw.options } as PrintOptions;
      const ok =
        ["a4", "letter", "a3", "tabloid"].includes(o.paper) &&
        ["auto", "portrait", "landscape"].includes(o.orientation) &&
        o.page_margin_mm >= 3 && o.page_margin_mm <= 25 &&
        o.overlap_mm >= 0 && o.overlap_mm <= 30 &&
        typeof o.ink_saver === "boolean";
      if (ok) return { options: o, showPages: raw.showPages === true };
    }
  } catch {
    /* ignore */
  }
  return { options: DEFAULT_PRINT, showPages: false };
}

/**
 * Fields of the full request that require a backend round-trip. Colours and substrate are
 * rendered locally; `layers_enabled` is included because disabled layers no longer cover
 * bridges, which changes bridge visibility and warnings.
 */
function processKey(req: Params): string {
  const { layer_colors: _c, substrate_color: _s, ...rest } = req;
  return JSON.stringify(rest);
}

/**
 * `route` is the hash path while this app shows (null while another app does):
 * "/stencil/p/<id>" opens that saved stencil; plain "/stencil" keeps whatever is open.
 */
export default function StencilApp({ route }: { route: string | null }) {
  const [image, setImage] = useState<LoadedImage | null>(null);
  const [params, setParams] = useState<Params>(DEFAULT_PARAMS);
  const [colorOverrides, setColorOverrides] = useState<(string | undefined)[]>([]);
  const [enabledOverrides, setEnabledOverrides] = useState<(boolean | undefined)[]>([]);
  const [result, setResult] = useState<ProcessResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [opening, setOpening] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus | null>(null);
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [lastMs, setLastMs] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>({ kind: "composite" });
  const [exporting, setExporting] = useState<string | null>(null);
  const [printOptions, setPrintOptions] = useState<PrintOptions>(() => loadPrint().options);
  const [showPages, setShowPages] = useState(() => loadPrint().showPages);
  const [sheetFormat, setSheetFormat] = useState<SheetFormat>(() => loadExport().format);
  const [dpi, setDpi] = useState(() => loadExport().dpi);
  const [cropping, setCropping] = useState(false);
  const [marking, setMarking] = useState(false);
  const [markTool, setMarkTool] = useState<"keep" | "remove">("keep");
  const [brushMm, setBrushMm] = useState(4);
  const [editing, setEditing] = useState(false);
  const [editTool, setEditTool] = useState<EditTool>("card");
  const [editBrushMm, setEditBrushMm] = useState(1.5);
  const [notice, setNotice] = useState<string | null>(null);
  /**
   * Undo / redo over hand-drawn strokes (background marks). Settings have their own controls and
   * are not part of it.
   */
  const histRef = useRef<{ past: Snap[]; future: Snap[] }>({ past: [], future: [] });
  const [, setHistVersion] = useState(0);
  /** Adjustments for the photo previews, settled for a moment so slider drags don't flood the server. */
  const [photoAdjust, setPhotoAdjust] = useState<Adjust>(DEFAULT_ADJUST);
  useEffect(() => {
    const t = window.setTimeout(() => setPhotoAdjust(params.adjust), 150);
    return () => window.clearTimeout(t);
  }, [params.adjust]);

  useEffect(() => {
    try {
      localStorage.setItem(EXPORT_KEY, JSON.stringify({ format: sheetFormat, dpi }));
    } catch {
      /* ignore */
    }
  }, [sheetFormat, dpi]);

  useEffect(() => {
    try {
      localStorage.setItem(PRINT_KEY, JSON.stringify({ options: printOptions, showPages }));
    } catch {
      /* ignore */
    }
  }, [printOptions, showPages]);

  const layers = useMemo(() => result?.layers ?? [], [result]);

  const colors = useMemo(
    () => layers.map((l, i) => colorOverrides[i] ?? result?.auto_colors[i] ?? l.color),
    [layers, colorOverrides, result],
  );
  const enabled = useMemo(() => layers.map((_, i) => enabledOverrides[i] ?? true), [layers, enabledOverrides]);

  /** Full params for the backend, including local colour/enable overrides when they line up with N. */
  const requestParams = useCallback(
    (p: Params): Params => {
      const anyColor = colorOverrides.some((c) => c !== undefined);
      const anyEnabled = enabledOverrides.some((e) => e !== undefined);
      const autos = result && result.auto_colors.length === p.num_layers ? result.auto_colors : null;
      const layer_colors =
        anyColor && autos
          ? Array.from({ length: p.num_layers }, (_, i) => colorOverrides[i] ?? autos[i])
          : null;
      const layers_enabled = anyEnabled
        ? Array.from({ length: p.num_layers }, (_, i) => enabledOverrides[i] ?? true)
        : null;
      const tone_cuts = p.mode === "photo" && p.tone_cuts?.length === p.num_layers - 1 ? p.tone_cuts : null;
      const layers_inverted =
        p.layers_inverted && p.layers_inverted.length === p.num_layers && p.layers_inverted.some(Boolean)
          ? p.layers_inverted
          : null;
      return { ...p, tone_cuts, layer_colors, layers_enabled, layers_inverted };
    },
    [colorOverrides, enabledOverrides, result],
  );

  // Keep latest request builder available to the debounced timer without re-triggering it.
  const requestParamsRef = useRef(requestParams);
  requestParamsRef.current = requestParams;
  const paramsRef = useRef(params);
  paramsRef.current = params;
  const abortRef = useRef<AbortController | null>(null);
  /** id of the currently shown image; responses for any other image are dropped. */
  const imageIdRef = useRef<string | null>(null);
  imageIdRef.current = image?.image_id ?? null;

  const abortInFlight = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setBusy(false);
  }, []);

  // A new image invalidates any request still in flight for the previous one.
  useEffect(() => abortInFlight, [image, abortInFlight]);

  const key = processKey(requestParams(params));
  useEffect(() => {
    if (!image) return;
    const imageId = image.image_id;
    const timer = window.setTimeout(() => {
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      setBusy(true);
      const t0 = performance.now();
      processImage(imageId, requestParamsRef.current(paramsRef.current), ctrl.signal)
        .then((res) => {
          if (abortRef.current !== ctrl || imageIdRef.current !== imageId) return;
          setResult(res);
          setLastMs(performance.now() - t0);
          setError(null);
        })
        .catch((err: unknown) => {
          if (ctrl.signal.aborted || abortRef.current !== ctrl || imageIdRef.current !== imageId) return;
          // 409 = superseded by a newer request for this image on the server: keep the previous result.
          if (err instanceof ApiError && err.status === 409) return;
          setError(`Processing failed: ${err instanceof Error ? err.message : String(err)}`);
        })
        .finally(() => {
          if (abortRef.current === ctrl) {
            setBusy(false);
            abortRef.current = null;
          }
        });
    }, DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [image, key]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const onChange = useCallback((patch: Partial<Params>) => {
    const prev = paramsRef.current;
    const layersChange = patch.num_layers !== undefined && patch.num_layers !== prev.num_layers;
    const modeChange = patch.mode !== undefined && patch.mode !== prev.mode;
    if (layersChange) {
      setColorOverrides([]);
      setEnabledOverrides([]);
      patch = { ...patch, layers_inverted: null };
    }
    if (modeChange) setColorOverrides([]);
    // hand edits belong to the layers they were drawn on
    if ((layersChange || modeChange) && prev.edits.length) {
      patch = { ...patch, edits: [] };
      setNotice(EDITS_CLEARED);
    }
    setParams((p) => ({ ...p, ...patch }));
  }, []);

  /** Change strokes as one undo step. */
  const editStrokes = useCallback((fn: (p: Params) => Params) => {
    const prev = paramsRef.current;
    histRef.current = { past: [...histRef.current.past, snapOf(prev)].slice(-MAX_UNDO), future: [] };
    setHistVersion((v) => v + 1);
    setParams((p) => fn(p));
  }, []);
  const undo = useCallback(() => {
    const h = histRef.current;
    if (!h.past.length) return;
    const snap = h.past[h.past.length - 1];
    histRef.current = { past: h.past.slice(0, -1), future: [snapOf(paramsRef.current), ...h.future] };
    setHistVersion((v) => v + 1);
    setParams((p) => restore(p, snap));
  }, []);
  const redo = useCallback(() => {
    const h = histRef.current;
    if (!h.future.length) return;
    const snap = h.future[0];
    histRef.current = { past: [...h.past, snapOf(paramsRef.current)], future: h.future.slice(1) };
    setHistVersion((v) => v + 1);
    setParams((p) => restore(p, snap));
  }, []);
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      // the shell keeps this app mounted while another one shows: leave their shortcuts alone
      if (!rootRef.current || rootRef.current.offsetParent === null) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      const k = e.key.toLowerCase();
      if (k === "z" && !e.shiftKey) undo();
      else if ((k === "z" && e.shiftKey) || k === "y") redo();
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undo, redo]);

  const onReset = useCallback(() => {
    // the photo adjustments and marks belong to the picture: they have their own resets
    if (paramsRef.current.edits.length) setNotice(EDITS_CLEARED);
    setParams((p) => ({ ...DEFAULT_PARAMS, adjust: p.adjust, background: p.background }));
    setColorOverrides([]);
    setEnabledOverrides([]);
  }, []);

  const onPreset = useCallback((id: string) => {
    const preset = PRESETS.find((pr) => pr.id === id);
    if (!preset) return;
    if (paramsRef.current.edits.length) setNotice(EDITS_CLEARED);
    setParams((p) => presetParams(preset, p));
    setEnabledOverrides(preset.enabled ? [...preset.enabled] : []);
    setColorOverrides(preset.colors ? [...preset.colors] : []);
  }, []);
  const activePreset = matchingPreset(params, enabledOverrides, colorOverrides)?.id ?? null;

  // ------------------------------------------------------------------ saved stencils
  /**
   * The stencil being opened or shown: the URL follows it. Every image is a saved stencil, so
   * this is the image id once it has loaded.
   */
  const wantIdRef = useRef<string | null>(null);
  /** Key of the state last sent to the server for the open stencil (null: none yet). */
  const savedKeyRef = useRef<string | null>(null);
  /** A change waiting out the autosave delay. */
  const pendingSaveRef = useRef<{ id: string; state: EditorState; key: string } | null>(null);
  const saveChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const savesInFlightRef = useRef(0);
  const thumbDoneRef = useRef<{ result: ProcessResult | null; key: string }>({ result: null, key: "" });

  /** Saves go out one at a time, in the order they were made. */
  const sendSave = useCallback((job: { id: string; state: EditorState; key: string }, keepalive = false) => {
    if (imageIdRef.current === job.id) {
      savedKeyRef.current = job.key;
      setSaveStatus("saving");
    }
    savesInFlightRef.current += 1;
    const p = saveChainRef.current.then(() => saveProjectState(job.id, job.state, keepalive));
    saveChainRef.current = p.catch(() => {});
    p.then(
      () => {
        savesInFlightRef.current -= 1;
        if (imageIdRef.current === job.id && !savesInFlightRef.current && !pendingSaveRef.current) setSaveStatus("saved");
      },
      (err: unknown) => {
        savesInFlightRef.current -= 1;
        const open = imageIdRef.current === job.id;
        // a stencil that was deleted meanwhile has nothing left to save
        if (!open && err instanceof ApiError && err.status === 404) return;
        if (open) {
          if (savedKeyRef.current === job.key) savedKeyRef.current = null; // the next change tries again
          setSaveStatus("error");
        }
        setError(`Autosave failed: ${errText(err)}`);
      },
    );
  }, []);

  /** Save a waiting change now (before switching stencils or when the page goes away). */
  const flushSave = useCallback(
    (keepalive = false) => {
      const job = pendingSaveRef.current;
      if (!job) return;
      pendingSaveRef.current = null;
      sendSave(job, keepalive);
    },
    [sendSave],
  );

  /** Show an image with its look; `saved` = the server already has this state. */
  const show = useCallback(
    (img: LoadedImage, look: Look, saved: boolean) => {
      abortInFlight();
      flushSave(); // a change to the previous stencil made while this one loaded
      imageIdRef.current = img.image_id;
      wantIdRef.current = img.image_id;
      savedKeyRef.current = saved ? JSON.stringify(editorState(look.params, look.colors, look.enabled)) : null;
      setSaveStatus(saved ? "saved" : null);
      thumbDoneRef.current = { result: null, key: "" };
      setResult(null);
      setLastMs(null);
      setParams(look.params);
      setColorOverrides(look.colors);
      setEnabledOverrides(look.enabled);
      setPhotoAdjust(look.params.adjust);
      setCropping(false);
      setMarking(false);
      setEditing(false);
      setNotice(null);
      histRef.current = { past: [], future: [] };
      setHistVersion((v) => v + 1);
      setImage(img);
      setTab((t) => (t.kind === "original" || t.kind === "compare" ? t : { kind: "composite" }));
      setError(null);
    },
    [abortInFlight, flushSave],
  );

  /** Back to the empty editor (the open stencil was deleted). */
  const closeImage = useCallback(() => {
    abortInFlight();
    imageIdRef.current = null;
    wantIdRef.current = null;
    pendingSaveRef.current = null;
    savedKeyRef.current = null;
    setSaveStatus(null);
    setImage(null);
    setResult(null);
    setLastMs(null);
    setParams((p) => freshParams(p));
    setColorOverrides([]);
    setEnabledOverrides([]);
    setPhotoAdjust(DEFAULT_ADJUST);
    setCropping(false);
    setMarking(false);
    setEditing(false);
    histRef.current = { past: [], future: [] };
    setHistVersion((v) => v + 1);
    window.history.replaceState(null, "", "#/stencil");
  }, [abortInFlight]);

  const openProject = useCallback(
    async (id: string) => {
      flushSave();
      wantIdRef.current = id;
      abortInFlight();
      setOpening(true);
      try {
        const project = await getProject(id);
        if (wantIdRef.current !== id) return; // another stencil was opened meanwhile
        const { id: image_id, width_px, height_px, name } = project;
        show({ image_id, width_px, height_px, name }, lookOf(project), project.state !== null);
      } catch (err) {
        if (wantIdRef.current !== id) return;
        wantIdRef.current = imageIdRef.current;
        window.history.replaceState(null, "", imageIdRef.current ? `#${PROJECT_ROUTE}${imageIdRef.current}` : "#/stencil");
        setError(
          err instanceof ApiError && err.status === 404
            ? "That stencil no longer exists."
            : `Could not open that stencil: ${errText(err)}`,
        );
      } finally {
        if (wantIdRef.current === id || wantIdRef.current === imageIdRef.current) setOpening(false);
      }
    },
    [abortInFlight, flushSave, show],
  );

  // The URL picks the stencil: a reload, a link or Back / Forward opens it.
  const routeId = route?.startsWith(PROJECT_ROUTE) ? decodeURIComponent(route.slice(PROJECT_ROUTE.length)) : null;
  useEffect(() => {
    if (route === null) return; // another app is showing
    if (routeId) {
      if (routeId !== wantIdRef.current) void openProject(routeId);
    } else if (wantIdRef.current) {
      // the plain app link: stay on the open stencil
      window.history.replaceState(null, "", `#${PROJECT_ROUTE}${wantIdRef.current}`);
    }
  }, [route, routeId, openProject]);

  // Autosave: a moment after the last change, and right away when the page goes away.
  const savedState = useMemo(
    () => editorState(params, colorOverrides, enabledOverrides),
    [params, colorOverrides, enabledOverrides],
  );
  const stateKey = useMemo(() => JSON.stringify(savedState), [savedState]);
  useEffect(() => {
    const id = image?.image_id;
    if (!id || imageIdRef.current !== id) return;
    if (stateKey === savedKeyRef.current) {
      // back to what the server has (e.g. undo straight away): nothing to save
      if (pendingSaveRef.current) {
        pendingSaveRef.current = null;
        if (!savesInFlightRef.current) setSaveStatus("saved");
      }
      return;
    }
    pendingSaveRef.current = { id, state: savedState, key: stateKey };
    setSaveStatus("saving");
    const t = window.setTimeout(() => flushSave(), SAVE_MS);
    return () => window.clearTimeout(t);
  }, [image, stateKey, savedState, flushSave]);
  useEffect(() => {
    const onHide = () => flushSave(true);
    const onVisibility = () => document.visibilityState === "hidden" && flushSave(true);
    window.addEventListener("pagehide", onHide);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", onHide);
      document.removeEventListener("visibilitychange", onVisibility);
      flushSave(true);
    };
  }, [flushSave]);

  const onRename = useCallback(async (name: string) => {
    const id = imageIdRef.current;
    if (!id) return;
    try {
      const saved = await renameProject(id, name);
      setImage((img) => (img && img.image_id === id ? { ...img, name: saved.name } : img));
    } catch (err) {
      setError(`Rename failed: ${errText(err)}`);
    }
  }, []);

  const onDeleteProject = useCallback(
    async (id: string) => {
      const open = imageIdRef.current === id || wantIdRef.current === id;
      if (pendingSaveRef.current?.id === id) pendingSaveRef.current = null;
      await deleteProject(id);
      if (open) closeImage();
    },
    [closeImage],
  );

  const onOpenFile = useCallback(async (file: File, then?: { preset: string; toneCuts?: number[] }) => {
    if (!file.type.startsWith("image/") && !/\.(png|jpe?g|webp|bmp|tiff?)$/i.test(file.name)) {
      setError(`“${file.name}” doesn't look like an image.`);
      return;
    }
    flushSave();
    abortInFlight();
    setUploading(true);
    try {
      const up = await uploadImage(file);
      // the settings carry over; a preset (text stencils) goes on top
      const look: Look = { params: freshParams(paramsRef.current), colors: [], enabled: [] };
      const preset = then && PRESETS.find((pr) => pr.id === then.preset);
      if (preset) {
        look.params = { ...presetParams(preset, look.params), tone_cuts: then.toneCuts ?? null };
        look.enabled = preset.enabled ? [...preset.enabled] : [];
        look.colors = preset.colors ? [...preset.colors] : [];
      }
      show(up, look, false);
      window.location.hash = `${PROJECT_ROUTE}${up.image_id}`;
    } catch (err) {
      setError(`Upload failed: ${errText(err)}`);
    } finally {
      setUploading(false);
    }
  }, [abortInFlight, flushSave, show]);

  // The "My stencils" picture: the composite, once the preview has settled.
  useEffect(() => {
    const id = image?.image_id;
    if (!id || !result || imageIdRef.current !== id) return;
    const key = JSON.stringify([id, colors, enabled, params.substrate_color, params.touchup_sheets]);
    if (thumbDoneRef.current.result === result && thumbDoneRef.current.key === key) return;
    const substrate = params.substrate_color;
    const touchup = params.touchup_sheets;
    const t = window.setTimeout(() => {
      renderThumb(result, colors, enabled, substrate, touchup)
        .then((png) => putProjectThumb(id, png))
        .then(() => {
          thumbDoneRef.current = { result, key };
        })
        .catch(() => {
          /* the list keeps the previous picture */
        });
    }, THUMB_MS);
    return () => window.clearTimeout(t);
  }, [image, result, colors, enabled, params.substrate_color, params.touchup_sheets]);

  /** A text stencil: one black-and-white sheet, threshold at mid-grey. */
  const onText = useCallback(
    async (o: TextOptions) => {
      try {
        const file = await renderText(o);
        await onOpenFile(file, { preset: "single", toneCuts: [0.5] });
      } catch (err) {
        setError(`Text failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [onOpenFile],
  );

  /** Cut files in the chosen format (`print` = the print PDF instead). */
  const doExport = useCallback(
    async (layer: number | null, print = false, touchup = false) => {
      if (!image) return;
      setExporting(print ? "pdf" : layer === null ? "all" : touchup ? `touchup-${layer}` : `layer-${layer}`);
      // the combined SVG holds every sheet; one sheet on its own is a plain SVG
      const format = print ? "pdf" : layer !== null && sheetFormat === "combined_svg" ? "svg" : sheetFormat;
      try {
        await exportAndDownload(image.image_id, requestParams(params), layer, {
          format,
          ...(print ? { print_options: printOptions } : {}),
          ...(touchup ? { touchup } : {}),
          ...(format === "png" ? { dpi } : {}),
        });
      } catch (err) {
        setError(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setExporting(null);
      }
    },
    [image, params, requestParams, printOptions, sheetFormat, dpi],
  );

  const pageLayout = useMemo(
    () => (result ? planPages(result.sheet_w_mm, result.sheet_h_mm, printOptions) : null),
    [result, printOptions],
  );
  /** PDF pages per sheet: every enabled layer, then its touch-up sheet (only pages with holes). */
  const { sheetPages, touchupPages } = useMemo(() => {
    let sheetPages = 0;
    let touchupPages = 0;
    if (pageLayout)
      layers.forEach((l, i) => {
        if (!enabled[i]) return;
        sheetPages += pageLayout.pages;
        if (params.touchup_sheets && l.touchup_d) {
          const n = sheetTiles(pageLayout, l.touchup_d, true).length;
          sheetPages += n;
          touchupPages += n;
        }
      });
    return { sheetPages, touchupPages };
  }, [pageLayout, layers, enabled, params.touchup_sheets]);

  const selectedLayer = tab.kind === "layer" ? tab.index : null;

  return (
    <div className="app" ref={rootRef}>
      {notice && (
        <div className="banner info" role="status">
          <span>{notice}</span>
          <button className="linklike" aria-label="Dismiss" onClick={() => setNotice(null)}>
            ✕
          </button>
        </div>
      )}
      {error && (
        <div className="banner error" role="alert">
          <span>{error}</span>
          <button className="linklike" aria-label="Dismiss" onClick={() => setError(null)}>
            ✕
          </button>
        </div>
      )}
      <div className="main">
        <Controls params={params} image={image} result={result} onChange={onChange} onReset={onReset} onOpenFile={onOpenFile}
          activePreset={activePreset} onPreset={onPreset} onText={onText}
          saveStatus={saveStatus} onRename={onRename} onProjects={() => setProjectsOpen(true)}
          cropping={cropping}
          onCropping={(on) => {
            setCropping(on);
            if (on) {
              setMarking(false);
              setTab({ kind: "original" });
            }
          }}
          marks={{
            marking,
            onMarking: (on) => {
              setMarking(on);
              if (on) {
                setCropping(false);
                setTab({ kind: "original" });
              }
            },
            tool: markTool,
            onTool: setMarkTool,
            brushMm,
            onBrushMm: setBrushMm,
            canUndo: histRef.current.past.length > 0,
            canRedo: histRef.current.future.length > 0,
            onUndo: undo,
            onRedo: redo,
            onClear: () => editStrokes((p) => ({ ...p, background: { ...p.background, strokes: [] } })),
          }} />
        <Preview
          tab={tab}
          onTab={(t) => {
            setTab(t);
            if (t.kind !== "original") {
              setCropping(false);
              setMarking(false);
            }
            if (t.kind !== "layer") setEditing(false);
          }}
          image={image}
          result={result}
          colors={colors}
          enabled={enabled}
          substrate={params.substrate_color}
          busy={busy}
          lastMs={lastMs}
          loading={uploading ? "Uploading…" : opening ? "Opening…" : null}
          onOpenFile={onOpenFile}
          onProjects={() => setProjectsOpen(true)}
          pages={showPages ? pageLayout : null}
          touchup={params.touchup_sheets}
          adjust={photoAdjust}
          cropping={cropping}
          onCrop={(crop) => onChange({ adjust: { ...paramsRef.current.adjust, crop } })}
          onCroppingDone={() => setCropping(false)}
          marking={marking}
          markTool={markTool}
          brushMm={brushMm}
          strokes={params.background.strokes}
          onMark={(st) => editStrokes((p) => ({ ...p, background: { ...p.background, strokes: [...p.background.strokes, st] } }))}
          widthMm={params.width_mm}
          marginMm={params.margin_mm}
          edit={{
            editing,
            onEditing: (on) => {
              setEditing(on);
              if (on) {
                setMarking(false);
                setCropping(false);
              }
            },
            tool: editTool,
            onTool: setEditTool,
            brushMm: editBrushMm,
            onBrushMm: setEditBrushMm,
            edits: params.edits,
            onEdit: (e) => editStrokes((p) => ({ ...p, edits: [...p.edits, e] })),
            onClearLayer: (layer) => editStrokes((p) => ({ ...p, edits: p.edits.filter((e) => e.layer !== layer) })),
            canUndo: histRef.current.past.length > 0,
            canRedo: histRef.current.future.length > 0,
            onUndo: undo,
            onRedo: redo,
            adjust: params.adjust,
          }}
        />
        <div className="rightcol">
          <LayerList
            layers={layers}
            colors={colors}
            enabled={enabled}
            selected={selectedLayer}
            exporting={exporting}
            canExport={!!image && !!result && enabled.some(Boolean)}
            touchup={params.touchup_sheets}
            editCounts={layers.map((_, i) => params.edits.filter((e) => e.layer === i).length)}
            onSelect={(i) => setTab({ kind: "layer", index: i })}
            onColor={(i, c) =>
              setColorOverrides((prev) => {
                const next = [...prev];
                next[i] = c;
                return next;
              })
            }
            onToggle={(i, on) =>
              setEnabledOverrides((prev) => {
                const next = [...prev];
                next[i] = on;
                return next;
              })
            }
            onInvert={(i, on) =>
              setParams((p) => ({
                ...p,
                layers_inverted: Array.from({ length: p.num_layers }, (_, j) =>
                  j === i ? on : (p.layers_inverted?.[j] ?? false),
                ),
              }))
            }
            onDownload={(i) => doExport(i)}
            onDownloadTouchup={(i) => doExport(i, false, true)}
            onDownloadAll={() => doExport(null)}
            format={sheetFormat}
            onFormat={setSheetFormat}
            dpi={dpi}
            onDpi={setDpi}
          />
          <PrintPanel
            options={printOptions}
            onOptions={(patch) => setPrintOptions((o) => ({ ...o, ...patch }))}
            layout={pageLayout}
            sheetPages={sheetPages}
            touchupPages={touchupPages}
            showPages={showPages}
            onShowPages={setShowPages}
            canExport={!!image && !!result && enabled.some(Boolean)}
            exporting={exporting === "pdf"}
            onDownload={() => doExport(null, true)}
          />
          <Warnings warnings={result?.warnings ?? []} />
        </div>
      </div>
      <ProjectsDialog
        open={projectsOpen}
        currentId={image?.image_id ?? null}
        onOpen={(id) => {
          setProjectsOpen(false);
          window.location.hash = `${PROJECT_ROUTE}${id}`;
        }}
        onDelete={onDeleteProject}
        onClose={() => setProjectsOpen(false)}
      />
    </div>
  );
}
