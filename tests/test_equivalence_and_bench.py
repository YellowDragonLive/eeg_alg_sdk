"""
数值一致性验证与端到端性能基准测试：
对比原始 `alg_algorithm.c` 编译出的动态库与重构后 `libeeg_alg.so`。

测试覆盖：
1. 真实脑电数据 (`1.csv`, 75,000+ 点) 的实时处理管线输出一致性与耗时对比；
2. 512 点 Welch 5 频段相干性一致性与耗时对比；
3. 睡眠纺锤波检测 (2,500 包 = 40,000 点，触发 O(N) vs O(N^2) 1875 点中位数更新) 耗时对比。
"""

from __future__ import annotations

import ctypes
import sys
import time
from pathlib import Path

import numpy as np

SDK_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SDK_ROOT / "python"))

from eeg_alg import EegProcessor, EegSleepDetector, band_coherence_512, load_eeg_csv  # noqa: E402


class _OrigEnergyName(ctypes.Structure):
    _fields_ = [
        ("alphaRelative", ctypes.c_double),
        ("betaRelative", ctypes.c_double),
        ("thetaRelative", ctypes.c_double),
        ("deltaRelative", ctypes.c_double),
        ("gammaRelative", ctypes.c_double),
        ("alphaAbsolute", ctypes.c_double),
        ("betaAbsolute", ctypes.c_double),
        ("thetaAbsolute", ctypes.c_double),
        ("deltaAbsolute", ctypes.c_double),
        ("gammaAbsolute", ctypes.c_double),
    ]


class _OrigTarget(ctypes.Structure):
    _fields_ = [
        ("mindfullness", ctypes.c_double),
        ("focus", ctypes.c_double),
        ("emotion", ctypes.c_double),
        ("stress", ctypes.c_double),
        ("fatigue", ctypes.c_double),
        ("relax", ctypes.c_double),
        ("energy", _OrigEnergyName),
        ("isValid", ctypes.c_int),
        ("sqd", ctypes.c_int * 2),
        ("sqdValid", ctypes.c_int),
    ]


class _OrigCoherence(ctypes.Structure):
    _fields_ = [
        ("delta", ctypes.c_double),
        ("theta", ctypes.c_double),
        ("alpha", ctypes.c_double),
        ("beta", ctypes.c_double),
        ("gamma", ctypes.c_double),
    ]


