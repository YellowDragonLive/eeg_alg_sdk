# EEG Algorithm SDK（优化重构版）

本项目是对原始双通道前额脑电（AF7 / AF8，250 Hz）实时处理算法（`alg_algorithm.c`）与 C++ 相干性原型（`coherence.h`）的全面工程化重构与性能优化版本。

## 1. 目录结构

```text
eeg_alg_sdk/
├── c_core/
│   ├── include/
│   │   ├── eeg_types.h       # 公共数据类型、枚举、状态码与常量
│   │   ├── eeg_dsp.h         # 查表 FFT、SOS IIR 滤波、环形缓冲、O(N) Quickselect
│   │   ├── eeg_sqd.h         # 信号质量检测（电极脱落/跳变/直线/25Hz/50Hz 干扰）
│   │   ├── eeg_pipeline.h    # 线程安全实时脑电处理管线（独立上下文）
│   │   ├── eeg_coherence.h   # 单遍 Welch 相干性（512 点 5 频段 + 任意长度通用版）
│   │   ├── eeg_sleep.h       # 线程安全实时睡眠纺锤波与入睡点检测
│   │   ├── eeg_protocol.h    # 蓝牙十六进制数据帧解析（标准 & KS1092）
│   │   └── eeg_report.h      # 百分制映射、3 点平滑、量化与正念综合评分
│   ├── src/                  # 对应模块化 C99 源码（-Wall -Wextra -Werror -Wpedantic 零警告）
│   ├── Makefile              # Linux / macOS 一键构建与单元测试
│   └── CMakeLists.txt        # 跨平台 CMake 构建配置
├── python/
│   └── eeg_alg/
│       ├── __init__.py       # 包导出入口
│       ├── bindings.py       # 强类型 ctypes 封装（支持上下文管理器与 NumPy）
│       ├── io.py             # 安全 EEG CSV 加载器（自动解析 % 元数据头）
│       └── cli.py            # 命令行批量处理工具（JSON 导出）
├── tests/
│   ├── test_c_core.c                 # C99 核心单元测试套件
│   └── test_equivalence_and_bench.py # 数值一致性验证与性能基准测试
└── README.md
```

## 2. 原始代码缺陷修复清单

| 类别 | 原始问题 | 本次修复 |
| :--- | :--- | :--- |
| 内存越界 | `device_meet_mode[5]` / `device_name[5]` 容量为 5，但 `device_count = 10` | 移除全局设备数组，改用独立堆分配上下文 `EegContext`，支持任意并发设备 |
| 内存越界 | `eeg_filter_module_s` 对 `g_data_filt2_s[512]` 循环 `i < 512` 读取 `i + 16` | 改为固定容量环形缓冲区 `EegRingBuffer` |
| 内存越界 | C++ `coherence.h` 中 `i*(SN-D) < N` 导致末尾分段越界读，且依赖非开源 NR3 头文件 | 重写零依赖 C99 `eeg_welch_coherence`，严格校验 `start + seg_len <= len` |
| 数据覆盖 | `algco.py` 中 `data_raw[i + 28] = af8_volts` 覆盖 AF7 末位样本 | `bindings.py` 使用独立 AF7/AF8 连续数组直接传参 |
| 线程安全 | 全篇依赖全局变量，每包 `global_get`/`global_save` 拷贝约 26 KB | 零全局可变状态，完全可重入、多线程安全 |
| 编译质量 | 原 `alg_algorithm.c` 存在 216 条编译警告、混合编码乱码与重复代码 | 拆分为 7 个高内聚模块，UTF-8 完整中文注释，C99 严格模式 0 警告 |

## 3. 核心算法性能优化

1. **预计算查表 Radix-2 FFT**：合并原本 3 份重复的 `kfft`，预计算精确 `2*pi` 旋转因子与位反转表；频谱功率计算直接采用 `re^2 + im^2`，免除冗余 `sqrt()`。
2. **单遍 Welch 相干性**：同步累积 `Sxx`、`Syy` 与复数 `Sxy`，将 512 点 3 分段相干性的 FFT 调用从 12 次减半至 6 次。
3. **O(N) Quickselect 替换 O(N²) 冒泡排序**：针对睡眠检测中 1875 点 RMS 历史窗口中位数与 180 点分位数，采用栈上零堆分配的三数取中 Quickselect。
4. **环形缓冲区 + 寄存器驻留 SOS 滤波**：消除每包 O(N) 数组平移与 2D 栈矩阵拷贝。

