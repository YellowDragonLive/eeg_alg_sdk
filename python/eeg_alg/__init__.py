"""
eeg_alg - 高性能工程化脑电算法 Python SDK

提供对 C99 核心动态库 `libeeg_alg.so` 的类型安全封装，支持：
- 实时双通道（AF7/AF8）脑电预处理、信号质量检测、10 频段功率谱与心理指标计算
- 单遍高性能 Welch 脑电相干性分析（固定 512 点 5 频段 & 任意长度通用接口）
- 实时睡眠纺锤波与入睡点检测
- 蓝牙数据帧解析与 CSV 数据集加载
"""

from .bindings import (
    EegBandEnergy,
    EegCoherenceBands,
    EegProcessor,
    EegResult,
    EegSleepDetector,
    EegSqdFlag,
    EegWindowType,
    band_coherence_512,
    map_fatigue,
    map_focus,
    map_stress,
    welch_coherence,
)
from .ble_bridge import AsyncBleEegPipeline, PipelineStats
from .io import EegRecording, load_eeg_csv

__all__ = [
    "EegSqdFlag",
    "EegWindowType",
    "EegBandEnergy",
    "EegResult",
    "EegCoherenceBands",
    "EegProcessor",
    "AsyncBleEegPipeline",
    "PipelineStats",
    "EegSleepDetector",
    "EegRecording",
    "load_eeg_csv",
    "band_coherence_512",
    "welch_coherence",
    "map_focus",
    "map_stress",
    "map_fatigue",
]
