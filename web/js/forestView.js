// 模块 3：脑电森林（行列式每月打卡矩阵）+ 100% 确定性植株复现 + 统计严格度过滤与 A/B 对比
import { $, appState, fmtMMSS, median, toDb, toast } from "./state.js";
import { sendCmd } from "./ws.js";
import { THEMES, compilePlantFromSession, renderBotanyScene, renderForestThumbnail, getDnaFromSummary, SPECIES } from "./botany.js";

let longTermChart = null;
let replayChart = null;
const detailCache = {};
let compareA = null;
let compareB = null;
let activeSpecimen = null;
let specimenTheme = "ink";
let forestTheme = "ink";
let viewYear = new Date().getFullYear();
let viewMonth = new Date().getMonth(); // 0..11
let onPickGhostCb = null;

function fmtSigned(v, digits = 1, unit = "") {
  if (v === undefined || v === null || Number.isNaN(v)) return "--";
  return `${v >= 0 ? "+" : ""}${Number(v).toFixed(digits)}${unit}`;
}

function parseSessionDate(s) {
  const raw = String(s.timestamp || s.id || "");
  const m1 = raw.match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  if (m1) return { y: +m1[1], m: +m1[2] - 1, d: +m1[3] };
  const m2 = raw.match(/(\d{4})(\d{2})(\d{2})/);
  if (m2) return { y: +m2[1], m: +m2[2] - 1, d: +m2[3] };
  const now = new Date();
  return { y: now.getFullYear(), m: now.getMonth(), d: now.getDate() };
}

function getFilterOpts() {
  return {
    minSqi: parseFloat($("fltMinSqi").value) || 0,
    maxDelta: parseFloat($("fltMaxDelta").value) || 999999,
    maxAlpha: parseFloat($("fltMaxAlpha").value) || 999999,
    trimEnd: parseFloat($("fltTrimEnd").value) || 0,
    ecOnly: $("fltEcOnly").checked
  };
}

function recomputeStats(session, opts) {
  const s = session.summary || {};
  const ts = session.timeseries || [];
  if (!ts.length) return { summary: s, filteredTs: [], kept: 0, total: 0 };
  const trainAll = ts.filter((r) => r.phase === "training");
  const baseAll = ts.filter((r) => r.phase === "baseline");
  const maxT = trainAll.length ? trainAll[trainAll.length - 1].t : 0;
  const cutoff = (opts.trimEnd > 0 && maxT > opts.trimEnd + 10) ? (maxT - opts.trimEnd) : maxT;

  const pass = (r) => {
    if (Math.min(r.sqi_af7 ?? 100, r.sqi_af8 ?? 100) < opts.minSqi) return false;
    if ((r.delta_abs ?? 0) > opts.maxDelta) return false;
    if ((r.alpha_abs ?? 0) > opts.maxAlpha) return false;
    if (opts.ecOnly && r.eye_state && r.eye_state !== "unknown" && r.eye_state !== "ec") return false;
    return true;
  };
  const cleanBase = baseAll.filter((r) => (r.t ?? 0) >= 3.0 && pass(r));
  const cleanTrain = trainAll.filter((r) => (r.t ?? 0) <= cutoff && pass(r));

  const baseAlphaAbs = cleanBase.length ? median(cleanBase.map((r) => r.alpha_abs)) : (s.baseline_alpha_abs || 0);
  const baseAlphaRel = cleanBase.length ? median(cleanBase.map((r) => r.alpha_rel)) : (s.baseline_alpha_rel || 0);
  const baseCoh = cleanBase.length ? median(cleanBase.map((r) => r.coh_alpha)) : (s.baseline_coh_alpha || 0);

  const trAlphaAbs = cleanTrain.length ? median(cleanTrain.map((r) => r.alpha_abs)) : 0;
  const trAlphaRel = cleanTrain.length ? median(cleanTrain.map((r) => r.alpha_rel)) : 0;
  const trCoh = cleanTrain.length ? median(cleanTrain.map((r) => r.coh_alpha)) : 0;
  const trStress = cleanTrain.length ? median(cleanTrain.map((r) => r.stress)) : 0;
  const rewRate = cleanTrain.length ? (100.0 * cleanTrain.reduce((a, r) => a + (r.rewarded ? 1 : 0), 0) / cleanTrain.length) : 0;
  const liftDb = (baseAlphaAbs > 1e-4 && trAlphaAbs > 1e-4) ? (toDb(trAlphaAbs) - toDb(baseAlphaAbs)) : 0;

  return {
    summary: {
      ...s,
      baseline_alpha_abs: Number(baseAlphaAbs.toFixed(2)),
      training_alpha_abs: Number(trAlphaAbs.toFixed(2)),
      alpha_abs_lift_db: Number(liftDb.toFixed(2)),
      baseline_alpha_rel: Number(baseAlphaRel.toFixed(2)),
      training_alpha_rel: Number(trAlphaRel.toFixed(2)),
      training_coh_alpha: Number(trCoh.toFixed(3)),
      mean_stress: Number(trStress.toFixed(1)),
      reward_rate_pct: Number(rewRate.toFixed(1))
    },
    filteredTs: cleanTrain,
    kept: cleanTrain.length,
    total: trainAll.length
  };
}

