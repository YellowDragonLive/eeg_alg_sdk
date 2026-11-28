// 纯确定性过程式植物渲染引擎（支持实时生长、Ghost 幽灵影子竞速、100% 历史复现、高清海报与森林缩略图）
import { toDb } from "./state.js";

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const THEMES = {
  ink: {
    id: "ink",
    label: "新中式荧光水墨",
    bgTop: "#050c10", bgMid: "#0a191c", bgBot: "#04080b",
    mist: "rgba(52, 211, 153, 0.075)",
    stemBase: "#1e3a3a", stemTip: "#6ee7b7",
    leafColors: ["#10b981", "#34d399", "#6ee7b7", "#0d9488"],
    petalColors: ["#fef3c7", "#fde68a", "#fbbf24", "#ecfdf5"],
    glowColor: "rgba(52, 211, 153, 0.45)",
    ghostStroke: "rgba(148, 163, 184, 0.30)",
    ghostPetal: "rgba(186, 230, 253, 0.25)",
    rootAf7: "rgba(110, 231, 183, 0.58)",
    rootAf8: "rgba(251, 191, 36, 0.42)",
    hudText: "#d1fae5", hudSub: "#6ee7b7",
    borderFrame: "rgba(110, 231, 183, 0.16)",
    seal: true, additiveGlow: true
  },
  biolum: {
    id: "biolum",
    label: "深海生物发光",
    bgTop: "#030614", bgMid: "#08102b", bgBot: "#02040d",
    mist: "rgba(56, 189, 248, 0.095)",
    stemBase: "#0f2c59", stemTip: "#22d3ee",
    leafColors: ["#06b6d4", "#22d3ee", "#34d399", "#818cf8"],
    petalColors: ["#67e8f9", "#c084fc", "#f472b6", "#a7f3d0"],
    glowColor: "rgba(34, 211, 238, 0.58)",
    ghostStroke: "rgba(165, 180, 252, 0.28)",
    ghostPetal: "rgba(196, 181, 253, 0.24)",
    rootAf7: "rgba(34, 211, 238, 0.72)",
    rootAf8: "rgba(192, 132, 252, 0.55)",
    hudText: "#e0f2fe", hudSub: "#38bdf8",
    borderFrame: "rgba(56, 189, 248, 0.22)",
    seal: false, additiveGlow: true
  },
  herbarium: {
    id: "herbarium",
    label: "复古植物标本",
    bgTop: "#141210", bgMid: "#1c1814", bgBot: "#110f0d",
    mist: "rgba(233, 196, 106, 0.055)",
    stemBase: "#5c4d3c", stemTip: "#b5a48b",
    leafColors: ["#6b8e78", "#84a98c", "#a3b18a", "#52796f"],
    petalColors: ["#f4f1de", "#e9c46a", "#e76f51", "#f2cc8f"],
    glowColor: "rgba(233, 196, 106, 0.30)",
    ghostStroke: "rgba(214, 199, 169, 0.24)",
    ghostPetal: "rgba(244, 241, 222, 0.20)",
    rootAf7: "rgba(233, 196, 106, 0.52)",
    rootAf8: "rgba(132, 169, 140, 0.48)",
    hudText: "#f4f1de", hudSub: "#d6c7a9",
    borderFrame: "rgba(214, 199, 169, 0.25)",
    seal: false, additiveGlow: false
  }
};

export const SPECIES = [
  { cn: "青玉蕨", latin: "Pteris Alpha", angleSpread: 0.42, curve: 0.09, leafShape: "fern", maxDepth: 7, branchProb: 0.72 },
  { cn: "寒梅枝", latin: "Prunus Tranquilla", angleSpread: 0.56, curve: 0.14, leafShape: "oval", maxDepth: 7, branchProb: 0.68 },
  { cn: "灵芝珊瑚", latin: "Corallina Coherens", angleSpread: 0.48, curve: 0.05, leafShape: "fan", maxDepth: 7, branchProb: 0.78 },
  { cn: "荧光莲", latin: "Nelumbo Serena", angleSpread: 0.36, curve: 0.11, leafShape: "lotus", maxDepth: 6, branchProb: 0.65 },
  { cn: "银杏枝", latin: "Ginkgo Harmonia", angleSpread: 0.50, curve: 0.07, leafShape: "ginkgo", maxDepth: 7, branchProb: 0.74 }
];

