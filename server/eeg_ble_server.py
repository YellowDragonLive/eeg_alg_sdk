"""
Windows / 跨平台 PC 端实时脑电蓝牙服务（方案 A：bleak + C99 核心库 + WebSocket + 本地网页）。

参考 `ks1092_mac_bleak_web.py` 业务逻辑并针对 Windows 10/11 (WinRT) 全面修复与工程化：
1. 修复 Windows 下 `d.name` 为 None 导致的崩溃、`client.get_services()` 废弃 API、
   `set_disconnected_callback` 废弃 API 及多线程事件循环竞争问题。
2. 支持按 SN（默认 2992）扫描过滤与自动连接，支持网页端点击“扫描 / 连接 / 断开”。
3. 自动优先加载 C99 核心动态库（Windows `eeg_alg.dll` / Linux `libeeg_alg.so`），
   若尚未编译则无缝回退到 NumPy/SciPy 引擎，确保 Windows 开箱即用。
4. 内置静态 HTTP 服务 (http://127.0.0.1:8080) 托管 `web/eeg.html` 与 WebSocket (ws://127.0.0.1:9090)。

快速启动：
    python server/eeg_ble_server.py --sn 2992
    # 无真机模拟验证：
    python server/eeg_ble_server.py --sn 2992 --mock
"""

from __future__ import annotations

import argparse
import asyncio
import functools
import http.server
import csv
import json
import math
import logging
import os
import sys
import threading
import time
import webbrowser
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

import numpy as np

SDK_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SDK_ROOT / "python"))

from eeg_alg.bindings import (  # noqa: E402
    EegProcessor,
    band_coherence_512,
    map_fatigue,
    map_focus,
    map_stress,
)
from eeg_alg.fallback import (  # noqa: E402
    FallbackEegProcessor,
    decode_ble_bytes,
    fallback_band_coherence_512,
    fallback_map_fatigue,
    fallback_map_focus,
    fallback_map_stress,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%H:%M:%S",
)
logger = logging.getLogger("eeg_ble_server")

# Nordic UART Service (NUS) 特征 UUID（与 ks1092_mac_bleak_web.py / eeg_ble 一致）
SERVICE_UUID = "6e400001-b5a3-f393-e0a9-e50e24dcca9e"
CHAR_CMD = "6e400002-b5a3-f393-e0a9-e50e24dcca9e"
CHAR_EEG = "6e400003-b5a3-f393-e0a9-e50e24dcca9e"
CHAR_RSP = "6e400004-b5a3-f393-e0a9-e50e24dcca9e"
CHAR_ALG = "6e400005-b5a3-f393-e0a9-e50e24dcca9e"

ADV_NAME_HEADER = "Dbay-EEG"


def detect_device_type(name: str) -> str:
    if "Dbay-EEGS" in name:
        return "Dbay-EEGS"
    if "Dbay-EEGM" in name:
        return "Dbay-EEGM"
    return "Dbay-EEG2"


class ComputeEngine:
    """自动选择 C99 动态库或 NumPy/SciPy 回退引擎。"""

    def __init__(self) -> None:
        self.backend_name = "C99"
        self._c_proc: Optional[EegProcessor] = None
        self._fb_proc: Optional[FallbackEegProcessor] = None
        # 保存最近 512 点原始数据用于相干性与示波器去直流显示
        self._raw_ring_af7 = np.zeros(512, dtype=np.float64)
        self._raw_ring_af8 = np.zeros(512, dtype=np.float64)
        self._sample_count = 0

        # 优先查找 Windows eeg_alg.dll 或 Linux/macOS libeeg_alg.so
        dll_candidates = [
            SDK_ROOT / "c_core" / "build" / "eeg_alg.dll",
            SDK_ROOT / "c_core" / "build" / "libeeg_alg.dll",
            SDK_ROOT / "c_core" / "build" / "libeeg_alg.so",
            SDK_ROOT / "c_core" / "build" / "libeeg_alg.dylib",
        ]
        found = next((p for p in dll_candidates if p.exists()), None)
        if found is not None:
            try:
                self._c_proc = EegProcessor(lib_path=found)
                self._lib_path = found
                self.backend_name = f"C99 ({found.name})"
                logger.info("已加载 C99 高性能引擎: %s", found)
                return
            except Exception as exc:
                logger.warning("加载 C99 动态库失败 (%s)，自动回退到 NumPy/SciPy 引擎", exc)

        self._fb_proc = FallbackEegProcessor()
        self._lib_path = None
        self.backend_name = "Python/SciPy Fallback"
        logger.info("未检测到已编译的 C99 动态库，使用 NumPy/SciPy 回退引擎（运行 c_core/build_win.bat 可加速）")

    def reset(self) -> None:
        self._raw_ring_af7.fill(0.0)
        self._raw_ring_af8.fill(0.0)
        self._sample_count = 0
        if self._c_proc:
            self._c_proc.reset()
        if self._fb_proc:
            self._fb_proc.reset()

    def process_raw_ble_packet(
        self, raw: bytes | bytearray, is_ks1092: bool = False
    ) -> Optional[Dict[str, Any]]:
        frame = decode_ble_bytes(raw, is_ks1092=is_ks1092)
        if not frame.frame_ok or len(frame.af7) == 0:
            return None
        return self.process_samples(frame.af7, frame.af8)

    def process_samples(self, af7: np.ndarray, af8: np.ndarray) -> Dict[str, Any]:
        self.last_af7 = af7
        self.last_af8 = af8
        n = len(af7)
        if n >= 512:
            self._raw_ring_af7[:] = af7[-512:]
            self._raw_ring_af8[:] = af8[-512:]
        else:
            self._raw_ring_af7[:-n] = self._raw_ring_af7[n:]
            self._raw_ring_af7[-n:] = af7
            self._raw_ring_af8[:-n] = self._raw_ring_af8[n:]
            self._raw_ring_af8[-n:] = af8
        self._sample_count += n

        # 简单去均值供前端示波器实时滚动（降采样 2x -> 125 Hz 降低 WS 带宽）
        m7 = float(np.mean(self._raw_ring_af7[-min(self._sample_count, 250):]))
        m8 = float(np.mean(self._raw_ring_af8[-min(self._sample_count, 250):]))
        wave_af7 = [round(float(np.clip(v - m7, -200.0, 200.0)), 1) for v in af7[::2]]
        wave_af8 = [round(float(np.clip(v - m8, -200.0, 200.0)), 1) for v in af8[::2]]

        if self._c_proc is not None:
            res = self._c_proc.process_packet(af7, af8)
            f_score = map_focus(res.focus, self._lib_path)
            s_score = map_stress(res.stress, self._lib_path)
            ft_score = map_fatigue(res.fatigue, self._lib_path)
        else:
            assert self._fb_proc is not None
            res = self._fb_proc.process_packet(af7, af8)
            f_score = fallback_map_focus(res.focus)
            s_score = fallback_map_stress(res.stress)
            ft_score = fallback_map_fatigue(res.fatigue)

        payload: Dict[str, Any] = {
            "type": "eeg_packet",
            "ts": round(time.time(), 3),
            "wave": {"af7": wave_af7, "af8": wave_af8},
        }

        if res.sqd_valid:
            if self._c_proc is not None:
                coh = band_coherence_512(self._raw_ring_af7, self._raw_ring_af8, self._lib_path)
            else:
                coh = fallback_band_coherence_512(self._raw_ring_af7, self._raw_ring_af8)

            payload["window"] = {
                "t": round(self._sample_count / 250.0, 1),
                "valid": bool(res.is_valid),
                "sqd": [int(res.sqd[0]), int(res.sqd[1])],
                "sqi": [round(float(res.sqi_score[0]), 1), round(float(res.sqi_score[1]), 1)],
                "contact": [bool(res.contact_ok[0]), bool(res.contact_ok[1])],
                "delta": round(res.energy.delta_relative, 2),
                "theta": round(res.energy.theta_relative, 2),
                "alpha": round(res.energy.alpha_relative, 2),
                "beta": round(res.energy.beta_relative, 2),
                "gamma": round(res.energy.gamma_relative, 2),
                "delta_abs": round(res.energy.delta_absolute, 3),
                "theta_abs": round(res.energy.theta_absolute, 3),
                "alpha_abs": round(res.energy.alpha_absolute, 3),
                "beta_abs": round(res.energy.beta_absolute, 3),
                "gamma_abs": round(res.energy.gamma_absolute, 3),
                "alpha_db": round(10.0 * math.log10(max(res.energy.alpha_absolute, 1e-6)), 2),
                "focus": int(f_score),
                "stress": int(s_score),
                "fatigue": int(ft_score),
                "mindfulness": round(res.mindfulness, 3),
                "emotion": round(res.emotion, 3),
                "coh_alpha": round(coh.alpha, 3),
                "coh_beta": round(coh.beta, 3),
                "coh_theta": round(coh.theta, 3),
            }
        return payload



