// 多范式神经反馈音频引擎 + 语音/提示音播报
class FeedbackAudioEngine {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.padGain = null;
    this.noiseGain = null;
    this.noiseFilter = null;
    this.volume = 0.5;
    this.mode = "novice_pos";
    this.lastChimeTs = 0;
    this.lastNudgeTs = 0;
    this.running = false;
  }

  ensureCtx() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.volume;
      this.master.connect(this.ctx.destination);

      // 1. 温暖和声底噪 (174Hz / 261.6Hz / 348Hz)
      this.padGain = this.ctx.createGain();
      this.padGain.gain.value = 0.0;
      const lp = this.ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.value = 620;
      this.padGain.connect(lp);
      lp.connect(this.master);

      [174.0, 261.63, 348.0].forEach((freq, i) => {
        const osc = this.ctx.createOscillator();
        const g = this.ctx.createGain();
        osc.type = i === 0 ? "sine" : "triangle";
        osc.frequency.value = freq;
        g.gain.value = i === 0 ? 0.45 : 0.16;
        osc.connect(g);
        g.connect(this.padGain);
        osc.start();
      });

      // 2. 粉红噪声海浪通道（用于潮汐呼吸模式）
      const bufSize = this.ctx.sampleRate * 2;
      const noiseBuf = this.ctx.createBuffer(1, bufSize, this.ctx.sampleRate);
      const out = noiseBuf.getChannelData(0);
      let b0 = 0, b1 = 0, b2 = 0;
      for (let i = 0; i < bufSize; i++) {
        const white = Math.random() * 2 - 1;
        b0 = 0.997 * b0 + white * 0.029;
        b1 = 0.985 * b1 + white * 0.032;
        b2 = 0.950 * b2 + white * 0.048;
        out[i] = (b0 + b1 + b2 + white * 0.015) * 0.35;
      }
      const noiseSrc = this.ctx.createBufferSource();
      noiseSrc.buffer = noiseBuf;
      noiseSrc.loop = true;
      this.noiseFilter = this.ctx.createBiquadFilter();
      this.noiseFilter.type = "lowpass";
      this.noiseFilter.frequency.value = 320;
      this.noiseGain = this.ctx.createGain();
      this.noiseGain.gain.value = 0.0;
      noiseSrc.connect(this.noiseFilter);
      this.noiseFilter.connect(this.noiseGain);
      this.noiseGain.connect(this.master);
      noiseSrc.start();
    }
    if (this.ctx.state === "suspended") this.ctx.resume();
  }

  start(mode, vol) {
    this.ensureCtx();
    this.mode = mode;
    this.setVolume(vol);
    this.running = true;
    this.lastChimeTs = 0;
    this.lastNudgeTs = 0;
  }

  setVolume(v) {
    this.volume = Math.max(0, Math.min(1, v));
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.08);
    }
  }

  setMode(mode) {
    this.mode = mode;
    if (!this.running || !this.ctx) return;
    const now = this.ctx.currentTime;
    if (mode === "expert_neg") {
      this.padGain.gain.setTargetAtTime(0.0, now, 0.3);
      this.noiseGain.gain.setTargetAtTime(0.0, now, 0.3);
    }
  }

  // 新手正向奖励：清澈颂钵提示音
  playRewardBowl() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    [528.0, 792.0].forEach((freq, idx) => {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now);
      g.gain.setValueAtTime(0.001, now);
      g.gain.exponentialRampToValueAtTime(idx === 0 ? 0.18 : 0.06, now + 0.05);
      g.gain.exponentialRampToValueAtTime(0.0001, now + 2.8);
      osc.connect(g); g.connect(this.master);
      osc.start(now); osc.stop(now + 2.9);
    });
  }

  // 老手负向纠偏：极温和低沉木鱼/水滴微提醒（不惊扰）
  playGentleNudge() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(310.0, now);
    osc.frequency.exponentialRampToValueAtTime(215.0, now + 0.28);
    g.gain.setValueAtTime(0.001, now);
    g.gain.exponentialRampToValueAtTime(0.22, now + 0.025);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.55);
    osc.connect(g); g.connect(this.master);
    osc.start(now); osc.stop(now + 0.6);
  }

  // 实时反馈更新：calm01 (0..1), rewarded (bool), driftSec (连续未达标秒数), driftThrSec (老手纠偏阈值秒数)
  update({ calm01, rewarded, driftSec, driftThrSec, breathPhase01 }) {
    if (!this.running || !this.ctx) return;
    const now = this.ctx.currentTime;

    if (this.mode === "novice_pos") {
      this.noiseGain.gain.setTargetAtTime(0.0, now, 0.3);
      this.padGain.gain.setTargetAtTime(rewarded ? (0.14 + 0.24 * calm01) : 0.02, now, 0.45);
      if (rewarded && (performance.now() - this.lastChimeTs > 4800)) {
        this.playRewardBowl();
        this.lastChimeTs = performance.now();
      }
    } else if (this.mode === "expert_neg") {
      // 老手默认静默；仅连续偏离超过 driftThrSec 时轻敲木鱼提醒（至少间隔 driftThrSec 秒）
      this.padGain.gain.setTargetAtTime(0.0, now, 0.25);
      this.noiseGain.gain.setTargetAtTime(0.0, now, 0.25);
      if (!rewarded && driftSec >= driftThrSec && (performance.now() - this.lastNudgeTs > driftThrSec * 1000)) {
        this.playGentleNudge();
        this.lastNudgeTs = performance.now();
      }
    } else if (this.mode === "tidal_breath") {
      // 潮汐呼吸：海浪音量随 4-6 呼吸节律起伏，滤波截止频率随放松度打开/收暗
      this.padGain.gain.setTargetAtTime(rewarded ? 0.08 : 0.01, now, 0.5);
      const tideVol = 0.08 + 0.16 * (breathPhase01 || 0.5);
      const cutoff = rewarded ? (420 + 580 * calm01) : 220;
      this.noiseGain.gain.setTargetAtTime(tideVol, now, 0.35);
      this.noiseFilter.frequency.setTargetAtTime(cutoff, now, 0.45);
    } else if (this.mode === "zen_blind") {
      // 盲测极简：极轻低频和声微弱起伏
      this.noiseGain.gain.setTargetAtTime(0.0, now, 0.3);
      this.padGain.gain.setTargetAtTime(rewarded ? (0.06 + 0.08 * calm01) : 0.015, now, 0.7);
    }
  }

  stop() {
    this.running = false;
    if (this.ctx) {
      const now = this.ctx.currentTime;
      if (this.padGain) this.padGain.gain.setTargetAtTime(0.0, now, 0.2);
      if (this.noiseGain) this.noiseGain.gain.setTargetAtTime(0.0, now, 0.2);
    }
  }

  playTonePair(f1, f2) {
    this.ensureCtx();
    const now = this.ctx.currentTime;
    [f1, f2].forEach((f, idx) => {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(f, now + idx * 0.16);
      g.gain.setValueAtTime(0.001, now + idx * 0.16);
      g.gain.exponentialRampToValueAtTime(0.18, now + idx * 0.16 + 0.03);
      g.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.16 + 0.36);
      osc.connect(g); g.connect(this.master);
      osc.start(now + idx * 0.16);
      osc.stop(now + idx * 0.16 + 0.4);
    });
  }

  speak(text) {
    try {
      if ("speechSynthesis" in window) {
        window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(text);
        u.lang = "zh-CN";
        u.rate = 1.0;
        window.speechSynthesis.speak(u);
      }
    } catch (e) {}
  }
}

export const audioEngine = new FeedbackAudioEngine();