## 4. 实测数值一致性与性能基准

测试数据：原始仓库真实双通道脑电样本 `1.csv`（75,527 采样点，250 Hz，601 个有效输出窗口），编译选项均为 `-std=c99 -O3`：

| 基准项 | 原始 C 耗时 | 优化后纯 C 耗时 | 纯 C 加速比 | 数值最大绝对误差 |
| :--- | ---: | ---: | ---: | :--- |
| 实时脑电管线 (`1.csv`, 601 窗口) | 48.52 ms | 15.59 ms | **3.11x** | 相对能量 `4.34e-4 %` / 心理指标 `2.83e-5` |
| 512 点 Welch 5 频段相干性 (5,000 次) | 369.71 ms | 55.57 ms | **6.65x** | `6.72e-8` |
| 睡眠纺锤波检测 (3,000 包 / 48,000 点) | 395.54 ms | 3.04 ms | **129.99x** | —（已修复原版越界读） |

## 5. 快速开始

### 编译 C 核心库并运行单元测试

```bash
cd c_core
make all test
```

### Python SDK 使用示例

```python
from eeg_alg import EegProcessor, band_coherence_512, load_eeg_csv

rec = load_eeg_csv("1.csv")
with EegProcessor() as proc:
    windows = proc.process_stream(rec.af7, rec.af8)

coh = band_coherence_512(rec.af7[:512], rec.af8[:512])
print(f"有效窗口: {len(windows)}, Alpha 相干性: {coh.alpha:.4f}")
```

### 命令行批量处理

```bash
PYTHONPATH=python python3 -m eeg_alg.cli --input 1.csv --output result.json
```

## 6. PC 端 `bleak` (`eeg_ble`) 零拷贝实时接入（方案 A）

* **C99 融合接口**：`eeg_context_process_ble_bytes()` 直接接收 `bleak` 回调的原始二进制帧，单次 FFI 调用完成解帧 + 双级 SOS 滤波 + SQD + FFT + 指标计算，彻底消除 `.hex()` 字符串转换。
* **Python 异步桥接**：`eeg_alg.AsyncBleEegPipeline`（见 `python/eeg_alg/ble_bridge.py`）通过 `asyncio.Queue` 将蓝牙收包线程与计算协程完全解耦，`bytearray` 走 `ctypes.from_buffer` 零拷贝通道。
* **现有 `eeg_ble` 热路径补丁**：见 `patches/eeg_ble_device_hotpath.patch`（为 `ble/device.py` 的 `strftime` 和 `data.hex()` 加上 `isEnabledFor(logging.DEBUG)` 保护）。
* **运行无硬件模拟压测 / 真机接入**：

```bash
python3 examples/ble_realtime_demo.py --packets 2000
# 真机连接（需将 eeg_ble 目录加入 PYTHONPATH）：
PYTHONPATH=python:/path/to/eeg_ble python3 examples/ble_realtime_demo.py --address AA:BB:CC:DD:EE:30 --duration 30
```

## 7. Windows 一键启动与 SN 2992 实时连接（`eeg_ble_server.py` + `web/eeg.html`）

针对 Windows 10/11 (WinRT BLE) 已完整修复 `ks1092_mac_bleak_web.py` 中的废弃 API 与空名崩溃问题，并提供开箱即用方案：

1. **一键启动（自动装依赖 + 开浏览器）**：双击根目录 `start_win.bat`（或在终端运行 `python server\eeg_ble_server.py --sn 2992`）。
2. **页面操作**：浏览器打开 `http://127.0.0.1:8080/eeg.html` 后，默认目标 SN 已填入 `2992`：
   - 点击 **“一键扫描并连接 2992”**，或先点击 **“扫描设备”** 从下拉列表选中设备再点击 **“连接所选”**；
   - 如头环使用 KS1092 芯片协议，勾选页面上的 **“KS1092 协议”** 再连接。
3. **无硬件联调测试**：运行 `python server\eeg_ble_server.py --sn 2992 --mock` 可直接模拟 250 Hz 脑波流测试整条 WebSocket + 示波器链路。
4. **可选 C99 加速**：未编译 DLL 时会自动使用 NumPy/SciPy 回退引擎；若本机有 MinGW `gcc` 或 MSVC `cl`，运行 `c_core\build_win.bat` 生成 `c_core\build\eeg_alg.dll` 后重启即自动切换至 C99 极速引擎。