// 渲染行列式每月打卡森林矩阵（7列日历网格，每格种一棵真实数据复现的植株）
function renderMonthlyForest() {
  const grid = $("forestGrid");
  if (!grid) return;
  $("forestMonthLabel").textContent = `${viewYear} 年 ${viewMonth + 1} 月`;

  // 按天归类当月训练记录（同一天多次训练取表现最佳的那棵作为当日主株）
  const byDay = {};
  let monthSessions = 0;
  (appState.sessions || []).forEach((s) => {
    const dt = parseSessionDate(s);
    if (dt.y === viewYear && dt.m === viewMonth) {
      monthSessions++;
      if (!byDay[dt.d]) byDay[dt.d] = [];
      byDay[dt.d].push(s);
    }
  });
  const activeDays = Object.keys(byDay).length;
  $("forestMonthStats").textContent = `本月打卡 ${activeDays} 天 · 累计培育 ${monthSessions} 棵脑电植株`;

  const firstDay = new Date(viewYear, viewMonth, 1);
  const startDow = (firstDay.getDay() + 6) % 7; // 周一为第 0 列
  const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();

  grid.innerHTML = "";
  for (let pad = 0; pad < startDow; pad++) {
    const empty = document.createElement("div");
    empty.className = "rounded-xl bg-slate-950/25 border border-slate-900/40 min-h-[118px]";
    grid.appendChild(empty);
  }

  for (let day = 1; day <= daysInMonth; day++) {
    const list = byDay[day] || [];
    const cell = document.createElement("div");
    if (!list.length) {
      cell.className = "rounded-xl bg-slate-950/50 border border-slate-800/50 p-2 min-h-[118px] flex flex-col justify-between";
      cell.innerHTML = `<span class="text-[11px] font-mono text-slate-600">${day}</span><span class="text-[10px] text-slate-700 text-center pb-3">未打卡</span>`;
      grid.appendChild(cell);
      continue;
    }

    // 选当日最新/最强一棵展示
    const rep = list[list.length - 1];
    const dna = getDnaFromSummary(rep);
    const sp = SPECIES[(dna.species_idx || 0) % SPECIES.length];
    const isSel = activeSpecimen && activeSpecimen.summary.id === rep.id;

    cell.className = `rounded-xl bg-slate-950/90 border ${isSel ? "border-emerald-400 ring-1 ring-emerald-400/50" : "border-slate-700/80 hover:border-sky-400/70"} p-1.5 min-h-[118px] flex flex-col justify-between cursor-pointer transition overflow-hidden relative`;
    cell.innerHTML = `
      <div class="flex items-center justify-between text-[10px] font-mono z-10 px-0.5">
        <span class="text-slate-200 font-bold">${day}日</span>
        <span class="text-emerald-300">${list.length > 1 ? `×${list.length}` : sp.cn}</span>
      </div>
      <canvas width="140" height="86" class="w-full h-[78px] rounded-lg block"></canvas>
      <div class="flex items-center justify-between text-[10px] font-mono text-slate-400 px-0.5">
        <span>α ${rep.training_alpha_abs ?? "--"}</span>
        <span class="${(rep.alpha_abs_lift_db || 0) >= 0 ? "text-emerald-300" : "text-amber-300"}">${fmtSigned(rep.alpha_abs_lift_db, 1, "dB")}</span>
      </div>
    `;
    const c = cell.querySelector("canvas");
    renderForestThumbnail(c, rep, forestTheme);
    cell.addEventListener("click", () => {
      compareA = rep.id;
      requestDetail(rep.id);
    });
    grid.appendChild(cell);
  }
}

