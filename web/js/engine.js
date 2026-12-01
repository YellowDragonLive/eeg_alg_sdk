// 单一训练与 Ghost 影子竞速内核（均衡防毛刺：5窗中位数+EMA + 双阈值迟滞防抖 + 老手漏桶积分器）
import { appState, MODE_META, median, toDb, fmtMMSS, toast } from "./state.js";
import { sendCmd } from "./ws.js";
import { audioEngine } from "./audio.js";
import { makeDna, createPlantModel, advancePlantByWindow, getDnaFromSummary } from "./botany.js";

const listeners = new Set();

const DEGLITCH = {
  MED_WIN: 5,         // 5 窗 (2.5s) 滑动中位数，100% 削平 <=1s 的孤立毛刺
  EMA_ALPHA: 0.35,    // EMA 平滑系数（时间常数约 1.5s）
  HYST_DB: 0.5,       // Alpha dB 施密特触发器半带宽 (±0.5 dB)
  HYST_REL: 1.0,      // Alpha 占比迟滞半带宽 (±1.0%)
  HYST_COH: 0.03,     // 相干性退出迟滞容差
  ENTER_WINS: 3,      // 进入正反馈需连续达标 1.5s (3 窗)
  EXIT_WINS: 4        // 退出正反馈需连续跌破 2.0s (4 窗)
};

export const engine = {
  phase: "idle", // idle | prep | baseline | training | finished
  mode: "novice_pos",
  themeId: "ink",
  driftThrSec: 6.0,
  sessionStartMs: 0,
  phaseStartMs: 0,
  prepSec: 5,
  calibSec: 30,
  trainTotalSec: 300,
  alphaMetric: "abs",
  adaptive: true,
  useSavedBase: false,
  eyeClosedOnly: false,
  baseAlphaAbs: [], baseAlphaRel: [], baseCoh: [],
  baseAlphaAbsMed: 10.0, baseAlphaRelMed: 15.0, baseCohMed: 0.45,
  alphaThr: 10.0, cohThr: 0.45,
  recentRewards: [], recentAlphaVals: [], recentCohVals: [],
  totalValidWins: 0, totalRewardWins: 0, artifactSkipCount: 0, eyeOpenSkipCount: 0,
  curStreakWins: 0, maxStreakWins: 0, nudgeCount: 0,

  // 方案一：滑动中位数 + EMA 滤波状态
  bufAlphaDb: [], bufAlphaRel: [], bufCoh: [], bufStress: [],
  smoothAlphaDb: null, smoothAlphaRel: null, smoothCoh: null, smoothStress: null,
  smoothAlphaAbs: 0,

  // 方案二：施密特触发器 + 持续确认防抖状态
  inCalmState: false,
  enterHoldWins: 0,
  exitHoldWins: 0,

  // 方案三：老手负向反馈漏桶积分器状态
  driftBucketSec: 0,
  nudgeCooldownSec: 0,

  isRewardNow: false, targetCalmVisual: 0.2,
  promptText: "选择反馈模式与视图，确认 SQI ≥ 60 后点击“开始训练”",
  timerText: "00:00",

  // 确定性植物模型（当前株 + Ghost 影子株）
  plantDna: makeDna(undefined, "ink"),
  livePlant: null,
  ghostEnabled: true,
  ghostSessionId: null,
  ghostSession: null,
  ghostTrainSeries: [],
  ghostCursor: 0,
  ghostStreakWins: 0,
  ghostPlant: null,
  ghostAlphaDb: null,
  ghostDeltaDb: 0,

  timeseries: [],
  trendLabels: [], trendRawAlphaDb: [], trendAlphaDb: [], trendGhostDb: [], trendCoh: [], trendThrDb: [],
  lastSummary: null
};

engine.livePlant = createPlantModel(engine.plantDna, 0.5);

function resetFilters() {
  engine.bufAlphaDb = [];
  engine.bufAlphaRel = [];
  engine.bufCoh = [];
  engine.bufStress = [];
  engine.smoothAlphaDb = null;
  engine.smoothAlphaRel = null;
  engine.smoothCoh = null;
  engine.smoothStress = null;
  engine.smoothAlphaAbs = 0;
  engine.inCalmState = false;
  engine.enterHoldWins = 0;
  engine.exitHoldWins = 0;
  engine.driftBucketSec = 0;
  engine.nudgeCooldownSec = 0;
}

