// 模块 3：实时信号监控（AF7/AF8 示波器 + 5 频段相对%/绝对dB + 分层 SQI + 实时睁闭眼状态）
import { $, SQD_TEXT, toDb } from "./state.js";

const WAVE_CAP = 500;
const MAX_WIN = 80;
const waveAf7 = new Float32Array(WAVE_CAP);
const waveAf8 = new Float32Array(WAVE_CAP);
const winHistory = [];
let gainUv = 50;
let showAf7 = true;
let showAf8 = true;
const bandVisible = [true, true, true, true, true];
let waveCanvas = null;
let bandChart = null;

export function pushWave(a7, a8) {
  const n = Math.min(a7.length, a8.length);
  if (n <= 0) return;
  if (n >= WAVE_CAP) {
    waveAf7.set(a7.slice(n - WAVE_CAP));
    waveAf8.set(a8.slice(n - WAVE_CAP));
  } else {
    waveAf7.copyWithin(0, n);
    waveAf8.copyWithin(0, n);
    waveAf7.set(a7, WAVE_CAP - n);
    waveAf8.set(a8, WAVE_CAP - n);
  }
}

function updateBandChart() {
  if (!bandChart) return;
  const mode = $("selPowerMode").value;
  bandChart.options.scales.y.title.text = mode === "db" ? "绝对能量 (dB)" : "相对占比 (%)";
  bandChart.options.scales.y.max = mode === "db" ? undefined : 100;
  bandChart.data.labels = winHistory.map((w) => w.t + "s");
  const keys = mode === "db"
    ? ["delta_abs", "theta_abs", "alpha_abs", "beta_abs", "gamma_abs"]
    : ["delta", "theta", "alpha", "beta", "gamma"];
  keys.forEach((k, i) => {
    bandChart.data.datasets[i].hidden = !bandVisible[i];
    bandChart.data.datasets[i].data = winHistory.map((w) =>
      mode === "db" ? Number(toDb(w[k] || 0).toFixed(2)) : (w[k] || 0)
    );
  });
  bandChart.update("none");
}

export function onMonitorWindow(win) {
  winHistory.push(win);
  if (winHistory.length > MAX_WIN) winHistory.shift();

  const q0 = win.sqi ? win.sqi[0] : 100;
  const q1 = win.sqi ? win.sqi[1] : 100;
  const minSqi = Math.min(q0, q1);

  // 顶部全局 SQI 徽章
  const hdr = $("sqiHeaderBadge");
  hdr.textContent = `SQI ${minSqi.toFixed(0)}`;
  hdr.className = minSqi >= 75
    ? "px-2.5 py-1 rounded-md bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 font-mono text-xs"
    : (minSqi >= 50
      ? "px-2.5 py-1 rounded-md bg-amber-500/20 text-amber-300 border border-amber-500/40 font-mono text-xs"
      : "px-2.5 py-1 rounded-md bg-rose-500/20 text-rose-300 border border-rose-500/40 font-mono text-xs");

  // 顶部全局 睁/闭眼 实时状态徽章
  const eyeState = win.eye_state || "unknown";
  const ecProb = win.ec_prob !== undefined ? win.ec_prob : 0.5;
  const eyeMap = {
    ec: ["闭眼静息", "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"],
    eo: ["睁眼静息", "bg-sky-500/20 text-sky-300 border-sky-500/40"],
    eo_active: ["睁眼活动", "bg-amber-500/20 text-amber-300 border-amber-500/40"],
    unknown: ["未标定EO/EC", "bg-slate-800 text-slate-400 border-slate-700"]
  };
  const [eyeText, eyeCls] = eyeMap[eyeState] || eyeMap.unknown;
  $("eyeHeaderBadge").textContent = eyeState === "unknown" ? eyeText : `${eyeText} ${(ecProb * 100).toFixed(0)}%`;
  $("eyeHeaderBadge").className = `px-2.5 py-1 rounded-md border font-mono text-xs ${eyeCls}`;

  // 监控页详细 SQI + 眼部状态
  const d0 = SQD_TEXT[win.sqd[0]] || ("码" + win.sqd[0]);
  const d1 = SQD_TEXT[win.sqd[1]] || ("码" + win.sqd[1]);
  $("monSqiAf7").textContent = `AF7: ${q0.toFixed(0)} (${d0})`;
  $("monSqiAf8").textContent = `AF8: ${q1.toFixed(0)} (${d1})`;
  $("monEyeProbBar").style.width = `${Math.round(ecProb * 100)}%`;
  $("monEyeLabel").textContent = eyeState === "unknown" ? "请先在“校准中心”标定个人睁/闭眼模型" : `${eyeText} · 闭眼置信度 ${(ecProb * 100).toFixed(0)}%`;
  $("monFocus").textContent = String(win.focus);
  $("monStress").textContent = String(win.stress);
  $("monFatigue").textContent = String(win.fatigue);
  $("monCohAlpha").textContent = (win.coh_alpha || 0).toFixed(3);

  updateBandChart();
}