function renderSpecimenCard(session) {
  if (!session || !session.summary) return;
  activeSpecimen = session;
  const s = session.summary;
  const dna = getDnaFromSummary(s);
  const sp = SPECIES[(dna.species_idx || 0) % SPECIES.length];

  $("specimenCard").classList.remove("hidden");
  $("specTitle").textContent = `${sp.cn} · ${sp.latin} (${dna.specimen_code})`;
  $("specMeta").textContent = `${s.timestamp || s.id} · ${s.training_mode_name || "神经反馈"} · 时长 ${fmtMMSS(s.duration_sec || 0)} · α ${s.training_alpha_abs}µV² (${fmtSigned(s.alpha_abs_lift_db, 1, "dB")})`;

  const cv = $("specimenCanvas");
  const model = compilePlantFromSession(session, 0.5);
  renderBotanyScene(cv.getContext("2d"), cv.width, cv.height, {
    themeId: specimenTheme,
    liveModel: model,
    telemetry: {
      alphaAbs: s.training_alpha_abs,
      alphaDb: toDb(s.training_alpha_abs || 0),
      cohAlpha: s.training_coh_alpha,
      streakSec: s.max_calm_streak_sec,
      stress: s.mean_stress,
      sqiMin: 95
    },
    showHud: true,
    forExport: false
  });
}