function updateSmoothFilters(alphaDb, alphaRel, cohA, stress) {
  engine.bufAlphaDb.push(alphaDb);
  engine.bufAlphaRel.push(alphaRel);
  engine.bufCoh.push(cohA);
  engine.bufStress.push(stress);
  if (engine.bufAlphaDb.length > DEGLITCH.MED_WIN) {
    engine.bufAlphaDb.shift();
    engine.bufAlphaRel.shift();
    engine.bufCoh.shift();
    engine.bufStress.shift();
  }
  const mDb = median(engine.bufAlphaDb);
  const mRel = median(engine.bufAlphaRel);
  const mCoh = median(engine.bufCoh);
  const mStr = median(engine.bufStress);

  const a = DEGLITCH.EMA_ALPHA;
  engine.smoothAlphaDb = engine.smoothAlphaDb === null ? mDb : (a * mDb + (1 - a) * engine.smoothAlphaDb);
  engine.smoothAlphaRel = engine.smoothAlphaRel === null ? mRel : (a * mRel + (1 - a) * engine.smoothAlphaRel);
  engine.smoothCoh = engine.smoothCoh === null ? mCoh : (a * mCoh + (1 - a) * engine.smoothCoh);
  engine.smoothStress = engine.smoothStress === null ? mStr : (a * mStr + (1 - a) * engine.smoothStress);
  engine.smoothAlphaAbs = Math.pow(10, engine.smoothAlphaDb / 10.0);
}

export function onEngineUpdate(fn) {
  listeners.add(fn);
}

function notify(evtType, payload = {}) {
  listeners.forEach((fn) => {
    try { fn(evtType, payload); } catch (e) { console.error("engine listener error:", e); }
  });
}

export function resetSeed(customSeed) {
  engine.plantDna = makeDna(customSeed, engine.themeId);
  engine.livePlant = createPlantModel(engine.plantDna, 0.5);
  notify("dna_changed", { dna: engine.plantDna });
}

export function setTheme(themeId) {
  engine.themeId = themeId;
  engine.plantDna.theme_id = themeId;
  notify("theme_changed", { themeId });
}

export function setGhostEnabled(enabled) {
  engine.ghostEnabled = Boolean(enabled);
  if (!engine.ghostEnabled) {
    engine.ghostPlant = null;
    engine.ghostAlphaDb = null;
    engine.ghostDeltaDb = 0;
  } else if (engine.ghostSession) {
    prepareGhostModel();
  }
  notify("ghost_changed", {});
}

export function selectBestGhost(sessions) {
  if (!sessions || !sessions.length) return null;
  let best = sessions[0];
  let bestScore = -1e9;
  sessions.forEach((s) => {
    const sc = toDb(s.training_alpha_abs || 0.1) + 0.04 * (s.reward_rate_pct || 0) + 3.0 * (s.training_coh_alpha || 0);
    if (sc > bestScore) { bestScore = sc; best = s; }
  });
  return best;
}

export function requestGhostSession(sessionId) {
  engine.ghostSessionId = sessionId;
  if (!sessionId) {
    engine.ghostSession = null;
    engine.ghostTrainSeries = [];
    engine.ghostPlant = null;
    notify("ghost_changed", {});
    return;
  }
  sendCmd({ cmd: "load_session", id: sessionId, _purpose: "ghost" });
}

export function receiveGhostSession(session) {
  if (!session || !session.summary) return;
  if (engine.ghostSessionId && session.summary.id !== engine.ghostSessionId) return;
  engine.ghostSession = session;
  engine.ghostTrainSeries = (session.timeseries || []).filter((r) => r.phase === "training");
  prepareGhostModel();
  notify("ghost_changed", { session });
}

function prepareGhostModel() {
  if (!engine.ghostEnabled || !engine.ghostSession) {
    engine.ghostPlant = null;
    return;
  }
  const gDna = getDnaFromSummary(engine.ghostSession.summary);
  engine.ghostPlant = createPlantModel(gDna, 0.5);
  engine.ghostCursor = 0;
  engine.ghostStreakWins = 0;
  engine.ghostAlphaDb = null;
  engine.ghostDeltaDb = 0;
}

