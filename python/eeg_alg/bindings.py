"""
C99 核心库 (`libeeg_alg.so`) 的强类型 ctypes 封装层。

相比原始 `alg.py` / `algco.py` 的工程改进：
1. 显式声明全部 C 函数的 `argtypes` 与 `restype`，消除 ABI 错位风险。
2. 通过上下文管理器 (`with EegProcessor() as proc:`) 自动管理 C 侧堆内存生命周期，杜绝泄漏。
3. 修复原始 `algco.py` 中 `data_raw[i + 28]` 覆盖 AF7 末位样本的严重 Bug。
4. 原生兼容 Python list 与 NumPy ndarray，零冗余逐元素拷贝。
"""

from __future__ import annotations

import ctypes
from dataclasses import dataclass
from enum import IntEnum
from pathlib import Path
from typing import Iterable, List, Optional, Sequence, Tuple

import numpy as np

EEG_FFT_WIN = 512
EEG_BLE_PACKET_LEN = 29
EEG_SLEEP_PACKET_LEN = 16
EEG_NUM_BANDS = 10
EEG_NUM_CHANNELS = 2


class EegSqdFlag(IntEnum):
    """信号质量检测标志枚举（与 C 头文件 eeg_types.h 严格一致）。"""

    OK = 0
    LEAD_OFF = 1
    INTERF_25HZ = 2
    INTERF_50HZ = 3
    SPIKE_JUMP = 4
    FLATLINE = 5
    HIGH_AMP = 6
    DC_OFFSET = 7
    NAN_METRIC = 11
    INF_METRIC = 12


class EegWindowType(IntEnum):
    """通用 Welch 相干性窗函数类型。"""

    HAMMING = 0
    HANN = 1
    RECT = 2


class _CEegBandEnergy(ctypes.Structure):
    _fields_ = [
        ("alpha_relative", ctypes.c_double),
        ("beta_relative", ctypes.c_double),
        ("theta_relative", ctypes.c_double),
        ("delta_relative", ctypes.c_double),
        ("gamma_relative", ctypes.c_double),
        ("alpha_absolute", ctypes.c_double),
        ("beta_absolute", ctypes.c_double),
        ("theta_absolute", ctypes.c_double),
        ("delta_absolute", ctypes.c_double),
        ("gamma_absolute", ctypes.c_double),
    ]


class _CEegResult(ctypes.Structure):
    _fields_ = [
        ("mindfulness", ctypes.c_double),
        ("focus", ctypes.c_double),
        ("emotion", ctypes.c_double),
        ("stress", ctypes.c_double),
        ("fatigue", ctypes.c_double),
        ("relax", ctypes.c_double),
        ("correlation", ctypes.c_double),
        ("energy", _CEegBandEnergy),
        ("power_relative", (ctypes.c_double * EEG_NUM_CHANNELS) * EEG_NUM_BANDS),
        ("power_absolute", (ctypes.c_double * EEG_NUM_CHANNELS) * EEG_NUM_BANDS),
        ("is_valid", ctypes.c_int),
        ("sqd_valid", ctypes.c_int),
        ("sqd", ctypes.c_int * EEG_NUM_CHANNELS),
        ("poor_signal", ctypes.c_int),
        ("sqi_score", ctypes.c_double * EEG_NUM_CHANNELS),
        ("contact_ok", ctypes.c_int * EEG_NUM_CHANNELS),
    ]


class _CEegCoherenceBands(ctypes.Structure):
    _fields_ = [
        ("delta", ctypes.c_double),
        ("theta", ctypes.c_double),
        ("alpha", ctypes.c_double),
        ("beta", ctypes.c_double),
        ("gamma", ctypes.c_double),
    ]


@dataclass(frozen=True)
class EegBandEnergy:
    """五大经典脑波频段能量（双通道均值）。"""

    alpha_relative: float
    beta_relative: float
    theta_relative: float
    delta_relative: float
    gamma_relative: float
    alpha_absolute: float
    beta_absolute: float
    theta_absolute: float
    delta_absolute: float
    gamma_absolute: float


