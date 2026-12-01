// 模块 2：统一训练台视图（同一引擎驱动：艺术直播视图 / 极客数据视图 / 极简盲测视图 + Ghost 影子竞速）
import { $, appState, MODE_META, toDb, fmtMMSS, toast } from "./state.js";
import { audioEngine } from "./audio.js";
import {
  engine, onEngineUpdate, startTraining, stopTraining,
  resetSeed, setTheme, setGhostEnabled, requestGhostSession, selectBestGhost
} from "./engine.js";
import { THEMES, renderBotanyScene, growPlantStep, spawnPlantBlossom } from "./botany.js";

const ui = {
  viewMode: "art", // "art" | "data" | "blind"
  aspect: "16:9",
  showHud: true,
  pureMode: false,
  demoMode: false,
  windPhase: 0,
  windStrength: 0.2,
  calmVisual: 0.2,
  rootAf7: new Float32Array(240),
  rootAf8: new Float32Array(240),
  sparkAlpha: []
};

let artCanvas = null;
let orbCanvas = null;
let trendChart = null;
const particles = Array.from({ length: 26 }, (_, i) => ({
  angle: (i / 26) * Math.PI * 2, radius: 52 + Math.random() * 56,
  speed: 0.004 + Math.random() * 0.007, size: 1.5 + Math.random() * 2.4
}));

export function pushTrainWave(a7, a8) {
  const n = Math.min(a7.length, a8.length);
  if (n <= 0) return;
  const cap = ui.rootAf7.length;
  if (n >= cap) {
    ui.rootAf7.set(a7.slice(n - cap));
    ui.rootAf8.set(a8.slice(n - cap));
  } else {
    ui.rootAf7.copyWithin(0, n);
    ui.rootAf8.copyWithin(0, n);
    ui.rootAf7.set(a7, cap - n);
    ui.rootAf8.set(a8, cap - n);
  }
}

export function populateGhostOptions(sessions) {
  const sel = $("selGhostTarget");
  if (!sel) return;
  const prev = sel.value;
  sel.innerHTML = "";
  const best = selectBestGhost(sessions);

  const optAuto = document.createElement("option");
  optAuto.value = "auto_best";
  optAuto.textContent = best
    ? `★ 历史最佳 (${(best.timestamp || best.id).slice(5, 16)} · α ${best.training_alpha_abs}µV²)`
    : "★ 历史最佳（暂无历史记录）";
  sel.appendChild(optAuto);

  (sessions || []).slice().reverse().forEach((s) => {
    const o = document.createElement("option");
    o.value = s.id;
    o.textContent = `${(s.timestamp || s.id).slice(5, 16)} · ${s.training_mode_name || "训练"} · α ${s.training_alpha_abs ?? "--"}µV²`;
    sel.appendChild(o);
  });

  if (prev && Array.from(sel.options).some((o) => o.value === prev)) {
    sel.value = prev;
  } else {
    sel.value = "auto_best";
  }

  // 默认自动加载历史最佳影子（如果已开启影子开关）
  if (engine.ghostEnabled) {
    const targetId = sel.value === "auto_best" ? (best ? best.id : null) : sel.value;
    if (targetId && (!engine.ghostSession || engine.ghostSession.summary.id !== targetId)) {
      requestGhostSession(targetId);
    }
  }
}

export function setGhostTargetFromForest(sessionId) {
  $("chkGhostEnabled").checked = true;
  setGhostEnabled(true);
  const sel = $("selGhostTarget");
  if (sel && Array.from(sel.options).some((o) => o.value === sessionId)) {
    sel.value = sessionId;
  }
  requestGhostSession(sessionId);
  toast("已将该次历史记录设为 Ghost 影子对手！");
}

function switchViewMode(vm) {
  ui.viewMode = vm;
  ["art", "data", "blind"].forEach((k) => {
    const btn = $("btnView_" + k);
    if (btn) btn.classList.toggle("active", k === vm);
  });
  $("trainStageArt").classList.toggle("hidden", vm !== "art");
  $("trainStageData").classList.toggle("hidden", vm !== "data");
  $("trainStageBlind").classList.toggle("hidden", vm !== "blind");
  resizeTrainCanvases();
}

