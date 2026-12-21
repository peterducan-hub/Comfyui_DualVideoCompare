/**
 * DualVideoPreview – ComfyUI frontend
 * - Drag-to-compare slider
 * - Seekable frames timeline with tick marks + playhead
 * - Controls bar + timeline always locked to the bottom; never disappear on resize
 * - Audio controls with per-side mute logic
 * - Per-side frame rates; playback stays aligned on clip time
 * - Playback runs only while the pointer is over the preview
 * - Full screen button expands the compare view; the button or Escape exits
 * - In full screen, UI chrome hides after 3 seconds and returns on mouse move
 * - Space toggles play and pause while the preview is hovered or focused
 * - After a page refresh, restore the last preview if those files still exist
 */

import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";

function viewUrl(filename, subfolder = "", type = "output") {
  return `/view?${new URLSearchParams({ filename, subfolder, type })}&t=${Date.now()}`;
}

function widgetFps(node, name, fallback) {
  const widget = node.widgets?.find(w => w.name === name);
  const value = widget ? parseFloat(widget.value) : NaN;
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function migrateLegacyFps(node, widgetsValues) {
  const fps = node.widgets?.find(w => w.name === "fps");
  const fps1 = node.widgets?.find(w => w.name === "fps_1");
  const fps2 = node.widgets?.find(w => w.name === "fps_2");
  if (!fps || !fps1 || !fps2) return;
  const legacy = parseFloat(fps.value);
  if (!Number.isFinite(legacy) || legacy <= 0) return;
  const oldGraph = Array.isArray(widgetsValues) && widgetsValues.length > 0 && widgetsValues.length <= 7;
  const defaultsUntouched = Number(fps1.value) === 24 && Number(fps2.value) === 24 && legacy !== 24;
  if (!oldGraph && !defaultsUntouched) return;
  fps1.value = legacy;
  fps2.value = legacy;
}

function hideLegacyFpsWidget(node) {
  const fps = node.widgets?.find(w => w.name === "fps");
  if (!fps || fps._dvpHidden) return;
  fps._dvpHidden = true;
  fps.hidden = true;
  fps.computeSize = () => [0, -4];
}

function formatFps(fps) {
  if (!Number.isFinite(fps) || fps <= 0) return "";
  const rounded = Math.round(fps * 100) / 100;
  return Number.isInteger(rounded) ? `${rounded} fps` : `${rounded} fps`;
}

function previewPayload(output) {
  const videos = output?.dual_videos;
  if (!Array.isArray(videos) || !videos.length) return null;
  return {
    dual_videos: videos.map(v => v && ({
      filename: v.filename,
      subfolder: v.subfolder || "",
      type: v.type || "output",
      slot: v.slot,
      label: v.label,
      fps: v.fps,
    })).filter(v => v && v.filename),
    loop: output.loop,
  };
}

function rememberPreview(node, output) {
  const payload = previewPayload(output);
  if (!payload?.dual_videos?.length) return;
  node.properties = node.properties || {};
  node.properties.dvp_preview = payload;
}

function outputForNode(outputs, node) {
  if (!outputs || !node) return null;
  return outputs[node.id] || outputs[String(node.id)] || null;
}

async function videoStillExists(video) {
  if (!video?.filename) return false;
  const params = new URLSearchParams({
    filename: video.filename,
    subfolder: video.subfolder || "",
    type: video.type || "output",
  });
  try {
    const res = await api.fetchApi(`/view?${params}`, {
      method: "GET",
      headers: { Range: "bytes=0-0" },
    });
    try { await res?.body?.cancel(); } catch {}
    return !!(res && (res.ok || res.status === 206));
  } catch {
    return false;
  }
}

async function existingVideos(videos) {
  const kept = [];
  for (const video of videos || []) {
    if (await videoStillExists(video)) kept.push(video);
  }
  return kept;
}

async function historyOutputForNode(node) {
  const nodeKey = String(node.id);
  try {
    const res = await api.fetchApi("/history");
    if (res?.ok) {
      const data = await res.json();
      let found = null;
      for (const job of Object.values(data || {})) {
        const output = job?.outputs?.[nodeKey] || job?.outputs?.[node.id];
        if (output?.dual_videos?.length) found = output;
      }
      if (found) return found;
    }
  } catch {
    // Fall through to the jobs API.
  }
  try {
    const jobs = await api.getHistory(20);
    for (const job of jobs || []) {
      const detail = await api.getJobDetail(job.id || job.jobId);
      const output = detail?.outputs?.[nodeKey] || detail?.outputs?.[node.id];
      if (output?.dual_videos?.length) return output;
    }
  } catch {
    return null;
  }
  return null;
}

function sideFps(videoData, widgetValue) {
  const fromFile = videoData && Number.isFinite(Number(videoData.fps)) ? Number(videoData.fps) : 0;
  if (fromFile > 0) return fromFile;
  return widgetValue > 0 ? widgetValue : 0;
}

function buildSliderWidget(videoDataArray, loop, fps1, fps2, onSizeReady) {
  const v1 = videoDataArray.find(v => v && v.slot === 1) ?? (videoDataArray[0]?.slot === 2 ? null : videoDataArray[0] ?? null);
  const v2 = videoDataArray.find(v => v && v.slot === 2) ?? (videoDataArray.length > 1 ? videoDataArray[1] : null);
  const rate1 = sideFps(v1, fps1);
  const rate2 = sideFps(v2, fps2);

  // ── Root ──────────────────────────────────────────────────────────────────
  // height:100% fills the container that ComfyUI owns — flex column means
  // stage grows freely and chrome stays fixed at the bottom.
  const root = document.createElement("div");
  Object.assign(root.style, {
    width:         "100%",
    height:        "100%",
    display:       "flex",
    flexDirection: "column",
    userSelect:    "none",
    background:    "#0d0d0d",
    borderRadius:  "6px",
    overflow:      "hidden",
    fontFamily:    "monospace",
    boxSizing:     "border-box",
    outline:       "none",
  });
  root.tabIndex = 0;

  // ── Stage ─────────────────────────────────────────────────────────────────
  // flex: 1 1 0 + minHeight: 0  →  shrinks freely without enforcing any
  // content-based minimum. The video inside uses objectFit:contain so it
  // letterboxes gracefully at any stage size.
  const stage = document.createElement("div");
  Object.assign(stage.style, {
    position:  "relative",
    width:     "100%",
    flex:      "1 1 0",
    minHeight: "0",
    background:"#111",
    overflow:  "hidden",
    cursor:    "col-resize",
  });
  root.appendChild(stage);

  // Frame matches the object-fit:contain video picture so the compare handle
  // can travel to the picture edges and be clipped in half there.
  const frame = document.createElement("div");
  Object.assign(frame.style, {
    position: "absolute",
    left: "0", top: "0",
    width: "100%", height: "100%",
    overflow: "hidden",
  });
  stage.appendChild(frame);

  let showVideo1 = true;
  let showVideo2 = true;

  function layoutFrame() {
    const stageW = stage.clientWidth;
    const stageH = stage.clientHeight;
    const video = (showVideo1 && !showVideo2 && layerTop && layerTop.videoWidth) ? layerTop
                : (showVideo2 && !showVideo1 && layerBottom && layerBottom.videoWidth) ? layerBottom
                : (layerBottom && layerBottom.videoWidth) ? layerBottom
                : (layerTop && layerTop.videoWidth) ? layerTop
                : null;
    if (!video || !stageW || !stageH) {
      Object.assign(frame.style, { left: "0", top: "0", width: "100%", height: "100%" });
      return;
    }
    const scale = Math.min(stageW / video.videoWidth, stageH / video.videoHeight);
    const width = video.videoWidth * scale;
    const height = video.videoHeight * scale;
    Object.assign(frame.style, {
      left:   `${(stageW - width) / 2}px`,
      top:    `${(stageH - height) / 2}px`,
      width:  `${width}px`,
      height: `${height}px`,
    });
  }

  // ── Videos ────────────────────────────────────────────────────────────────
  function makeVideo(vd, clipped) {
    if (!vd) return null;
    const el = document.createElement("video");
    el.src         = viewUrl(vd.filename, vd.subfolder, vd.type);
    el.loop        = false;
    el.muted       = true;
    el.autoplay    = false;
    el.playsInline = true;
    Object.assign(el.style, {
      position: "absolute", top: "0", left: "0",
      width: "100%", height: "100%",
      objectFit: "contain", display: "block", pointerEvents: "none",
    });
    if (clipped) el.style.clipPath = "inset(0 50% 0 0)";
    return el;
  }

  const layerBottom = makeVideo(v2, false);  // After  – bottom, full
  const layerTop    = makeVideo(v1, true);   // Before – top, clipped
  showVideo1 = !!layerTop;
  showVideo2 = !!layerBottom;

  if (layerBottom) frame.appendChild(layerBottom);
  if (layerTop)    frame.appendChild(layerTop);

  const allVideos = [layerBottom, layerTop].filter(Boolean);
  const master = layerBottom || layerTop;
  const slave  = master === layerBottom ? layerTop : null;

  function clampTime(video, t) {
    const duration = Number.isFinite(video.duration) ? video.duration : t;
    return Math.max(0, Math.min(t, duration || 0));
  }

  function alignSlave(t) {
    if (!slave) return;
    const target = clampTime(slave, t);
    if (Math.abs(slave.currentTime - target) > 0.001) slave.currentTime = target;
  }

  function driftThreshold() {
    const known = [rate1, rate2].filter(f => f > 0);
    const slower = known.length ? Math.min(...known) : 24;
    return 0.5 / slower;
  }

  function snapIfDrifted() {
    if (!master || !slave) return;
    if (Math.abs(slave.currentTime - master.currentTime) > driftThreshold()) {
      alignSlave(master.currentTime);
    }
  }

  // Sync playback on clip time
  function syncVideos(masterEl, slaveEl) {
    if (!slaveEl) return;
    masterEl.addEventListener("play",   () => { alignSlave(masterEl.currentTime); slaveEl.play().catch(() => {}); });
    masterEl.addEventListener("pause",  () => { slaveEl.pause(); alignSlave(masterEl.currentTime); });
    masterEl.addEventListener("seeked", () => { alignSlave(masterEl.currentTime); });
  }
  if (master && slave) syncVideos(master, slave);

  // Notify extension of video natural size so it can set the initial node height
  const anyVideo = layerBottom || layerTop;
  if (anyVideo) {
    anyVideo.addEventListener("loadedmetadata", () => {
      onSizeReady && onSizeReady(anyVideo.videoWidth, anyVideo.videoHeight);
    }, { once: true });
  }

  // ── Divider line ──────────────────────────────────────────────────────────
  const line = document.createElement("div");
  Object.assign(line.style, {
    position: "absolute", top: "0", bottom: "0", left: "50%",
    width: "2px", background: "rgba(255,255,255,0.9)",
    transform: "translateX(-50%)", pointerEvents: "none",
    zIndex: "10", boxShadow: "0 0 8px rgba(0,0,0,0.7)",
  });
  frame.appendChild(line);

  // ── Handle ────────────────────────────────────────────────────────────────
  const handle = document.createElement("div");
  Object.assign(handle.style, {
    position: "absolute", top: "50%", left: "50%",
    transform: "translate(-50%, -50%)",
    width: "36px", height: "36px", borderRadius: "50%",
    background: "rgba(255,255,255,0.97)", border: "2px solid rgba(0,0,0,0.2)",
    display: "flex", alignItems: "center", justifyContent: "center",
    zIndex: "11", boxShadow: "0 2px 10px rgba(0,0,0,0.5)",
    fontSize: "14px", color: "#333", pointerEvents: "none",
  });
  handle.textContent = "⇔";
  frame.appendChild(handle);

  // ── Compare-slider drag ───────────────────────────────────────────────────
  let dragging  = false;
  let sliderPct = 0.5;
  let sliderHidden = false;

  function bothVisible() {
    return !!(showVideo1 && showVideo2 && layerTop && layerBottom);
  }

  function sliderActive() {
    return bothVisible() && !sliderHidden;
  }

  function applyClip() {
    if (!layerTop) return;
    if (!bothVisible()) {
      layerTop.style.clipPath = "none";
      return;
    }
    layerTop.style.clipPath = `inset(0 ${((1 - sliderPct) * 100).toFixed(2)}% 0 0)`;
  }

  function applySliderVisual() {
    const p = (sliderPct * 100).toFixed(2) + "%";
    line.style.left   = p;
    handle.style.left = p;
    applyClip();
  }

  function applySlider(clientX) {
    if (!sliderActive()) return;
    const rect = frame.getBoundingClientRect();
    if (rect.width <= 0) return;
    sliderPct = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    applySliderVisual();
  }

  stage.addEventListener("mousedown", e => {
    if (!sliderActive()) return;
    dragging = true;
    handle.style.transform = "translate(-50%, -50%) scale(1.18)";
    applySlider(e.clientX); applyMute(); e.preventDefault();
  });
  window.addEventListener("mousemove", e => { if (dragging) { applySlider(e.clientX); applyMute(); } });
  window.addEventListener("mouseup",   () => {
    if (!dragging) return;
    dragging = false;
    handle.style.transform = "translate(-50%, -50%) scale(1)";
  });
  stage.addEventListener("touchstart", e => {
    if (!sliderActive()) return;
    dragging = true; applySlider(e.touches[0].clientX); applyMute(); e.preventDefault();
  }, { passive: false });
  window.addEventListener("touchmove", e => { if (dragging) { applySlider(e.touches[0].clientX); applyMute(); } });
  window.addEventListener("touchend",  () => { dragging = false; });

  const stageResizeObs = new ResizeObserver(() => { layoutFrame(); });
  stageResizeObs.observe(stage);
  allVideos.forEach(v => v.addEventListener("loadedmetadata", layoutFrame));

  // ── Labels ────────────────────────────────────────────────────────────────
  function makeLabel(text, side, color) {
    const el = document.createElement("div");
    Object.assign(el.style, {
      position: "absolute", top: "8px", [side]: "10px",
      background: "rgba(0,0,0,0.65)", color, fontSize: "10px",
      letterSpacing: "0.1em", textTransform: "uppercase",
      padding: "3px 8px", borderRadius: "3px", zIndex: "12",
      pointerEvents: "none", border: `1px solid ${color}55`,
    });
    el.textContent = text;
    return el;
  }
  function formatResolution(video) {
    const width = video && video.videoWidth;
    const height = video && video.videoHeight;
    if (!(width > 0) || !(height > 0)) return "";
    return `${width}×${height}`;
  }
  function labelText(vd, fps, video) {
    const parts = [vd.label];
    const rate = formatFps(fps);
    if (rate) parts.push(rate);
    const resolution = formatResolution(video);
    if (resolution) parts.push(resolution);
    return parts.join(" · ");
  }
  const label1 = v1 ? makeLabel(labelText(v1, rate1, layerTop), "left",  "#4af") : null;
  const label2 = v2 ? makeLabel(labelText(v2, rate2, layerBottom), "right", "#fa4") : null;
  if (label1) stage.appendChild(label1);
  if (label2) stage.appendChild(label2);
  function refreshLabels() {
    if (label1) {
      label1.textContent = labelText(v1, rate1, layerTop);
      label1.style.display = showVideo1 && !chromeIdleHidden ? "block" : "none";
    }
    if (label2) {
      label2.textContent = labelText(v2, rate2, layerBottom);
      label2.style.display = showVideo2 && !chromeIdleHidden ? "block" : "none";
    }
  }
  allVideos.forEach(v => v.addEventListener("loadedmetadata", refreshLabels));

  // ── Bottom chrome ─────────────────────────────────────────────────────────
  // flex: 0 0 auto — fixed, never shrinks, always at the bottom of the flex column
  const chrome = document.createElement("div");
  Object.assign(chrome.style, {
    flex:          "0 0 auto",
    display:       "flex",
    flexDirection: "column",
    background:    "#0d0d0d",
    borderTop:     "1px solid #1a1a1a",
  });
  root.appendChild(chrome);

  // ── Timeline ──────────────────────────────────────────────────────────────
  const tlWrap = document.createElement("div");
  Object.assign(tlWrap.style, {
    position:     "relative",
    width:        "100%",
    height:       "36px",
    flexShrink:   "0",
    background:   "#111",
    cursor:       "pointer",
    boxSizing:    "border-box",
    borderBottom: "1px solid #1a1a1a",
    overflow:     "hidden",
  });
  chrome.appendChild(tlWrap);

  // Progress fill
  const tlFill = document.createElement("div");
  Object.assign(tlFill.style, {
    position: "absolute", left: "0", top: "0", bottom: "0",
    width: "0%",
    background: "linear-gradient(90deg, #1a3a5c 0%, #2a6096 100%)",
    pointerEvents: "none", zIndex: "1",
  });
  tlWrap.appendChild(tlFill);

  // Tick canvas
  const tickCanvas = document.createElement("canvas");
  tickCanvas.height = 36;
  Object.assign(tickCanvas.style, {
    position: "absolute", left: "0", top: "0",
    width: "100%", height: "100%",
    pointerEvents: "none", zIndex: "2",
  });
  tlWrap.appendChild(tickCanvas);

  // Needle
  const needle = document.createElement("div");
  Object.assign(needle.style, {
    position: "absolute", top: "0", bottom: "0", left: "0%",
    width: "2px", background: "#4af",
    transform: "translateX(-50%)", pointerEvents: "none",
    zIndex: "4", boxShadow: "0 0 4px #4af8",
  });
  tlWrap.appendChild(needle);

  // Diamond knob
  const knob = document.createElement("div");
  Object.assign(knob.style, {
    position: "absolute", top: "50%", left: "0%",
    transform: "translate(-50%, -50%) rotate(45deg)",
    width: "8px", height: "8px",
    background: "#4af", pointerEvents: "none",
    zIndex: "5", boxShadow: "0 0 6px #4af",
  });
  tlWrap.appendChild(knob);

  // Frame counter badge
  const frameLabel = document.createElement("div");
  Object.assign(frameLabel.style, {
    position: "absolute", right: "6px", top: "50%",
    transform: "translateY(-50%)",
    fontSize: "9px", color: "#778",
    fontVariantNumeric: "tabular-nums",
    pointerEvents: "none", zIndex: "6",
    background: "#111d", padding: "1px 4px", borderRadius: "3px",
  });
  frameLabel.textContent = "t 0:00.0";
  tlWrap.appendChild(frameLabel);

  let _duration = 0;
  let playing = false;
  let wantPlay = true;
  let hovered = false;
  let looping = false;

  function sideDuration(video) {
    return video && Number.isFinite(video.duration) ? video.duration : 0;
  }

  function refreshDuration() {
    const d1 = sideDuration(layerTop);
    const d2 = sideDuration(layerBottom);
    _duration = Math.max(d1, d2, 0);
  }

  function durationsDiffer() {
    const d1 = sideDuration(layerTop);
    const d2 = sideDuration(layerBottom);
    if (!d1 || !d2) return false;
    const known = [rate1, rate2].filter(f => f > 0);
    const slower = known.length ? Math.min(...known) : 24;
    return Math.abs(d1 - d2) > (2 / slower);
  }

  function drawTicks(width) {
    tickCanvas.width = Math.max(1, Math.round(width));
    const ctx = tickCanvas.getContext("2d");
    ctx.clearRect(0, 0, tickCanvas.width, 36);
    if (!_duration || width < 10) return;

    const pxPerSec   = width / _duration;
    const candidates = [1, 2, 5, 10, 15, 30, 60, 120, 300];
    const interval   = candidates.find(c => c * pxPerSec >= 50) ?? 300;
    const minor      = interval / 5;

    ctx.font      = "8px monospace";
    ctx.textAlign = "center";

    for (let t = 0; t <= _duration + minor * 0.5; t += minor) {
      const x       = (t / _duration) * width;
      const isMajor = (Math.round(t / minor) % 5) === 0;
      ctx.globalAlpha = isMajor ? 0.45 : 0.18;
      ctx.strokeStyle = "#8af";
      ctx.lineWidth   = 1;
      ctx.beginPath();
      ctx.moveTo(x, isMajor ? 4 : 20);
      ctx.lineTo(x, 36);
      ctx.stroke();
      if (isMajor && t > minor * 0.5) {
        ctx.globalAlpha = 0.55;
        ctx.fillStyle   = "#6af";
        const mins = Math.floor(t / 60), secs = Math.floor(t % 60);
        ctx.fillText(`${mins}:${String(secs).padStart(2, "0")}`, x, 13);
      }
    }
  }

  const tlResizeObs = new ResizeObserver(entries => {
    const w = entries[0].contentRect.width;
    if (w > 0) drawTicks(w);
  });
  tlResizeObs.observe(tlWrap);

  function framePart(prefix, video, fps) {
    if (!video) return "";
    const duration = sideDuration(video);
    if (!(fps > 0) || !duration) return "";
    const total = Math.max(0, Math.round(duration * fps));
    const frame = Math.max(0, Math.min(total, Math.round(video.currentTime * fps)));
    return `${prefix} ${frame}/${total}`;
  }

  const fmt = s => isFinite(s)
    ? `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`
    : "0:00.0";

  function updateTimeline(t) {
    if (!_duration) return;
    const pct    = Math.min(t / _duration, 1);
    const pctStr = (pct * 100).toFixed(3) + "%";
    tlFill.style.width = pctStr;
    needle.style.left  = pctStr;
    knob.style.left    = pctStr;
    const parts = [`t ${fmt(t)}`];
    const left  = framePart("B", layerTop, rate1);
    const right = framePart("R", layerBottom, rate2);
    if (left) parts.push(left);
    if (right) parts.push(right);
    if (!left && !right) parts.push("f —");
    frameLabel.textContent = parts.join("   ");
  }

  function seekAll(t) {
    allVideos.forEach(v => { v.currentTime = clampTime(v, t); });
    updateTimeline(t);
  }

  function syncPlayButton() {
    ppBtn.textContent = playing ? "⏸" : "▶";
  }

  function applyPlayback() {
    playing = hovered && wantPlay;
    syncPlayButton();
    if (playing) {
      allVideos.forEach(v => v.play().catch(() => {}));
    } else {
      allVideos.forEach(v => v.pause());
      if (master) alignSlave(master.currentTime);
    }
  }

  function restartBoth() {
    looping = true;
    wantPlay = true;
    allVideos.forEach(v => { v.currentTime = 0; });
    updateTimeline(0);
    applyPlayback();
    looping = false;
  }

  function pauseBothAtEnd() {
    wantPlay = false;
    applyPlayback();
    if (master) updateTimeline(Math.min(master.currentTime, _duration || master.currentTime));
  }

  // Timeline seek drag
  let tlDragging = false;
  function seekFromEvent(clientX) {
    const rect = tlWrap.getBoundingClientRect();
    const pct  = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    seekAll(pct * _duration);
  }

  tlWrap.addEventListener("mousedown", e => {
    tlDragging = true; seekFromEvent(e.clientX); e.stopPropagation(); e.preventDefault();
  });
  window.addEventListener("mousemove", e => { if (tlDragging) seekFromEvent(e.clientX); });
  window.addEventListener("mouseup",   () => { tlDragging = false; });
  tlWrap.addEventListener("touchstart", e => {
    tlDragging = true; seekFromEvent(e.touches[0].clientX); e.stopPropagation(); e.preventDefault();
  }, { passive: false });
  window.addEventListener("touchmove",  e => { if (tlDragging) seekFromEvent(e.touches[0].clientX); });
  window.addEventListener("touchend",   () => { tlDragging = false; });

  // ── Controls bar ──────────────────────────────────────────────────────────
  let globalMuted = true;

  const bar = document.createElement("div");
  Object.assign(bar.style, {
    display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap",
    padding: "5px 10px", flexShrink: "0",
    background: "#111", borderBottom: "1px solid #1a1a1a",
    boxSizing: "border-box", width: "100%",
  });
  chrome.appendChild(bar);

  function btn(icon, title) {
    const b = document.createElement("button");
    b.textContent = icon; b.title = title;
    Object.assign(b.style, {
      background: "#1e1e1e", color: "#ccc", border: "1px solid #2e2e2e",
      borderRadius: "5px", cursor: "pointer", fontSize: "14px",
      padding: "4px 10px", lineHeight: "1.5", transition: "background 0.1s",
      flexShrink: "0",
    });
    b.onmouseenter = () => { b.style.background = "#2a2a2a"; };
    b.onmouseleave = () => { b.style.background = "#1e1e1e"; };
    return b;
  }

  const ppBtn = btn("▶", "Play / Pause");
  function togglePlayPause() {
    wantPlay = !wantPlay;
    if (wantPlay && hovered && master) {
      seekAll(master.currentTime >= (_duration - 0.05) ? 0 : master.currentTime);
    }
    applyPlayback();
  }
  ppBtn.onclick = () => { togglePlayPause(); };

  const rstBtn = btn("⟳", "Restart");
  rstBtn.onclick = () => { restartBoth(); };

  function applyMute() {
    if (globalMuted) {
      allVideos.forEach(v => { v.muted = true; });
      return;
    }
    if (showVideo1 && !showVideo2) {
      if (layerTop) layerTop.muted = false;
      if (layerBottom) layerBottom.muted = true;
      return;
    }
    if (showVideo2 && !showVideo1) {
      if (layerBottom) layerBottom.muted = false;
      if (layerTop) layerTop.muted = true;
      return;
    }
    if (layerBottom) layerBottom.muted = sliderPct >= 0.5;
    if (layerTop)    layerTop.muted    = sliderPct <  0.5;
  }

  const mutBtn = btn("🔇", "Toggle audio");
  mutBtn.onclick = () => {
    globalMuted = !globalMuted;
    mutBtn.textContent = globalMuted ? "🔇" : "🔊";
    mutBtn.style.color = globalMuted ? "#ccc" : "#4af";
    applyMute();
  };

  const volSlider = document.createElement("input");
  volSlider.type = "range"; volSlider.min = "0"; volSlider.max = "1";
  volSlider.step = "0.02"; volSlider.value = "1";
  Object.assign(volSlider.style, { width: "64px", accentColor: "#4af", cursor: "pointer", flexShrink: "0" });
  volSlider.oninput = () => { const v = parseFloat(volSlider.value); allVideos.forEach(el => { el.volume = v; }); };

  const time = document.createElement("span");
  Object.assign(time.style, {
    marginLeft: "auto", fontSize: "9px", color: "#555",
    fontVariantNumeric: "tabular-nums", flexShrink: "0",
  });

  function setToggleStyle(button, enabled) {
    button.dataset.enabled = enabled ? "1" : "0";
    button.style.background = enabled ? "#1a3a5c" : "#1e1e1e";
    button.style.color = enabled ? "#4af" : "#888";
    button.style.borderColor = enabled ? "#4af" : "#2e2e2e";
    button.onmouseenter = () => { button.style.background = enabled ? "#24507a" : "#2a2a2a"; };
    button.onmouseleave = () => { button.style.background = enabled ? "#1a3a5c" : "#1e1e1e"; };
  }

  function applyView() {
    if (layerTop) layerTop.style.display = showVideo1 ? "block" : "none";
    if (layerBottom) layerBottom.style.display = showVideo2 ? "block" : "none";
    const showSlider = sliderActive() && !chromeIdleHidden;
    line.style.display = showSlider ? "block" : "none";
    handle.style.display = showSlider ? "flex" : "none";
    stage.style.cursor = showSlider ? "col-resize" : "default";
    applyClip();
    applyMute();
    layoutFrame();
    refreshLabels();
    setToggleStyle(v1Btn, showVideo1);
    setToggleStyle(v2Btn, showVideo2);
    setToggleStyle(hideBtn, sliderActive());
  }

  const v1Btn = btn("1", "Show video 1");
  v1Btn.onclick = () => {
    if (showVideo1 && !(showVideo2 && layerBottom)) return;
    showVideo1 = !showVideo1;
    applyView();
  };

  const v2Btn = btn("2", "Show video 2");
  v2Btn.onclick = () => {
    if (showVideo2 && !(showVideo1 && layerTop)) return;
    showVideo2 = !showVideo2;
    applyView();
  };

  const hideBtn = btn("⇔", "Hide compare slider");
  hideBtn.onclick = () => {
    sliderHidden = !sliderHidden;
    hideBtn.title = sliderHidden ? "Show compare slider" : "Hide compare slider";
    applyView();
  };

  const fsBtn = btn("⛶", "Full screen");
  let overlayActive = false;
  let overlayParent = null;
  let overlayNext = null;
  let chromeIdleHidden = false;
  let chromeIdleTimer = null;

  function nativeFullscreenElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  function isPreviewFullscreen() {
    return overlayActive || nativeFullscreenElement() === root;
  }

  function clearChromeIdleTimer() {
    if (chromeIdleTimer) {
      clearTimeout(chromeIdleTimer);
      chromeIdleTimer = null;
    }
  }

  function applyChromeIdle() {
    chrome.style.display = chromeIdleHidden ? "none" : "flex";
    applyView();
    layoutFrame();
  }

  function scheduleChromeIdleHide() {
    clearChromeIdleTimer();
    if (!isPreviewFullscreen()) return;
    chromeIdleTimer = setTimeout(() => {
      chromeIdleTimer = null;
      if (!isPreviewFullscreen()) return;
      chromeIdleHidden = true;
      applyChromeIdle();
    }, 3000);
  }

  function showFullscreenChrome() {
    if (!isPreviewFullscreen()) return;
    if (chromeIdleHidden) {
      chromeIdleHidden = false;
      applyChromeIdle();
    }
    scheduleChromeIdleHide();
  }

  function startFullscreenChromeIdle() {
    chromeIdleHidden = false;
    applyChromeIdle();
    scheduleChromeIdleHide();
  }

  function stopFullscreenChromeIdle() {
    clearChromeIdleTimer();
    if (!chromeIdleHidden) return;
    chromeIdleHidden = false;
    applyChromeIdle();
  }

  function refreshFullscreenLayout() {
    layoutFrame();
    drawTicks(tlWrap.offsetWidth || 400);
    if (master) updateTimeline(master.currentTime);
    if (root.matches(":hover")) {
      hovered = true;
      applyPlayback();
    }
  }

  function syncFullscreenButton() {
    const on = isPreviewFullscreen();
    fsBtn.title = on ? "Exit full screen" : "Full screen";
    setToggleStyle(fsBtn, on);
  }

  function enterOverlay() {
    if (overlayActive) return;
    overlayParent = root.parentNode;
    overlayNext = root.nextSibling;
    overlayActive = true;
    document.body.appendChild(root);
    Object.assign(root.style, {
      position: "fixed",
      left: "0",
      top: "0",
      width: "100vw",
      height: "100vh",
      zIndex: "100000",
      borderRadius: "0",
    });
    syncFullscreenButton();
    startFullscreenChromeIdle();
    requestAnimationFrame(refreshFullscreenLayout);
  }

  function exitOverlay() {
    if (!overlayActive) return;
    overlayActive = false;
    if (overlayParent) overlayParent.insertBefore(root, overlayNext);
    overlayParent = null;
    overlayNext = null;
    Object.assign(root.style, {
      position: "",
      left: "",
      top: "",
      width: "100%",
      height: "100%",
      zIndex: "",
      borderRadius: "6px",
    });
    syncFullscreenButton();
    stopFullscreenChromeIdle();
    requestAnimationFrame(refreshFullscreenLayout);
  }

  function exitFullscreen() {
    if (overlayActive) {
      exitOverlay();
      return;
    }
    if (nativeFullscreenElement() !== root) return;
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    if (exit) Promise.resolve(exit.call(document)).catch(() => {});
  }

  function enterFullscreen() {
    const req = root.requestFullscreen || root.webkitRequestFullscreen;
    if (!req) {
      enterOverlay();
      return;
    }
    Promise.resolve(req.call(root)).then(() => {
      syncFullscreenButton();
      startFullscreenChromeIdle();
      requestAnimationFrame(refreshFullscreenLayout);
    }).catch(() => enterOverlay());
  }

  fsBtn.onclick = () => {
    if (isPreviewFullscreen()) exitFullscreen();
    else enterFullscreen();
  };

  function onFullscreenChange() {
    if (nativeFullscreenElement() === root) {
      root.style.borderRadius = "0";
      root.style.width = "100%";
      root.style.height = "100%";
      startFullscreenChromeIdle();
    } else if (!overlayActive) {
      root.style.borderRadius = "6px";
      root.style.width = "100%";
      root.style.height = "100%";
      stopFullscreenChromeIdle();
    }
    syncFullscreenButton();
    requestAnimationFrame(refreshFullscreenLayout);
  }

  function onFullscreenKey(e) {
    if (e.key !== "Escape" || !isPreviewFullscreen()) return;
    exitFullscreen();
  }

  function previewOwnsSpace() {
    return hovered || root.matches(":hover") || root.contains(document.activeElement);
  }

  function onPreviewSpace(e) {
    if (e.code !== "Space" && e.key !== " ") return;
    if (!previewOwnsSpace()) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.type === "keydown" && !e.repeat) togglePlayPause();
  }

  document.addEventListener("fullscreenchange", onFullscreenChange);
  document.addEventListener("webkitfullscreenchange", onFullscreenChange);
  document.addEventListener("keydown", onFullscreenKey);
  document.addEventListener("keydown", onPreviewSpace, true);
  document.addEventListener("keyup", onPreviewSpace, true);
  root.addEventListener("mousemove", showFullscreenChrome);
  root.addEventListener("mousedown", () => { root.focus({ preventScroll: true }); });

  root._dvpCleanup = () => {
    document.removeEventListener("fullscreenchange", onFullscreenChange);
    document.removeEventListener("webkitfullscreenchange", onFullscreenChange);
    document.removeEventListener("keydown", onFullscreenKey);
    document.removeEventListener("keydown", onPreviewSpace, true);
    document.removeEventListener("keyup", onPreviewSpace, true);
    root.removeEventListener("mousemove", showFullscreenChrome);
    stopFullscreenChromeIdle();
    if (overlayActive) exitOverlay();
    else if (nativeFullscreenElement() === root) exitFullscreen();
  };

  setToggleStyle(v1Btn, true);
  setToggleStyle(v2Btn, true);
  setToggleStyle(hideBtn, true);
  syncFullscreenButton();

  bar.append(ppBtn, rstBtn, mutBtn, volSlider, v1Btn, v2Btn, hideBtn, fsBtn, time);
  applyView();

  // ── Hint ──────────────────────────────────────────────────────────────────
  const hint = document.createElement("div");
  Object.assign(hint.style, {
    textAlign: "center", fontSize: "9px", color: "#333",
    padding: "2px 0", background: "#0d0d0d",
    letterSpacing: "0.08em", flexShrink: "0",
  });
  hint.textContent = "drag ⇔ to compare  •  click timeline to seek  •  🔇 to enable audio";
  chrome.appendChild(hint);

  // Wheel is left unhandled so ComfyUI can zoom the canvas over this node.
  root.addEventListener("mouseenter", () => {
    hovered = true;
    applyPlayback();
  });
  root.addEventListener("mouseleave", () => {
    hovered = false;
    applyPlayback();
  });

  function updateTimeReadout() {
    if (!master) return;
    if (durationsDiffer()) {
      time.textContent = `${fmt(master.currentTime)} / ${fmt(sideDuration(layerTop))} · ${fmt(sideDuration(layerBottom))}`;
    } else {
      time.textContent = `${fmt(master.currentTime)} / ${fmt(_duration || master.duration)}`;
    }
  }

  // ── Master video wiring ───────────────────────────────────────────────────
  function onMeta() {
    refreshDuration();
    drawTicks(tlWrap.offsetWidth || 400);
    updateTimeline(master ? master.currentTime : 0);
    updateTimeReadout();
  }
  allVideos.forEach(v => v.addEventListener("loadedmetadata", onMeta));

  if (master) {
    master.ontimeupdate = () => {
      if (!looping) snapIfDrifted();
      updateTimeReadout();
      if (!tlDragging) updateTimeline(master.currentTime);
      if (loop && playing && _duration && master.currentTime >= _duration - 0.04) {
        restartBoth();
      }
    };
    master.addEventListener("seeked", () => { updateTimeline(master.currentTime); });
    master.addEventListener("ended",  () => {
      if (looping) return;
      if (loop) restartBoth();
      else pauseBothAtEnd();
    });
  }
  if (slave) {
    slave.addEventListener("ended", () => {
      if (looping || !loop || !master) return;
      if (master.ended || master.currentTime >= (_duration - 0.04)) restartBoth();
    });
  }

  return root;
}