export function hashStringToSeed(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function makeDna(customSeed, themeId = "ink") {
  const seed = (customSeed !== undefined ? customSeed : ((Date.now() ^ Math.floor(Math.random() * 1e9)) >>> 0)) >>> 0;
  const rng = mulberry32(seed);
  const speciesIdx = Math.floor(rng() * SPECIES.length);
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  return {
    seed,
    species_idx: speciesIdx,
    theme_id: themeId,
    specimen_code: `BF-${ymd}-${String(seed % 9999).padStart(4, "0")}`
  };
}

export function getDnaFromSummary(summary) {
  if (summary && summary.plant_dna && summary.plant_dna.seed) {
    return summary.plant_dna;
  }
  const seed = hashStringToSeed(String(summary?.id || summary?.timestamp || "default"));
  const rng = mulberry32(seed);
  const speciesIdx = Math.floor(rng() * SPECIES.length);
  return {
    seed,
    species_idx: speciesIdx,
    theme_id: "ink",
    specimen_code: `BF-${String(seed % 9999).padStart(4, "0")}`
  };
}

export function createPlantModel(dna, baseX = 0.5) {
  const rng = mulberry32(dna.seed >>> 0);
  const species = SPECIES[(dna.species_idx || 0) % SPECIES.length];
  const model = {
    dna,
    species,
    rng,
    baseX,
    branches: [],
    leaves: [],
    flowers: [],
    spores: [],
    growthBudget: 1.0,
    lastBloomStreak: 0,
    stepCount: 0
  };
  model.branches.push({
    x: baseX, y: 0.84,
    angle: -Math.PI / 2 + (rng() - 0.5) * 0.08,
    len: 0.084,
    progress: 0.2,
    depth: 0,
    thickness: 7.4,
    spawned: false,
    swayOffset: rng() * Math.PI * 2,
    parentIdx: -1
  });
  return model;
}

export function growPlantStep(model, coherence01 = 0.75, alphaBoost01 = 0.7, maxBranches = 240) {
  if (model.branches.length > maxBranches) return;
  const sp = model.species;
  const rng = model.rng;
  const candidates = [];

  for (let i = 0; i < model.branches.length; i++) {
    const b = model.branches[i];
    if (b.progress < 1.0) {
      b.progress = Math.min(1.0, b.progress + 0.16 + 0.14 * alphaBoost01);
    } else if (!b.spawned && b.depth < sp.maxDepth) {
      candidates.push(i);
    }
  }

  if (candidates.length > 0) {
    const pickCount = Math.min(2, candidates.length);
    for (let k = 0; k < pickCount; k++) {
      const ci = candidates[Math.floor(rng() * candidates.length)];
      const parent = model.branches[ci];
      if (parent.spawned) continue;
      parent.spawned = true;

      const tipX = parent.x + Math.cos(parent.angle) * parent.len;
      const tipY = parent.y + Math.sin(parent.angle) * parent.len;
      const symNoise = (1.0 - Math.max(0.2, Math.min(1.0, coherence01))) * 0.34;
      const numChildren = (parent.depth < 2 || rng() < sp.branchProb) ? 2 : 1;

      for (let c = 0; c < numChildren; c++) {
        const side = numChildren === 2 ? (c === 0 ? -1 : 1) : (rng() < 0.5 ? -1 : 1);
        const spread = sp.angleSpread * (0.72 + rng() * 0.45) + (rng() - 0.5) * symNoise;
        let childAngle = parent.angle + side * spread + (rng() - 0.5) * sp.curve;
        childAngle = childAngle * 0.86 + (-Math.PI / 2) * 0.14;
        const childLen = parent.len * (0.74 + rng() * 0.16);
        model.branches.push({
          x: tipX, y: tipY,
          angle: childAngle,
          len: Math.max(0.022, childLen),
          progress: 0.0,
          depth: parent.depth + 1,
          thickness: Math.max(1.1, parent.thickness * 0.72),
          spawned: false,
          swayOffset: parent.swayOffset + 0.45 + rng() * 0.3,
          parentIdx: ci
        });
      }

      if (parent.depth >= 1 && model.leaves.length < 300) {
        const leafCnt = parent.depth >= 3 ? 2 : 1;
        for (let l = 0; l < leafCnt; l++) {
          model.leaves.push({
            branchIdx: ci,
            t: 0.55 + rng() * 0.45,
            side: l === 0 ? -1 : 1,
            size: 7 + rng() * 9.5 * (1.0 - parent.depth * 0.08),
            colorIdx: Math.floor(rng() * 4),
            bloom: 1.0
          });
        }
      }
    }
  }
}

export function spawnPlantBlossom(model, isBig = false, emitSpores = true) {
  if (model.flowers.length > 70 || model.branches.length < 3) return;
  const rng = model.rng;
  const tips = model.branches
    .map((b, idx) => ({ b, idx }))
    .filter((o) => o.b.depth >= 2 && o.b.progress >= 0.8);
  if (!tips.length) return;
  const pick = tips[Math.floor(rng() * tips.length)];
  model.flowers.push({
    branchIdx: pick.idx,
    petals: 5 + Math.floor(rng() * 4),
    maxR: (isBig ? 14 : 9) + rng() * 6.5,
    bloom: emitSpores ? 0.05 : 1.0,
    colorIdx: Math.floor(rng() * 4),
    rot: rng() * Math.PI * 2
  });
  if (emitSpores) {
    const tipX = pick.b.x + Math.cos(pick.b.angle) * pick.b.len;
    const tipY = pick.b.y + Math.sin(pick.b.angle) * pick.b.len;
    for (let s = 0; s < (isBig ? 7 : 3); s++) {
      model.spores.push({
        x: tipX + (rng() - 0.5) * 0.04,
        y: tipY + (rng() - 0.5) * 0.04,
        vx: (rng() - 0.5) * 0.00045,
        vy: -(0.00035 + rng() * 0.00075),
        life: 1.0,
        size: 1.5 + rng() * 2.2
      });
    }
  }
}

// 确定性推进单帧（0.5s 窗口）：实时训练与历史复现走完全一致的逻辑！
export function advancePlantByWindow(model, row, curStreakSec, emitSpores = true) {
  model.stepCount++;
  const coh = row.coh_alpha !== undefined ? row.coh_alpha : 0.7;
  const rewarded = Boolean(row.rewarded);
  const boost = rewarded ? 1.0 : 0.22;
  model.growthBudget += boost * 0.55;
  if (model.growthBudget >= 1.0) {
    model.growthBudget -= 1.0;
    growPlantStep(model, coh, boost);
  }
  if (rewarded && curStreakSec >= 6 && (curStreakSec - model.lastBloomStreak >= 6)) {
    model.lastBloomStreak = curStreakSec;
    spawnPlantBlossom(model, curStreakSec >= 18, emitSpores);
  }
  if (!rewarded) model.lastBloomStreak = 0;
}

// 100% 确定性从历史 Session 复现整棵植株（支持 full timeseries 或轻量 summary 缩略图）
export function compilePlantFromSession(session, baseX = 0.5, maxSteps = 999999) {
  const summary = session.summary || session;
  const dna = getDnaFromSummary(summary);
  const model = createPlantModel(dna, baseX);
  const ts = (session.timeseries || []).filter((r) => r.phase === "training");

  if (ts.length > 0) {
    let streakWins = 0;
    const n = Math.min(ts.length, maxSteps);
    for (let i = 0; i < n; i++) {
      const r = ts[i];
      if (r.rewarded) streakWins++; else streakWins = 0;
      advancePlantByWindow(model, r, streakWins * 0.5, false);
    }
  } else {
    // 轻量摘要快速重建（用于森林网格缩略图瞬时渲染）
    const steps = Math.max(12, Math.min(110, Math.round((summary.valid_windows || 120) * 0.16)));
    const coh = summary.training_coh_alpha || 0.7;
    const rewRate = (summary.reward_rate_pct || 45) / 100.0;
    for (let i = 0; i < steps; i++) {
      growPlantStep(model, coh, 0.35 + rewRate * 0.65, 160);
    }
    const flowers = Math.max(2, Math.min(28, Math.round((summary.max_calm_streak_sec || 6) * 0.6 + rewRate * 10)));
    for (let f = 0; f < flowers; f++) {
      spawnPlantBlossom(model, f % 4 === 0, false);
    }
  }
  // 确保所有枝叶花朵完整展开
  model.branches.forEach((b) => { b.progress = Math.max(b.progress, 0.85); });
  model.leaves.forEach((l) => { l.bloom = 1.0; });
  model.flowers.forEach((f) => { f.bloom = 1.0; });
  return model;
}

function drawPlantGeometry(ctx, model, w, h, th, windPhase, windStrength, cohAlpha, isGhost) {
  const pts = new Array(model.branches.length);
  const scaleMin = Math.min(w, h);
  for (let i = 0; i < model.branches.length; i++) {
    const b = model.branches[i];
    const sway = Math.sin(windPhase + b.swayOffset) * 0.022 * windStrength * (b.depth + 0.5);
    const sx = b.parentIdx < 0 ? w * b.x : pts[b.parentIdx].ex;
    const sy = b.parentIdx < 0 ? h * b.y : pts[b.parentIdx].ey;
    const effAngle = b.angle + sway;
    const segPx = b.len * scaleMin * b.progress;
    pts[i] = { sx, sy, ex: sx + Math.cos(effAngle) * segPx, ey: sy + Math.sin(effAngle) * segPx, angle: effAngle, b };
  }

  // 枝干
  ctx.save();
  ctx.lineCap = "round";
  if (isGhost) ctx.setLineDash([4, 3]);
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (p.b.progress <= 0.01) continue;
    if (isGhost) {
      ctx.strokeStyle = th.ghostStroke;
      ctx.shadowBlur = 0;
    } else {
      const grad = ctx.createLinearGradient(p.sx, p.sy, p.ex, p.ey);
      grad.addColorStop(0, th.stemBase);
      grad.addColorStop(1, th.stemTip);
      ctx.strokeStyle = grad;
      ctx.shadowColor = th.glowColor;
      ctx.shadowBlur = (th.additiveGlow && p.b.depth >= 2) ? (5 + cohAlpha * 8) : 0;
    }
    ctx.lineWidth = Math.max(1.0, p.b.thickness * (scaleMin / 620) * (isGhost ? 0.85 : 1.0));
    ctx.beginPath();
    ctx.moveTo(p.sx, p.sy);
    ctx.lineTo(p.ex, p.ey);
    ctx.stroke();
  }
  ctx.restore();

  // 叶片
  for (let i = 0; i < model.leaves.length; i++) {
    const lf = model.leaves[i];
    const p = pts[lf.branchIdx];
    if (!p || p.b.progress < lf.t) continue;
    lf.bloom = Math.min(1.0, lf.bloom + 0.04);
    const lx = p.sx + (p.ex - p.sx) * lf.t;
    const ly = p.sy + (p.ey - p.sy) * lf.t;
    const sz = lf.size * lf.bloom * (scaleMin / 620);
    ctx.save();
    ctx.translate(lx, ly);
    ctx.rotate(p.angle + lf.side * 0.78);
    ctx.fillStyle = isGhost ? th.ghostStroke : th.leafColors[lf.colorIdx % th.leafColors.length];
    ctx.globalAlpha = isGhost ? 0.25 : (th.id === "herbarium" ? 0.78 : 0.68);
    ctx.beginPath();
    if (model.species.leafShape === "ginkgo" || model.species.leafShape === "fan") {
      ctx.moveTo(0, 0); ctx.arc(0, 0, sz * 1.1, -0.55, 0.55); ctx.closePath();
    } else {
      ctx.moveTo(0, 0);
      ctx.quadraticCurveTo(sz * 0.6, -sz * 0.45, sz * 1.4, 0);
      ctx.quadraticCurveTo(sz * 0.6, sz * 0.45, 0, 0);
    }
    ctx.fill();
    ctx.restore();
  }

  // 花朵
  for (let i = 0; i < model.flowers.length; i++) {
    const fl = model.flowers[i];
    const p = pts[fl.branchIdx];
    if (!p) continue;
    fl.bloom = Math.min(1.0, fl.bloom + 0.03);
    const r = fl.maxR * fl.bloom * (scaleMin / 620);
    const col = isGhost ? th.ghostPetal : th.petalColors[fl.colorIdx % th.petalColors.length];
    ctx.save();
    ctx.translate(p.ex, p.ey);
    ctx.rotate(fl.rot + Math.sin(windPhase + i) * 0.07);
    if (!isGhost && th.additiveGlow) {
      ctx.shadowColor = col; ctx.shadowBlur = 13;
    }
    ctx.fillStyle = col;
    ctx.globalAlpha = isGhost ? 0.35 : 0.86;
    for (let k = 0; k < fl.petals; k++) {
      ctx.rotate((Math.PI * 2) / fl.petals);
      ctx.beginPath();
      ctx.ellipse(r * 0.55, 0, r * 0.55, r * 0.24, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    if (!isGhost) {
      ctx.fillStyle = "#ffffff";
      ctx.beginPath(); ctx.arc(0, 0, r * 0.18, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
  }

  // 孢子（仅实体植株）
  if (!isGhost) {
    for (let i = model.spores.length - 1; i >= 0; i--) {
      const sp = model.spores[i];
      sp.x += sp.vx + Math.sin(windPhase + i) * 0.0002;
      sp.y += sp.vy;
      sp.life -= 0.004;
      if (sp.life <= 0) { model.spores.splice(i, 1); continue; }
      ctx.save();
      ctx.fillStyle = th.petalColors[i % th.petalColors.length];
      ctx.globalAlpha = sp.life * 0.85;
      ctx.beginPath(); ctx.arc(sp.x * w, sp.y * h, sp.size, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }
  }
}

export function renderBotanyScene(ctx, w, h, opts) {
  const {
    themeId = "ink",
    liveModel,
    ghostModel = null,
    rootAf7 = null,
    rootAf8 = null,
    sparkAlpha = [],
    telemetry = {},
    ts = performance.now(),
    windPhase = 0,
    windStrength = 0.2,
    showHud = true,
    forExport = false,
    demoWave = false
  } = opts;
  const th = THEMES[themeId] || THEMES.ink;

  // 背景
  const bg = ctx.createLinearGradient(0, 0, 0, h);
  bg.addColorStop(0, th.bgTop);
  bg.addColorStop(0.55, th.bgMid);
  bg.addColorStop(1, th.bgBot);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  // 呼吸光晕
  const cycle = (ts / 1000.0) % 10.0;
  const breath = cycle < 4.0
    ? (0.5 - 0.5 * Math.cos(Math.PI * (cycle / 4.0)))
    : (0.5 + 0.5 * Math.cos(Math.PI * ((cycle - 4.0) / 6.0)));
  const auraR = Math.min(w, h) * (0.28 + 0.08 * breath);
  const aura = ctx.createRadialGradient(w * 0.5, h * 0.54, auraR * 0.05, w * 0.5, h * 0.54, auraR * 1.45);
  aura.addColorStop(0, th.mist);
  aura.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = aura;
  ctx.fillRect(0, 0, w, h);

  ctx.strokeStyle = th.borderFrame;
  ctx.lineWidth = 1;
  ctx.strokeRect(14, 14, w - 28, h - 28);

  // 底部 AF7/AF8 实时脑波根系
  if (rootAf7 && rootAf8) {
    const baseLineY = h * 0.84;
    const drawWave = (buf, color, yOff, amp) => {
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = forExport ? 2.2 : 1.5;
      if (th.additiveGlow) { ctx.shadowColor = color; ctx.shadowBlur = 8; }
      ctx.beginPath();
      for (let i = 0; i < buf.length; i++) {
        const x = w * 0.08 + (i / (buf.length - 1)) * w * 0.84;
        const env = Math.sin((i / (buf.length - 1)) * Math.PI);
        const v = demoWave
          ? Math.sin(i * 0.16 + ts * 0.004 + yOff) * 18 + Math.sin(i * 0.07 - ts * 0.002) * 10
          : Math.max(-80, Math.min(80, buf[i]));
        const y = baseLineY + yOff + (v / 80.0) * amp * env;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.restore();
    };
    drawWave(rootAf7, th.rootAf7, 6, h * 0.032);
    drawWave(rootAf8, th.rootAf8, 16, h * 0.026);
  }

  // 先画 Ghost 影子植株（半透明月光剪影），再画此刻的发光实体植株
  if (ghostModel) {
    drawPlantGeometry(ctx, ghostModel, w, h, th, windPhase * 0.7, 0.12, 0.7, true);
  }
  if (liveModel) {
    drawPlantGeometry(ctx, liveModel, w, h, th, windPhase, windStrength, telemetry.cohAlpha || 0.7, false);
  }

  if (th.seal) {
    ctx.save();
    ctx.strokeStyle = "rgba(225, 29, 72, 0.72)";
    ctx.fillStyle = "rgba(225, 29, 72, 0.15)";
    ctx.lineWidth = 1.5;
    ctx.fillRect(w - 50, h - 76, 24, 42);
    ctx.strokeRect(w - 50, h - 76, 24, 42);
    ctx.fillStyle = "rgba(244, 63, 94, 0.9)";
    ctx.font = "bold 12px serif";
    ctx.textAlign = "center";
    ctx.fillText("静", w - 38, h - 58);
    ctx.fillText("心", w - 38, h - 42);
    ctx.restore();
  }

  // 内行遥测角标 HUD（含 Ghost 领先/落后差值）
  if ((showHud || forExport) && liveModel) {
    ctx.save();
    const pad = 26;
    ctx.fillStyle = th.hudText;
    ctx.font = `600 ${forExport ? 26 : 15}px -apple-system, "PingFang SC", sans-serif`;
    ctx.fillText(`${liveModel.species.cn}  ${liveModel.species.latin}`, pad, pad + (forExport ? 24 : 14));
    ctx.fillStyle = th.hudSub;
    ctx.globalAlpha = 0.78;
    ctx.font = `${forExport ? 16 : 11}px ui-monospace, monospace`;
    ctx.fillText(`SPECIMEN ${liveModel.dna.specimen_code} · ${th.label}`, pad, pad + (forExport ? 48 : 30));

    ctx.textAlign = "right";
    const eyeTxt = telemetry.eyeState === "ec" ? `闭眼静息 ${((telemetry.ecProb || 0.5) * 100).toFixed(0)}%`
      : (telemetry.eyeState === "eo" ? "睁眼静息" : (telemetry.eyeState === "eo_active" ? "睁眼活动" : "250Hz 实时"));
    ctx.fillStyle = th.hudText;
    ctx.globalAlpha = 0.9;
    ctx.fillText(`SQI ${(telemetry.sqiMin || 0).toFixed(0)} · ${eyeTxt}`, w - pad, pad + (forExport ? 22 : 14));

    if (telemetry.ghostActive && telemetry.ghostLabel) {
      const d = telemetry.ghostDeltaDb || 0;
      ctx.fillStyle = d >= 0 ? "#34d399" : "#fbbf24";
      ctx.fillText(`vs 影子(${telemetry.ghostLabel}): ${d >= 0 ? "+" : ""}${d.toFixed(1)} dB`, w - pad, pad + (forExport ? 46 : 32));
    }

    ctx.textAlign = "left";
    const infoY = h - pad - (forExport ? 16 : 6);
    ctx.fillStyle = th.hudText;
    ctx.globalAlpha = 0.85;
    ctx.font = `${forExport ? 18 : 11}px ui-monospace, monospace`;
    ctx.fillText(
      `α ${(telemetry.alphaAbs || 0).toFixed(1)}µV² (${(telemetry.alphaDb || 0).toFixed(1)}dB) · Coh ${(telemetry.cohAlpha || 0).toFixed(2)} · Streak ${(telemetry.streakSec || 0).toFixed(1)}s · Stress ${telemetry.stress || 0}`,
      pad, infoY
    );

    if (sparkAlpha.length > 2) {
      const sw = forExport ? 240 : 140;
      const sh = forExport ? 44 : 26;
      const sx0 = pad;
      const sy0 = infoY - (forExport ? 64 : 40);
      const minV = Math.min(...sparkAlpha) - 1;
      const maxV = Math.max(...sparkAlpha) + 1;
      ctx.strokeStyle = th.stemTip;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      sparkAlpha.forEach((v, idx) => {
        const x = sx0 + (idx / (sparkAlpha.length - 1)) * sw;
        const y = sy0 + sh - ((v - minV) / Math.max(1e-3, maxV - minV)) * sh;
        if (idx === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }
    ctx.restore();
  }
}

// 渲染单棵迷你植株缩略图（用于每月打卡森林矩阵）
export function renderForestThumbnail(canvas, summary, themeId = "ink") {
  const ctx = canvas.getContext("2d");
  const w = canvas.width, h = canvas.height;
  const th = THEMES[themeId] || THEMES.ink;
  const bg = ctx.createLinearGradient(0, 0, 0, h);
  bg.addColorStop(0, th.bgTop);
  bg.addColorStop(1, th.bgBot);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  const model = compilePlantFromSession(summary, 0.5);
  drawPlantGeometry(ctx, model, w, h, th, 0.3, 0.0, summary.training_coh_alpha || 0.7, false);
}
