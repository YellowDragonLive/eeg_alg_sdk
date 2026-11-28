// 模块 1：校准中心（个人静息基线校准 + 个人睁/闭眼 EO/EC 标准化模型标定）
import { $, appState, median, toDb, fmtMMSS, toast } from "./state.js";
import { sendCmd } from "./ws.js";
import { audioEngine } from "./audio.js";

const baseCalib = {
  active: false,
  startMs: 0,
  targetSec: 30,
  alphaAbs: [],
  alphaRel: [],
  cohAlpha: [],
  betaAbs: [],
  skipped: 0
};

const eoec = {
  running: false,
  timerId: null,
  steps: [],
  stepIdx: 0,
  stepStartMs: 0,
  expStartMs: 0,
  totalSec: 0
};

export function renderProfileSummary(prof) {
  appState.profile = prof || { subject_id: appState.subjectId, baseline: null, eoec_model: null };
  const b = appState.profile.baseline;
  const m = appState.profile.eoec_model;

  if (b) {
    $("profBaseBadge").textContent = "已校准";
    $("profBaseBadge").className = "px-2 py-0.5 rounded-full text-[11px] bg-emerald-500/20 text-emerald-300 border border-emerald-500/40";
    $("profBaseInfo").textContent = `Alpha ${b.alpha_abs_med} µV² (${toDb(b.alpha_abs_med).toFixed(1)} dB · ${b.alpha_rel_med}%) · 相干 ${b.coh_alpha_med} · 更新于 ${b.updated_at || "--"}`;
  } else {
    $("profBaseBadge").textContent = "未校准";
    $("profBaseBadge").className = "px-2 py-0.5 rounded-full text-[11px] bg-slate-800 text-slate-400 border border-slate-700";
    $("profBaseInfo").textContent = "尚未采集个人静息基线（建议闭眼采集 30 秒，用于跨天对比与免校准快速开练）";
  }

  if (m) {
    $("profEoecBadge").textContent = `已标定 · AUC ${m.lobo_auc}`;
    $("profEoecBadge").className = "px-2 py-0.5 rounded-full text-[11px] bg-sky-500/20 text-sky-300 border border-sky-500/40";
    $("profEoecInfo").textContent = `留一轮准确率 ${m.lobo_acc_pct}% · 活动门控 β>${m.beta_active_thr} / δ>${m.delta_active_thr} µV² · ${m.trained_at || "--"}`;
  } else {
    $("profEoecBadge").textContent = "未标定";
    $("profEoecBadge").className = "px-2 py-0.5 rounded-full text-[11px] bg-slate-800 text-slate-400 border border-slate-700";
    $("profEoecInfo").textContent = "尚未标定个人睁/闭眼模型（建议用淡盐水微湿电极后跑 1 遍快速版 1分45秒）";
  }
}

function startBaselineCalib() {
  if (eoec.running) { toast("请先结束当前睁/闭眼实验"); return; }
  baseCalib.active = true;
  baseCalib.startMs = Date.now();
  baseCalib.targetSec = parseInt($("selBaseCalibSec").value, 10) || 30;
  baseCalib.alphaAbs = [];
  baseCalib.alphaRel = [];
  baseCalib.cohAlpha = [];
  baseCalib.betaAbs = [];
  baseCalib.skipped = 0;

  $("baseCalibStatus").textContent = "准备中：前 3 秒跳过闭眼瞬态，请轻闭双眼、放松额头...";
  $("baseCalibBar").style.width = "0%";
  audioEngine.playTonePair(440, 329.63);
  audioEngine.speak("请轻闭双眼，保持放松，开始静息基线校准");
}

function stopBaselineCalib(save) {
  if (!baseCalib.active) return;
  baseCalib.active = false;
  if (!save || baseCalib.alphaAbs.length < 8) {
    $("baseCalibStatus").textContent = "基线校准已取消或有效窗口不足。";
    return;
  }
  const baseline = {
    alpha_abs_med: Number(median(baseCalib.alphaAbs).toFixed(2)),
    alpha_rel_med: Number(median(baseCalib.alphaRel).toFixed(2)),
    coh_alpha_med: Number(median(baseCalib.cohAlpha).toFixed(3)),
    beta_abs_med: Number(median(baseCalib.betaAbs).toFixed(2)),
    valid_windows: baseCalib.alphaAbs.length,
    updated_at: new Date().toLocaleString("zh-CN", { hour12: false })
  };
  sendCmd({ cmd: "save_baseline", subject_id: appState.subjectId, baseline });
  $("baseCalibStatus").textContent = `校准完成！中位数基线：Alpha ${baseline.alpha_abs_med} µV² (${baseline.alpha_rel_med}%) · 相干 ${baseline.coh_alpha_med}（已保存至个人档案）`;
  $("baseCalibBar").style.width = "100%";
  audioEngine.playTonePair(523.25, 659.25);
  audioEngine.speak("静息基线校准完成，已保存");
  toast("个人静息基线已保存");
}

