import React, { useCallback, useEffect, useRef, useState } from "react";
import { Play, Square, SwitchCamera, Activity, Camera, Loader2 } from "lucide-react";
import { buildWsUrl } from "../lib/api.js";
import {
  drawDetectionsOverlay,
  hitTestDetection,
  interpolateDetections,
  syncHiDpiCanvas,
} from "../lib/overlay.js";
import { DetectedChipsBar, OverlayModeToggle } from "./DetectedChipsBar.jsx";

const TARGET_FRAME_PERIOD_MS = 75;
const UI_SYNC_INTERVAL_MS = 240;
const LIVE_JPEG_QUALITY = 0.64;

function translateCameraError(err) {
  const name = err?.name || "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "Camera permission was blocked. Allow camera access in your browser address bar and try again.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "No camera was found on this device. You can still use Photo Scan to check images.";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "Your camera is currently being used by another app. Close the other app and try again.";
  }
  return err?.message || "Could not start the camera.";
}

export default function CameraViewport({
  profile,
  query,
  applySignal,
  selectedLabels,
  showAll,
  onSelectDetection,
  onFrameResult,
  onError,
}) {
  const videoRef = useRef(null);
  const overlayRef = useRef(null);
  const captureRef = useRef(null);
  const streamRef = useRef(null);
  const socketRef = useRef(null);
  const timerRef = useRef(null);
  const rafRef = useRef(null);
  const lastRafAtRef = useRef(0);
  const busyRef = useRef(false);
  const lastSentRef = useRef(0);
  const frameTimesRef = useRef([]);
  const aiTimesRef = useRef([]);
  const lastDataRef = useRef(null);
  const displayedDetsRef = useRef([]);
  const trailsRef = useRef(new Map());
  const liveHudRef = useRef({ fps: 0, latencyMs: null, trackingMode: "" });
  const lastUiSyncRef = useRef(0);
  const lastUiSigRef = useRef("");
  const isFrontCameraRef = useRef(false);
  const captureSizeRef = useRef(480);

  const [running, setRunning] = useState(false);
  const [facingMode, setFacingMode] = useState("environment");
  const [captureSize, setCaptureSize] = useState(480);
  const [isFrontCamera, setIsFrontCamera] = useState(false);
  const [overlayMode, setOverlayMode] = useState("full");
  const [hoveredIndex, setHoveredIndex] = useState(-1);
  const [liveDetections, setLiveDetections] = useState([]);
  const [firstFramePending, setFirstFramePending] = useState(false);
  const [slowWarmupHint, setSlowWarmupHint] = useState(false);
  captureSizeRef.current = captureSize;

  const [hud, setHud] = useState({
    status: "Idle",
    tone: "muted",
    analysisFps: 0,
    aiFps: 0,
    latencyMs: null,
    trackingMode: "",
  });

  const optionsRef = useRef({});
  optionsRef.current = { selectedLabels, showAll, hoveredIndex, overlayMode };

  const detectFrontCamera = useCallback((stream, requestedFacing) => {
    const track = stream?.getVideoTracks?.()[0];
    const settings = track?.getSettings?.() || {};
    if (settings.facingMode === "user") return true;
    if (settings.facingMode === "environment") return false;
    const label = String(track?.label || "").toLowerCase();
    if (/front|facetime|integrated|user|webcam|hd camera/.test(label)) return true;
    if (/back|rear|environment/.test(label)) return false;
    return requestedFacing === "user";
  }, []);

  const syncCaptureCanvas = useCallback(() => {
    const video = videoRef.current;
    const capture = captureRef.current;
    if (!video || !capture) return;
    const vw = video.videoWidth || 640;
    const vh = video.videoHeight || 480;
    const maxDim = Number(captureSizeRef.current) || 480;
    const scale = Math.min(1, maxDim / Math.max(vw, vh));
    capture.width = Math.max(160, Math.round(vw * scale));
    capture.height = Math.max(120, Math.round(vh * scale));
  }, []);

  const renderCanvas = useCallback((detectionsOverride = null) => {
    const overlay = overlayRef.current;
    const video = videoRef.current;
    if (!overlay || !video) return;
    const rect = video.getBoundingClientRect();
    const cssW = rect.width || video.videoWidth || 0;
    const cssH = rect.height || video.videoHeight || 0;
    if (!cssW || !cssH) return;

    const { width, height, dpr } = syncHiDpiCanvas(overlay, cssW, cssH, 1.5);
    const ctx = overlay.getContext("2d");
    const targetData = lastDataRef.current;
    if (!targetData) {
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      ctx.restore();
      return;
    }

    const frameData = detectionsOverride
      ? { ...targetData, detections: detectionsOverride }
      : targetData;

    const opts = optionsRef.current;
    drawDetectionsOverlay(ctx, width, height, frameData, {
      dpr,
      liveMode: true,
      trails: trailsRef.current,
      liveHud: liveHudRef.current,
      mirrorX: isFrontCameraRef.current,
      selectedLabels: opts.selectedLabels,
      showAll: opts.showAll,
      hoveredIndex: opts.hoveredIndex,
      overlayMode: opts.overlayMode,
    });
  }, []);

  const scheduleAnimation = useCallback(() => {
    if (rafRef.current) return;
    lastRafAtRef.current = performance.now();
    const step = (now) => {
      rafRef.current = null;
      const dtMs = Math.max(4, now - (lastRafAtRef.current || now));
      lastRafAtRef.current = now;
      const target = lastDataRef.current;
      if (!target) {
        displayedDetsRef.current = [];
        renderCanvas([]);
        return;
      }
      const { detections, settled } = interpolateDetections(
        displayedDetsRef.current,
        target.detections || [],
        0.38,
        dtMs
      );
      displayedDetsRef.current = detections;
      renderCanvas(detections);
      if (!settled) {
        rafRef.current = window.requestAnimationFrame(step);
      }
    };
    rafRef.current = window.requestAnimationFrame(step);
  }, [renderCanvas]);

  useEffect(() => {
    renderCanvas(displayedDetsRef.current.length ? displayedDetsRef.current : null);
  }, [selectedLabels, showAll, hoveredIndex, overlayMode, renderCanvas]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => {
      renderCanvas(displayedDetsRef.current.length ? displayedDetsRef.current : null);
    });
    observer.observe(video);
    return () => observer.disconnect();
  }, [renderCanvas]);

  const stopCamera = useCallback(() => {
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (rafRef.current) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (socketRef.current) {
      try {
        socketRef.current.close();
      } catch {
        // ignore
      }
      socketRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.pause();
      videoRef.current.srcObject = null;
    }
    busyRef.current = false;
    lastDataRef.current = null;
    displayedDetsRef.current = [];
    trailsRef.current.clear();
    liveHudRef.current = { fps: 0, latencyMs: null, trackingMode: "" };
    lastUiSyncRef.current = 0;
    lastUiSigRef.current = "";
    frameTimesRef.current = [];
    aiTimesRef.current = [];
    isFrontCameraRef.current = false;
    setRunning(false);
    setFirstFramePending(false);
    setSlowWarmupHint(false);
    setIsFrontCamera(false);
    setHoveredIndex(-1);
    setLiveDetections([]);
    setHud({ status: "Idle", tone: "muted", analysisFps: 0, aiFps: 0, latencyMs: null, trackingMode: "" });
    const overlay = overlayRef.current;
    if (overlay) {
      overlay.getContext("2d").clearRect(0, 0, overlay.width, overlay.height);
    }
  }, []);

  useEffect(() => () => stopCamera(), [stopCamera]);

  const openMediaStream = useCallback(
    async (requestedFacing) => {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("Camera access requires HTTPS or localhost.");
      }
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
      }
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: requestedFacing }, width: { ideal: 640 }, height: { ideal: 480 } },
          audio: false,
        });
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      }
      streamRef.current = stream;
      const front = detectFrontCamera(stream, requestedFacing);
      isFrontCameraRef.current = front;
      setIsFrontCamera(front);
      const video = videoRef.current;
      if (video) {
        video.srcObject = stream;
        try {
          await video.play();
        } catch (err) {
          if (err?.name !== "AbortError") throw err;
        }
      }
      syncCaptureCanvas();
      return front;
    },
    [detectFrontCamera, syncCaptureCanvas]
  );

  const sendFrameRef = useRef(null);

  const scheduleNextSend = useCallback((delayMs) => {
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      sendFrameRef.current?.();
    }, Math.max(12, delayMs));
  }, []);

  const sendFrame = useCallback(() => {
    const ws = socketRef.current;
    const video = videoRef.current;
    const capture = captureRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (busyRef.current || !video || !capture || !video.videoWidth || !video.videoHeight) {
      scheduleNextSend(45);
      return;
    }

    syncCaptureCanvas();
    const ctx = capture.getContext("2d");
    ctx.drawImage(video, 0, 0, capture.width, capture.height);
    busyRef.current = true;
    lastSentRef.current = performance.now();

    capture.toBlob(
      (blob) => {
        if (!blob || !socketRef.current || socketRef.current.readyState !== WebSocket.OPEN) {
          busyRef.current = false;
          return;
        }
        blob
          .arrayBuffer()
          .then((buf) => socketRef.current.send(buf))
          .catch(() => {
            busyRef.current = false;
            scheduleNextSend(120);
          });
      },
      "image/jpeg",
      LIVE_JPEG_QUALITY
    );
  }, [syncCaptureCanvas, scheduleNextSend]);

  sendFrameRef.current = sendFrame;

  const startCamera = async () => {
    try {
      onError?.("");
      setHud((h) => ({ ...h, status: "Starting camera...", tone: "muted" }));
      await openMediaStream(facingMode);

      const params = new URLSearchParams();
      params.set("profile", profile);
      if (query.trim()) params.set("query", query.trim());

      const ws = new WebSocket(buildWsUrl("/camera/ws", params));
      socketRef.current = ws;

      ws.onopen = () => {
        setRunning(true);
        setFirstFramePending(true);
        setSlowWarmupHint(false);
        setHud((h) => ({ ...h, status: query.trim() ? `Looking for ${query.trim()}` : "Live · Scanning", tone: "ok" }));
        scheduleNextSend(16);
      };

      ws.onmessage = (event) => {
        const now = performance.now();
        let data;
        try {
          data = JSON.parse(event.data);
        } catch {
          return;
        }
        if (data.type === "config") return;

        busyRef.current = false;
        setFirstFramePending(false);
        setSlowWarmupHint(false);
        if (!data.success) {
          onError?.(data.error || "WebSocket frame error");
          scheduleNextSend(140);
          return;
        }

        const rtt = lastSentRef.current ? Math.round(now - lastSentRef.current) : null;
        frameTimesRef.current.push(now);
        frameTimesRef.current = frameTimesRef.current.filter((t) => now - t <= 2000);
        const isAiFrame =
          data.tracking_mode === "ai_detection" || data.tracking_mode === "ai_reanchor";
        if (isAiFrame) {
          aiTimesRef.current.push(now);
        }
        aiTimesRef.current = aiTimesRef.current.filter((t) => now - t <= 5000);

        const analysisFps = frameTimesRef.current.length / 2;
        const aiFps = aiTimesRef.current.length / 5;
        liveHudRef.current = {
          fps: analysisFps,
          latencyMs: rtt,
          trackingMode: data.tracking_mode || "",
        };

        // Update normalized motion trails for tracked detections
        const video = videoRef.current;
        const srcW = Number(data.image_info?.original_width) || video?.videoWidth || 1;
        const srcH = Number(data.image_info?.original_height) || video?.videoHeight || 1;
        const activeTrackIds = new Set();
        for (const det of data.detections || []) {
          const tid = det.tracking_id;
          const b = det.bounding_box;
          if (tid == null || !b) continue;
          activeTrackIds.add(tid);
          const nx = Math.max(0, Math.min(1, ((b.x1 + b.x2) * 0.5) / srcW));
          const ny = Math.max(0, Math.min(1, ((b.y1 + b.y2) * 0.5) / srcH));
          const arr = trailsRef.current.get(tid) || [];
          const prev = arr[arr.length - 1];
          if (!prev || Math.hypot(nx - prev.nx, ny - prev.ny) >= 0.004) {
            arr.push({ nx, ny });
            if (arr.length > 9) arr.shift();
            trailsRef.current.set(tid, arr);
          }
        }
        for (const tid of trailsRef.current.keys()) {
          if (!activeTrackIds.has(tid)) trailsRef.current.delete(tid);
        }

        lastDataRef.current = data;
        scheduleAnimation();
        scheduleNextSend(Math.max(16, TARGET_FRAME_PERIOD_MS - (rtt || 0)));

        // Throttle React DOM/Inspector re-renders unless count, target state, or AI lock changed.
        const count = data.detections?.length || 0;
        const sig = `${count}:${Boolean(data.found)}:${data.targets?.join(",") || ""}`;
        const shouldSyncUi =
          isAiFrame ||
          sig !== lastUiSigRef.current ||
          now - lastUiSyncRef.current >= UI_SYNC_INTERVAL_MS;

        if (shouldSyncUi) {
          lastUiSyncRef.current = now;
          lastUiSigRef.current = sig;
          const statusText = data.targets?.length
            ? data.found
              ? `Found · ${data.targets.join(", ")}`
              : `Searching · ${data.targets.join(", ")}`
            : `Live · ${count} object${count === 1 ? "" : "s"}`;

          setHud({
            status: statusText,
            tone: data.targets?.length ? (data.found ? "found" : "warn") : "ok",
            analysisFps,
            aiFps,
            latencyMs: rtt,
            trackingMode: data.tracking_mode || "",
          });
          setLiveDetections(data.detections || []);
          onFrameResult?.(data, { analysisFps, aiFps, latencyMs: rtt });
        }
      };

      ws.onerror = () => {
        onError?.("WebSocket connection failed. Check backend server.");
      };
      ws.onclose = () => {
        if (socketRef.current === ws) stopCamera();
      };
    } catch (err) {
      onError?.(translateCameraError(err));
      stopCamera();
    }
  };

  useEffect(() => {
    if (!firstFramePending) return undefined;
    const id = window.setTimeout(() => setSlowWarmupHint(true), 2500);
    return () => window.clearTimeout(id);
  }, [firstFramePending]);

  const handleSaveSnapshot = () => {
    const video = videoRef.current;
    const overlay = overlayRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) return;
    const out = document.createElement("canvas");
    out.width = video.videoWidth;
    out.height = video.videoHeight;
    const ctx = out.getContext("2d");
    if (isFrontCameraRef.current) {
      ctx.save();
      ctx.translate(out.width, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(video, 0, 0, out.width, out.height);
      ctx.restore();
    } else {
      ctx.drawImage(video, 0, 0, out.width, out.height);
    }
    if (overlay && overlay.width && overlay.height) {
      ctx.drawImage(overlay, 0, 0, out.width, out.height);
    }
    const a = document.createElement("a");
    a.href = out.toDataURL("image/jpeg", 0.92);
    a.download = `snapshot_${new Date().toISOString().replace(/[:.]/g, "-")}.jpg`;
    a.click();
  };

  // Push live prompt/profile updates when applySignal increments or profile changes
  useEffect(() => {
    const ws = socketRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    trailsRef.current.clear();
    displayedDetsRef.current = [];
    ws.send(
      JSON.stringify({
        query: query.trim() || null,
        targets: query.trim() ? undefined : [],
        profile,
      })
    );
  }, [applySignal, profile]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleFacingChange = async (nextFacing) => {
    setFacingMode(nextFacing);
    if (running) {
      trailsRef.current.clear();
      displayedDetsRef.current = [];
      await openMediaStream(nextFacing);
      renderCanvas(null);
    }
  };

  const findLiveHit = (clientX, clientY) => {
    const overlay = overlayRef.current;
    const data = lastDataRef.current;
    if (!overlay || !data?.detections?.length) return -1;
    const rect = overlay.getBoundingClientRect();
    const viewData = displayedDetsRef.current.length
      ? { ...data, detections: displayedDetsRef.current }
      : data;
    return hitTestDetection(
      clientX - rect.left,
      clientY - rect.top,
      rect.width,
      rect.height,
      viewData,
      { mirrorX: isFrontCameraRef.current }
    );
  };

  const badgeToneMap = {
    found: "border-amber-400/50 bg-amber-400/15 text-amber-300",
    warn: "border-rose-400/40 bg-rose-500/15 text-rose-300",
    ok: "border-teal-400/40 bg-teal-500/15 text-teal-300",
  };
  const badgeTone = badgeToneMap[hud.tone] || "border-slate-700 bg-slate-900/90 text-slate-300";

  return (
    <div className="flex flex-col gap-3 rounded-2xl border border-slate-800/80 bg-[#0d121d] p-4 shadow-xl">
      {/* Camera Controls Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className={`rounded-full border px-3 py-1 text-xs font-medium ${badgeTone}`}>
            {hud.status}
          </span>
          {running && (
            <span className="flex items-center gap-1.5 rounded-full border border-slate-800 bg-[#07090f] px-3 py-1 font-mono text-[11px] text-slate-300">
              <Activity className="h-3 w-3 text-teal-400" />
              {hud.analysisFps.toFixed(0)} FPS
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <OverlayModeToggle mode={overlayMode} onChange={setOverlayMode} />

          {running && (
            <button
              type="button"
              onClick={handleSaveSnapshot}
              className="flex items-center gap-1.5 rounded-xl border border-slate-700/80 bg-[#07090f] px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-slate-600"
              title="Save a photo with detected boxes"
            >
              <Camera className="h-3.5 w-3.5 text-amber-400" />
              <span className="hidden sm:inline">Snapshot</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => handleFacingChange(facingMode === "environment" ? "user" : "environment")}
            className="flex items-center gap-1.5 rounded-xl border border-slate-700/80 bg-[#07090f] px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-slate-600"
            title="Switch front/rear camera"
          >
            <SwitchCamera className="h-3.5 w-3.5 text-slate-400" />
            {facingMode === "user" ? "Front" : "Rear"}
          </button>

          <select
            value={captureSize}
            onChange={(e) => setCaptureSize(Number(e.target.value))}
            aria-label="Stream quality"
            className="rounded-xl border border-slate-700/80 bg-[#07090f] px-2.5 py-1.5 text-xs font-medium text-slate-200 focus:outline-none"
          >
            <option value={384} className="bg-[#0d121d]">
              Fast (384p)
            </option>
            <option value={480} className="bg-[#0d121d]">
              Standard (480p)
            </option>
            <option value={640} className="bg-[#0d121d]">
              Sharp (640p)
            </option>
          </select>

          {!running ? (
            <button
              type="button"
              onClick={startCamera}
              className="flex items-center gap-1.5 rounded-xl bg-teal-400 px-4 py-1.5 text-xs font-semibold text-slate-950 transition hover:bg-teal-300"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              Start Camera
            </button>
          ) : (
            <button
              type="button"
              onClick={stopCamera}
              className="flex items-center gap-1.5 rounded-xl bg-rose-500 px-4 py-1.5 text-xs font-semibold text-white transition hover:bg-rose-400"
            >
              <Square className="h-3.5 w-3.5 fill-current" />
              Stop
            </button>
          )}
        </div>
      </div>

      {/* Shrink-wrapped Video + HiDPI Canvas Stage */}
      <div className="relative flex min-h-[420px] items-center justify-center overflow-hidden rounded-xl border border-slate-800 bg-[#05070c]">
        <div
          className={`relative inline-block max-w-full leading-none ${
            running ? "block" : "hidden"
          }`}
        >
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            onLoadedMetadata={() => {
              syncCaptureCanvas();
              renderCanvas(displayedDetsRef.current.length ? displayedDetsRef.current : null);
            }}
            style={{ transform: isFrontCamera ? "scaleX(-1)" : "none" }}
            className="block h-auto max-h-[68vh] w-auto max-w-full select-none"
          />
          <canvas
            ref={overlayRef}
            onMouseMove={(e) => {
              const hit = findLiveHit(e.clientX, e.clientY);
              if (hit !== hoveredIndex) setHoveredIndex(hit);
            }}
            onMouseLeave={() => {
              if (hoveredIndex !== -1) setHoveredIndex(-1);
            }}
            onClick={(e) => {
              const hit = findLiveHit(e.clientX, e.clientY);
              if (hit >= 0 && lastDataRef.current?.detections?.[hit]) {
                onSelectDetection?.(hit, lastDataRef.current.detections[hit]);
              }
            }}
            style={{ cursor: hoveredIndex >= 0 ? "pointer" : "default" }}
            className="absolute inset-0 h-full w-full"
          />
          {slowWarmupHint && (
            <div className="pointer-events-none absolute left-3 top-3 flex items-center gap-2 rounded-full border border-amber-400/40 bg-[#07090f]/90 px-3 py-1.5 text-xs font-medium text-amber-300 shadow-lg backdrop-blur">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Preparing AI models for first scan (takes 1–2 min once)...
            </div>
          )}
        </div>

        {!running && (
          <div className="flex flex-col items-center gap-2 p-8 text-center">
            <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4 text-teal-400">
              <Play className="h-7 w-7" />
            </div>
            <p className="text-sm font-medium text-slate-200">
              Point your camera at anything to detect and follow objects live
            </p>
            <p className="max-w-md text-xs text-slate-400">
              Leave the search bar empty to scan everything in view, or type an item to highlight it.
            </p>
          </div>
        )}
        <canvas ref={captureRef} hidden />
      </div>

      {running && (
        <DetectedChipsBar
          detections={liveDetections}
          isHighlightedFn={(idx, d) => {
            const norm = String(d.label || "").trim().toLowerCase();
            return Boolean(d.is_target_match) || selectedLabels.has(norm) || idx === hoveredIndex;
          }}
          onHoverIndex={setHoveredIndex}
          onSelectDetection={onSelectDetection}
        />
      )}
    </div>
  );
}