@dataclass(frozen=True)
class EegResult:
    """实时脑电算法单次输出快照。"""

    mindfulness: float
    focus: float
    emotion: float
    stress: float
    fatigue: float
    relax: float
    correlation: float
    energy: EegBandEnergy
    is_valid: bool
    sqd_valid: bool
    sqd: Tuple[EegSqdFlag, EegSqdFlag]
    poor_signal: bool
    sqi_score: Tuple[float, float] = (100.0, 100.0)
    contact_ok: Tuple[bool, bool] = (True, True)


@dataclass(frozen=True)
class EegCoherenceBands:
    """五频段平均幅值平方相干性。"""

    delta: float
    theta: float
    alpha: float
    beta: float
    gamma: float


_LIB_CACHE: Optional[ctypes.CDLL] = None


def _default_lib_path() -> Path:
    here = Path(__file__).resolve()
    candidates = [
        here.parents[2] / "c_core" / "build" / "libeeg_alg.so",
        here.parents[2] / "c_core" / "build" / "libeeg_alg.dylib",
        Path("libeeg_alg.so"),
    ]
    for p in candidates:
        if p.exists():
            return p
    raise FileNotFoundError(
        "未找到 libeeg_alg.so，请先在 c_core/ 目录下执行 `make` 编译核心库。"
    )


def load_library(lib_path: Optional[str | Path] = None) -> ctypes.CDLL:
    """加载并绑定 C99 核心库符号签名（全局缓存）。"""
    global _LIB_CACHE
    if lib_path is None and _LIB_CACHE is not None:
        return _LIB_CACHE

    path = Path(lib_path) if lib_path is not None else _default_lib_path()
    lib = ctypes.CDLL(str(path))

    c_dbl_p = ctypes.POINTER(ctypes.c_double)

    lib.eeg_context_create.argtypes = []
    lib.eeg_context_create.restype = ctypes.c_void_p
    lib.eeg_context_reset.argtypes = [ctypes.c_void_p]
    lib.eeg_context_reset.restype = None
    lib.eeg_context_destroy.argtypes = [ctypes.c_void_p]
    lib.eeg_context_destroy.restype = None
    lib.eeg_context_process.argtypes = [
        ctypes.c_void_p,
        c_dbl_p,
        c_dbl_p,
        ctypes.c_size_t,
        ctypes.POINTER(_CEegResult),
    ]
    lib.eeg_context_process.restype = ctypes.c_int
    lib.eeg_context_process_ble_bytes.argtypes = [
        ctypes.c_void_p,
        ctypes.POINTER(ctypes.c_uint8),
        ctypes.c_size_t,
        ctypes.c_int,
        ctypes.c_void_p,
        ctypes.POINTER(_CEegResult),
    ]
    lib.eeg_context_process_ble_bytes.restype = ctypes.c_int

    lib.eeg_band_coherence_512.argtypes = [
        c_dbl_p,
        c_dbl_p,
        ctypes.POINTER(_CEegCoherenceBands),
    ]
    lib.eeg_band_coherence_512.restype = ctypes.c_int

    lib.eeg_welch_coherence.argtypes = [
        c_dbl_p,
        c_dbl_p,
        ctypes.c_size_t,
        ctypes.c_size_t,
        ctypes.c_size_t,
        ctypes.c_int,
        ctypes.c_double,
        c_dbl_p,
        c_dbl_p,
    ]
    lib.eeg_welch_coherence.restype = ctypes.c_int

    lib.eeg_sleep_create.argtypes = []
    lib.eeg_sleep_create.restype = ctypes.c_void_p
    lib.eeg_sleep_reset.argtypes = [ctypes.c_void_p]
    lib.eeg_sleep_reset.restype = None
    lib.eeg_sleep_destroy.argtypes = [ctypes.c_void_p]
    lib.eeg_sleep_destroy.restype = None
    lib.eeg_sleep_process.argtypes = [ctypes.c_void_p, c_dbl_p, c_dbl_p]
    lib.eeg_sleep_process.restype = ctypes.c_int

    lib.eeg_map_stress.argtypes = [ctypes.c_double]
    lib.eeg_map_stress.restype = ctypes.c_int
    lib.eeg_map_focus.argtypes = [ctypes.c_double]
    lib.eeg_map_focus.restype = ctypes.c_int
    lib.eeg_map_fatigue.argtypes = [ctypes.c_double]
    lib.eeg_map_fatigue.restype = ctypes.c_int

    if lib_path is None:
        _LIB_CACHE = lib
    return lib


