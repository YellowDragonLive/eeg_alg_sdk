"""
Windows 无编译器环境自动回退引擎（NumPy / SciPy 实现）。

当 Windows 电脑尚未编译 `eeg_alg.dll` 时，`eeg_ble_server.py` 会自动无缝回退到本模块，
保持与 C99 核心库完全一致的输入/输出结构、滤波系数、频段划分与二进制蓝牙帧解码。
编译 `c_core/build_win.bat` 生成 `eeg_alg.dll` 后，系统会自动切换回 C99 极速引擎。
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import List, Optional, Sequence, Tuple

import numpy as np
from scipy.signal import sosfilt

from .bindings import (
    EEG_FFT_WIN,
    EegBandEnergy,
    EegCoherenceBands,
    EegResult,
    EegSqdFlag,
)

ADC24_UV_SCALE = 0.02404054005940755

FILT1_SOS = np.array(
    [
        [0.311538774228124, 0.623077548456248, 0.311538774228124, 1.0, 0.0736238463849783, 0.172531250527518],
        [0.00335294643902567, -0.00670589287805134, 0.00335294643902567, 1.0, -1.90886497891192, 0.911279007236065],
        [279.284972009193, -558.569944018386, 279.284972009193, 1.0, -1.95979168899663, 0.962270121310565],
        [0.0594633014335182, -0.0367619511873464, 0.0594633014335182, 1.0, -0.603069256508999, 0.950956781501069],
        [1.60037263931895, -0.989397147986892, 1.60037263931895, 1.0, -0.578174027308896, 0.959957449423027],
        [0.329557556928536, -0.203742115374692, 0.329557556928536, 1.0, -0.633385592112332, 0.960332677301608],
        [1.79017169208869, -1.10673647064671, 1.79017169208869, 1.0, -0.567968771835226, 0.984473568901825],
        [16.4201677630197, -10.1514277081815, 16.4201677630197, 1.0, -0.658268694604014, 0.984711116556859],
    ],
    dtype=np.float64,
)

FILT2_SOS = np.array(
    [[0.674878167862040, -1.34975633572408, 0.674878167862040, 1.0, -1.24110061349823, 0.458412057949929]],
    dtype=np.float64,
)

BAND_BINS = (
    (2, 8),    # 0 delta
    (8, 16),   # 1 theta
    (16, 27),  # 2 alpha
    (16, 20),  # 3 low alpha
    (20, 27),  # 4 high alpha
    (27, 31),  # 5 smr
    (27, 76),  # 6 beta
    (41, 76),  # 7 high beta
    (76, 92),  # 8 gamma
    (27, 45),  # 9 AC beta
)

HAMMING_512 = np.hamming(512) * 1.586
HAMMING_256 = np.hamming(256)


@dataclass
class DecodedBleFrame:
    frame_ok: bool
    frame_index: int
    af7: np.ndarray
    af8: np.ndarray
    af7_leadoff: List[int]
    af8_leadoff: List[int]


def decode_ble_bytes(raw: bytes | bytearray, is_ks1092: bool = False) -> DecodedBleFrame:
    """解码标准 24-bit（8B/组）或 KS1092（6B/组）蓝牙原始字节帧。"""
    n = len(raw)
    if n < 3:
        return DecodedBleFrame(False, 0, np.empty(0), np.empty(0), [], [])
    group_sz = 6 if is_ks1092 else 8
    frame_idx = raw[0]
    declared = raw[1]
    cnt = (n - 3) // group_sz
    if declared < 3 or cnt != (declared - 3) // group_sz:
        return DecodedBleFrame(False, frame_idx, np.empty(0), np.empty(0), [], [])

    af7, af8, lo7, lo8 = [], [], [], []
    for i in range(cnt):
        base = 2 + i * group_sz
        if base + group_sz - 1 >= n:
            break
        hdr = raw[base]
        if hdr == 0x80:
            continue
        lo7.append(1 if (hdr & 0x40) else 0)
        lo8.append(1 if (hdr & 0x20) else 0)
        if is_ks1092:
            v7 = (raw[base + 2] << 8) | raw[base + 3]
            v8 = (raw[base + 4] << 8) | raw[base + 5]
            af7.append((600.0 * v7 * 6.0) / 4096.0)
            af8.append((600.0 * v8 * 6.0) / 4096.0)
        else:
            v7 = (raw[base + 2] << 16) | (raw[base + 3] << 8) | raw[base + 4]
            if v7 & 0x800000:
                v7 = v7 - 0xFFFFFF + 1
            v8 = (raw[base + 5] << 16) | (raw[base + 6] << 8) | raw[base + 7]
            if v8 & 0x800000:
                v8 = v8 - 0xFFFFFF + 1
            af7.append(v7 * ADC24_UV_SCALE)
            af8.append(v8 * ADC24_UV_SCALE)

    return DecodedBleFrame(
        True,
        frame_idx,
        np.asarray(af7, dtype=np.float64),
        np.asarray(af8, dtype=np.float64),
        lo7,
        lo8,
    )


def _sqi_evaluate_512(raw: np.ndarray, filt1: np.ndarray, hw_leadoff: int = 0) -> Tuple[EegSqdFlag, float, bool]:
    abs_max = float(np.max(np.abs(raw)))
    diffs = np.abs(np.diff(raw))
    max_diff = float(np.max(diffs))
    csum = np.cumsum(np.insert(diffs, 0, 0.0))
    flat_min = float(np.min(csum[19:] - csum[:-19]))
    dc_abs = float(abs(np.median(raw)))
    bp_std = float(np.std(filt1))
    bp_mad = float(1.4826 * np.median(np.abs(filt1 - np.median(filt1))))

    if hw_leadoff != 0 or abs_max >= 200000.0:
        return EegSqdFlag.LEAD_OFF, 0.0, False
    if flat_min < 5.0 or bp_std < 0.8:
        return EegSqdFlag.FLATLINE, 5.0, False

    spec = np.abs(np.fft.rfft(raw - np.median(raw))) ** 2
    p_eeg = float(np.sum(spec[2:93])) + 1e-12
    p_hf = float(np.sum(spec[113:206]))
    hf_ratio = p_hf / p_eeg

    flag = EegSqdFlag.OK
    if max_diff > 1000.0:
        flag = EegSqdFlag.SPIKE_JUMP
    elif bp_mad > 220.0 or bp_std > 450.0:
        flag = EegSqdFlag.HIGH_AMP

    score = 100.0
    score -= min(45.0, max(0.0, (bp_mad - 25.0) * 0.28))
    score -= min(25.0, max(0.0, (dc_abs - 55000.0) / 3000.0))
    score -= min(25.0, max(0.0, (max_diff - 150.0) / 35.0))
    score -= min(20.0, max(0.0, (hf_ratio - 0.25) * 40.0))
    if flag != EegSqdFlag.OK and score > 35.0:
        score = 35.0
    return flag, max(0.0, min(100.0, score)), True


def fallback_band_coherence_512(x: np.ndarray, y: np.ndarray) -> EegCoherenceBands:
    """单遍 NumPy Welch 5 频段相干性计算。"""
    sxx = np.zeros(129, dtype=np.float64)
    syy = np.zeros(129, dtype=np.float64)
    sxy = np.zeros(129, dtype=np.complex128)
    for start in (0, 128, 256):
        fx = np.fft.rfft(x[start : start + 256] * HAMMING_256)
        fy = np.fft.rfft(y[start : start + 256] * HAMMING_256)
        sxx += (fx.real ** 2 + fx.imag ** 2)
        syy += (fy.real ** 2 + fy.imag ** 2)
        sxy += fx * np.conj(fy)
    denom = sxx * syy
    coh = np.where(denom > 1e-300, np.clip((sxy.real ** 2 + sxy.imag ** 2) / np.where(denom > 1e-300, denom, 1.0), 0.0, 1.0), 0.0)
    return EegCoherenceBands(
        delta=float(np.mean(coh[2:5])),
        theta=float(np.mean(coh[5:9])),
        alpha=float(np.mean(coh[9:14])),
        beta=float(np.mean(coh[14:38])),
        gamma=float(np.mean(coh[38:47])),
    )


def _linear_map(x0: float, x1: float, y0: float, y1: float, val: float) -> int:
    a = (y0 - y1) / (x0 - x1)
    b = y0 - a * x0
    return int(a * val + b)


def fallback_map_focus(v: float) -> int:
    if 0.2182 <= v <= 0.4593:
        return _linear_map(0.2182, 0.4593, 90.0, 50.0, v)
    if v > 0.4593:
        return max(0, _linear_map(0.4593, 2.0, 50.0, 10.0, v))
    return min(100, _linear_map(-0.5, 0.2182, 99.0, 90.0, v))


def fallback_map_stress(v: float) -> int:
    a = (50.0 - 20.0) / (-0.171671 - (-0.3))
    b = 50.0 - a * (-0.171671)
    r = _linear_map(-0.171671, -0.3, 50.0, 20.0, v)
    if r >= 80:
        r = _linear_map(0.1, (80.0 - b) / a, 99.0, 80.0, v)
    if r <= 20:
        r = _linear_map((20.0 - b) / a, -0.5, 20.0, 0.0, v)
    return max(0, min(100, r))


def fallback_map_fatigue(v: float) -> int:
    r = _linear_map(0.479253, 0.9585, 50.0, 90.0, v)
    if r >= 90:
        r = _linear_map(0.9585, 1.5, 90.0, 99.0, v)
    if r <= 10:
        r = _linear_map(-1.0, 0.0, 0.0, 10.0, v)
    return max(0, min(100, r))


class FallbackEegProcessor:
    """与 C99 EegProcessor 接口完全一致的 NumPy/SciPy 回退处理器。"""

    def __init__(self) -> None:
        self.reset()

    def reset(self) -> None:
        self._zi1 = [np.zeros((len(FILT1_SOS), 2), dtype=np.float64) for _ in range(2)]
        self._zi2 = [np.zeros((len(FILT2_SOS), 2), dtype=np.float64) for _ in range(2)]
        self._raw = [np.zeros(EEG_FFT_WIN, dtype=np.float64) for _ in range(2)]
        self._f1 = [np.zeros(EEG_FFT_WIN, dtype=np.float64) for _ in range(2)]
        self._f2 = [np.zeros(EEG_FFT_WIN, dtype=np.float64) for _ in range(2)]
        self._len2fft = 0
        self._initial = True
        self._last_pr = np.zeros((10, 2), dtype=np.float64)
        self._last_pa = np.zeros((10, 2), dtype=np.float64)

    def close(self) -> None:
        pass

    def get_latest_filtered(self) -> Tuple[np.ndarray, np.ndarray]:
        """返回最近 512 点 1-65Hz 滤波后波形（供示波器展示）。"""
        return self._f1[0].copy(), self._f1[1].copy()

    def process_packet(
        self, af7: Sequence[float] | np.ndarray, af8: Sequence[float] | np.ndarray
    ) -> EegResult:
        a7 = np.asarray(af7, dtype=np.float64)
        a8 = np.asarray(af8, dtype=np.float64)
        n = len(a7)
        f1_0, self._zi1[0] = sosfilt(FILT1_SOS, a7, zi=self._zi1[0])
        f1_1, self._zi1[1] = sosfilt(FILT1_SOS, a8, zi=self._zi1[1])
        f2_0, self._zi2[0] = sosfilt(FILT2_SOS, f1_0, zi=self._zi2[0])
        f2_1, self._zi2[1] = sosfilt(FILT2_SOS, f1_1, zi=self._zi2[1])

        for buf, blk in ((self._raw[0], a7), (self._raw[1], a8),
                         (self._f1[0], f1_0), (self._f1[1], f1_1),
                         (self._f2[0], f2_0), (self._f2[1], f2_1)):
            if n >= EEG_FFT_WIN:
                buf[:] = blk[-EEG_FFT_WIN:]
            else:
                buf[:-n] = buf[n:]
                buf[-n:] = blk

        poor = bool(np.any(np.abs(f1_0) > 100.0) or np.any(np.abs(f1_1) > 100.0))
        self._len2fft += n
        if self._initial:
            if self._len2fft < EEG_FFT_WIN:
                return self._empty_result(poor)
            self._len2fft -= EEG_FFT_WIN
            self._initial = False
        elif self._len2fft < 125:
            return self._empty_result(poor)
        else:
            self._len2fft -= 125

        sqd0, sqi0, cok0 = _sqi_evaluate_512(self._raw[0], self._f1[0])
        sqd1, sqi1, cok1 = _sqi_evaluate_512(self._raw[1], self._f1[1])
        is_valid = False
        corr = 0.0
        if sqd0 == EegSqdFlag.OK and sqd1 == EegSqdFlag.OK:
            psd_scale = 2.0 / (512.0 * 250.0)
            freq_res = 250.0 / 512.0
            for ch in range(2):
                spec = np.fft.rfft(self._f1[ch] * HAMMING_512)
                psd = (spec.real ** 2 + spec.imag ** 2) * psd_scale
                for b, (lo, hi) in enumerate(BAND_BINS):
                    self._last_pa[b, ch] = float(np.sum(psd[lo : hi + 1])) * freq_res
                tot = (
                    self._last_pa[0, ch] + self._last_pa[1, ch] + self._last_pa[2, ch]
                    + self._last_pa[6, ch] + self._last_pa[8, ch]
                )
                inv = 100.0 / tot if tot > 1e-300 else 0.0
                self._last_pr[:, ch] = self._last_pa[:, ch] * inv
            std0 = float(np.std(self._f2[0]))
            std1 = float(np.std(self._f2[1]))
            if std0 > 1e-12 and std1 > 1e-12:
                corr = float(np.corrcoef(self._f2[0], self._f2[1])[0, 1])
            is_valid = True

        pr, pa = self._last_pr, self._last_pa
        tbr = 0.0
        if pr[9, 0] > 1e-300 and pr[9, 1] > 1e-300:
            tbr = math.log10(0.5 * (pr[1, 0] / pr[9, 0] + pr[1, 1] / pr[9, 1]))
            tbr = max(-1.0, min(3.0, tbr))
        mind = -2.0 * corr + tbr
        emo = (math.log10(pr[2, 1]) if pr[2, 1] > 1e-300 else 0.0) - (math.log10(pr[2, 0]) if pr[2, 0] > 1e-300 else 0.0)
        fat = math.log10(0.5 * ((pr[0, 0] + pr[1, 0] + pr[2, 0]) / max(pr[6, 0], 1e-300) + (pr[0, 1] + pr[1, 1] + pr[2, 1]) / max(pr[6, 1], 1e-300))) if (pr[6, 0] > 1e-300 and pr[6, 1] > 1e-300) else 0.0
        sts = math.log10(0.5 * (pr[7, 0] / pr[6, 0] + pr[7, 1] / pr[6, 1])) if (pr[6, 0] > 1e-300 and pr[6, 1] > 1e-300 and pr[7, 0] > 0 and pr[7, 1] > 0) else 0.0
        rel = math.log10(0.5 * (pr[9, 0] / pr[2, 0] + pr[9, 1] / pr[2, 1])) if (pr[2, 0] > 1e-300 and pr[2, 1] > 1e-300 and pr[9, 0] > 0 and pr[9, 1] > 0) else 0.0

        return EegResult(
            mindfulness=mind,
            focus=tbr,
            emotion=emo,
            stress=sts,
            fatigue=fat,
            relax=rel,
            correlation=corr,
            energy=EegBandEnergy(
                alpha_relative=0.5 * (pr[2, 0] + pr[2, 1]),
                beta_relative=0.5 * (pr[6, 0] + pr[6, 1]),
                theta_relative=0.5 * (pr[1, 0] + pr[1, 1]),
                delta_relative=0.5 * (pr[0, 0] + pr[0, 1]),
                gamma_relative=0.5 * (pr[8, 0] + pr[8, 1]),
                alpha_absolute=0.5 * (pa[2, 0] + pa[2, 1]),
                beta_absolute=0.5 * (pa[6, 0] + pa[6, 1]),
                theta_absolute=0.5 * (pa[1, 0] + pa[1, 1]),
                delta_absolute=0.5 * (pa[0, 0] + pa[0, 1]),
                gamma_absolute=0.5 * (pa[8, 0] + pa[8, 1]),
            ),
            is_valid=is_valid,
            sqd_valid=True,
            sqd=(sqd0, sqd1),
            poor_signal=poor,
            sqi_score=(sqi0, sqi1),
            contact_ok=(cok0, cok1),
        )

    def _empty_result(self, poor: bool) -> EegResult:
        return EegResult(
            0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
            EegBandEnergy(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0),
            False, False, (EegSqdFlag.OK, EegSqdFlag.OK), poor,
        )