function selectTrainingMode(mode) {
  engine.mode = mode;
  document.querySelectorAll(".mode-card[data-mode]").forEach((el) => {
    el.classList.toggle("active", el.dataset.mode === mode);
  });
  $("expertDriftRow").classList.toggle("hidden", mode !== "expert_neg");
  audioEngine.setMode(mode);
  if (mode === "zen_blind") switchViewMode("blind");
  if (engine.phase === "idle") {
    engine.promptText = MODE_META[mode].desc;
    syncTextElements();
  }
}

function syncTextElements() {
  const phaseMap = {
    idle: ["待机就绪", "bg-slate-800 text-slate-300 border-slate-700"],
    prep: ["准备 · 5 秒闭眼", "bg-sky-500/20 text-sky-300 border-sky-500/40"],
    baseline: ["阶段 1/2 · 中位数校准", "bg-amber-500/20 text-amber-300 border-amber-500/40"],
    training: [`训练中 · ${MODE_META[engine.mode].short}`, "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"],
    finished: ["训练完成", "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"]
  };
  const [pTxt, pCls] = phaseMap[engine.phase] || phaseMap.idle;
  $("nfbPhaseBadge").textContent = pTxt;
  $("nfbPhaseBadge").className = `px-2.5 py-0.5 rounded-full text-xs font-medium border ${pCls}`;
  $("nfbTimer").textContent = engine.timerText;
  $("nfbPrompt").textContent = engine.promptText;
  $("blindPrompt").textContent = engine.promptText;
  $("blindTimer").textContent = engine.timerText;

  if (engine.livePlant) {
    const sp = engine.livePlant.species;
    $("artSpeciesInfo").textContent = `${sp.cn} · ${sp.latin} · ${engine.plantDna.specimen_code}`;
  }

  // Ghost 状态徽章
  const gBadge = $("ghostStatusBadge");
  if (!engine.ghostEnabled || !engine.ghostSession) {
    gBadge.textContent = engine.ghostEnabled ? "影子: 暂无历史记录" : "影子: 已关闭";
    gBadge.className = "px-2 py-0.5 rounded-md bg-slate-900 text-slate-400 border border-slate-700 font-mono text-[11px]";
  } else if (engine.phase === "training" && engine.ghostAlphaDb !== null) {
    const d = engine.ghostDeltaDb;
    gBadge.textContent = d >= 0 ? `领先影子 +${d.toFixed(1)} dB` : `落后影子 ${d.toFixed(1)} dB`;
    gBadge.className = d >= 0
      ? "px-2 py-0.5 rounded-md bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 font-mono text-[11px]"
      : "px-2 py-0.5 rounded-md bg-amber-500/20 text-amber-300 border border-amber-500/40 font-mono text-[11px]";
  } else {
    const gs = engine.ghostSession.summary;
    gBadge.textContent = `影子就绪: ${(gs.timestamp || gs.id).slice(5, 16)} (α ${gs.training_alpha_abs}µV²)`;
    gBadge.className = "px-2 py-0.5 rounded-md bg-sky-500/15 text-sky-300 border border-sky-500/35 font-mono text-[11px]";
  }
}

