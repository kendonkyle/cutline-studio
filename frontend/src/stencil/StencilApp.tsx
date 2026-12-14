import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, exportAndDownload, processImage, uploadImage, type SheetFormat } from "../api";
import { Controls } from "../components/Controls";
import { DPIS, FORMATS, LayerList } from "../components/LayerList";
import { Preview, type Tab } from "../components/Preview";
import { PrintPanel } from "../components/PrintPanel";
import { Warnings } from "../components/Warnings";
import { planPages, sheetTiles } from "../printLayout";
import { PRESETS, matchingPreset, presetParams } from "./presets";
import {
  DEFAULT_ADJUST,
  DEFAULT_PARAMS,
  DEFAULT_PRINT,
  type Adjust,
  type LoadedImage,
  type Params,
  type PrintOptions,
  type ProcessResult,
} from "../types";

const DEBOUNCE_MS = 250;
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

export default function StencilApp() {
  const [image, setImage] = useState<LoadedImage | null>(null);
  const [params, setParams] = useState<Params>(DEFAULT_PARAMS);
  const [colorOverrides, setColorOverrides] = useState<(string | undefined)[]>([]);
  const [enabledOverrides, setEnabledOverrides] = useState<(boolean | undefined)[]>([]);
  const [result, setResult] = useState<ProcessResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [lastMs, setLastMs] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>({ kind: "composite" });
  const [exporting, setExporting] = useState<string | null>(null);
  const [printOptions, setPrintOptions] = useState<PrintOptions>(() => loadPrint().options);
  const [showPages, setShowPages] = useState(() => loadPrint().showPages);
  const [sheetFormat, setSheetFormat] = useState<SheetFormat>(() => loadExport().format);
  const [dpi, setDpi] = useState(() => loadExport().dpi);
  const [cropping, setCropping] = useState(false);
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
    if (patch.num_layers !== undefined && patch.num_layers !== prev.num_layers) {
      setColorOverrides([]);
      setEnabledOverrides([]);
      patch = { ...patch, layers_inverted: null };
    }
    if (patch.mode !== undefined && patch.mode !== prev.mode) setColorOverrides([]);
    setParams((p) => ({ ...p, ...patch }));
  }, []);

  const onReset = useCallback(() => {
    // the photo adjustments belong to the picture: "Reset photo" clears them
    setParams((p) => ({ ...DEFAULT_PARAMS, adjust: p.adjust }));
    setColorOverrides([]);
    setEnabledOverrides([]);
  }, []);

  const onPreset = useCallback((id: string) => {
    const preset = PRESETS.find((pr) => pr.id === id);
    if (!preset) return;
    setParams((p) => presetParams(preset, p));
    setEnabledOverrides(preset.enabled ? [...preset.enabled] : []);
    setColorOverrides(preset.colors ? [...preset.colors] : []);
  }, []);
  const activePreset = matchingPreset(params, enabledOverrides, colorOverrides)?.id ?? null;

  const onOpenFile = useCallback(async (file: File) => {
    if (!file.type.startsWith("image/") && !/\.(png|jpe?g|webp|bmp|tiff?)$/i.test(file.name)) {
      setError(`“${file.name}” doesn't look like an image.`);
      return;
    }
    abortInFlight();
    setUploading(true);
    try {
      const up = await uploadImage(file);
      // A slider may have started a request for the old image during the upload.
      abortInFlight();
      imageIdRef.current = up.image_id;
      setResult(null);
      setLastMs(null);
      setColorOverrides([]);
      setEnabledOverrides([]);
      setParams((p) => ({ ...p, tone_cuts: null, layers_inverted: null, adjust: DEFAULT_ADJUST }));
      setPhotoAdjust(DEFAULT_ADJUST);
      setCropping(false);
      setImage({ ...up, name: file.name });
      setTab((t) => (t.kind === "original" || t.kind === "compare" ? t : { kind: "composite" }));
      setError(null);
    } catch (err) {
      setError(`Upload failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setUploading(false);
    }
  }, [abortInFlight]);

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
    <div className="app">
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
          activePreset={activePreset} onPreset={onPreset}
          cropping={cropping}
          onCropping={(on) => {
            setCropping(on);
            if (on) setTab({ kind: "original" });
          }} />
        <Preview
          tab={tab}
          onTab={(t) => {
            setTab(t);
            if (t.kind !== "original") setCropping(false);
          }}
          image={image}
          result={result}
          colors={colors}
          enabled={enabled}
          substrate={params.substrate_color}
          busy={busy}
          lastMs={lastMs}
          uploading={uploading}
          onOpenFile={onOpenFile}
          pages={showPages ? pageLayout : null}
          touchup={params.touchup_sheets}
          adjust={photoAdjust}
          cropping={cropping}
          onCrop={(crop) => onChange({ adjust: { ...paramsRef.current.adjust, crop } })}
          onCroppingDone={() => setCropping(false)}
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
    </div>
  );
}