def _as_c_double_array(arr: Sequence[float] | np.ndarray) -> np.ndarray:
    out = np.ascontiguousarray(arr, dtype=np.float64)
    if out.ndim != 1:
        raise ValueError(f"期望一维数组，实际维度为 {out.ndim}")
    return out


class EegProcessor:
    """线程安全的双通道实时脑电处理器（每个实例对应独立 C 上下文）。"""

    def __init__(self, lib_path: Optional[str | Path] = None) -> None:
        self._lib = load_library(lib_path)
        self._ctx = self._lib.eeg_context_create()
        if not self._ctx:
            raise MemoryError("创建 C 侧 EegContext 失败")

    def __enter__(self) -> "EegProcessor":
        return self

    def __exit__(self, exc_type, exc_val, exc_tb) -> None:
        self.close()

    def __del__(self) -> None:
        self.close()

    def reset(self) -> None:
        """重置内部滤波器与环形缓冲区状态。"""
        if self._ctx:
            self._lib.eeg_context_reset(self._ctx)

    def close(self) -> None:
        """显式释放底层 C 上下文内存。"""
        if getattr(self, "_ctx", None):
            self._lib.eeg_context_destroy(self._ctx)
            self._ctx = None

    def process_packet(
        self, af7: Sequence[float] | np.ndarray, af8: Sequence[float] | np.ndarray
    ) -> EegResult:
        """处理单帧双通道脑电数据包（默认长度 29，支持 1~256）。"""
        if not self._ctx:
            raise RuntimeError("EegProcessor 已关闭")
        a7 = _as_c_double_array(af7)
        a8 = _as_c_double_array(af8)
        if len(a7) != len(a8):
            raise ValueError(f"AF7({len(a7)}) 与 AF8({len(a8)}) 长度不一致")

        res = _CEegResult()
        st = self._lib.eeg_context_process(
            self._ctx,
            a7.ctypes.data_as(ctypes.POINTER(ctypes.c_double)),
            a8.ctypes.data_as(ctypes.POINTER(ctypes.c_double)),
            len(a7),
            ctypes.byref(res),
        )
        if st != 0:
            raise RuntimeError(f"eeg_context_process 返回错误码 {st}")

        e = res.energy
        return EegResult(
            mindfulness=res.mindfulness,
            focus=res.focus,
            emotion=res.emotion,
            stress=res.stress,
            fatigue=res.fatigue,
            relax=res.relax,
            correlation=res.correlation,
            energy=EegBandEnergy(
                alpha_relative=e.alpha_relative,
                beta_relative=e.beta_relative,
                theta_relative=e.theta_relative,
                delta_relative=e.delta_relative,
                gamma_relative=e.gamma_relative,
                alpha_absolute=e.alpha_absolute,
                beta_absolute=e.beta_absolute,
                theta_absolute=e.theta_absolute,
                delta_absolute=e.delta_absolute,
                gamma_absolute=e.gamma_absolute,
            ),
            is_valid=bool(res.is_valid),
            sqd_valid=bool(res.sqd_valid),
            sqd=(EegSqdFlag(res.sqd[0]), EegSqdFlag(res.sqd[1])),
            poor_signal=bool(res.poor_signal),
            sqi_score=(float(res.sqi_score[0]), float(res.sqi_score[1])),
            contact_ok=(bool(res.contact_ok[0]), bool(res.contact_ok[1])),
        )

    def process_ble_bytes(
        self,
        raw_bytes: bytes | bytearray | memoryview,
        is_ks1092: bool = False,
    ) -> Optional[EegResult]:
        """方案 A 融合快路径：原始 BLE 二进制帧零 hex 转换直入 C99（bytearray 零拷贝）。"""
        if not self._ctx:
            raise RuntimeError("EegProcessor 已关闭")
        n = len(raw_bytes)
        if n < 3:
            return None
        if isinstance(raw_bytes, bytearray):
            c_buf = (ctypes.c_uint8 * n).from_buffer(raw_bytes)
        else:
            c_buf = (ctypes.c_uint8 * n).from_buffer_copy(raw_bytes)

        res = _CEegResult()
        st = self._lib.eeg_context_process_ble_bytes(
            self._ctx,
            c_buf,
            n,
            1 if is_ks1092 else 0,
            None,
            ctypes.byref(res),
        )
        if st != 0:
            raise RuntimeError(f"eeg_context_process_ble_bytes 返回错误码 {st}")

        e = res.energy
        return EegResult(
            mindfulness=res.mindfulness,
            focus=res.focus,
            emotion=res.emotion,
            stress=res.stress,
            fatigue=res.fatigue,
            relax=res.relax,
            correlation=res.correlation,
            energy=EegBandEnergy(
                alpha_relative=e.alpha_relative,
                beta_relative=e.beta_relative,
                theta_relative=e.theta_relative,
                delta_relative=e.delta_relative,
                gamma_relative=e.gamma_relative,
                alpha_absolute=e.alpha_absolute,
                beta_absolute=e.beta_absolute,
                theta_absolute=e.theta_absolute,
                delta_absolute=e.delta_absolute,
                gamma_absolute=e.gamma_absolute,
            ),
            is_valid=bool(res.is_valid),
            sqd_valid=bool(res.sqd_valid),
            sqd=(EegSqdFlag(res.sqd[0]), EegSqdFlag(res.sqd[1])),
            poor_signal=bool(res.poor_signal),
            sqi_score=(float(res.sqi_score[0]), float(res.sqi_score[1])),
            contact_ok=(bool(res.contact_ok[0]), bool(res.contact_ok[1])),
        )

    def process_stream(
        self,
        af7: Sequence[float] | np.ndarray,
        af8: Sequence[float] | np.ndarray,
        packet_size: int = EEG_BLE_PACKET_LEN,
        only_sqd_valid: bool = True,
    ) -> List[EegResult]:
        """按蓝牙包大小批量流式处理整段脑电序列。"""
        a7 = _as_c_double_array(af7)
        a8 = _as_c_double_array(af8)
        n = min(len(a7), len(a8))
        outputs: List[EegResult] = []
        for start in range(0, n - packet_size + 1, packet_size):
            r = self.process_packet(
                a7[start : start + packet_size], a8[start : start + packet_size]
            )
            if not only_sqd_valid or r.sqd_valid:
                outputs.append(r)
        return outputs


