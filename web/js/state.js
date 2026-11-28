// 共享应用状态与通用工具函数
export const $ = (id) => document.getElementById(id);

export const SQD_TEXT = {
  0: "正常", 1: "电极脱落", 2: "25Hz干扰", 3: "50Hz干扰",
  4: "剧烈跳变", 5: "信号直线", 6: "高幅伪迹", 7: "高偏置"
};

export const MODE_META = {
  novice_pos: {
    name: "新手 · 正向激励",
    short: "正向激励",
    desc: "达标即持续给予温暖声景渐强 + 颂钵奖励 + 光球舒展，目标奖励率 65%~75%，帮助新手快速建立放松体感。"
  },
  expert_neg: {
    name: "老手 · 静默纠偏",
    short: "静默纠偏",
    desc: "放松达标时全程静默不打扰；仅当连续走神/未达标超过设定秒数时，轻敲一声低沉木鱼提醒，拉回后立即回归静默。"
  },
  tidal_breath: {
    name: "进阶 · 潮汐呼吸",
    short: "潮汐呼吸",
    desc: "轻柔海浪声与 4s 吸气 / 6s 呼气节律同步，达标时声景清澈明亮、偏离时自动收暗低通滤波，零突兀提示音。"
  },
  zen_blind: {
    name: "盲测 · 极简禅修",
    short: "极简禅修",
    desc: "隐藏实时数值与进度条，彻底消除“盯着数字看反而紧张”的观察者效应，仅保留极轻声景与完整事后复盘。"
  }
};

export const appState = {
  wsConnected: false,
  deviceConnected: false,
  deviceInfo: null,
  scannedDevices: [],
  subjectId: "P01_self",
  profile: { subject_id: "P01_self", baseline: null, eoec_model: null },
  sessions: [],
  activeTab: "Train",
  liveNfb: {
    phase: "idle",
    rewarded: false,
    streakSec: 0,
    maxStreakSec: 0,
    alphaAbs: 0,
    alphaDb: 0,
    alphaThrDb: 10,
    cohAlpha: 0.7,
    stress: 35,
    sqiMin: 100,
    eyeState: "unknown",
    ecProb: 0.5,
    rewardRatePct: 0
  }
};

export const toDb = (val) => 10.0 * Math.log10(Math.max(val || 0, 1e-4));

export const median = (arr) => {
  if (!arr || !arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return (s.length % 2 === 1) ? s[m] : 0.5 * (s[m - 1] + s[m]);
};

export const fmtMMSS = (sec) => {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

let _toastTimer = null;
export function toast(msg) {
  const el = $("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.remove("opacity-0");
  clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => el.classList.add("opacity-0"), 2800);
}