export function renderForestSessions(sessions) {
  appState.sessions = sessions || [];

  // 如果当月没有记录，自动跳转到最近一次有记录的月份
  if (appState.sessions.length) {
    const hasInCur = appState.sessions.some((s) => {
      const dt = parseSessionDate(s);
      return dt.y === viewYear && dt.m === viewMonth;
    });
    if (!hasInCur) {
      const lastDt = parseSessionDate(appState.sessions[appState.sessions.length - 1]);
      viewYear = lastDt.y;
      viewMonth = lastDt.m;
    }
  }
  renderMonthlyForest();

  // 跨天趋势图
  longTermChart.data.labels = appState.sessions.map((s) => (s.timestamp || s.id).slice(5, 16));
  longTermChart.data.datasets[0].data = appState.sessions.map((s) => Number(toDb(s.training_alpha_abs || 0).toFixed(2)));
  longTermChart.data.datasets[1].data = appState.sessions.map((s) => s.training_alpha_rel || 0);
  longTermChart.data.datasets[2].data = appState.sessions.map((s) => Number(((s.training_coh_alpha || 0) * 100).toFixed(1)));
  longTermChart.data.datasets[3].data = appState.sessions.map((s) => s.reward_rate_pct || 0);
  longTermChart.update("none");

  // 历史记录列表
  const box = $("historyList");
  if (!appState.sessions.length) {
    box.innerHTML = '<div class="text-slate-500 text-center py-8">暂无训练记录，完成一次训练后自动种入你的脑电森林</div>';
    return;
  }
  box.innerHTML = "";
  appState.sessions.slice().reverse().forEach((s) => {
    const isA = compareA === s.id;
    const isB = compareB === s.id;
    const row = document.createElement("div");
    row.className = `session-row rounded-lg p-2.5 flex items-center justify-between gap-2 ${isA ? "selected-a" : (isB ? "selected-b" : "")}`;
    const modeTag = s.training_mode_name ? `<span class="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 text-[10px]">${s.training_mode_name}</span>` : "";

    row.innerHTML = `
      <div class="min-w-0 flex-1 cursor-pointer" data-action="view">
        <div class="flex items-center gap-1.5 flex-wrap">
          <span class="font-mono text-slate-200 font-medium">${s.timestamp || s.id}</span>
          ${modeTag}
          <span class="text-slate-500 font-mono text-[11px]">${fmtMMSS(s.duration_sec || 0)}</span>
        </div>
        <div class="text-[11px] font-mono text-slate-400 mt-1 flex flex-wrap gap-x-3 gap-y-0.5">
          <span>α: <b class="text-emerald-300">${s.training_alpha_abs ?? "--"} µV²</b> (${fmtSigned(s.alpha_abs_lift_db, 1, "dB")})</span>
          <span>相干: <b class="text-sky-300">${s.training_coh_alpha ?? "--"}</b></span>
          <span>奖励: <b class="text-amber-300">${s.reward_rate_pct ?? "--"}%</b></span>
        </div>
      </div>
      <div class="flex items-center gap-1 shrink-0">
        <button data-action="ghost" class="px-2 py-1 rounded text-[11px] font-mono cursor-pointer border bg-slate-900 text-purple-300 border-slate-700 hover:border-purple-400" title="设为影子对手">影子</button>
        <button data-action="setA" class="px-2 py-1 rounded text-[11px] font-mono cursor-pointer border ${isA ? "bg-sky-500 text-slate-950 border-sky-400 font-bold" : "bg-slate-900 text-sky-300 border-slate-700 hover:border-sky-400"}">设A</button>
        <button data-action="setB" class="px-2 py-1 rounded text-[11px] font-mono cursor-pointer border ${isB ? "bg-amber-400 text-slate-950 border-amber-300 font-bold" : "bg-slate-900 text-amber-300 border-slate-700 hover:border-amber-400"}">设B</button>
      </div>
    `;
    row.querySelector('[data-action="view"]').addEventListener("click", () => {
      compareA = s.id; compareB = null;
      renderForestSessions(appState.sessions);
      requestDetail(s.id);
    });
    row.querySelector('[data-action="ghost"]').addEventListener("click", () => {
      if (onPickGhostCb) onPickGhostCb(s.id);
    });
    row.querySelector('[data-action="setA"]').addEventListener("click", () => {
      compareA = (compareA === s.id) ? null : s.id;
      if (compareA && compareA === compareB) compareB = null;
      renderForestSessions(appState.sessions);
      if (compareA) requestDetail(compareA);
      updateComparisonUI();
    });
    row.querySelector('[data-action="setB"]').addEventListener("click", () => {
      compareB = (compareB === s.id) ? null : s.id;
      if (compareB && compareB === compareA) compareA = null;
      renderForestSessions(appState.sessions);
      if (compareB) requestDetail(compareB);
      updateComparisonUI();
    });
    box.appendChild(row);
  });
}

function requestDetail(sid) {
  if (detailCache[sid]) {
    renderSpecimenCard(detailCache[sid]);
    updateComparisonUI();
    return;
  }
  sendCmd({ cmd: "load_session", id: sid });
}

export function onForestSessionDetail(session) {
  if (!session || !session.summary) return;
  detailCache[session.summary.id] = session;
  if (compareA === session.summary.id || !activeSpecimen) {
    renderSpecimenCard(session);
  }
  updateComparisonUI();
}