class EegSleepDetector:
    """线程安全的实时睡眠纺锤波与入睡点检测器。"""

    def __init__(self, lib_path: Optional[str | Path] = None) -> None:
        self._lib = load_library(lib_path)
        self._ctx = self._lib.eeg_sleep_create()
        if not self._ctx:
            raise MemoryError("创建 C 侧 EegSleepContext 失败")

    def __enter__(self) -> "EegSleepDetector":
        return self

    def __exit__(self, exc_type, exc_val, exc_tb) -> None:
        self.close()

    def __del__(self) -> None:
        self.close()

    def reset(self) -> None:
        if self._ctx:
            self._lib.eeg_sleep_reset(self._ctx)

    def close(self) -> None:
        if getattr(self, "_ctx", None):
            self._lib.eeg_sleep_destroy(self._ctx)
            self._ctx = None

    def process_packet16(
        self, af7: Sequence[float] | np.ndarray, af8: Sequence[float] | np.ndarray
    ) -> int:
        """输入 16 点双通道数据，返回入睡采样点序号（0 表示尚未入睡）。"""
        if not self._ctx:
            raise RuntimeError("EegSleepDetector 已关闭")
        a7 = _as_c_double_array(af7)
        a8 = _as_c_double_array(af8)
        if len(a7) != EEG_SLEEP_PACKET_LEN or len(a8) != EEG_SLEEP_PACKET_LEN:
            raise ValueError(f"睡眠检测单包长度必须为 {EEG_SLEEP_PACKET_LEN}")
        return int(
            self._lib.eeg_sleep_process(
                self._ctx,
                a7.ctypes.data_as(ctypes.POINTER(ctypes.c_double)),
                a8.ctypes.data_as(ctypes.POINTER(ctypes.c_double)),
            )
        )