// ── Extension ─────────────────────────────────────────────────────────────────

app.registerExtension({
  name: "DualVideoPreview",

  async nodeCreated(node) {
    if (node.comfyClass !== "DualVideoPreview") return;

    hideLegacyFpsWidget(node);

    // Create the container once and add it as a DOM widget.
    // No computeSize override — ComfyUI owns the height entirely.
    // The container uses height:100% so the inner flex column fills it exactly.
    const container = document.createElement("div");
    Object.assign(container.style, {
      width:    "100%",
      height:   "100%",
      overflow: "hidden",
      boxSizing: "border-box",
    });
    node.addDOMWidget("dvp_ui", "preview", container, { serialize: false });
    node._dvpContainer = container;

    function clearPreview() {
      const child = container._dvpWidget || container.firstElementChild;
      if (child && typeof child._dvpCleanup === "function") child._dvpCleanup();
      container._dvpWidget = null;
      container.innerHTML = "";
    }

    function showOutput(output) {
      const videos = output?.dual_videos;
      const loop   = output?.loop?.[0] ?? (output?.loop === false ? false : true);
      if (!videos?.length) return;

      const legacy = widgetFps(node, "fps", 24);
      const fps1   = widgetFps(node, "fps_1", legacy);
      const fps2   = widgetFps(node, "fps_2", legacy);
      const widget = buildSliderWidget(videos, loop, fps1, fps2, null);

      clearPreview();
      container._dvpWidget = widget;
      container.appendChild(widget);
      if (widget.matches(":hover")) {
        widget.dispatchEvent(new MouseEvent("mouseenter"));
      }
    }

    node._dvpShowOutput = showOutput;
    node._dvpRestoreGen = 0;

    node._dvpRestorePreview = async function(preferred) {
      const gen = ++node._dvpRestoreGen;
      const source = preferred
        || outputForNode(app.nodeOutputs, node)
        || node.properties?.dvp_preview
        || await historyOutputForNode(node);
      if (gen !== node._dvpRestoreGen) return;
      const payload = previewPayload(source);
      if (!payload?.dual_videos?.length) return;
      const videos = await existingVideos(payload.dual_videos);
      if (gen !== node._dvpRestoreGen || !videos.length) return;
      rememberPreview(node, { dual_videos: videos, loop: payload.loop });
      showOutput({ dual_videos: videos, loop: payload.loop });
    };

    function showProgress() {
      node._dvpRestoreGen += 1;
      clearPreview();
      const panel = document.createElement("div");
      Object.assign(panel.style, {
        height: "100%", display: "flex", flexDirection: "column",
        justifyContent: "center", gap: "18px", padding: "24px",
        boxSizing: "border-box", background: "#111", color: "#ddd",
        fontFamily: "monospace",
      });
      for (let slot = 1; slot <= 2; slot++) {
        const row = document.createElement("div");
        const label = document.createElement("div");
        label.textContent = `Video ${slot}: waiting…`;
        label.style.marginBottom = "6px";
        const track = document.createElement("div");
        Object.assign(track.style, { height: "8px", borderRadius: "4px", background: "#333", overflow: "hidden" });
        const bar = document.createElement("div");
        Object.assign(bar.style, { width: "0%", height: "100%", background: "#58a6ff", transition: "width .15s" });
        track.appendChild(bar);
        row.append(label, track);
        panel.appendChild(row);
        node[`_dvpProgress${slot}`] = { label, bar };
      }
      container.appendChild(panel);
    }

    api.addEventListener("executing", (event) => {
      if (String(event.detail) === String(node.id)) showProgress();
    });

    api.addEventListener("dvp_progress", (event) => {
      const data = event.detail;
      if (!data || String(data.node) !== String(node.id)) return;
      const progress = node[`_dvpProgress${data.slot}`];
      if (!progress) return;
      const percent = data.max > 0 ? Math.min(100, data.value / data.max * 100) : 0;
      progress.label.textContent = data.text || `Video ${data.slot}: ${Math.round(percent)}%`;
      progress.bar.style.width = `${percent}%`;
    });

    const prevRemoved = node.onRemoved;
    node.onRemoved = function() {
      clearPreview();
      if (prevRemoved) prevRemoved.apply(this, arguments);
    };

    node.onExecuted = function(output) {
      node._dvpRestoreGen += 1;
      rememberPreview(this, output);
      showOutput(output);
    };

    node._dvpRestorePreview();
  },

  loadedGraphNode(node) {
    if (node.comfyClass !== "DualVideoPreview") return;
    migrateLegacyFps(node, node.widgets_values);
    hideLegacyFpsWidget(node);
    node._dvpRestorePreview?.();
  },

  onNodeOutputsUpdated(outputs) {
    for (const node of app.graph?._nodes || []) {
      if (node.comfyClass !== "DualVideoPreview") continue;
      const output = outputForNode(outputs, node);
      if (!output?.dual_videos?.length) continue;
      rememberPreview(node, output);
      node._dvpRestorePreview?.(output);
    }
  },
});
