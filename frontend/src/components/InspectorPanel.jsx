import React, { useState } from "react";
import { Crosshair, Clock, Code2, Eye, Layers, ChevronDown, ChevronUp } from "lucide-react";
import { getDetectionColor } from "../lib/overlay.js";

function formatDirection(dir) {
  if (!dir) return "Center";
  return String(dir)
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export default function InspectorPanel({
  data,
  mode,
  selectedIndices,
  selectedLabels,
  showAll,
  onSelectDetection,
  onPointAll,
  onClearSelection,
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);

  const detections = data?.detections || [];
  const targets = data?.target_results || [];
  const sceneMemory = data?.scene_memory || [];
  const timings = data?.timings_ms || null;
  const hasSelection = selectedIndices.size > 0 || selectedLabels.size > 0;

  return (
    <aside className="flex flex-col gap-3 rounded-2xl border border-slate-800/80 bg-[#0d121d] p-4 shadow-xl md:max-h-[calc(100vh-170px)] md:overflow-y-auto">
      {/* Plain Summary */}
      <div className="rounded-xl border border-slate-800/90 bg-[#07090f] p-3">
        <span className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-slate-400">
          What's in View
        </span>
        <p className="text-xs leading-relaxed text-slate-200">
          {data?.scene?.description ||
            (mode === "camera"
              ? "Press Start Camera to begin detecting objects."
              : "Choose or drop a photo to see what is inside.")}
        </p>
      </div>

      {/* Search Matches */}
      {targets.length > 0 && (
        <div className="space-y-2">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            <Crosshair className="h-3.5 w-3.5 text-amber-400" />
            Search Results
          </div>
          <div className="space-y-1.5">
            {targets.map((item) => (
              <div
                key={item.target}
                className={`flex items-center justify-between rounded-xl border px-3 py-2 ${
                  item.found
                    ? "border-amber-400/35 bg-amber-400/10"
                    : "border-rose-500/25 bg-rose-500/5"
                }`}
              >
                <div className="min-w-0">
                  <div className="truncate text-xs font-semibold text-slate-100">
                    {item.target}
                  </div>
                  <div className="truncate text-[11px] text-slate-400">
                    {item.best_spatial
                      ? `Located: ${formatDirection(item.best_spatial.direction)}`
                      : "Not seen in frame"}
                  </div>
                </div>
                <span
                  className={`ml-2 shrink-0 rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold ${
                    item.found
                      ? "bg-amber-400 text-slate-950"
                      : "bg-rose-500/20 text-rose-300"
                  }`}
                >
                  {item.found
                    ? `Found ×${item.count}`
                    : "Not found"}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Found Objects List */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            <Eye className="h-3.5 w-3.5 text-teal-400" />
            Found Objects ({detections.length})
          </span>
          <div className="flex items-center gap-1">
            {detections.length > 0 && !showAll && (
              <button
                type="button"
                onClick={onPointAll}
                className="rounded-md border border-slate-700 bg-slate-900 px-2 py-0.5 text-[10px] font-medium text-slate-300 hover:border-slate-600"
              >
                Show All
              </button>
            )}
            {(hasSelection || showAll) && (
              <button
                type="button"
                onClick={onClearSelection}
                className="rounded-md border border-slate-700 bg-slate-900 px-2 py-0.5 text-[10px] font-medium text-slate-300 hover:border-slate-600"
              >
                Reset
              </button>
            )}
          </div>
        </div>

        {!detections.length ? (
          <p className="rounded-xl border border-dashed border-slate-800 px-3 py-4 text-center text-xs text-slate-500">
            No objects detected yet.
          </p>
        ) : (
          <div className="space-y-1.5">
            {detections.map((d, idx) => {
              const norm = String(d.label || "").trim().toLowerCase();
              const isSelected = selectedIndices.has(idx) || selectedLabels.has(norm);
              const isHighlighted = Boolean(d.is_target_match) || isSelected;
              const conf =
                d.confidence == null ? null : `${Math.round(d.confidence * 100)}%`;

              return (
                <button
                  key={`${norm}-${idx}`}
                  type="button"
                  onClick={() => onSelectDetection(idx, d)}
                  className={`flex w-full items-center justify-between rounded-xl border px-3 py-2 text-left transition ${
                    isHighlighted
                      ? "border-amber-400/50 bg-amber-400/10"
                      : "border-slate-800 bg-[#07090f] hover:border-slate-700"
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: getDetectionColor(d.label, isHighlighted).hex }}
                      />
                      <span className="truncate text-xs font-semibold text-slate-100">
                        {d.label}
                      </span>
                      {d.tracking_id != null && (
                        <span className="font-mono text-[10px] text-slate-500">
                          #{d.tracking_id}
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-400">
                      {formatDirection(d.spatial?.direction)}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="text-[10px] text-slate-400">
                      {isSelected ? "Focused" : "Tap to focus"}
                    </span>
                    {conf && (
                      <span
                        className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold ${
                          isHighlighted
                            ? "bg-amber-400 text-slate-950"
                            : "bg-teal-500/15 text-teal-300"
                        }`}
                      >
                        {conf}
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Recently Seen (Live Camera) */}
      {mode === "camera" && sceneMemory.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            <Layers className="h-3.5 w-3.5 text-teal-400" />
            Recently Seen
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            {sceneMemory.slice(0, 8).map((item) => (
              <div
                key={item.label}
                className="rounded-lg border border-slate-800 bg-[#07090f] px-2.5 py-1.5 text-[11px]"
              >
                <div className="flex items-center justify-between font-medium text-slate-200">
                  <span className="truncate">{item.label}</span>
                  <span className="font-mono text-[10px] text-teal-300">×{item.count}</span>
                </div>
                <div className="text-[10px] text-slate-500">
                  {item.seconds_ago < 1 ? "Just now" : `${Math.round(item.seconds_ago)}s ago`} ·{" "}
                  {formatDirection(item.last_direction)}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Optional Collapsed Technical Details */}
      <div className="rounded-xl border border-slate-800 bg-[#07090f]">
        <button
          type="button"
          onClick={() => setDetailsOpen((v) => !v)}
          className="flex w-full items-center justify-between px-3 py-2 text-xs font-medium text-slate-400 hover:text-slate-200"
        >
          <span className="flex items-center gap-1.5">
            <Code2 className="h-3.5 w-3.5" />
            Technical Details
          </span>
          {detailsOpen ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
        </button>

        {detailsOpen && (
          <div className="space-y-3 border-t border-slate-800 p-3">
            {data?.models_used?.length > 0 && (
              <div className="flex flex-wrap items-center gap-1">
                {data.models_used.map((m) => (
                  <span
                    key={m}
                    className="rounded-md border border-slate-800 bg-slate-900 px-2 py-0.5 text-[10px] text-slate-300"
                  >
                    {m}
                  </span>
                ))}
                {data?.compute?.compute_target && (
                  <span className="ml-auto font-mono text-[10px] text-teal-300">
                    {data.compute.compute_target === "local_gpu" ? "GPU" : "CPU"}
                  </span>
                )}
              </div>
            )}

            {timings && (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px] font-semibold text-slate-400">
                  <span className="flex items-center gap-1">
                    <Clock className="h-3 w-3 text-amber-400" />
                    Processing Time
                  </span>
                  <span className="font-mono text-slate-200">
                    {Math.round(timings.total_ms || 0)} ms
                  </span>
                </div>
                {Object.entries(timings)
                  .filter(([k]) => k !== "total_ms")
                  .map(([stage, ms]) => (
                    <div key={stage} className="flex items-center justify-between text-[11px]">
                      <span className="text-slate-500">{stage.replace(/_ms$/, "")}</span>
                      <span className="font-mono text-slate-300">{Number(ms).toFixed(1)} ms</span>
                    </div>
                  ))}
              </div>
            )}

            <pre className="max-h-48 overflow-auto rounded-lg border border-slate-800/80 bg-[#05070c] p-2.5 font-mono text-[10px] leading-relaxed text-slate-400">
              {data ? JSON.stringify(data, null, 2) : "No response payload yet."}
            </pre>
          </div>
        )}
      </div>
    </aside>
  );
}