function buildEoecSteps(mode) {
  const rounds = mode === "quick" ? 2 : 4;
  const blockSec = mode === "quick" ? 20 : 30;
  const activeSec = mode === "quick" ? 15 : 20;
  const transSec = 3;
  const steadySec = blockSec - transSec;
  const steps = [
    { phase: "prep", label: "prep", trial: 0, sec: 8, icon: "+", title: "准备阶段 · 放松额头", sub: "确认右上角 SQI ≥ 60，自然平视屏幕中央十字", voice: "实验开始，请放松额头保持静止", tone: [440, 440] }
  ];
  for (let r = 1; r <= rounds; r++) {
    steps.push({ phase: `r${r}_eo_trans`, label: "transition_to_eo", trial: r, sec: transSec, icon: "+", title: `第 ${r}/${rounds} 轮 · 请轻睁双眼`, sub: "自然平视前方十字，正常眨眼", voice: "请轻睁双眼，自然平视前方", tone: [523.25, 659.25] });
    steps.push({ phase: `r${r}_eo`, label: "eo", trial: r, sec: steadySec, icon: "+", title: `第 ${r}/${rounds} 轮 · 静息睁眼 (EO)`, sub: "保持自然睁眼、放松眉心", voice: null, tone: null });
    steps.push({ phase: `r${r}_ec_trans`, label: "transition_to_ec", trial: r, sec: transSec, icon: "●", title: `第 ${r}/${rounds} 轮 · 请轻闭双眼`, sub: "轻轻合眼放松，无需看屏幕", voice: "请轻闭双眼，保持放松", tone: [440, 329.63] });
    steps.push({ phase: `r${r}_ec`, label: "ec", trial: r, sec: steadySec, icon: "●", title: `第 ${r}/${rounds} 轮 · 静息闭眼 (EC)`, sub: "保持闭眼放松，等待下一声提示音", voice: null, tone: null });
  }
  steps.push({ phase: "eo_active_trans", label: "transition_to_eo_active", trial: rounds + 1, sec: 3, icon: "◎", title: "自然睁眼对照 · 请睁眼活动", sub: "自然眨眼、随意浏览屏幕文字", voice: "请睁开眼睛，最后阶段请自然眨眼并随意看看屏幕", tone: [523.25, 783.99] });
  steps.push({ phase: "eo_active", label: "eo_active", trial: rounds + 1, sec: activeSec - 3, icon: "◎", title: "自然睁眼对照 (EO Active)", sub: "用于标定活动睁眼门控阈值", voice: null, tone: null });
  return steps;
}

function applyEoecStep(idx) {
  const st = eoec.steps[idx];
  eoec.stepIdx = idx;
  eoec.stepStartMs = Date.now();
  $("eoecStepBadge").textContent = `步骤 ${idx + 1}/${eoec.steps.length} · ${st.phase}`;
  $("eoecCueIcon").textContent = st.icon;
  $("eoecCueIcon").className = st.label.includes("ec")
    ? "text-4xl font-bold text-emerald-300 select-none"
    : "text-4xl font-bold text-sky-300 select-none";
  $("eoecCueTitle").textContent = st.title;
  $("eoecCueSub").textContent = st.sub;
  sendCmd({ cmd: "eoec_marker", phase: st.phase, label: st.label, trial_idx: st.trial });
  if ($("eoecVoice").checked) {
    if (st.tone) audioEngine.playTonePair(st.tone[0], st.tone[1]);
    if (st.voice) audioEngine.speak(st.voice);
  }
}

function startEoec() {
  if (baseCalib.active) { toast("请先完成静息基线校准"); return; }
  if (eoec.running) return;
  const mode = $("eoecProtocol").value;
  eoec.steps = buildEoecSteps(mode);
  eoec.totalSec = eoec.steps.reduce((a, b) => a + b.sec, 0);
  eoec.running = true;
  eoec.expStartMs = Date.now();
  $("eoecResultBox").classList.add("hidden");

  sendCmd({
    cmd: "eoec_start",
    subject_id: appState.subjectId,
    notes: $("eoecNotes").value.trim(),
    protocol: mode === "quick" ? "EOEC_v2_quick_2x20s" : "EOEC_v2_std_4x30s"
  });
  applyEoecStep(0);

  eoec.timerId = setInterval(() => {
    if (!eoec.running) return;
    const st = eoec.steps[eoec.stepIdx];
    const stepElapsed = (Date.now() - eoec.stepStartMs) / 1000.0;
    const totalElapsed = (Date.now() - eoec.expStartMs) / 1000.0;
    $("eoecCountdown").textContent = `${Math.max(0, st.sec - stepElapsed).toFixed(1)}s`;
    const pct = Math.min(100, (100.0 * totalElapsed) / eoec.totalSec);
    $("eoecProgressBar").style.width = `${pct.toFixed(1)}%`;
    $("eoecProgressText").textContent = `${pct.toFixed(0)}% (${fmtMMSS(totalElapsed)} / ${fmtMMSS(eoec.totalSec)})`;
    if (stepElapsed >= st.sec) {
      if (eoec.stepIdx + 1 < eoec.steps.length) applyEoecStep(eoec.stepIdx + 1);
      else stopEoec(true);
    }
  }, 150);
}