function handleEngineEvent(evt, payload) {
  if (evt === "window") {
    const win = payload.win;
    const alphaAbs = engine.smoothAlphaDb !== null ? engine.smoothAlphaAbs : (win.alpha_abs || 0);
    const alphaDb = engine.smoothAlphaDb !== null ? engine.smoothAlphaDb : (win.alpha_db ?? toDb(alphaAbs));
    const alphaRel = engine.smoothAlphaRel !== null ? engine.smoothAlphaRel : (win.alpha || 0);
    const cohA = engine.smoothCoh !== null ? engine.smoothCoh : (win.coh_alpha || 0);

    ui.sparkAlpha.push(alphaDb);
    if (ui.sparkAlpha.length > 60) ui.sparkAlpha.shift();

    $("nfbAlphaAbsNow").textContent = alphaAbs.toFixed(1);
    $("nfbAlphaDbNow").textContent = alphaDb.toFixed(1);
    $("nfbAlphaRelNow").textContent = alphaRel.toFixed(1);
    $("nfbCohNow").textContent = cohA.toFixed(3);
    $("nfbCohThr").textContent = engine.cohThr.toFixed(2);
    $("nfbStressNow").textContent = String(win.stress || 0);
    $("nfbRewardRate").textContent = engine.totalValidWins > 0 ? `${(100.0 * engine.totalRewardWins / engine.totalValidWins).toFixed(0)}%` : "--%";
    $("nfbStreak").textContent = `${(engine.curStreakWins * 0.5).toFixed(1)}s`;

    if (engine.alphaMetric === "abs") {
      $("nfbAlphaThrLabel").textContent = `${engine.alphaThr.toFixed(1)} µV² (${toDb(engine.alphaThr).toFixed(1)} dB)`;
      $("barAlpha").style.width = `${Math.max(0, Math.min(100, (alphaDb / 30.0) * 100))}%`;
      $("markAlphaThr").style.left = `${Math.max(2, Math.min(98, (toDb(engine.alphaThr) / 30.0) * 100))}%`;
    } else {
      $("nfbAlphaThrLabel").textContent = `${engine.alphaThr.toFixed(1)}%`;
      $("barAlpha").style.width = `${Math.min(100, alphaRel * 1.6)}%`;
      $("markAlphaThr").style.left = `${Math.min(98, engine.alphaThr * 1.6)}%`;
    }
    $("barCoh").style.width = `${Math.min(100, cohA * 100)}%`;
    $("markCohThr").style.left = `${Math.min(98, engine.cohThr * 100)}%`;

    if (engine.phase === "training" && trendChart) {
      trendChart.data.labels = engine.trendLabels;
      trendChart.data.datasets[0].data = engine.trendAlphaDb;
      trendChart.data.datasets[1].data = engine.trendRawAlphaDb;
      trendChart.data.datasets[2].data = engine.trendGhostDb;
      trendChart.data.datasets[3].data = engine.trendCoh;
      trendChart.data.datasets[4].data = engine.trendThrDb;
      trendChart.update("none");
    }
    syncTextElements();
  } else if (evt === "phase_changed" || evt === "dna_changed" || evt === "ghost_changed" || evt === "theme_changed") {
    if (evt === "phase_changed" && payload.phase === "prep") {
      $("nfbReportCard").classList.add("hidden");
    }
    syncTextElements();
  } else if (evt === "finished") {
    const s = payload.summary;
    $("repMeta").textContent = `${s.training_mode_name} · 有效 ${fmtMMSS(s.valid_windows * 0.5)} / 总计 ${fmtMMSS(s.duration_sec)} · ${s.plant_dna?.specimen_code || ""}`;
    $("repAlphaAbsLift").textContent = `${s.alpha_abs_lift_pct >= 0 ? "+" : ""}${s.alpha_abs_lift_pct}% (${s.alpha_abs_lift_db >= 0 ? "+" : ""}${s.alpha_abs_lift_db}dB)`;
    $("repAlphaRelLift").textContent = `${s.alpha_rel_lift >= 0 ? "+" : ""}${s.alpha_rel_lift}%`;
    $("repCohLift").textContent = `${s.coh_alpha_lift >= 0 ? "+" : ""}${s.coh_alpha_lift}`;
    $("repRewardPct").textContent = `${s.reward_rate_pct}%`;
    $("repMaxStreak").textContent = `${s.max_calm_streak_sec}s`;
    $("nfbReportCard").classList.remove("hidden");
    syncTextElements();
  }
}

