"""
脑电 CSV 数据读取模块（替代原始 `read_eeg_csv.py`）。

改进点：
- 使用上下文管理器安全关闭文件句柄（修复原版 `open()` 句柄泄漏）。
- 自动解析 `%key=value` 元数据头（如 `%fs=250`、`%version=...`）与列名头。
- 直接输出连续 `np.float64` 数组，跳过缺失行并记录统计信息，不向 stdout 刷屏打印。
"""

from __future__ import annotations

import csv
from dataclasses import dataclass
from pathlib import Path
from typing import Dict

import numpy as np


@dataclass(frozen=True)
class EegRecording:
    """结构化脑电采集数据记录。"""

    af7: np.ndarray
    af8: np.ndarray
    metadata: Dict[str, str]
    skipped_rows: int = 0

    @property
    def sample_rate(self) -> float:
        return float(self.metadata.get("fs", 250.0))

    @property
    def num_samples(self) -> int:
        return int(len(self.af7))


def load_eeg_csv(path: str | Path) -> EegRecording:
    """读取标准双通道脑电 CSV 文件（支持 `%` 元数据注释行与表头）。"""
    file_path = Path(path)
    metadata: Dict[str, str] = {}
    af7_list = []
    af8_list = []
    skipped = 0

    with file_path.open("r", encoding="utf-8", errors="replace", newline="") as f:
        reader = csv.reader(f)
        for row in reader:
            if not row:
                continue
            first = row[0].strip()
            if first.startswith("%"):
                if "=" in first:
                    k, v = first[1:].split("=", 1)
                    metadata[k.strip()] = v.strip()
                continue
            if first.lower() == "timestamp":
                continue
            if len(row) < 3 or row[1].strip() == "" or row[2].strip() == "":
                skipped += 1
                continue
            try:
                af7_list.append(float(row[1]))
                af8_list.append(float(row[2]))
            except ValueError:
                skipped += 1

    return EegRecording(
        af7=np.asarray(af7_list, dtype=np.float64),
        af8=np.asarray(af8_list, dtype=np.float64),
        metadata=metadata,
        skipped_rows=skipped,
    )