function updateComparisonUI() {
  const opts = getFilterOpts();
  const rawA = compareA ? detailCache[compareA] : null;
  const rawB = compareB ? detailCache[compareB] : null;

  if (rawA && rawB) {
    const rA = recomputeStats(rawA, opts);
    const rB = recomputeStats(rawB, opts);
    const a = rA.summary, b = rB.summary;
    $("fltInfoBadge").textContent = `A 保留 ${rA.kept}/${rA.total} 窗 · B 保留 ${rB.kept}/${rB.total} 窗`;
    $("compareCard").classList.remove("hidden");

    const rows = [
      ["训练模式", a.training_mode_name || "--", b.training_mode_name || "--", "--"],
      ["过滤保留窗口", `${rA.kept}/${rA.total}`, `${rB.kept}/${rB.total}`, "--"],
      ["静息基线 Alpha (µV²)", a.baseline_alpha_abs, b.baseline_alpha_abs, fmtSigned((b.baseline_alpha_abs || 0) - (a.baseline_alpha_abs || 0), 2)],
      ["训练期 Alpha (µV²)", a.training_alpha_abs, b.training_alpha_abs, fmtSigned((b.training_alpha_abs || 0) - (a.training_alpha_abs || 0), 2)],
      ["Alpha 增幅 (dB)", fmtSigned(a.alpha_abs_lift_db, 2, " dB"), fmtSigned(b.alpha_abs_lift_db, 2, " dB"), fmtSigned((b.alpha_abs_lift_db || 0) - (a.alpha_abs_lift_db || 0), 2, " dB")],
      ["Alpha 占比 (%)", `${a.training_alpha_rel}%`, `${b.training_alpha_rel}%`, fmtSigned((b.training_alpha_rel || 0) - (a.training_alpha_rel || 0), 2, "%")],
      ["Alpha 相干性", a.training_coh_alpha, b.training_coh_alpha, fmtSigned((b.training_coh_alpha || 0) - (a.training_coh_alpha || 0), 3)],
      ["有效奖励率 (%)", `${a.reward_rate_pct}%`, `${b.reward_rate_pct}%`, fmtSigned((b.reward_rate_pct || 0) - (a.reward_rate_pct || 0), 1, "%")],
      ["压力中位数", a.mean_stress, b.mean_stress, fmtSigned((b.mean_stress || 0) - (a.mean_stress || 0), 1)]
    ];
    $("compareHeaderA").textContent = `记录 A (${(a.timestamp || a.id).slice(5, 16)})`;
    $("compareHeaderB").textContent = `记录 B (${(b.timestamp || b.id).slice(5, 16)})`;
    $("compareTableBody").innerHTML = rows.map(([k, va, vb, vd]) => `
      <tr class="border-t border-slate-800/80">
        <td class="py-1.5 text-slate-400">${k}</td>
        <td class="py-1.5 font-mono text-sky-300">${va ?? "--"}</td>
        <td class="py-1.5 font-mono text-amber-300">${vb ?? "--"}</td>
        <td class="py-1.5 font-mono font-semibold ${String(vd).startsWith("+") ? "text-emerald-300" : (String(vd).startsWith("-") ? "text-rose-300" : "text-slate-400")}">${vd}</td>
      </tr>
    `).join("");

    const tsA = rA.filteredTs, tsB = rB.filteredTs;
    const maxLen = Math.max(tsA.length, tsB.length);
    replayChart.data.labels = Array.from({ length: maxLen }, (_, i) => fmtMMSS((tsA[i]?.t ?? tsB[i]?.t ?? i * 0.5)));
    $("replayTitle").textContent = "A / B 双次训练轨迹叠加对比（按当前严格度实时过滤）";
    $("replaySubtitle").textContent = `蓝线 A: ${a.timestamp || a.id} (${rA.kept}窗) · 黄线 B: ${b.timestamp || b.id} (${rB.kept}窗)`;
    replayChart.data.datasets = [
      { label: "记录 A · Alpha (dB)", data: tsA.map((r) => r.alpha_db ?? toDb(r.alpha_abs)), borderColor: "#38bdf8", borderWidth: 2, tension: 0.2, pointRadius: 0, yAxisID: "y" },
      { label: "记录 B · Alpha (dB)", data: tsB.map((r) => r.alpha_db ?? toDb(r.alpha_abs)), borderColor: "#fbbf24", borderWidth: 2, tension: 0.2, pointRadius: 0, yAxisID: "y" }
    ];
    replayChart.update("none");
    return;
  }

  $("compareCard").classList.add("hidden");
  const single = rawA || rawB;
  if (!single) { $("fltInfoBadge").textContent = "点击森林中任意植株或下方记录查看"; return; }
  const r = recomputeStats(single, opts);
  const s = r.summary, ts = r.filteredTs;
  $("fltInfoBadge").textContent = `保留 ${r.kept}/${r.total} 窗 (${r.total ? (100 * r.kept / r.total).toFixed(0) : 0}%)`;
  $("replayTitle").textContent = `单次复盘：${s.timestamp || s.id}（${s.training_mode_name || "神经反馈"}）`;
  $("replaySubtitle").textContent = `基线 ${s.baseline_alpha_abs} → 训练 ${s.training_alpha_abs} µV² (${fmtSigned(s.alpha_abs_lift_db, 1, "dB")}) · 相干 ${s.training_coh_alpha} · 奖励 ${s.reward_rate_pct}%`;
  replayChart.data.labels = ts.map((row) => fmtMMSS(row.t || 0));
  replayChart.data.datasets = [
    { label: "Alpha 能量 (dB)", data: ts.map((row) => row.alpha_db ?? toDb(row.alpha_abs)), borderColor: "#34d399", backgroundColor: "rgba(52,211,153,0.12)", fill: true, borderWidth: 2, tension: 0.2, pointRadius: 0, yAxisID: "y" },
    { label: "Alpha 占比 (%)", data: ts.map((row) => row.alpha_rel || 0), borderColor: "#2dd4bf", borderWidth: 1.4, tension: 0.2, pointRadius: 0, yAxisID: "y1" },
    { label: "Alpha 相干 (%)", data: ts.map((row) => Number(((row.coh_alpha || 0) * 100).toFixed(1))), borderColor: "#38bdf8", borderWidth: 1.4, tension: 0.2, pointRadius: 0, yAxisID: "y1" }
  ];
  replayChart.update("none");
}