function enterTrainingPhase(fromSaved) {
  engine.alphaThr = engine.alphaMetric === "abs"
    ? Math.max(0.5, engine.baseAlphaAbsMed * 1.0)
    : Math.max(5.0, engine.baseAlphaRelMed * 0.98);
  engine.cohThr = Math.max(0.25, engine.baseCohMed * 0.98);
  engine.phase = "training";
  engine.phaseStartMs = Date.now();
  resetFilters();
  prepareGhostModel();
  engine.promptText = engine.mode === "expert_neg"
    ? `老手静默纠偏（漏桶防毛刺）：达标静默，累计走神满 ${engine.driftThrSec}s 轻敲木鱼`
    : "进入训练（防毛刺平滑态）：跟随 4 秒吸气、6 秒呼气，自然松开额头";
  toast(fromSaved
    ? `已沿用个人基线：Alpha=${engine.baseAlphaAbsMed.toFixed(1)}µV²`
    : `中位数基线完成：Alpha=${engine.baseAlphaAbsMed.toFixed(1)}µV² (${engine.baseAlphaRelMed.toFixed(1)}%)`);
  audioEngine.playTonePair(523.25, 659.25);
  notify("phase_changed", { phase: "training" });
}

export function startTraining(cfg) {
  engine.mode = cfg.mode || engine.mode;
  engine.calibSec = cfg.calibSec || 30;
  engine.trainTotalSec = (cfg.trainMin || 5) * 60;
  engine.alphaMetric = cfg.alphaMetric || "abs";
  engine.adaptive = Boolean(cfg.adaptive);
  engine.driftThrSec = cfg.driftThrSec || 6.0;
  engine.useSavedBase = Boolean(cfg.useSavedBase) && Boolean(appState.profile && appState.profile.baseline);
  engine.eyeClosedOnly = Boolean(cfg.eyeClosedOnly) && Boolean(appState.profile && appState.profile.eoec_model);

  if (cfg.useSavedBase && !engine.useSavedBase) {
    toast("个人档案暂无已存基线，将自动执行静息校准");
  }

  audioEngine.start(engine.mode, cfg.volume !== undefined ? cfg.volume : 0.55);

  engine.plantDna = makeDna(undefined, engine.themeId);
  engine.livePlant = createPlantModel(engine.plantDna, 0.5);
  resetFilters();
  prepareGhostModel();

  engine.phase = "prep";
  engine.sessionStartMs = Date.now();
  engine.phaseStartMs = engine.sessionStartMs;
  engine.baseAlphaAbs = []; engine.baseAlphaRel = []; engine.baseCoh = [];
  engine.recentRewards = []; engine.recentAlphaVals = []; engine.recentCohVals = [];
  engine.timeseries = [];
  engine.totalValidWins = 0; engine.totalRewardWins = 0;
  engine.artifactSkipCount = 0; engine.eyeOpenSkipCount = 0;
  engine.curStreakWins = 0; engine.maxStreakWins = 0; engine.nudgeCount = 0;
  engine.trendLabels = []; engine.trendRawAlphaDb = []; engine.trendAlphaDb = []; engine.trendGhostDb = []; engine.trendCoh = []; engine.trendThrDb = [];
  engine.lastSummary = null;
  engine.promptText = "请放开鼠标、轻轻闭上双眼、放松眉心与眼皮（5 秒后自动开始）...";
  audioEngine.speak("请轻闭双眼，放松额头，五秒后开始");
  notify("phase_changed", { phase: "prep" });
}