export function drawOscilloscope() {
  if (!waveCanvas || waveCanvas.offsetParent === null) return;
  const ctx = waveCanvas.getContext("2d");
  const w = waveCanvas.width, h = waveCanvas.height;
  if (w < 10 || h < 10) return;

  ctx.fillStyle = "#060a14";
  ctx.fillRect(0, 0, w, h);

  ctx.strokeStyle = "rgba(148,163,184,0.08)";
  ctx.lineWidth = 1;
  for (let i = 1; i < 4; i++) {
    const y = (h * i) / 4;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
  }

  const drawCh = (buf, cy, color, label) => {
    const scale = (h * 0.21) / gainUv;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    for (let i = 0; i < WAVE_CAP; i++) {
      const x = (i / (WAVE_CAP - 1)) * w;
      const y = cy - Math.max(-gainUv * 1.4, Math.min(gainUv * 1.4, buf[i])) * scale;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.font = "11px ui-monospace, monospace";
    ctx.fillText(label, 8, cy - h * 0.16);
  };

  if (showAf7) drawCh(waveAf7, h * 0.28, "#38bdf8", `AF7 (±${gainUv}µV)`);
  if (showAf8) drawCh(waveAf8, h * 0.74, "#f472b6", `AF8 (±${gainUv}µV)`);
}

export function resizeMonitorCanvas() {
  if (!waveCanvas) return;
  const r = waveCanvas.parentElement.getBoundingClientRect();
  if (r.width > 10 && r.height > 10) {
    waveCanvas.width = Math.floor(r.width);
    waveCanvas.height = Math.floor(r.height);
  }
}

export function initMonitor() {
  waveCanvas = $("waveCanvas");
  bandChart = new Chart($("bandChart").getContext("2d"), {
    type: "line",
    data: {
      labels: [],
      datasets: [
        { label: "δ Delta", data: [], borderColor: "#94a3b8", borderWidth: 1.5, tension: 0.25, pointRadius: 0 },
        { label: "θ Theta", data: [], borderColor: "#c084fc", borderWidth: 1.5, tension: 0.25, pointRadius: 0 },
        { label: "α Alpha", data: [], borderColor: "#34d399", borderWidth: 2.2, tension: 0.25, pointRadius: 0 },
        { label: "β Beta",  data: [], borderColor: "#fbbf24", borderWidth: 1.5, tension: 0.25, pointRadius: 0 },
        { label: "γ Gamma", data: [], borderColor: "#fb7185", borderWidth: 1.3, tension: 0.25, pointRadius: 0 }
      ]
    },
    options: {
      animation: false, responsive: true, maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: {
        x: { ticks: { color: "#64748b", maxTicksLimit: 8 }, grid: { color: "rgba(148,163,184,0.06)" } },
        y: { title: { display: true, text: "绝对能量 (dB)", color: "#94a3b8", font: { size: 10 } }, ticks: { color: "#94a3b8" }, grid: { color: "rgba(148,163,184,0.08)" } }
      }
    }
  });

  $("selPowerMode").addEventListener("change", updateBandChart);
  $("selGain").addEventListener("change", (e) => { gainUv = parseInt(e.target.value, 10) || 50; });
  $("toggleAf7").addEventListener("click", () => { showAf7 = !showAf7; $("toggleAf7").classList.toggle("opacity-40", !showAf7); });
  $("toggleAf8").addEventListener("click", () => { showAf8 = !showAf8; $("toggleAf8").classList.toggle("opacity-40", !showAf8); });
  $("bandToggleBar").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-band]");
    if (!btn) return;
    const idx = parseInt(btn.dataset.band, 10);
    bandVisible[idx] = !bandVisible[idx];
    btn.classList.toggle("inactive", !bandVisible[idx]);
    updateBandChart();
  });
}
