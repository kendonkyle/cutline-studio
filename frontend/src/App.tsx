import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, exportAndDownload, processImage, uploadImage } from "./api";
import { Controls } from "./components/Controls";
import { LayerList } from "./components/LayerList";
import { Preview, type Tab } from "./components/Preview";
import { Warnings } from "./components/Warnings";
import { DEFAULT_PARAMS, type LoadedImage, type Params, type ProcessResult } from "./types";

const DEBOUNCE_MS = 250;

/**
 * Fields of the full request that require a backend round-trip. Colours and substrate are
 * rendered locally; `layers_enabled` is included because disabled layers no longer cover
 * bridges, which changes bridge visibility and warnings.
 */
function processKey(req: Params): string {
  const { layer_colors: _c, substrate_color: _s, ...rest } = req;
  return JSON.stringify(rest);
}

export default function App() {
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
    setParams(DEFAULT_PARAMS);
    setColorOverrides([]);
    setEnabledOverrides([]);
  }, []);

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
      setParams((p) => ({ ...p, tone_cuts: null, layers_inverted: null }));
      setImage({ ...up, name: file.name });
      setTab((t) => (t.kind === "original" ? t : { kind: "composite" }));
      setError(null);
    } catch (err) {
      setError(`Upload failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setUploading(false);
    }
  }, [abortInFlight]);

  const doExport = useCallback(
    async (layer: number | null) => {
      if (!image) return;
      setExporting(layer === null ? "all" : `layer-${layer}`);
      try {
        await exportAndDownload(image.image_id, requestParams(params), layer);
      } catch (err) {
        setError(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setExporting(null);
      }
    },
    [image, params, requestParams],
  );

  const selectedLayer = tab.kind === "layer" ? tab.index : null;

  return (
    <div className="app">
      <header className="topbar">
        <h1>Stencil Creator</h1>
        <span className="muted">multi-layer spray stencils for ScanNCut</span>
      </header>
      {error && (
        <div className="banner error" role="alert">
          <span>{error}</span>
          <button className="linklike" aria-label="Dismiss" onClick={() => setError(null)}>
            ✕
          </button>
        </div>
      )}
      <div className="main">
        <Controls params={params} image={image} result={result} onChange={onChange} onReset={onReset} onOpenFile={onOpenFile} />
        <Preview
          tab={tab}
          onTab={setTab}
          image={image}
          result={result}
          colors={colors}
          enabled={enabled}
          substrate={params.substrate_color}
          busy={busy}
          lastMs={lastMs}
          uploading={uploading}
          onOpenFile={onOpenFile}
        />
        <div className="rightcol">
          <LayerList
            layers={layers}
            colors={colors}
            enabled={enabled}
            selected={selectedLayer}
            exporting={exporting}
            canExport={!!image && !!result && enabled.some(Boolean)}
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
            onDownloadAll={() => doExport(null)}
          />
          <Warnings warnings={result?.warnings ?? []} />
        </div>
      </div>
    </div>
  );
}