export function drawTrainFrames(ts) {
  // 1. 艺术直播画布
  if (artCanvas && artCanvas.offsetParent !== null) {
    if (ui.demoMode) {
      if (Math.random() < 0.25) growPlantStep(engine.livePlant, 0.88, 0.9);
      if (Math.random() < 0.045) spawnPlantBlossom(engine.livePlant, Math.random() < 0.35, true);
      if (engine.ghostEnabled && engine.ghostPlant && Math.random() < 0.20) growPlantStep(engine.ghostPlant, 0.80, 0.75);
      if (engine.livePlant.branches.length > 210) ui.demoMode = false;
    }
    const live = appState.liveNfb;
    const targetWind = ui.demoMode ? 0.22 : (0.12 + Math.min(1.0, (live.stress || 30) / 100.0) * 0.72);
    ui.windStrength += (targetWind - ui.windStrength) * 0.04;
    ui.windPhase += 0.015 + ui.windStrength * 0.02;

    renderBotanyScene(artCanvas.getContext("2d"), artCanvas.width, artCanvas.height, {
      themeId: engine.themeId,
      liveModel: engine.livePlant,
      ghostModel: engine.ghostEnabled ? engine.ghostPlant : null,
      rootAf7: ui.rootAf7,
      rootAf8: ui.rootAf8,
      sparkAlpha: ui.sparkAlpha,
      telemetry: live,
      ts,
      windPhase: ui.windPhase,
      windStrength: ui.windStrength,
      showHud: ui.showHud,
      forExport: false,
      demoWave: ui.demoMode
    });
  }

  // 2. 极客数据光球画布
  if (orbCanvas && orbCanvas.offsetParent !== null) {
    const ctx = orbCanvas.getContext("2d");
    const w = orbCanvas.width, h = orbCanvas.height;
    if (w < 10 || h < 10) return;
    ctx.clearRect(0, 0, w, h);

    const cycle = (ts / 1000.0) % 10.0;
    const breath = cycle < 4.0
      ? (0.5 - 0.5 * Math.cos(Math.PI * (cycle / 4.0)))
      : (0.5 + 0.5 * Math.cos(Math.PI * ((cycle - 4.0) / 6.0)));
    $("nfbBreathCue").textContent = cycle < 4.0 ? `4-6 呼吸：吸气 ${(4.0 - cycle).toFixed(0)}s` : `4-6 呼吸：缓呼 ${(10.0 - cycle).toFixed(0)}s`;

    ui.calmVisual += (engine.targetCalmVisual - ui.calmVisual) * 0.05;
    const cx = w / 2, cy = h / 2;
    const baseR = Math.min(w, h) * (0.20 + 0.13 * breath);
    const grad = ctx.createRadialGradient(cx, cy, baseR * 0.1, cx, cy, baseR * 1.9);
    grad.addColorStop(0, engine.isRewardNow ? `rgba(52,211,153,${0.72 + 0.25 * ui.calmVisual})` : `rgba(56,189,248,${0.48 + 0.2 * ui.calmVisual})`);
    grad.addColorStop(0.55, engine.isRewardNow ? "rgba(16,185,129,0.22)" : "rgba(99,102,241,0.16)");
    grad.addColorStop(1, "rgba(7,11,20,0)");
    ctx.fillStyle = grad;
    ctx.beginPath(); ctx.arc(cx, cy, baseR * 1.9, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = engine.isRewardNow ? "rgba(52,211,153,0.75)" : "rgba(56,189,248,0.45)";
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(cx, cy, baseR, 0, Math.PI * 2); ctx.stroke();

    particles.forEach((p) => {
      p.angle += p.speed * (0.5 + ui.calmVisual * 1.3);
      const rr = baseR + 14 + p.radius * 0.42 * (0.65 + 0.5 * breath);
      ctx.fillStyle = engine.isRewardNow ? "rgba(110,231,183,0.75)" : "rgba(125,211,252,0.45)";
      ctx.beginPath();
      ctx.arc(cx + Math.cos(p.angle) * rr, cy + Math.sin(p.angle) * rr, p.size, 0, Math.PI * 2);
      ctx.fill();
    });
  }
}

export function resizeTrainCanvases() {
  if (artCanvas && artCanvas.offsetParent !== null) {
    const wrap = $("artStageWrap");
    const maxW = wrap ? wrap.clientWidth : 900;
    let cw = maxW;
    let ch = Math.round(cw * 9 / 16);
    if (ui.aspect === "9:16") {
      ch = Math.min(window.innerHeight - 160, 720);
      cw = Math.round(ch * 9 / 16);
    } else {
      ch = Math.min(Math.round(cw * 9 / 16), Math.max(440, window.innerHeight - 240));
    }
    artCanvas.width = Math.max(320, cw);
    artCanvas.height = Math.max(320, ch);
    artCanvas.style.width = `${artCanvas.width}px`;
    artCanvas.style.height = `${artCanvas.height}px`;
  }
  if (orbCanvas && orbCanvas.offsetParent !== null) {
    const r = orbCanvas.parentElement.getBoundingClientRect();
    if (r.width > 10 && r.height > 10) {
      orbCanvas.width = Math.floor(r.width);
      orbCanvas.height = Math.floor(r.height);
    }
  }
}

function togglePureBroadcast(force) {
  ui.pureMode = force !== undefined ? force : !ui.pureMode;
  ["appHeader", "trainModeRow", "trainControlBar", "artToolbar"].forEach((id) => {
    const el = $(id);
    if (el) el.classList.toggle("hidden", ui.pureMode);
  });
  $("btnExitPure").classList.toggle("hidden", !ui.pureMode);
  resizeTrainCanvases();
  if (ui.pureMode) toast("已进入纯净录屏/直播模式（按 Esc 或点右上角退出）");
}

function exportCurrentPoster() {
  const off = document.createElement("canvas");
  off.width = ui.aspect === "9:16" ? 1080 : 1920;
  off.height = ui.aspect === "9:16" ? 1920 : 1080;
  renderBotanyScene(off.getContext("2d"), off.width, off.height, {
    themeId: engine.themeId,
    liveModel: engine.livePlant,
    ghostModel: engine.ghostEnabled ? engine.ghostPlant : null,
    rootAf7: ui.rootAf7,
    rootAf8: ui.rootAf8,
    sparkAlpha: ui.sparkAlpha,
    telemetry: appState.liveNfb,
    ts: performance.now(),
    windPhase: ui.windPhase,
    windStrength: 0.1,
    showHud: true,
    forExport: true,
    demoWave: ui.demoMode
  });
  const a = document.createElement("a");
  a.download = `${engine.plantDna.specimen_code}_${engine.themeId}.png`;
  a.href = off.toDataURL("image/png");
  a.click();
  toast(`已导出高清标本海报 (${off.width}×${off.height})`);
}

export function initTrainView() {
  artCanvas = $("artCanvas");
  orbCanvas = $("nfbOrbCanvas");

  trendChart = new Chart($("nfbTrendChart").getContext("2d"), {
    type: "line",
    data: {
      labels: [],
      datasets: [
        { label: "平滑 Alpha 趋势 (dB)", data: [], borderColor: "#34d399", backgroundColor: "rgba(52,211,153,0.14)", fill: true, borderWidth: 2.4, tension: 0.3, pointRadius: 0, yAxisID: "y" },
        { label: "原始 Alpha 毛刺 (dB)", data: [], borderColor: "rgba(52,211,153,0.22)", borderWidth: 1.0, tension: 0.1, pointRadius: 0, yAxisID: "y" },
        { label: "Ghost 影子 (dB)", data: [], borderColor: "rgba(186,230,253,0.75)", borderDash: [6, 4], borderWidth: 1.6, tension: 0.3, pointRadius: 0, yAxisID: "y" },
        { label: "平滑相干性 (%)", data: [], borderColor: "#38bdf8", borderWidth: 1.5, tension: 0.3, pointRadius: 0, yAxisID: "y1" },
        { label: "自适应阈值 (dB)", data: [], borderColor: "#fbbf24", borderDash: [3, 3], borderWidth: 1.2, pointRadius: 0, yAxisID: "y" }
      ]
    },
    options: {
      animation: false, responsive: true, maintainAspectRatio: false,
      plugins: { legend: { labels: { color: "#cbd5e1", boxWidth: 10, font: { size: 11 } } } },
      scales: {
        x: { ticks: { color: "#64748b", maxTicksLimit: 8 }, grid: { color: "rgba(148,163,184,0.06)" } },
        y: { position: "left", title: { display: true, text: "Alpha (dB)", color: "#34d399", font: { size: 10 } }, ticks: { color: "#94a3b8" }, grid: { color: "rgba(148,163,184,0.08)" } },
        y1: { position: "right", min: 0, max: 100, title: { display: true, text: "相干性 (%)", color: "#38bdf8", font: { size: 10 } }, ticks: { color: "#94a3b8" }, grid: { drawOnChartArea: false } }
      }
    }
  });

  onEngineUpdate(handleEngineEvent);

  document.querySelectorAll(".mode-card[data-mode]").forEach((el) => {
    el.addEventListener("click", () => selectTrainingMode(el.dataset.mode));
  });
  ["art", "data", "blind"].forEach((vm) => {
    $("btnView_" + vm).addEventListener("click", () => switchViewMode(vm));
  });
  document.querySelectorAll("button[data-theme]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setTheme(btn.dataset.theme);
      document.querySelectorAll("button[data-theme]").forEach((b) => {
        const active = b.dataset.theme === engine.themeId;
        b.className = active
          ? "px-2.5 py-1 rounded-lg bg-emerald-500 text-slate-950 font-semibold cursor-pointer"
          : "px-2.5 py-1 rounded-lg bg-slate-900 text-slate-300 border border-slate-700 hover:border-sky-400 cursor-pointer";
      });
      toast(`已切换主题：${THEMES[engine.themeId].label}`);
    });
  });

  $("selArtAspect").addEventListener("change", (e) => { ui.aspect = e.target.value; resizeTrainCanvases(); });
  $("chkArtHud").addEventListener("change", (e) => { ui.showHud = e.target.checked; });
  $("btnArtDemo").addEventListener("click", () => {
    resetSeed();
    ui.demoMode = true;
    toast(`正在演示 ${engine.livePlant.species.cn} 生长与影子竞速...`);
  });
  $("btnArtNewSeed").addEventListener("click", () => {
    ui.demoMode = false;
    resetSeed();
    toast(`已换新种子：${engine.livePlant.species.cn}`);
  });
  $("btnArtPure").addEventListener("click", () => togglePureBroadcast(true));
  $("btnExitPure").addEventListener("click", () => togglePureBroadcast(false));
  $("btnArtExport").addEventListener("click", exportCurrentPoster);

  $("chkGhostEnabled").addEventListener("change", (e) => {
    setGhostEnabled(e.target.checked);
    if (e.target.checked) populateGhostOptions(appState.sessions);
  });
  $("selGhostTarget").addEventListener("change", (e) => {
    const val = e.target.value;
    if (val === "auto_best") {
      const best = selectBestGhost(appState.sessions);
      requestGhostSession(best ? best.id : null);
    } else {
      requestGhostSession(val);
    }
  });

  $("rngDriftSec").addEventListener("input", (e) => {
    engine.driftThrSec = parseFloat(e.target.value) || 6.0;
    $("lblDriftSec").textContent = `${engine.driftThrSec.toFixed(0)}s`;
  });
  $("rngVolume").addEventListener("input", (e) => audioEngine.setVolume(parseInt(e.target.value, 10) / 100.0));

  $("btnNfbStart").addEventListener("click", () => {
    ui.demoMode = false;
    startTraining({
      mode: engine.mode,
      trainMin: parseInt($("selTrainMin").value, 10) || 5,
      calibSec: parseInt($("selCalibSec").value, 10) || 30,
      alphaMetric: $("selAlphaMetric").value,
      adaptive: $("chkAdaptive").checked,
      driftThrSec: parseFloat($("rngDriftSec").value) || 6.0,
      useSavedBase: $("chkUseSavedBase").checked,
      eyeClosedOnly: $("chkEyeClosedOnly").checked,
      volume: parseInt($("rngVolume").value, 10) / 100.0
    });
  });
  $("btnNfbStop").addEventListener("click", stopTraining);

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && ui.pureMode) togglePureBroadcast(false);
  });

  selectTrainingMode("novice_pos");
  switchViewMode("art");
  syncTextElements();
}