export function stopTraining() {
  if (engine.phase === "idle" || engine.phase === "finished") return;
  const totalSec = Math.round((Date.now() - engine.sessionStartMs) / 1000.0);
  engine.phase = "finished";
  engine.isRewardNow = false;
  engine.targetCalmVisual = 0.2;
  audioEngine.stop();

  const trainSeries = engine.timeseries.filter((r) => r.phase === "training");
  const maxT = trainSeries.length ? trainSeries[trainSeries.length - 1].t : 0;
  const trimCutoff = maxT > 15 ? (maxT - 5.0) : maxT;
  const trimmed = trainSeries.filter((r) => r.t <= trimCutoff);
  const strictClean = trimmed.filter((r) => !r.is_artifact && Math.min(r.sqi_af7 ?? 100, r.sqi_af8 ?? 100) >= 50 && (r.delta_abs ?? 0) <= 1500 && (r.alpha_abs ?? 0) <= 250);
  const cleanTrain = strictClean.length >= 6 ? strictClean : trimmed;

  const medAbs = cleanTrain.length ? median(cleanTrain.map((r) => r.alpha_abs)) : engine.baseAlphaAbsMed;
  const medRel = cleanTrain.length ? median(cleanTrain.map((r) => r.alpha_rel)) : engine.baseAlphaRelMed;
  const medCoh = cleanTrain.length ? median(cleanTrain.map((r) => r.coh_alpha)) : engine.baseCohMed;
  const medStress = cleanTrain.length ? median(cleanTrain.map((r) => r.stress)) : 0;
  const rewWins = cleanTrain.reduce((a, r) => a + (r.rewarded ? 1 : 0), 0);
  const rewardPct = cleanTrain.length ? (100.0 * rewWins / cleanTrain.length) : 0;
  const absLiftPct = engine.baseAlphaAbsMed > 1e-4 ? (100.0 * (medAbs - engine.baseAlphaAbsMed) / engine.baseAlphaAbsMed) : 0;
  const absLiftDb = toDb(medAbs) - toDb(engine.baseAlphaAbsMed);
  const relLift = medRel - engine.baseAlphaRelMed;
  const cohLift = medCoh - engine.baseCohMed;

  const summary = {
    timestamp: new Date().toLocaleString("zh-CN", { hour12: false }),
    subject_id: appState.subjectId,
    training_mode: engine.mode,
    training_mode_name: MODE_META[engine.mode].short,
    plant_dna: engine.plantDna,
    ghost_id: (engine.ghostEnabled && engine.ghostSession) ? engine.ghostSession.summary.id : null,
    deglitch_mode: "balanced_med5_ema_hyst_bucket",
    nudge_count: engine.nudgeCount,
    duration_sec: totalSec,
    valid_windows: cleanTrain.length,
    artifact_skipped_windows: engine.artifactSkipCount,
    metric_mode: engine.alphaMetric,
    stat_method: "median",
    baseline_alpha_abs: Number(engine.baseAlphaAbsMed.toFixed(2)),
    training_alpha_abs: Number(medAbs.toFixed(2)),
    alpha_abs_lift_pct: Number(absLiftPct.toFixed(1)),
    alpha_abs_lift_db: Number(absLiftDb.toFixed(2)),
    baseline_alpha_rel: Number(engine.baseAlphaRelMed.toFixed(2)),
    training_alpha_rel: Number(medRel.toFixed(2)),
    alpha_rel_lift: Number(relLift.toFixed(2)),
    baseline_coh_alpha: Number(engine.baseCohMed.toFixed(3)),
    training_coh_alpha: Number(medCoh.toFixed(3)),
    coh_alpha_lift: Number(cohLift.toFixed(3)),
    mean_stress: Number(medStress.toFixed(1)),
    reward_rate_pct: Number(rewardPct.toFixed(1)),
    max_calm_streak_sec: Number((engine.maxStreakWins * 0.5).toFixed(1))
  };

  engine.lastSummary = summary;
  engine.promptText = "训练完成！专属植株已存入你的“脑电森林”，可随时 100% 复现或导出海报";
  audioEngine.playTonePair(523.25, 783.99);
  audioEngine.speak("训练完成，你的专属植株已种入脑电森林");
  sendCmd({ cmd: "save_session", session: { summary, timeseries: engine.timeseries } });
  notify("finished", { summary });
}