export function initForestView(onPickGhost) {
  onPickGhostCb = onPickGhost;
  longTermChart = new Chart($("longTermChart").getContext("2d"), {
    type: "line",
    data: {
      labels: [],
      datasets: [
        { label: "训练 Alpha (dB)", data: [], borderColor: "#34d399", borderWidth: 2.2, tension: 0.25, pointRadius: 3, yAxisID: "y" },
        { label: "Alpha 占比 (%)", data: [], borderColor: "#2dd4bf", borderWidth: 1.6, tension: 0.25, pointRadius: 2.5, yAxisID: "y1" },
        { label: "Alpha 相干 (%)", data: [], borderColor: "#38bdf8", borderWidth: 1.6, tension: 0.25, pointRadius: 2.5, yAxisID: "y1" },
        { label: "奖励率 (%)", data: [], borderColor: "#fbbf24", borderDash: [4, 4], borderWidth: 1.4, tension: 0.25, pointRadius: 2.5, yAxisID: "y1" }
      ]
    },
    options: {
      animation: false, responsive: true, maintainAspectRatio: false,
      plugins: { legend: { labels: { color: "#cbd5e1", boxWidth: 10, font: { size: 11 } } } },
      scales: {
        x: { ticks: { color: "#94a3b8" }, grid: { color: "rgba(148,163,184,0.06)" } },
        y: { position: "left", title: { display: true, text: "Alpha (dB)", color: "#34d399", font: { size: 10 } }, ticks: { color: "#94a3b8" }, grid: { color: "rgba(148,163,184,0.08)" } },
        y1: { position: "right", min: 0, max: 100, title: { display: true, text: "占比 / 相干 / 奖励 (%)", color: "#38bdf8", font: { size: 10 } }, ticks: { color: "#94a3b8" }, grid: { drawOnChartArea: false } }
      }
    }
  });

  replayChart = new Chart($("replayChart").getContext("2d"), {
    type: "line",
    data: { labels: [], datasets: [] },
    options: {
      animation: false, responsive: true, maintainAspectRatio: false,
      plugins: { legend: { labels: { color: "#cbd5e1", boxWidth: 10, font: { size: 11 } } } },
      scales: {
        x: { ticks: { color: "#94a3b8", maxTicksLimit: 12 }, grid: { color: "rgba(148,163,184,0.06)" } },
        y: { position: "left", title: { display: true, text: "Alpha (dB)", color: "#34d399", font: { size: 10 } }, ticks: { color: "#94a3b8" }, grid: { color: "rgba(148,163,184,0.08)" } },
        y1: { position: "right", min: 0, max: 100, title: { display: true, text: "占比 / 相干 (%)", color: "#38bdf8", font: { size: 10 } }, ticks: { color: "#94a3b8" }, grid: { drawOnChartArea: false } }
      }
    }
  });

  $("btnPrevMonth").addEventListener("click", () => {
    viewMonth--;
    if (viewMonth < 0) { viewMonth = 11; viewYear--; }
    renderMonthlyForest();
  });
  $("btnNextMonth").addEventListener("click", () => {
    viewMonth++;
    if (viewMonth > 11) { viewMonth = 0; viewYear++; }
    renderMonthlyForest();
  });
  $("selForestTheme").addEventListener("change", (e) => {
    forestTheme = e.target.value;
    specimenTheme = e.target.value;
    renderMonthlyForest();
    if (activeSpecimen) renderSpecimenCard(activeSpecimen);
  });
  $("btnSpecSetGhost").addEventListener("click", () => {
    if (activeSpecimen && onPickGhostCb) onPickGhostCb(activeSpecimen.summary.id);
  });
  $("btnSpecExport").addEventListener("click", () => {
    if (!activeSpecimen) return;
    const s = activeSpecimen.summary;
    const dna = getDnaFromSummary(s);
    const off = document.createElement("canvas");
    off.width = 1080; off.height = 1920;
    const model = compilePlantFromSession(activeSpecimen, 0.5);
    renderBotanyScene(off.getContext("2d"), 1080, 1920, {
      themeId: specimenTheme,
      liveModel: model,
      telemetry: { alphaAbs: s.training_alpha_abs, alphaDb: toDb(s.training_alpha_abs || 0), cohAlpha: s.training_coh_alpha, streakSec: s.max_calm_streak_sec, stress: s.mean_stress, sqiMin: 95 },
      showHud: true, forExport: true
    });
    const a = document.createElement("a");
    a.download = `${dna.specimen_code}_${specimenTheme}.png`;
    a.href = off.toDataURL("image/png");
    a.click();
    toast(`已导出 1080×1920 植物标本海报 (${dna.specimen_code})`);
  });

  $("btnRefreshHistory").addEventListener("click", () => sendCmd({ cmd: "list_sessions" }));
  $("btnClearCompare").addEventListener("click", () => {
    compareA = null; compareB = null;
    renderForestSessions(appState.sessions);
    $("compareCard").classList.add("hidden");
    toast("已清空 A/B 对比");
  });
  ["fltMinSqi", "fltMaxDelta", "fltMaxAlpha", "fltTrimEnd", "fltEcOnly"].forEach((id) => {
    $(id).addEventListener("change", updateComparisonUI);
  });
}