def band_coherence_512(
    x: Sequence[float] | np.ndarray,
    y: Sequence[float] | np.ndarray,
    lib_path: Optional[str | Path] = None,
) -> EegCoherenceBands:
    """计算 512 点双通道脑电的 5 频段平均相干性。"""
    lib = load_library(lib_path)
    ax = _as_c_double_array(x)
    ay = _as_c_double_array(y)
    if len(ax) != EEG_FFT_WIN or len(ay) != EEG_FFT_WIN:
        raise ValueError(f"输入长度必须为 {EEG_FFT_WIN}")
    out = _CEegCoherenceBands()
    st = lib.eeg_band_coherence_512(
        ax.ctypes.data_as(ctypes.POINTER(ctypes.c_double)),
        ay.ctypes.data_as(ctypes.POINTER(ctypes.c_double)),
        ctypes.byref(out),
    )
    if st != 0:
        raise RuntimeError(f"eeg_band_coherence_512 失败，错误码 {st}")
    return EegCoherenceBands(
        delta=out.delta,
        theta=out.theta,
        alpha=out.alpha,
        beta=out.beta,
        gamma=out.gamma,
    )


def welch_coherence(
    x: Sequence[float] | np.ndarray,
    y: Sequence[float] | np.ndarray,
    seg_len: int = 256,
    noverlap: int = 128,
    window: EegWindowType = EegWindowType.HANN,
    fs: float = 250.0,
    lib_path: Optional[str | Path] = None,
) -> Tuple[np.ndarray, np.ndarray]:
    """通用任意长度 Welch 幅值平方相干性计算，返回 `(freqs, coherence)`。"""
    lib = load_library(lib_path)
    ax = _as_c_double_array(x)
    ay = _as_c_double_array(y)
    if len(ax) != len(ay):
        raise ValueError("输入信号 x 和 y 长度必须一致")
    spec_len = seg_len // 2 + 1
    coh = np.zeros(spec_len, dtype=np.float64)
    freq = np.zeros(spec_len, dtype=np.float64)
    st = lib.eeg_welch_coherence(
        ax.ctypes.data_as(ctypes.POINTER(ctypes.c_double)),
        ay.ctypes.data_as(ctypes.POINTER(ctypes.c_double)),
        len(ax),
        seg_len,
        noverlap,
        int(window),
        float(fs),
        coh.ctypes.data_as(ctypes.POINTER(ctypes.c_double)),
        freq.ctypes.data_as(ctypes.POINTER(ctypes.c_double)),
    )
    if st != 0:
        raise RuntimeError(f"eeg_welch_coherence 失败，错误码 {st}")
    return freq, coh


def map_focus(val: float, lib_path: Optional[str | Path] = None) -> int:
    return int(load_library(lib_path).eeg_map_focus(float(val)))


def map_stress(val: float, lib_path: Optional[str | Path] = None) -> int:
    return int(load_library(lib_path).eeg_map_stress(float(val)))


def map_fatigue(val: float, lib_path: Optional[str | Path] = None) -> int:
    return int(load_library(lib_path).eeg_map_fatigue(float(val)))