export function onEngineWindow(win) {
  const q0 = win.sqi ? win.sqi[0] : 100;
  const q1 = win.sqi ? win.sqi[1] : 100;
  const minSqi = Math.min(q0, q1);
  const alphaRel = win.alpha || 0;
  const alphaAbs = win.alpha_abs !== undefined ? win.alpha_abs : 0;
  const alphaDb = win.alpha_db !== undefined ? win.alpha_db : toDb(alphaAbs);
  const deltaAbs = win.delta_abs !== undefined ? win.delta_abs : 0;
  const cohA = win.coh_alpha || 0;
  const stress = win.stress || 0;
  const eyeState = win.eye_state || "unknown";

  // 始终更新平滑滤波，让进度条和艺术画面也不被毛刺抖动
  updateSmoothFilters(alphaDb, alphaRel, cohA, stress);

  Object.assign(appState.liveNfb, {
    phase: engine.phase,
    alphaAbs: engine.smoothAlphaAbs,
    alphaDb: engine.smoothAlphaDb,
    rawAlphaDb: alphaDb,
    alphaThrDb: engine.alphaMetric === "abs" ? toDb(engine.alphaThr) : engine.alphaThr,
    cohAlpha: engine.smoothCoh,
    stress: Math.round(engine.smoothStress),
    sqiMin: minSqi,
    eyeState,
    ecProb: win.ec_prob !== undefined ? win.ec_prob : 0.5,
    ghostActive: Boolean(engine.ghostEnabled && engine.ghostSession),
    ghostLabel: engine.ghostSession ? (engine.ghostSession.summary.timestamp || engine.ghostSession.summary.id).slice(5, 16) : "",
    ghostDeltaDb: engine.ghostDeltaDb,
    driftBucketSec: engine.driftBucketSec
  });

  if (engine.phase === "idle" || engine.phase === "finished") {
    notify("window", { win });
    return;
  }

  const tTotal = Number(((Date.now() - engine.sessionStartMs) / 1000.0).toFixed(1));
  const phaseElapsed = (Date.now() - engine.phaseStartMs) / 1000.0;

  if (engine.phase === "prep") {
    const remPrep = Math.max(0, engine.prepSec - phaseElapsed);
    engine.timerText = `00:0${Math.ceil(remPrep)}`;
    if (phaseElapsed >= engine.prepSec) {
      if (engine.useSavedBase && appState.profile.baseline) {
        const b = appState.profile.baseline;
        engine.baseAlphaAbsMed = b.alpha_abs_med;
        engine.baseAlphaRelMed = b.alpha_rel_med;
        engine.baseCohMed = b.coh_alpha_med;
        enterTrainingPhase(true);
      } else {
        engine.phase = "baseline";
        engine.phaseStartMs = Date.now();
        engine.promptText = "保持闭眼放松，跳过前 3 秒瞬态后自动采集静息中位数基线...";
        notify("phase_changed", { phase: "baseline" });
      }
    }
    notify("window", { win });
    return;
  }

  const isSevereArtifact = (minSqi < 40) || (deltaAbs > 3000.0) || (alphaAbs > 300.0);

  if (engine.phase === "baseline") {
    engine.timerText = fmtMMSS(Math.max(0, engine.calibSec - phaseElapsed));
    engine.timeseries.push({
      t: tTotal, phase: "baseline", eye_state: eyeState, is_artifact: isSevereArtifact ? 1 : 0,
      sqi_af7: q0, sqi_af8: q1,
      alpha_abs: alphaAbs, alpha_db: alphaDb, smooth_alpha_db: Number(engine.smoothAlphaDb.toFixed(2)),
      alpha_rel: alphaRel, coh_alpha: cohA,
      delta_abs: deltaAbs, theta_abs: win.theta_abs || 0, beta_abs: win.beta_abs || 0, gamma_abs: win.gamma_abs || 0,
      focus: win.focus, stress: stress, fatigue: win.fatigue, rewarded: 0
    });
    if (phaseElapsed >= 3.0 && !isSevereArtifact) {
      engine.baseAlphaAbs.push(alphaAbs);
      engine.baseAlphaRel.push(alphaRel);
      engine.baseCoh.push(cohA);
    } else if (isSevereArtifact) {
      engine.artifactSkipCount++;
    }
    if (phaseElapsed >= engine.calibSec) {
      const fb = engine.timeseries.filter((r) => r.phase === "baseline");
      const srcA = engine.baseAlphaAbs.length >= 4 ? engine.baseAlphaAbs : fb.map((r) => r.alpha_abs);
      const srcR = engine.baseAlphaRel.length >= 4 ? engine.baseAlphaRel : fb.map((r) => r.alpha_rel);
      const srcC = engine.baseCoh.length >= 4 ? engine.baseCoh : fb.map((r) => r.coh_alpha);
      engine.baseAlphaAbsMed = srcA.length ? median(srcA) : 10.0;
      engine.baseAlphaRelMed = srcR.length ? median(srcR) : 10.0;
      engine.baseCohMed = srcC.length ? median(srcC) : 0.5;
      enterTrainingPhase(false);
    }
    notify("window", { win });
    return;
  }

  // =========================================================================
  // 正式训练：均衡防毛刺决策链路（中位数+EMA -> 双阈值迟滞防抖 -> 老手漏桶）
  // =========================================================================
  const rem = engine.trainTotalSec - phaseElapsed;
  engine.timerText = fmtMMSS(Math.max(0, rem));
  if (rem <= 0) { stopTraining(); return; }

  const eyeBlocked = engine.eyeClosedOnly && (eyeState === "eo_active" || eyeState === "eo");
  let triggerNudge = false;
  let composite = 0.5;

  if (engine.nudgeCooldownSec > 0) {
    engine.nudgeCooldownSec = Math.max(0, engine.nudgeCooldownSec - 0.5);
  }

  if (isSevereArtifact) {
    // 极端伪影：冻结状态机与漏桶，既不给假正反馈也不乱加走神分
    engine.artifactSkipCount++;
    audioEngine.update({ calm01: 0, rewarded: false, triggerNudge: false, breathPhase01: 0.5 });
    engine.promptText = minSqi < 40
      ? "检测到剧烈微动或电极松动 (SQI<40)，已冻结反馈并继续记录..."
      : `检测到大幅动作脉冲 (δ=${deltaAbs.toFixed(0)} µV²)，已冻结反馈并继续记录...`;
  } else if (eyeBlocked) {
    engine.eyeOpenSkipCount++;
    engine.inCalmState = false;
    engine.enterHoldWins = 0;
    engine.curStreakWins = 0;
    audioEngine.update({ calm01: 0, rewarded: false, triggerNudge: false, breathPhase01: 0.5 });
    engine.promptText = "检测到睁眼状态，暂缓奖励（数据完整记录）...";
  } else {
    // 方案二：施密特双阈值迟滞 + 持续确认
    const sDb = engine.smoothAlphaDb;
    const sRel = engine.smoothAlphaRel;
    const sCoh = engine.smoothCoh;
    const sStr = engine.smoothStress;
    const thrDb = toDb(Math.max(0.5, engine.alphaThr));

    const aboveHigh = engine.alphaMetric === "abs"
      ? (sDb >= thrDb + DEGLITCH.HYST_DB && sCoh >= engine.cohThr * 0.90 && sStr <= 85)
      : (sRel >= engine.alphaThr + DEGLITCH.HYST_REL && sCoh >= engine.cohThr * 0.90 && sStr <= 85);

    const belowLow = engine.alphaMetric === "abs"
      ? (sDb <= thrDb - DEGLITCH.HYST_DB || sCoh <= engine.cohThr * 0.85 - DEGLITCH.HYST_COH || sStr > 88)
      : (sRel <= engine.alphaThr - DEGLITCH.HYST_REL || sCoh <= engine.cohThr * 0.85 - DEGLITCH.HYST_COH || sStr > 88);

    if (!engine.inCalmState) {
      if (aboveHigh) {
        engine.enterHoldWins++;
        if (engine.enterHoldWins >= DEGLITCH.ENTER_WINS) {
          engine.inCalmState = true;
          engine.enterHoldWins = 0;
          engine.exitHoldWins = 0;
        }
      } else {
        engine.enterHoldWins = Math.max(0, engine.enterHoldWins - 1);
      }
    } else {
      if (belowLow) {
        engine.exitHoldWins++;
        if (engine.exitHoldWins >= DEGLITCH.EXIT_WINS) {
          engine.inCalmState = false;
          engine.exitHoldWins = 0;
          engine.enterHoldWins = 0;
        }
      } else {
        engine.exitHoldWins = Math.max(0, engine.exitHoldWins - 1);
      }
    }

    const rewarded = engine.inCalmState;
    const alphaVal = engine.alphaMetric === "abs" ? engine.smoothAlphaAbs : sRel;
    const rAlpha = alphaVal / Math.max(0.5, engine.alphaThr);
    const rCoh = sCoh / Math.max(0.1, engine.cohThr);
    composite = 0.65 * Math.min(1.3, rAlpha) + 0.35 * Math.min(1.2, rCoh);

    engine.totalValidWins++;
    engine.recentRewards.push(rewarded ? 1 : 0);
    engine.recentAlphaVals.push(alphaVal);
    engine.recentCohVals.push(sCoh);
    if (engine.recentRewards.length > 40) engine.recentRewards.shift();
    if (engine.recentAlphaVals.length > 40) engine.recentAlphaVals.shift();
    if (engine.recentCohVals.length > 40) engine.recentCohVals.shift();

    // 方案三：老手负向反馈漏桶积分器（走神 +0.5s，达标 -0.5s，不因单点毛刺清零）
    if (rewarded) {
      engine.totalRewardWins++;
      engine.curStreakWins++;
      engine.driftBucketSec = Math.max(0, engine.driftBucketSec - 0.5);
      if (engine.curStreakWins > engine.maxStreakWins) engine.maxStreakWins = engine.curStreakWins;
    } else {
      engine.curStreakWins = 0;
      engine.driftBucketSec = Math.min(engine.driftThrSec + 2.0, engine.driftBucketSec + 0.5);
      if (engine.mode === "expert_neg" && engine.driftBucketSec >= engine.driftThrSec && engine.nudgeCooldownSec <= 0) {
        triggerNudge = true;
        engine.nudgeCount++;
        engine.nudgeCooldownSec = Math.max(6.0, engine.driftThrSec);
        engine.driftBucketSec = engine.driftThrSec * 0.4; // 提醒后部分泄洪，防止连续误敲
      }
    }

    // 自适应阈值（基于平滑后的中位数稳定收敛）
    if (engine.adaptive && engine.recentRewards.length >= 20 && (engine.totalValidWins % 20 === 0)) {
      const rate = engine.recentRewards.reduce((a, b) => a + b, 0) / engine.recentRewards.length;
      if (engine.recentRewards.length >= 40 && rate === 0) {
        engine.alphaThr = Math.max(0.5, Math.min(engine.alphaThr * 0.80, Math.max(0.5, median(engine.recentAlphaVals)) * 0.96));
        engine.cohThr = Math.max(0.20, Math.min(engine.cohThr * 0.92, Math.max(0.20, median(engine.recentCohVals)) * 0.96));
      } else if (rate > 0.75) {
        engine.alphaThr *= 1.06;
        engine.cohThr = Math.min(0.90, engine.cohThr * 1.03);
      } else if (rate < 0.25) {
        engine.alphaThr = Math.max(0.5, engine.alphaThr * 0.88);
        engine.cohThr = Math.max(0.20, engine.cohThr * 0.95);
      } else if (rate < 0.55) {
        engine.alphaThr = Math.max(0.5, engine.alphaThr * 0.94);
        engine.cohThr = Math.max(0.20, engine.cohThr * 0.97);
      }
    }

    engine.isRewardNow = rewarded;
    engine.targetCalmVisual = Math.max(0.15, Math.min(1.0, (composite - 0.5) / 0.75));
    const cycle = (performance.now() / 1000.0) % 10.0;
    const breath01 = cycle < 4.0 ? (cycle / 4.0) : (1.0 - (cycle - 4.0) / 6.0);
    audioEngine.update({
      calm01: engine.targetCalmVisual,
      rewarded: rewarded,
      triggerNudge: triggerNudge,
      breathPhase01: breath01
    });

    if (engine.mode === "expert_neg") {
      engine.promptText = rewarded
        ? `状态稳定 · 保持静默沉浸（走神漏桶 ${engine.driftBucketSec.toFixed(1)}/${engine.driftThrSec}s）`
        : (triggerNudge
          ? "已轻敲木鱼提醒：请随呼气松开眉心，回到静默状态..."
          : `轻微偏离 · 走神漏桶蓄积中 (${engine.driftBucketSec.toFixed(1)}/${engine.driftThrSec}s)，达满才提醒...`);
    } else {
      engine.promptText = rewarded
        ? "平滑趋势持续达标，植株正在稳步生长，保持轻缓呼气..."
        : (engine.enterHoldWins > 0
          ? `正在进入放松态 (${(engine.enterHoldWins * 0.5).toFixed(1)}/1.5s 确认中)...`
          : "放松眼皮与额头，等待平滑趋势越过上阈值...");
    }
  }

  const row = {
    t: tTotal, phase: "training", eye_state: eyeState, is_artifact: isSevereArtifact ? 1 : 0,
    sqi_af7: q0, sqi_af8: q1,
    alpha_abs: alphaAbs, alpha_db: alphaDb, smooth_alpha_db: Number(engine.smoothAlphaDb.toFixed(2)),
    alpha_rel: alphaRel, coh_alpha: cohA, smooth_coh: Number(engine.smoothCoh.toFixed(3)),
    delta_abs: deltaAbs, theta_abs: win.theta_abs || 0, beta_abs: win.beta_abs || 0, gamma_abs: win.gamma_abs || 0,
    focus: win.focus, stress: stress, fatigue: win.fatigue, rewarded: engine.inCalmState ? 1 : 0
  };
  engine.timeseries.push(row);

  advancePlantByWindow(engine.livePlant, row, engine.curStreakWins * 0.5, true);

  if (engine.ghostEnabled && engine.ghostPlant && engine.ghostTrainSeries.length > 0) {
    const gIdx = Math.min(engine.ghostCursor, engine.ghostTrainSeries.length - 1);
    const gRow = engine.ghostTrainSeries[gIdx];
    if (engine.ghostCursor < engine.ghostTrainSeries.length) {
      if (gRow.rewarded) engine.ghostStreakWins++; else engine.ghostStreakWins = 0;
      advancePlantByWindow(engine.ghostPlant, gRow, engine.ghostStreakWins * 0.5, false);
      engine.ghostCursor++;
    }
    const gDb = gRow.smooth_alpha_db !== undefined ? gRow.smooth_alpha_db : (gRow.alpha_db !== undefined ? gRow.alpha_db : toDb(gRow.alpha_abs || 0));
    engine.ghostAlphaDb = Number(gDb.toFixed(2));
    engine.ghostDeltaDb = Number((engine.smoothAlphaDb - gDb).toFixed(2));
    appState.liveNfb.ghostDeltaDb = engine.ghostDeltaDb;
  } else {
    engine.ghostAlphaDb = null;
    engine.ghostDeltaDb = 0;
  }

  appState.liveNfb.rewarded = engine.inCalmState;
  appState.liveNfb.streakSec = engine.curStreakWins * 0.5;
  appState.liveNfb.maxStreakSec = engine.maxStreakWins * 0.5;
  appState.liveNfb.rewardRatePct = engine.totalValidWins > 0 ? (100.0 * engine.totalRewardWins / engine.totalValidWins) : 0;

  engine.trendLabels.push(fmtMMSS(phaseElapsed));
  engine.trendRawAlphaDb.push(Number(alphaDb.toFixed(2)));
  engine.trendAlphaDb.push(Number(engine.smoothAlphaDb.toFixed(2)));
  engine.trendGhostDb.push(engine.ghostAlphaDb);
  engine.trendCoh.push(Number((engine.smoothCoh * 100).toFixed(1)));
  engine.trendThrDb.push(Number((engine.alphaMetric === "abs" ? toDb(engine.alphaThr) : engine.alphaThr).toFixed(2)));
  if (engine.trendLabels.length > 90) {
    engine.trendLabels.shift(); engine.trendRawAlphaDb.shift(); engine.trendAlphaDb.shift();
    engine.trendGhostDb.shift(); engine.trendCoh.shift(); engine.trendThrDb.shift();
  }

  notify("window", { win, row });
}
