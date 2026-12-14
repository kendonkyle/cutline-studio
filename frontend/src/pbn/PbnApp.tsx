import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "../api";
import { Warnings } from "../components/Warnings";
import type { LoadedImage } from "../types";
import { exportAndDownload, processImage, uploadImage } from "./api";
import { Controls } from "./Controls";
import { Downloads, Palette } from "./Palette";
import { Preview, type PbnTab } from "./Preview";
import { DEFAULT_PARAMS, DEFAULT_STYLE, type ExportKind, type PbnParams, type PbnResult, type PbnStyle } from "./types";
import "./pbn.css";

const DEBOUNCE_MS = 250;
const NO_OVERRIDES: (string | undefined)[] = [];

/** A result together with the params that produced it (downloads use exactly these). */
interface Shown {
  result: PbnResult;
  params: PbnParams;
}

/**
 * Colour overrides belong to one colour clustering: they are kept by palette index while the
 * params that pick the colours and the number of colours used stay the same.
 */
function paletteKey(shown: Shown | null): string {
  if (!shown) return "";
  const p = shown.params;
  return [p.detail_px, p.width_mm, p.smooth_mm, p.num_colors, shown.result.palette.length].join("|");
}

export default function PbnApp() {
  const [image, setImage] = useState<LoadedImage | null>(null);
  const [params, setParams] = useState<PbnParams>(DEFAULT_PARAMS);
  const [style, setStyle] = useState<PbnStyle>(DEFAULT_STYLE);
  const [shown, setShown] = useState<Shown | null>(null);
  const [overrides, setOverrides] = useState<{ key: string; colors: (string | undefined)[] }>({ key: "", colors: [] });
  const [selected, setSelected] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [lastMs, setLastMs] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<PbnTab>("template");
  const [exporting, setExporting] = useState<ExportKind | null>(null);

  const result = shown?.result ?? null;
  const palette = useMemo(() => result?.palette ?? [], [result]);
  const key = paletteKey(shown);
  const active = overrides.key === key ? overrides.colors : NO_OVERRIDES;
  const colors = useMemo(() => palette.map((e, i) => active[i] ?? e.color), [palette, active]);
  const overridden = palette.map((_, i) => active[i] !== undefined);
  const sel = selected !== null && selected < palette.length ? selected : null;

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

  useEffect(() => abortInFlight, [image, abortInFlight]);

  const requestKey = JSON.stringify(params);
  useEffect(() => {
    if (!image) return;
    const imageId = image.image_id;
    const timer = window.setTimeout(() => {
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      setBusy(true);
      const t0 = performance.now();
      const sent = paramsRef.current;
      processImage(imageId, sent, ctrl.signal)
        .then((res) => {
          if (abortRef.current !== ctrl || imageIdRef.current !== imageId) return;
          setShown({ result: res, params: sent });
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
  }, [image, requestKey]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const onParams = useCallback((patch: Partial<PbnParams>) => setParams((p) => ({ ...p, ...patch })), []);
  const onStyle = useCallback((patch: Partial<PbnStyle>) => setStyle((s) => ({ ...s, ...patch })), []);
  const onReset = useCallback(() => {
    setParams(DEFAULT_PARAMS);
    setStyle(DEFAULT_STYLE);
    setOverrides({ key: "", colors: [] });
  }, []);

  const onOpenFile = useCallback(
    async (file: File) => {
      if (!file.type.startsWith("image/") && !/\.(png|jpe?g|webp|bmp|tiff?)$/i.test(file.name)) {
        setError(`“${file.name}” doesn't look like an image.`);
        return;
      }
      abortInFlight();
      setUploading(true);
      try {
        const up = await uploadImage(file);
        abortInFlight(); // a slider may have started a request for the old image meanwhile
        imageIdRef.current = up.image_id;
        setShown(null);
        setLastMs(null);
        setSelected(null);
        setOverrides({ key: "", colors: [] });
        setImage({ ...up, name: file.name });
        setTab((t) => (t === "original" ? t : "template"));
        setError(null);
      } catch (err) {
        setError(`Upload failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setUploading(false);
      }
    },
    [abortInFlight],
  );

  const onColor = useCallback(
    (i: number, color: string) =>
      setOverrides((prev) => {
        const next = prev.key === key ? [...prev.colors] : [];
        next[i] = color;
        return { key, colors: next };
      }),
    [key],
  );

  const onDownload = useCallback(
    async (kind: ExportKind) => {
      if (!image || !shown) return;
      setExporting(kind);
      try {
        const exportStyle: PbnStyle = { ...style, palette: overridden.some(Boolean) ? colors : null };
        await exportAndDownload(image.image_id, shown.params, exportStyle, kind);
      } catch (err) {
        setError(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setExporting(null);
      }
    },
    [image, shown, style, colors, overridden],
  );

  return (
    <div className="app pbn-app">
      {error && (
        <div className="banner error" role="alert">
          <span>{error}</span>
          <button className="linklike" aria-label="Dismiss" onClick={() => setError(null)}>
            ✕
          </button>
        </div>
      )}
      <div className="main">
        <Controls params={params} style={style} image={image} onParams={onParams} onStyle={onStyle}
          onReset={onReset} onOpenFile={onOpenFile} />
        <Preview tab={tab} onTab={setTab} image={image} result={result} style={style} colors={colors} selected={sel}
          busy={busy} lastMs={lastMs} uploading={uploading} onOpenFile={onOpenFile} />
        <div className="rightcol">
          <Palette palette={palette} colors={colors} overridden={overridden} selected={sel} onSelect={setSelected}
            onColor={onColor} onResetColors={() => setOverrides({ key: "", colors: [] })} />
          <Downloads canExport={!!image && !!shown} exporting={exporting} legend={style.legend} onDownload={onDownload} />
          <Warnings warnings={result?.warnings ?? []} />
        </div>
      </div>
    </div>
  );
}
