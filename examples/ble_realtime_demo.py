"""
方案 A 端到端示例：将 `eeg_ble` (bleak) 接入优化后的 C99 核心库进行实时脑电计算。

支持两种运行模式：
  1. 模拟压测模式（默认，无需实体硬件）：模拟 250 Hz 蓝牙原始二进制帧流，测量端到端延迟；
  2. 真实硬件模式（加 --address AA:BB:CC:DD:EE:30）：通过现有 `eeg_ble.BLEWrapper` 连接头环。
"""

from __future__ import annotations

import argparse
import asyncio
import sys
import time
from pathlib import Path

SDK_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SDK_ROOT / "python"))

from eeg_alg import EegResult  # noqa: E402
from eeg_alg.ble_bridge import AsyncBleEegPipeline  # noqa: E402

SAMPLE_BLE_PACKET = bytearray.fromhex(
    "81eb00c9cdf25d0b7c9500cacdf3e10b7fcb00cbcdf59d0b83d400cccdf5a90b83f4"
    "00cdcdf63b0b82eb00cecdf8500b824e00cfcdf8b70b864a00d0cdfbd50b8a7000d1"
    "cdffa60b8c4e00d2ce007c0b8c1600d3ce03540b8fb100d4ce06460b902700d5ce07"
    "f30b910c00d6ce0a4d0b942900d7ce0b310b9a0d00d8ce0ade0b9c6b00d9ce0cea0b"
    "9d1000dace0fc10b9f7900dbce10c50ba20a00dcce11730ba21900ddce126d0ba331"
    "00dece14140ba6c900dfce11fe0ba96f00e0ce0ff00bae8d00e1ce10760bba2700e2"
    "ce11370bcb8d00e3ce10a00be51800e4ce0fa00c049400e5ce105e0c2a8e52"
)


async def run_mock_benchmark(num_packets: int = 2000) -> None:
    """无硬件模拟压测：连续投递 num_packets 帧真实格式的 29 点二进制 BLE 包。"""
    results = []

    def on_result(res: EegResult) -> None:
        results.append(res)

    async with AsyncBleEegPipeline(on_result=on_result, queue_maxsize=max(256, num_packets)) as pipe:
        t0 = time.perf_counter()
        for _ in range(num_packets):
            pipe.feed_raw_bytes(SAMPLE_BLE_PACKET)
        await pipe._queue.join()  # type: ignore[union-attr]
        elapsed_ms = (time.perf_counter() - t0) * 1000.0

    per_pkt_us = (elapsed_ms * 1000.0) / num_packets
    print(f"[方案 A 端到端模拟压测] 帧数={num_packets} (等价 {num_packets * 29 / 250:.1f} 秒脑电)")
    print(f"  总耗时: {elapsed_ms:.2f} ms | 单包端到端耗时: {per_pkt_us:.1f} us | 丢包: {pipe.stats.packets_dropped}")
    print(f"  输出窗口数: {len(results)}")


async def run_hardware(address: str, duration: float) -> None:
    """连接真实 Dbay-EEG 设备（需将 eeg_ble 目录加入 PYTHONPATH）。"""
    from ble import BLEWrapper  # type: ignore[import-not-found]

    def on_result(res: EegResult) -> None:
        print(
            f"[EEG 实时指标] valid={res.is_valid} sqd={res.sqd} "
            f"focus={res.focus:.3f} stress={res.stress:.3f} "
            f"alpha={res.energy.alpha_relative:.1f}% beta={res.energy.beta_relative:.1f}%"
        )

    ble = BLEWrapper()
    await ble.connect(address)
    async with AsyncBleEegPipeline(on_result=on_result, queue_maxsize=max(256, num_packets)) as pipe:
        ble.on_data(pipe.make_ble_wrapper_callback(target_channel="EEG"))
        ble.start()
        await asyncio.sleep(duration)
        ble.stop()
    await ble.destroy()


def main() -> None:
    parser = argparse.ArgumentParser(description="方案 A：eeg_ble + C99 核心库实时直连示例")
    parser.add_argument("--address", type=str, default=None, help="BLE 设备 MAC 地址（不填则运行无硬件压测）")
    parser.add_argument("--duration", type=float, default=30.0, help="真实设备采集时长（秒）")
    parser.add_argument("--packets", type=int, default=2000, help="模拟压测包数")
    args = parser.parse_args()

    if args.address:
        asyncio.run(run_hardware(args.address, args.duration))
    else:
        asyncio.run(run_mock_benchmark(args.packets))


if __name__ == "__main__":
    main()
