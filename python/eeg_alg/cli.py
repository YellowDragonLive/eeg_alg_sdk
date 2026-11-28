"""
命令行批量处理工具（替代硬编码路径的原始 `report.py`）。

用法示例：
    python3 -m eeg_alg.cli --input data/1.csv --output result.json
"""

from __future__ import annotations

import argparse
import json
from dataclasses import asdict
from pathlib import Path

from .bindings import EegProcessor, band_coherence_512
from .io import load_eeg_csv


def process_file(input_csv: Path, output_json: Path) -> None:
    rec = load_eeg_csv(input_csv)
    with EegProcessor() as proc:
        results = proc.process_stream(rec.af7, rec.af8)

    coh_list = []
    for start in range(0, rec.num_samples - 512 + 1, 250):
        c = band_coherence_512(rec.af7[start : start + 512], rec.af8[start : start + 512])
        coh_list.append(asdict(c))

    payload = {
        "source_file": input_csv.name,
        "num_samples": rec.num_samples,
        "sample_rate": rec.sample_rate,
        "skipped_rows": rec.skipped_rows,
        "num_windows": len(results),
        "windows": [
            {
                "is_valid": r.is_valid,
                "sqd": [int(r.sqd[0]), int(r.sqd[1])],
                "mindfulness": round(r.mindfulness, 6),
                "focus": round(r.focus, 6),
                "emotion": round(r.emotion, 6),
                "stress": round(r.stress, 6),
                "fatigue": round(r.fatigue, 6),
                "relax": round(r.relax, 6),
                "energy": asdict(r.energy),
            }
            for r in results
        ],
        "coherence_1s": coh_list,
    }
    output_json.parent.mkdir(parents=True, exist_ok=True)
    output_json.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser(description="EEG Algorithm SDK 批量处理命令行工具")
    parser.add_argument("--input", "-i", required=True, type=Path, help="输入脑电 CSV 文件路径")
    parser.add_argument("--output", "-o", required=True, type=Path, help="输出 JSON 结果路径")
    args = parser.parse_args()
    process_file(args.input, args.output)


if __name__ == "__main__":
    main()