class SessionStore:
    """本地持久化训练记录管理（同时落盘完整 JSON + Excel 友好 CSV + 历史索引）。"""

    def __init__(self, base_dir: Path) -> None:
        self.dir = base_dir
        self.dir.mkdir(parents=True, exist_ok=True)
        self.index_path = self.dir / "history_index.json"

    def list_sessions(self) -> List[Dict[str, Any]]:
        if not self.index_path.exists():
            return []
        try:
            data = json.loads(self.index_path.read_text(encoding="utf-8"))
            return data if isinstance(data, list) else []
        except Exception:
            return []

    def save_session(self, session: Dict[str, Any]) -> Dict[str, Any]:
        ts_str = time.strftime("%Y%m%d_%H%M%S")
        sid = f"nfb_{ts_str}"
        summary = dict(session.get("summary", {}))
        summary["id"] = sid
        summary.setdefault("timestamp", time.strftime("%Y-%m-%d %H:%M:%S"))
        series = session.get("timeseries", [])

        # 1. 保存完整 JSON（含摘要 + 全程 0.5s 时间序列）
        json_path = self.dir / f"{sid}.json"
        json_path.write_text(
            json.dumps({"summary": summary, "timeseries": series}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )

        # 2. 保存 Excel / Python 友好的 CSV 时间序列
        csv_path = self.dir / f"{sid}.csv"
        fieldnames = [
            "t", "phase", "eye_state", "is_artifact", "sqi_af7", "sqi_af8",
            "alpha_abs", "alpha_db", "alpha_rel", "coh_alpha",
            "delta_abs", "theta_abs", "beta_abs", "gamma_abs",
            "focus", "stress", "fatigue", "rewarded",
        ]
        with csv_path.open("w", encoding="utf-8-sig", newline="") as f:
            writer = csv.DictWriter(f, fieldnames=fieldnames, extrasaction="ignore")
            writer.writeheader()
            for row in series:
                writer.writerow(row)

        # 3. 更新历史索引
        history = self.list_sessions()
        history.append(summary)
        # 最多保留最近 200 次索引
        history = history[-200:]
        self.index_path.write_text(json.dumps(history, ensure_ascii=False, indent=2), encoding="utf-8")
        logger.info("已保存训练记录: %s (%d 个时间点, CSV+JSON)", sid, len(series))
        return {"id": sid, "summary": summary, "json_file": str(json_path), "csv_file": str(csv_path)}

    def load_session(self, sid: str) -> Optional[Dict[str, Any]]:
        safe_id = Path(sid).name
        json_path = self.dir / f"{safe_id}.json"
        if not json_path.exists():
            return None
        return json.loads(json_path.read_text(encoding="utf-8"))



class EoEcRecorder:
    """标准化睁眼/闭眼 (EO/EC) 实验采集器：同步无损落盘 250Hz 原始波形 + 0.5s 特征窗 + 元数据。"""

    def __init__(self, base_dir: Path) -> None:
        self.dir = base_dir
        self.dir.mkdir(parents=True, exist_ok=True)
        self.active = False
        self.exp_id = ""
        self.t0 = 0.0
        self.sample_idx = 0
        self.phase = "idle"
        self.label = "idle"
        self.trial_idx = 0
        self.meta: Dict[str, Any] = {}
        self.events: List[Dict[str, Any]] = []
        self.raw_rows: List[tuple] = []
        self.win_rows: List[Dict[str, Any]] = []

    def start(
        self,
        subject_id: str = "P01",
        notes: str = "",
        device_info: Optional[Dict[str, Any]] = None,
        protocol: str = "EOEC_v1_4x30s_plus_active",
    ) -> str:
        safe_subj = "".join(c for c in (subject_id or "P01") if c.isalnum() or c in ("_", "-"))[:24] or "P01"
        ts_str = time.strftime("%Y%m%d_%H%M%S")
        self.exp_id = f"eoec_{safe_subj}_{ts_str}"
        self.active = True
        self.t0 = time.time()
        self.sample_idx = 0
        self.phase = "prep"
        self.label = "prep"
        self.trial_idx = 0
        self.events = [{"t_sec": 0.0, "sample_idx": 0, "phase": "prep", "label": "prep", "trial_idx": 0}]
        self.raw_rows = []
        self.win_rows = []
        self.meta = {
            "id": self.exp_id,
            "subject_id": safe_subj,
            "notes": notes,
            "protocol": protocol,
            "fs_hz": 250,
            "channels": ["AF7", "AF8"],
            "device": device_info or {},
            "started_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        }
        logger.info("EO/EC 实验开始采集: %s (subject=%s)", self.exp_id, safe_subj)
        return self.exp_id

    def set_marker(self, phase: str, label: str, trial_idx: int = 0) -> None:
        if not self.active:
            return
        self.phase = str(phase)
        self.label = str(label)
        self.trial_idx = int(trial_idx)
        self.events.append({
            "t_sec": round(time.time() - self.t0, 3),
            "sample_idx": self.sample_idx,
            "phase": self.phase,
            "label": self.label,
            "trial_idx": self.trial_idx,
        })

    def record_samples(self, af7: np.ndarray, af8: np.ndarray) -> None:
        if not self.active:
            return
        ph, lb, tr = self.phase, self.label, self.trial_idx
        idx = self.sample_idx
        rows = self.raw_rows
        for a7, a8 in zip(af7, af8):
            rows.append((idx, round(idx / 250.0, 4), round(float(a7), 3), round(float(a8), 3), ph, lb, tr))
            idx += 1
        self.sample_idx = idx

    def record_window(self, win: Dict[str, Any]) -> None:
        if not self.active:
            return
        sqi = win.get("sqi", [100.0, 100.0])
        self.win_rows.append({
            "t_sec": round(self.sample_idx / 250.0, 3),
            "phase": self.phase,
            "label": self.label,
            "trial_idx": self.trial_idx,
            "sqi_af7": sqi[0] if len(sqi) > 0 else 100.0,
            "sqi_af8": sqi[1] if len(sqi) > 1 else 100.0,
            "delta_abs": win.get("delta_abs", 0.0),
            "theta_abs": win.get("theta_abs", 0.0),
            "alpha_abs": win.get("alpha_abs", 0.0),
            "beta_abs": win.get("beta_abs", 0.0),
            "gamma_abs": win.get("gamma_abs", 0.0),
            "alpha_db": win.get("alpha_db", 0.0),
            "delta_rel": win.get("delta", 0.0),
            "theta_rel": win.get("theta", 0.0),
            "alpha_rel": win.get("alpha", 0.0),
            "beta_rel": win.get("beta", 0.0),
            "gamma_rel": win.get("gamma", 0.0),
            "coh_alpha": win.get("coh_alpha", 0.0),
            "coh_beta": win.get("coh_beta", 0.0),
            "coh_theta": win.get("coh_theta", 0.0),
            "focus": win.get("focus", 0),
            "stress": win.get("stress", 0),
            "fatigue": win.get("fatigue", 0),
        })

    def _compute_preview(self) -> Dict[str, Any]:
        def _clean(lbl: str) -> List[Dict[str, Any]]:
            return [
                w for w in self.win_rows
                if w["label"] == lbl
                and min(float(w["sqi_af7"]), float(w["sqi_af8"])) >= 50.0
                and float(w["delta_abs"]) <= 500.0
                and float(w["alpha_abs"]) <= 200.0
            ]
        def _med(arr: List[float]) -> float:
            return round(float(np.median(arr)), 3) if arr else 0.0

        eo = _clean("eo")
        ec = _clean("ec")
        eo_a = _med([float(w["alpha_abs"]) for w in eo])
        ec_a = _med([float(w["alpha_abs"]) for w in ec])
        ratio = round(ec_a / max(eo_a, 1e-4), 2) if (eo and ec) else 0.0
        diff_db = round(10.0 * math.log10(max(ec_a, 1e-6)) - 10.0 * math.log10(max(eo_a, 1e-6)), 2) if (eo and ec) else 0.0
        return {
            "eo_clean_windows": len(eo),
            "ec_clean_windows": len(ec),
            "eo_alpha_abs_med": eo_a,
            "ec_alpha_abs_med": ec_a,
            "ec_eo_alpha_ratio": ratio,
            "ec_eo_alpha_diff_db": diff_db,
            "eo_alpha_rel_med": _med([float(w["alpha_rel"]) for w in eo]),
            "ec_alpha_rel_med": _med([float(w["alpha_rel"]) for w in ec]),
            "eo_beta_abs_med": _med([float(w["beta_abs"]) for w in eo]),
            "ec_beta_abs_med": _med([float(w["beta_abs"]) for w in ec]),
            "eo_coh_alpha_med": _med([float(w["coh_alpha"]) for w in eo]),
            "ec_coh_alpha_med": _med([float(w["coh_alpha"]) for w in ec]),
        }

    def stop(self, save: bool = True) -> Dict[str, Any]:
        was_active = self.active
        self.active = False
        if not was_active:
            return {"saved": False, "reason": "not_active"}
        preview = self._compute_preview()
        result: Dict[str, Any] = {
            "saved": False,
            "id": self.exp_id,
            "sample_count": len(self.raw_rows),
            "window_count": len(self.win_rows),
            "preview": preview,
        }
        if not save:
            logger.info("EO/EC 实验已取消，未保存: %s", self.exp_id)
            return result

        raw_path = self.dir / f"{self.exp_id}_raw.csv"
        win_path = self.dir / f"{self.exp_id}_win.csv"
        meta_path = self.dir / f"{self.exp_id}_meta.json"

        with raw_path.open("w", encoding="utf-8", newline="") as f:
            w = csv.writer(f)
            w.writerow(["sample_idx", "t_sec", "af7_uv", "af8_uv", "phase", "label", "trial_idx"])
            w.writerows(self.raw_rows)

        win_fields = [
            "t_sec", "phase", "label", "trial_idx", "sqi_af7", "sqi_af8",
            "delta_abs", "theta_abs", "alpha_abs", "beta_abs", "gamma_abs", "alpha_db",
            "delta_rel", "theta_rel", "alpha_rel", "beta_rel", "gamma_rel",
            "coh_alpha", "coh_beta", "coh_theta", "focus", "stress", "fatigue",
        ]
        with win_path.open("w", encoding="utf-8-sig", newline="") as f:
            w = csv.DictWriter(f, fieldnames=win_fields, extrasaction="ignore")
            w.writeheader()
            for r in self.win_rows:
                w.writerow(r)

        meta_out = dict(self.meta)
        meta_out["finished_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
        meta_out["duration_sec"] = round(time.time() - self.t0, 2)
        meta_out["sample_count"] = len(self.raw_rows)
        meta_out["window_count"] = len(self.win_rows)
        meta_out["preview"] = preview
        meta_out["events"] = self.events
        meta_path.write_text(json.dumps(meta_out, ensure_ascii=False, indent=2), encoding="utf-8")

        result.update({
            "saved": True,
            "raw_file": str(raw_path),
            "win_file": str(win_path),
            "meta_file": str(meta_path),
        })
        logger.info("已保存 EO/EC 实验数据: %s (%d 原始点, %d 窗口)", self.exp_id, len(self.raw_rows), len(self.win_rows))
        return result



class EoEcClassifier:
    """个人两级睁/闭眼 (EO/EC) 实时分类器：
    Stage 1: 活动睁眼/大伪影门控（高 delta_abs 或 beta_abs 远超静息闭眼上限 -> eo_active）
    Stage 2: 个人逻辑回归模型（基于 0.5s 窗口多频段特征 + 2 秒滚动概率平滑 -> ec / eo）
    """

    FEATURES = [
        "log_alpha_abs", "log_beta_abs", "log_gamma_abs", "log_delta_abs",
        "alpha_rel", "beta_rel", "gamma_rel", "coh_alpha", "stress",
    ]

    @staticmethod
    def _extract_vec(w: Dict[str, Any]) -> np.ndarray:
        a = max(float(w.get("alpha_abs", 0.0)), 1e-4)
        b = max(float(w.get("beta_abs", 0.0)), 1e-4)
        g = max(float(w.get("gamma_abs", 0.0)), 1e-4)
        d = max(float(w.get("delta_abs", 0.0)), 1e-4)
        a_rel = float(w.get("alpha_rel", w.get("alpha", 0.0)))
        b_rel = float(w.get("beta_rel", w.get("beta", 0.0)))
        g_rel = float(w.get("gamma_rel", w.get("gamma", 0.0)))
        coh_a = float(w.get("coh_alpha", 0.0))
        stress = float(w.get("stress", 50.0))
        return np.array([
            math.log10(a), math.log10(b), math.log10(g), math.log10(d),
            a_rel, b_rel, g_rel, coh_a, stress,
        ], dtype=np.float64)

    @classmethod
    def _fit_lr(cls, X: np.ndarray, y: np.ndarray, reg_c: float = 0.5) -> tuple:
        from scipy.optimize import minimize
        mu = X.mean(axis=0)
        sd = X.std(axis=0) + 1e-8
        Xn = (X - mu) / sd
        n, d = Xn.shape

        def loss_grad(w: np.ndarray) -> tuple:
            z = np.clip(Xn @ w[:-1] + w[-1], -30.0, 30.0)
            p = 1.0 / (1.0 + np.exp(-z))
            nll = -np.mean(y * np.log(p + 1e-12) + (1.0 - y) * np.log(1.0 - p + 1e-12))
            reg = 0.5 / reg_c * np.sum(w[:-1] ** 2) / n
            err = (p - y) / n
            gw = Xn.T @ err + (1.0 / reg_c) * w[:-1] / n
            gb = float(np.sum(err))
            return float(nll + reg), np.append(gw, gb)

        res = minimize(loss_grad, np.zeros(d + 1), jac=True, method="BFGS")
        return res.x, mu, sd

    @staticmethod
    def _pred_lr(X: np.ndarray, w: np.ndarray, mu: np.ndarray, sd: np.ndarray) -> np.ndarray:
        Xn = (X - mu) / sd
        z = np.clip(Xn @ w[:-1] + w[-1], -30.0, 30.0)
        return 1.0 / (1.0 + np.exp(-z))

    @staticmethod
    def _auc(y: np.ndarray, scores: np.ndarray) -> float:
        from scipy.stats import rankdata
        n1 = int(np.sum(y == 1))
        n0 = int(np.sum(y == 0))
        if n1 == 0 or n0 == 0:
            return 0.5
        ranks = rankdata(scores)
        return float((np.sum(ranks[y == 1]) - n1 * (n1 + 1) / 2.0) / (n1 * n0))

    @classmethod
    def train_from_windows(cls, win_rows: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        clean = [
            w for w in win_rows
            if w.get("label") in ("eo", "ec")
            and min(float(w.get("sqi_af7", 100.0)), float(w.get("sqi_af8", 100.0))) >= 50.0
            and float(w.get("delta_abs", 0.0)) <= 500.0
            and float(w.get("alpha_abs", 0.0)) <= 200.0
        ]
        if len(clean) < 20:
            return None
        X = np.vstack([cls._extract_vec(w) for w in clean])
        y = np.array([1 if w["label"] == "ec" else 0 for w in clean], dtype=np.float64)
        trials = np.array([int(w.get("trial_idx", 1)) for w in clean])
        if np.sum(y == 1) < 8 or np.sum(y == 0) < 8:
            return None

        # Strict Leave-One-Block-Out CV if >= 2 rounds
        uniq_trials = sorted(set(trials.tolist()))
        lobo_acc, lobo_auc = 0.0, 0.5
        if len(uniq_trials) >= 2:
            all_y, all_p = [], []
            for te in uniq_trials:
                m_tr = trials != te
                m_te = trials == te
                if np.sum(y[m_tr] == 1) < 3 or np.sum(y[m_tr] == 0) < 3 or not np.any(m_te):
                    continue
                wt, mut, sdt = cls._fit_lr(X[m_tr], y[m_tr])
                pt = cls._pred_lr(X[m_te], wt, mut, sdt)
                all_y.extend(y[m_te].tolist())
                all_p.extend(pt.tolist())
            if all_y:
                ay, ap = np.array(all_y), np.array(all_p)
                lobo_acc = float(np.mean((ap >= 0.5) == ay))
                lobo_auc = cls._auc(ay, ap)

        w_full, mu_full, sd_full = cls._fit_lr(X, y)
        ec_rows = [w for w in clean if w["label"] == "ec"]
        ec_betas = [float(w.get("beta_abs", 0.0)) for w in ec_rows]
        ec_deltas = [float(w.get("delta_abs", 0.0)) for w in ec_rows]
        beta_active_thr = max(8.0, float(np.percentile(ec_betas, 95)) * 1.25)
        delta_active_thr = max(18.0, float(np.percentile(ec_deltas, 95)) * 1.6)

        return {
            "features": cls.FEATURES,
            "weights": [round(float(v), 6) for v in w_full.tolist()],
            "mean": [round(float(v), 6) for v in mu_full.tolist()],
            "std": [round(float(v), 6) for v in sd_full.tolist()],
            "beta_active_thr": round(beta_active_thr, 2),
            "delta_active_thr": round(delta_active_thr, 2),
            "lobo_acc_pct": round(lobo_acc * 100.0, 1),
            "lobo_auc": round(lobo_auc, 3),
            "train_windows": len(clean),
            "trained_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        }

    def __init__(self, model_dict: Optional[Dict[str, Any]] = None) -> None:
        self.model = model_dict
        self._prob_buf: List[float] = []

    def reset(self) -> None:
        self._prob_buf.clear()

    def predict(self, win: Dict[str, Any]) -> Dict[str, Any]:
        if not self.model:
            return {"eye_state": "unknown", "ec_prob": 0.5}
        sqi = win.get("sqi", [100.0, 100.0])
        min_sqi = min(float(sqi[0]), float(sqi[1])) if len(sqi) >= 2 else 100.0
        delta_abs = float(win.get("delta_abs", 0.0))
        beta_abs = float(win.get("beta_abs", 0.0))
        alpha_abs = float(win.get("alpha_abs", 0.0))
        # Stage 1: active eyes-open / blink / motion gate
        if (
            min_sqi < 50.0
            or delta_abs > float(self.model.get("delta_active_thr", 150.0))
            or beta_abs > float(self.model.get("beta_active_thr", 50.0))
            or alpha_abs > 200.0
        ):
            self._prob_buf.append(0.05)
            if len(self._prob_buf) > 4:
                self._prob_buf.pop(0)
            return {"eye_state": "eo_active", "ec_prob": round(float(np.mean(self._prob_buf)), 3)}

        vec = self._extract_vec(win).reshape(1, -1)
        w = np.array(self.model["weights"], dtype=np.float64)
        mu = np.array(self.model["mean"], dtype=np.float64)
        sd = np.array(self.model["std"], dtype=np.float64)
        p = float(self._pred_lr(vec, w, mu, sd)[0])
        self._prob_buf.append(p)
        if len(self._prob_buf) > 4:  # 2.0s rolling smooth
            self._prob_buf.pop(0)
        p_smooth = float(np.mean(self._prob_buf))
        state = "ec" if p_smooth >= 0.55 else ("eo" if p_smooth <= 0.45 else ("ec" if p >= 0.5 else "eo"))
        return {"eye_state": state, "ec_prob": round(p_smooth, 3)}


class ProfileStore:
    """个人档案持久化（静息基线 + 个人 EO/EC 分类模型，支持多受试者切换）。"""

    def __init__(self, base_dir: Path) -> None:
        self.dir = base_dir
        self.dir.mkdir(parents=True, exist_ok=True)

    @staticmethod
    def _safe_id(subject_id: str) -> str:
        return "".join(c for c in (subject_id or "P01_self") if c.isalnum() or c in ("_", "-"))[:24] or "P01_self"

    def load(self, subject_id: str) -> Dict[str, Any]:
        sid = self._safe_id(subject_id)
        p = self.dir / f"{sid}.json"
        if not p.exists():
            return {"subject_id": sid, "baseline": None, "eoec_model": None}
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
            data.setdefault("subject_id", sid)
            return data
        except Exception:
            return {"subject_id": sid, "baseline": None, "eoec_model": None}

    def save(self, subject_id: str, patch: Dict[str, Any]) -> Dict[str, Any]:
        sid = self._safe_id(subject_id)
        prof = self.load(sid)
        prof.update(patch)
        prof["subject_id"] = sid
        prof["updated_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
        (self.dir / f"{sid}.json").write_text(json.dumps(prof, ensure_ascii=False, indent=2), encoding="utf-8")
        return prof

    def list_subjects(self) -> List[str]:
        return sorted(p.stem for p in self.dir.glob("*.json"))


class EegBleHub:
    """统一管理 BLE 扫描/连接/收包与多客户端 WebSocket 广播。"""

    def __init__(self, default_sn: str = "2992", mock_mode: bool = False) -> None:
        self.default_sn = default_sn
        self.mock_mode = mock_mode
        self.engine = ComputeEngine()
        self.store = SessionStore(SDK_ROOT / "sessions")
        self.eoec_recorder = EoEcRecorder(SDK_ROOT / "sessions" / "eoec")
        self.profiles = ProfileStore(SDK_ROOT / "sessions" / "profiles")
        self.active_subject = "P01_self"
        init_prof = self.profiles.load(self.active_subject)
        self.eoec_clf = EoEcClassifier(init_prof.get("eoec_model"))
        self.clients: Set[Any] = set()
        self._ble_client: Any = None
        self._connected_device: Optional[Dict[str, Any]] = None
        self._is_ks1092 = False
        self._mock_task: Optional[asyncio.Task] = None
        self._raw_queue: asyncio.Queue[bytes | bytearray] = asyncio.Queue(maxsize=256)
        self._worker_task: Optional[asyncio.Task] = None
        self._loop: Optional[asyncio.AbstractEventLoop] = None

    async def start(self) -> None:
        self._loop = asyncio.get_running_loop()
        self._worker_task = asyncio.create_task(self._packet_worker())

    async def broadcast(self, message: Dict[str, Any]) -> None:
        if not self.clients:
            return
        text = json.dumps(message, ensure_ascii=False)
        dead = []
        for ws in list(self.clients):
            try:
                await ws.send(text)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.clients.discard(ws)

    async def _packet_worker(self) -> None:
        while True:
            raw = await self._raw_queue.get()
            try:
                payload = self.engine.process_raw_ble_packet(raw, is_ks1092=self._is_ks1092)
                if payload is not None:
                    if "window" in payload:
                        payload["window"].update(self.eoec_clf.predict(payload["window"]))
                    if self.eoec_recorder.active:
                        self.eoec_recorder.record_samples(self.engine.last_af7, self.engine.last_af8)
                        if "window" in payload:
                            self.eoec_recorder.record_window(payload["window"])
                    await self.broadcast(payload)
            except Exception as exc:
                logger.exception("解析 EEG 数据包异常: %s", exc)
            finally:
                self._raw_queue.task_done()

    def _on_eeg_notify(self, _sender: Any, data: bytearray) -> None:
        if self._loop is None:
            return
        buf = bytearray(data)

        def _put() -> None:
            try:
                self._raw_queue.put_nowait(buf)
            except asyncio.QueueFull:
                pass

        self._loop.call_soon_threadsafe(_put)

    def _on_alg_notify(self, _sender: Any, data: bytearray) -> None:
        # 兼容设备端 ALG 通道（如需要可透传 hex）
        if self._loop is None or not self.clients:
            return
        hex_str = data.hex().upper()
        self._loop.call_soon_threadsafe(
            lambda: asyncio.create_task(
                self.broadcast({"type": "alg_raw", "hex": hex_str})
            )
        )

    def _on_disconnect(self, _client: Any) -> None:
        logger.warning("蓝牙设备已断开连接")
        self._connected_device = None
        if self._loop is not None:
            self._loop.call_soon_threadsafe(
                lambda: asyncio.create_task(
                    self.broadcast({"type": "status", "connected": False, "message": "设备已断开连接"})
                )
            )

    async def scan_devices(self, sn_filter: str = "", timeout: float = 5.0) -> List[Dict[str, Any]]:
        if self.mock_mode:
            await asyncio.sleep(0.6)
            return [
                {
                    "name": f"Dbay-EEGS-{self.default_sn}",
                    "address": "AA:BB:CC:DD:29:92",
                    "rssi": -54,
                    "device_type": "Dbay-EEGS",
                    "matched": True,
                },
                {
                    "name": "Dbay-EEG2-0006",
                    "address": "AA:BB:CC:DD:00:06",
                    "rssi": -71,
                    "device_type": "Dbay-EEG2",
                    "matched": sn_filter.lower() in "dbay-eeg2-0006" if sn_filter else False,
                },
            ]

        from bleak import BleakScanner

        logger.info("正在扫描蓝牙设备 (timeout=%.1fs, SN过滤='%s')...", timeout, sn_filter)
        # Windows bleak >= 0.20 推荐使用 return_adv=True 获取精确 RSSI
        discovered = await BleakScanner.discover(timeout=timeout, return_adv=True)
        results: List[Dict[str, Any]] = []
        sn_low = sn_filter.strip().lower()

        for dev, adv in discovered.values():
            name = (dev.name or adv.local_name or "").strip()
            if not name:
                continue
            if ADV_NAME_HEADER.lower() not in name.lower() and (not sn_low or sn_low not in name.lower()):
                continue
            matched = bool(sn_low and sn_low in name.lower())
            results.append(
                {
                    "name": name,
                    "address": dev.address,
                    "rssi": adv.rssi if adv and adv.rssi is not None else -99,
                    "device_type": detect_device_type(name),
                    "matched": matched,
                }
            )

        # SN 匹配的排最前，其次按信号强度排序
        results.sort(key=lambda x: (not x["matched"], -(x["rssi"] or -99)))
        logger.info("扫描完成，发现 %d 台候选设备", len(results))
        return results

    async def connect_device(
        self,
        address: str,
        name: str = "",
        device_type: Optional[str] = None,
        is_ks1092: bool = False,
        raw_cmd_mode: bool = True,
    ) -> Dict[str, Any]:
        await self.disconnect_device()
        self.engine.reset()
        self._is_ks1092 = is_ks1092
        dtype = device_type or detect_device_type(name)

        if self.mock_mode:
            self._connected_device = {"name": name or f"Dbay-EEGS-{self.default_sn}", "address": address, "device_type": dtype}
            self._mock_task = asyncio.create_task(self._mock_stream_loop())
            status = {
                "type": "status",
                "connected": True,
                "device": self._connected_device,
                "engine": self.engine.backend_name,
                "message": f"[模拟模式] 已连接 {self._connected_device['name']}",
            }
            await self.broadcast(status)
            return status

        from bleak import BleakClient

        logger.info("正在连接 %s (%s, type=%s)...", name, address, dtype)
        client = BleakClient(address, disconnected_callback=self._on_disconnect, timeout=15.0)
        await client.connect()
        if not client.is_connected:
            raise RuntimeError("BleakClient 连接失败")

        service = client.services.get_service(SERVICE_UUID)
        if service is None:
            await client.disconnect()
            raise RuntimeError(f"未找到 Dbay NUS 服务 ({SERVICE_UUID})")

        cmd_char = service.get_characteristic(CHAR_CMD)
        eeg_char = service.get_characteristic(CHAR_EEG)
        rsp_char = service.get_characteristic(CHAR_RSP)
        alg_char = service.get_characteristic(CHAR_ALG)

        # 先订阅通知，再发启动命令（Windows WinRT 推荐顺序）
        if eeg_char is not None:
            await client.start_notify(eeg_char, self._on_eeg_notify)
        if alg_char is not None:
            await client.start_notify(alg_char, self._on_alg_notify)
        if rsp_char is not None:
            await client.start_notify(rsp_char, lambda _s, _d: None)

        if cmd_char is not None:
            if dtype == "Dbay-EEGS":
                # 与 ks1092_mac_bleak_web.py / eeg_ble 一致
                cmd_bytes = bytes([0x04, 0x01, 0x01, 0x00, 0x01])
            else:
                # raw_cmd_mode=True 时优先发 [0x05, 0x03]（同时开启原始 EEG 流）
                cmd_bytes = bytes([0x05, 0x03]) if raw_cmd_mode else bytes([0x05])
            await client.write_gatt_char(cmd_char, cmd_bytes)
            logger.info("已下发启动指令: %s", cmd_bytes.hex(" ").upper())

        self._ble_client = client
        self._connected_device = {"name": name or address, "address": address, "device_type": dtype}
        status = {
            "type": "status",
            "connected": True,
            "device": self._connected_device,
            "engine": self.engine.backend_name,
            "message": f"已连接 {self._connected_device['name']} ({address})",
        }
        await self.broadcast(status)
        return status

    async def disconnect_device(self) -> None:
        if self._mock_task is not None:
            self._mock_task.cancel()
            try:
                await self._mock_task
            except asyncio.CancelledError:
                pass
            self._mock_task = None

        if self._ble_client is not None:
            try:
                if self._ble_client.is_connected:
                    await self._ble_client.disconnect()
            except Exception as exc:
                logger.warning("断开连接时出现警告: %s", exc)
            self._ble_client = None

        self._connected_device = None
        await self.broadcast({"type": "status", "connected": False, "message": "已断开连接"})

    async def _mock_stream_loop(self) -> None:
        """模拟 250 Hz（每 116 ms 一包 29 点）真实脑电节律流。"""
        t_idx = 0
        rng = np.random.default_rng(2992)
        while True:
            t = (np.arange(29) + t_idx) / 250.0
            t_idx += 29
            # 随时间缓慢变化的 Alpha (10Hz) + Beta (18Hz) + Theta (6Hz) 组合
            alpha_amp = 18.0 + 10.0 * np.sin(0.15 * t)
            beta_amp = 10.0 + 6.0 * np.cos(0.11 * t)
            af7 = (
                alpha_amp * np.sin(2 * np.pi * 10.0 * t)
                + beta_amp * np.sin(2 * np.pi * 18.5 * t)
                + 8.0 * np.sin(2 * np.pi * 6.0 * t)
                + rng.normal(0, 4.0, 29)
            )
            af8 = (
                alpha_amp * np.sin(2 * np.pi * 10.0 * t + 0.15)
                + beta_amp * np.sin(2 * np.pi * 18.5 * t - 0.1)
                + 8.0 * np.sin(2 * np.pi * 6.0 * t + 0.2)
                + rng.normal(0, 4.0, 29)
            )
            payload = self.engine.process_samples(af7, af8)
            if "window" in payload:
                payload["window"].update(self.eoec_clf.predict(payload["window"]))
            if self.eoec_recorder.active:
                self.eoec_recorder.record_samples(af7, af8)
                if "window" in payload:
                    self.eoec_recorder.record_window(payload["window"])
            await self.broadcast(payload)
            await asyncio.sleep(29.0 / 250.0)

    async def handle_ws(self, websocket: Any) -> None:
        self.clients.add(websocket)
        logger.info("前端网页已连接 (当前客户端: %d)", len(self.clients))
        try:
            await websocket.send(
                json.dumps(
                    {
                        "type": "hello",
                        "default_sn": self.default_sn,
                        "engine": self.engine.backend_name,
                        "mock_mode": self.mock_mode,
                        "connected": self._connected_device is not None,
                        "device": self._connected_device,
                    },
                    ensure_ascii=False,
                )
            )
            async for raw_msg in websocket:
                try:
                    msg = json.loads(raw_msg)
                except json.JSONDecodeError:
                    continue
                cmd = msg.get("cmd")
                try:
                    if cmd == "scan":
                        sn = str(msg.get("sn", self.default_sn))
                        timeout = float(msg.get("timeout", 5.0))
                        devs = await self.scan_devices(sn_filter=sn, timeout=timeout)
                        await websocket.send(json.dumps({"type": "scan_result", "devices": devs}, ensure_ascii=False))
                    elif cmd == "connect":
                        await self.connect_device(
                            address=str(msg["address"]),
                            name=str(msg.get("name", "")),
                            device_type=msg.get("device_type"),
                            is_ks1092=bool(msg.get("is_ks1092", False)),
                        )
                    elif cmd == "auto_connect":
                        sn = str(msg.get("sn", self.default_sn))
                        devs = await self.scan_devices(sn_filter=sn, timeout=5.0)
                        await websocket.send(json.dumps({"type": "scan_result", "devices": devs}, ensure_ascii=False))
                        target = next((d for d in devs if d["matched"]), None)
                        if target is None:
                            await websocket.send(
                                json.dumps({"type": "error", "message": f"未扫描到包含 SN '{sn}' 的广播头环，请确认设备已开机广播"}, ensure_ascii=False)
                            )
                        else:
                            await self.connect_device(
                                address=target["address"],
                                name=target["name"],
                                device_type=target["device_type"],
                                is_ks1092=bool(msg.get("is_ks1092", False)),
                            )
                    elif cmd == "disconnect":
                        await self.disconnect_device()
                    elif cmd == "save_session":
                        saved = self.store.save_session(msg.get("session", {}))
                        await websocket.send(json.dumps({"type": "session_saved", **saved}, ensure_ascii=False))
                        await websocket.send(json.dumps({"type": "session_list", "sessions": self.store.list_sessions()}, ensure_ascii=False))
                    elif cmd == "list_sessions":
                        await websocket.send(json.dumps({"type": "session_list", "sessions": self.store.list_sessions()}, ensure_ascii=False))
                    elif cmd == "load_session":
                        detail = self.store.load_session(str(msg.get("id", "")))
                        await websocket.send(json.dumps({"type": "session_detail", "session": detail}, ensure_ascii=False))
                    elif cmd == "eoec_start":
                        exp_id = self.eoec_recorder.start(
                            subject_id=str(msg.get("subject_id", "P01")),
                            notes=str(msg.get("notes", "")),
                            device_info=self._connected_device,
                            protocol=str(msg.get("protocol", "EOEC_v1_4x30s_plus_active")),
                        )
                        await websocket.send(json.dumps({"type": "eoec_started", "id": exp_id}, ensure_ascii=False))
                    elif cmd == "eoec_marker":
                        self.eoec_recorder.set_marker(
                            phase=str(msg.get("phase", "")),
                            label=str(msg.get("label", "")),
                            trial_idx=int(msg.get("trial_idx", 0)),
                        )
                    elif cmd == "eoec_stop":
                        res = self.eoec_recorder.stop(save=bool(msg.get("save", True)))
                        model_info = None
                        if res.get("saved"):
                            subj = self.eoec_recorder.meta.get("subject_id", self.active_subject)
                            model_info = EoEcClassifier.train_from_windows(self.eoec_recorder.win_rows)
                            if model_info is not None:
                                prof = self.profiles.save(subj, {"eoec_model": model_info})
                                if subj == self.active_subject:
                                    self.eoec_clf = EoEcClassifier(model_info)
                                await websocket.send(json.dumps({"type": "profile_data", "profile": prof, "subjects": self.profiles.list_subjects()}, ensure_ascii=False))
                        res["eoec_model"] = model_info
                        await websocket.send(json.dumps({"type": "eoec_saved", **res}, ensure_ascii=False))
                    elif cmd == "get_profile":
                        subj = str(msg.get("subject_id", self.active_subject))
                        self.active_subject = ProfileStore._safe_id(subj)
                        prof = self.profiles.load(self.active_subject)
                        self.eoec_clf = EoEcClassifier(prof.get("eoec_model"))
                        await websocket.send(json.dumps({"type": "profile_data", "profile": prof, "subjects": self.profiles.list_subjects()}, ensure_ascii=False))
                    elif cmd == "save_baseline":
                        subj = str(msg.get("subject_id", self.active_subject))
                        self.active_subject = ProfileStore._safe_id(subj)
                        prof = self.profiles.save(self.active_subject, {"baseline": msg.get("baseline")})
                        await websocket.send(json.dumps({"type": "profile_data", "profile": prof, "subjects": self.profiles.list_subjects()}, ensure_ascii=False))
                except Exception as exc:
                    logger.exception("执行指令 %s 失败: %s", cmd, exc)
                    await websocket.send(json.dumps({"type": "error", "message": str(exc)}, ensure_ascii=False))
        finally:
            self.clients.discard(websocket)
            logger.info("前端网页已断开 (剩余客户端: %d)", len(self.clients))


def start_static_http(web_dir: Path, port: int) -> None:
    class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            super().__init__(*args, directory=str(web_dir), **kwargs)
        def end_headers(self) -> None:
            self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
            super().end_headers()
        def log_message(self, format: str, *args: Any) -> None:
            pass

    handler = NoCacheHandler

    class QuietServer(http.server.ThreadingHTTPServer):
        allow_reuse_address = True

    httpd = QuietServer(("127.0.0.1", port), handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    logger.info("前端页面服务已启动: http://127.0.0.1:%d/eeg.html", port)


async def async_main(args: argparse.Namespace) -> None:
    import websockets

    hub = EegBleHub(default_sn=args.sn, mock_mode=args.mock)
    await hub.start()

    start_static_http(SDK_ROOT / "web", args.http_port)
    url = f"http://127.0.0.1:{args.http_port}/eeg.html"

    async with websockets.serve(hub.handle_ws, "127.0.0.1", args.ws_port):
        logger.info("WebSocket 实时服务已启动: ws://127.0.0.1:%d (默认目标 SN: %s)", args.ws_port, args.sn)
        if not args.no_browser:
            webbrowser.open(url)
        await asyncio.Future()


def main() -> None:
    parser = argparse.ArgumentParser(description="Windows/PC 实时脑电 BLE + WebSocket 服务")
    parser.add_argument("--sn", default="2992", help="默认优先连接的设备 SN 尾号（默认 2992）")
    parser.add_argument("--ws-port", type=int, default=9090, help="WebSocket 端口（默认 9090）")
    parser.add_argument("--http-port", type=int, default=8080, help="前端页面 HTTP 端口（默认 8080）")
    parser.add_argument("--mock", action="store_true", help="无硬件模拟 250Hz 脑电数据流")
    parser.add_argument("--no-browser", action="store_true", help="启动时不自动打开浏览器")
    args = parser.parse_args()
    try:
        asyncio.run(async_main(args))
    except KeyboardInterrupt:
        logger.info("服务已退出")


if __name__ == "__main__":
    main()
