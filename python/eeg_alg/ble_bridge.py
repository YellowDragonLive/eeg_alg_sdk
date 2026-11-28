"""
方案 A：Python `bleak` (`eeg_ble`) 与 C99 核心库的零拷贝异步直连桥接层。

架构数据流：
    bleak BLE 通知线程 (bytearray)
        │  [O(1) 非阻塞入队，零 strftime / 零 .hex() 拼接]
        ▼
    asyncio.Queue(maxsize=256)
        │  [独立异步消费协程，与蓝牙收包完全解耦]
        ▼
    EegProcessor.process_ble_bytes(bytearray)
        │  [单次零拷贝 ctypes 指针直传 C99：解帧 + 双级 SOS + SQD + FFT + 指标]
        ▼
    业务回调 on_result(EegResult) / FastAPI WebSocket 推送

使用方法（直接挂载到现有的 eeg_ble.BLEWrapper）：
    from ble import BLEWrapper
    from eeg_alg.ble_bridge import AsyncBleEegPipeline

    pipeline = AsyncBleEegPipeline(on_result=lambda r: print(r.focus, r.energy.alpha_relative))
    await pipeline.start()
    ble.on_data(pipeline.make_ble_wrapper_callback())  # 直接接入 BLEWrapper.on_data
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from typing import Awaitable, Callable, Optional, Union

from .bindings import EegProcessor, EegResult

logger = logging.getLogger(__name__)

ResultCallback = Callable[[EegResult], Union[None, Awaitable[None]]]


@dataclass
class PipelineStats:
    """运行期实时统计信息（用于监控丢包与队列健康度）。"""

    packets_received: int = 0
    packets_processed: int = 0
    packets_dropped: int = 0
    windows_emitted: int = 0
    valid_windows: int = 0


class AsyncBleEegPipeline:
    """
    面向 PC 端 `bleak` / `eeg_ble` 的高性能异步脑电实时处理管线。

    特点：
    - 收包回调 `feed_raw_bytes()` 为 O(1) 非阻塞操作，绝不阻塞蓝牙通知线程；
    - 消费协程使用 `EegProcessor.process_ble_bytes()` 零拷贝直入 C99；
    - 支持同步或异步 `on_result` 回调（可直接对接 FastAPI WebSocket 广播）。
    """

    def __init__(
        self,
        on_result: Optional[ResultCallback] = None,
        is_ks1092: bool = False,
        only_sqd_valid: bool = True,
        queue_maxsize: int = 256,
        lib_path: Optional[str] = None,
    ) -> None:
        self._on_result = on_result
        self._is_ks1092 = is_ks1092
        self._only_sqd_valid = only_sqd_valid
        self._queue_maxsize = queue_maxsize
        self._lib_path = lib_path

        self._queue: Optional[asyncio.Queue[bytes | bytearray]] = None
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._worker_task: Optional[asyncio.Task] = None
        self._processor: Optional[EegProcessor] = None
        self._running = False
        self.stats = PipelineStats()

    async def start(self) -> None:
        """启动后台异步消费协程并初始化 C99 上下文。"""
        if self._running:
            return
        self._loop = asyncio.get_running_loop()
        self._queue = asyncio.Queue(maxsize=self._queue_maxsize)
        self._processor = EegProcessor(lib_path=self._lib_path)
        self._running = True
        self._worker_task = asyncio.create_task(self._consume_loop(), name="eeg-c99-worker")

    async def stop(self) -> None:
        """优雅停止消费协程并释放底层 C99 上下文。"""
        if not self._running:
            return
        self._running = False
        if self._worker_task is not None:
            self._worker_task.cancel()
            try:
                await self._worker_task
            except asyncio.CancelledError:
                pass
            self._worker_task = None
        if self._processor is not None:
            self._processor.close()
            self._processor = None

    async def __aenter__(self) -> "AsyncBleEegPipeline":
        await self.start()
        return self

    async def __aexit__(self, exc_type, exc_val, exc_tb) -> None:
        await self.stop()

    def feed_raw_bytes(self, data: bytes | bytearray) -> None:
        """
        线程安全的 O(1) 非阻塞投递入口（可直接注册到 bleak / HardwareDevice 回调）。
        若蓝牙回调运行在非事件循环线程，自动通过 `call_soon_threadsafe` 投递。
        """
        if not self._running or self._queue is None or self._loop is None:
            return
        self.stats.packets_received += 1
        # 保留 bytearray 以便消费端走 ctypes.from_buffer 零拷贝路径
        buf = data if isinstance(data, (bytes, bytearray)) else bytes(data)

        def _enqueue() -> None:
            assert self._queue is not None
            try:
                self._queue.put_nowait(buf)
            except asyncio.QueueFull:
                self.stats.packets_dropped += 1

        try:
            running_loop = asyncio.get_running_loop()
            if running_loop is self._loop:
                _enqueue()
                return
        except RuntimeError:
            pass
        self._loop.call_soon_threadsafe(_enqueue)

    def make_ble_wrapper_callback(self, target_channel: str = "EEG") -> Callable[[str, bytearray], None]:
        """生成可直接传入 `eeg_ble.BLEWrapper.on_data(...)` 的回调函数。"""

        def _cb(channel: str, data: bytearray) -> None:
            if channel == target_channel:
                self.feed_raw_bytes(data)

        return _cb

    async def _consume_loop(self) -> None:
        assert self._queue is not None and self._processor is not None
        while self._running:
            raw = await self._queue.get()
            try:
                res = self._processor.process_ble_bytes(raw, is_ks1092=self._is_ks1092)
                self.stats.packets_processed += 1
                if res is None:
                    continue
                if not self._only_sqd_valid or res.sqd_valid:
                    self.stats.windows_emitted += 1
                    if res.is_valid:
                        self.stats.valid_windows += 1
                    if self._on_result is not None:
                        ret = self._on_result(res)
                        if asyncio.iscoroutine(ret):
                            await ret
            except Exception as exc:
                logger.exception("处理 BLE 原始脑电包异常: %s", exc)
            finally:
                self._queue.task_done()