function stopEoec(save) {
  if (!eoec.running) return;
  eoec.running = false;
  clearInterval(eoec.timerId);
  eoec.timerId = null;
  sendCmd({ cmd: "eoec_stop", save: Boolean(save) });
  $("eoecStepBadge").textContent = save ? "采集完成 · 自动建模中" : "已取消";
  $("eoecCueTitle").textContent = save ? "采集完成！已自动拟合个人睁/闭眼模型" : "实验已取消";
  $("eoecCountdown").textContent = save ? "完成" : "--";
  if (save && $("eoecVoice").checked) {
    audioEngine.playTonePair(523.25, 1046.5);
    audioEngine.speak("采集完成，个人睁闭眼模型已自动保存");
  }
}

export function onEoecSaved(msg) {
  if (!msg.saved) return;
  const m = msg.eoec_model;
  $("eoecResultBox").classList.remove("hidden");
  $("eoecResultText").textContent = m
    ? `数据已存至 sessions/eoec/${msg.id}（${msg.sample_count} 点）· 个人模型留一轮准确率 ${m.lobo_acc_pct}% (AUC ${m.lobo_auc})，已自动启用实时睁/闭眼识别！`
    : `数据已存至 sessions/eoec/${msg.id}（${msg.sample_count} 点），但干净窗口不足以拟合分类器。`;
  toast(`EO/EC 标定完成 (${msg.id})`);
}

export function onCalibrationWindow(win) {
  if (!baseCalib.active) return;
  const elapsed = (Date.now() - baseCalib.startMs) / 1000.0;
  const pct = Math.min(100, (100.0 * elapsed) / baseCalib.targetSec);
  $("baseCalibBar").style.width = `${pct.toFixed(0)}%`;

  const q0 = win.sqi ? win.sqi[0] : 100;
  const q1 = win.sqi ? win.sqi[1] : 100;
  const minSqi = Math.min(q0, q1);
  const deltaAbs = win.delta_abs || 0;
  const alphaAbs = win.alpha_abs || 0;

  if (elapsed < 3.0) {
    $("baseCalibStatus").textContent = `稳定信号中（跳过前 3 秒闭眼瞬态，还剩 ${(3.0 - elapsed).toFixed(1)}s）...`;
    return;
  }
  if (minSqi < 40 || deltaAbs > 2500 || alphaAbs > 250) {
    baseCalib.skipped++;
    $("baseCalibStatus").textContent = `拦截瞬时伪影 (${baseCalib.skipped} 窗)，请保持放松... (${Math.max(0, baseCalib.targetSec - elapsed).toFixed(0)}s)`;
    return;
  }
  baseCalib.alphaAbs.push(alphaAbs);
  baseCalib.alphaRel.push(win.alpha || 0);
  baseCalib.cohAlpha.push(win.coh_alpha || 0);
  baseCalib.betaAbs.push(win.beta_abs || 0);
  $("baseCalibStatus").textContent = `正在采集静息中位数基线... 剩余 ${Math.max(0, baseCalib.targetSec - elapsed).toFixed(0)}s（已采 ${baseCalib.alphaAbs.length} 干净窗）`;

  if (elapsed >= baseCalib.targetSec && baseCalib.alphaAbs.length >= 8) {
    stopBaselineCalib(true);
  }
}

export function initCalibration() {
  $("btnLoadSubject").addEventListener("click", () => {
    const sid = $("inputSubjectId").value.trim() || "P01_self";
    appState.subjectId = sid;
    sendCmd({ cmd: "get_profile", subject_id: sid });
    toast(`已切换受试者档案：${sid}`);
  });
  $("btnBaseCalibStart").addEventListener("click", startBaselineCalib);
  $("btnBaseCalibStop").addEventListener("click", () => stopBaselineCalib(false));
  $("btnEoecStart").addEventListener("click", startEoec);
  $("btnEoecStop").addEventListener("click", () => stopEoec(true));
  $("btnEoecCancel").addEventListener("click", () => stopEoec(false));
}