def run_benchmark(orig_so_path: Path, sample_csv: Path, ref_result_csv: Path) -> None:
    orig = ctypes.CDLL(str(orig_so_path))
    orig.initAll.argtypes = []
    orig.initAll.restype = None
    orig.add_device.argtypes = [ctypes.c_char_p]
    orig.add_device.restype = ctypes.c_int
    orig.get_algorithm_result.argtypes = [ctypes.POINTER(ctypes.c_double), ctypes.c_int]
    orig.get_algorithm_result.restype = _OrigTarget
    orig.get_alg_coherence.argtypes = [ctypes.POINTER(ctypes.c_double), ctypes.c_int]
    orig.get_alg_coherence.restype = _OrigCoherence
    orig.reset_sleep.argtypes = []
    orig.reset_sleep.restype = None
    orig.sleep_detect.argtypes = [ctypes.c_void_p]
    orig.sleep_detect.restype = ctypes.c_int

    rec = load_eeg_csv(sample_csv)
    print(f"加载真实脑电样本: {sample_csv.name}, 采样点数={rec.num_samples}, Fs={rec.sample_rate} Hz")

    # ------------------------------------------------------------------
    # 1. 实时脑电管线：数值一致性 + 性能对比
    # ------------------------------------------------------------------
    n_pkts = rec.num_samples // 29
    orig.initAll()
    dev_idx = orig.add_device(b"BENCH-DEV-0")
    pkt58 = (ctypes.c_double * 58)()

    t0 = time.perf_counter()
    orig_rows = []
    for i in range(n_pkts):
        s = i * 29
        for j in range(29):
            pkt58[j] = rec.af7[s + j]
            pkt58[29 + j] = rec.af8[s + j]
        r = orig.get_algorithm_result(pkt58, dev_idx)
        if r.sqdValid == 1:
            e = r.energy
            orig_rows.append(
                [
                    e.alphaRelative, e.betaRelative, e.thetaRelative, e.deltaRelative, e.gammaRelative,
                    e.alphaAbsolute, e.betaAbsolute, e.thetaAbsolute, e.deltaAbsolute, e.gammaAbsolute,
                    r.mindfullness, r.focus, r.emotion, r.stress, r.fatigue, r.relax,
                ]
            )
    t_orig_pipe = (time.perf_counter() - t0) * 1000.0

    t0 = time.perf_counter()
    with EegProcessor() as proc:
        new_results = proc.process_stream(rec.af7, rec.af8, packet_size=29, only_sqd_valid=True)
    t_new_pipe = (time.perf_counter() - t0) * 1000.0

    new_rows = [
        [
            r.energy.alpha_relative, r.energy.beta_relative, r.energy.theta_relative,
            r.energy.delta_relative, r.energy.gamma_relative,
            r.energy.alpha_absolute, r.energy.beta_absolute, r.energy.theta_absolute,
            r.energy.delta_absolute, r.energy.gamma_absolute,
            r.mindfulness, r.focus, r.emotion, r.stress, r.fatigue, r.relax,
        ]
        for r in new_results
    ]

    orig_arr = np.asarray(orig_rows, dtype=np.float64)
    new_arr = np.asarray(new_rows, dtype=np.float64)
    assert orig_arr.shape == new_arr.shape, f"窗口数不一致: {orig_arr.shape} vs {new_arr.shape}"

    # 相对误差检查（海明窗 6 位截断表 vs 双精度精确公式会带来 ~1e-5 级微小差异）
    rel_err_rel_power = np.max(np.abs(orig_arr[:, :5] - new_arr[:, :5]))
    rel_err_metrics = np.max(np.abs(orig_arr[:, 10:] - new_arr[:, 10:]))
    print(f"\n[1] 实时管线验证 ({orig_arr.shape[0]} 个有效窗口):")
    print(f"    相对能量最大绝对误差: {rel_err_rel_power:.3e} %")
    print(f"    心理指标最大绝对误差: {rel_err_metrics:.3e}")
    print(f"    原始耗时: {t_orig_pipe:.2f} ms | 优化后耗时: {t_new_pipe:.2f} ms | 加速比: {t_orig_pipe / t_new_pipe:.2f}x")
    assert rel_err_rel_power < 1e-3, f"相对能量误差过大: {rel_err_rel_power}"
    assert rel_err_metrics < 1e-3, f"心理指标误差过大: {rel_err_metrics}"

    if ref_result_csv.exists():
        ref_arr = np.loadtxt(ref_result_csv, delimiter=",")
        assert ref_arr.shape[0] == new_arr.shape[0]
        ref_diff = np.max(np.abs(ref_arr[:, :5] - new_arr[:, :5]))
        print(f"    与历史 result_c.csv 相对能量最大绝对误差: {ref_diff:.3e} %")

    # ------------------------------------------------------------------
    # 2. Welch 5 频段相干性：一致性 + 性能对比
    # ------------------------------------------------------------------
    x512 = np.ascontiguousarray(rec.af7[1000:1512], dtype=np.float64)
    y512 = np.ascontiguousarray(rec.af8[1000:1512], dtype=np.float64)
    concat_xy = np.ascontiguousarray(np.concatenate([x512, y512]), dtype=np.float64)

    n_coh = 2000
    t0 = time.perf_counter()
    for _ in range(n_coh):
        oc = orig.get_alg_coherence(concat_xy.ctypes.data_as(ctypes.POINTER(ctypes.c_double)), 512)
    t_orig_coh = (time.perf_counter() - t0) * 1000.0

    t0 = time.perf_counter()
    for _ in range(n_coh):
        nc = band_coherence_512(x512, y512)
    t_new_coh = (time.perf_counter() - t0) * 1000.0

    coh_diff = max(
        abs(oc.delta - nc.delta),
        abs(oc.theta - nc.theta),
        abs(oc.alpha - nc.alpha),
        abs(oc.beta - nc.beta),
        abs(oc.gamma - nc.gamma),
    )
    print(f"\n[2] 512 点 Welch 相干性 ({n_coh} 次调用):")
    print(f"    5 频段最大绝对误差: {coh_diff:.3e}")
    print(f"    原始耗时: {t_orig_coh:.2f} ms | 优化后耗时: {t_new_coh:.2f} ms | 加速比: {t_orig_coh / t_new_coh:.2f}x")
    assert coh_diff < 1e-6, f"相干性误差过大: {coh_diff}"

    # ------------------------------------------------------------------
    # 3. 睡眠纺锤波检测：性能对比 (3000 包 = 48000 点，充分覆盖 1875 点中位数窗口)
    # ------------------------------------------------------------------
    n_sleep_pkts = min(3000, rec.num_samples // 16)
    orig.reset_sleep()
    c_buf = ((ctypes.c_double * 16) * 2)()

    t0 = time.perf_counter()
    for p in range(n_sleep_pkts):
        s = p * 16
        for j in range(16):
            c_buf[0][j] = rec.af7[s + j]
            c_buf[1][j] = rec.af8[s + j]
        orig.sleep_detect(ctypes.byref(c_buf))
    t_orig_sleep = (time.perf_counter() - t0) * 1000.0

    t0 = time.perf_counter()
    with EegSleepDetector() as sd:
        for p in range(n_sleep_pkts):
            s = p * 16
            sd.process_packet16(rec.af7[s : s + 16], rec.af8[s : s + 16])
    t_new_sleep = (time.perf_counter() - t0) * 1000.0

    print(f"\n[3] 睡眠纺锤波检测 ({n_sleep_pkts} 包 / {n_sleep_pkts * 16} 采样点):")
    print(f"    原始耗时: {t_orig_sleep:.2f} ms | 优化后耗时: {t_new_sleep:.2f} ms | 加速比: {t_orig_sleep / t_new_sleep:.2f}x")


if __name__ == "__main__":
    run_benchmark(
        orig_so_path=Path("/working_dir/c_7b48b2041cdb256d/work_extract/liborig_alg.so"),
        sample_csv=Path("/working_dir/c_7b48b2041cdb256d/work_extract/algo_compare/算法对比/test/1.csv"),
        ref_result_csv=Path("/working_dir/c_7b48b2041cdb256d/work_extract/algo_compare/算法对比/test/result_c.csv"),
    )
