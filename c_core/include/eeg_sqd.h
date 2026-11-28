/**
 * @file eeg_sqd.h
 * @brief 双层分级脑电信号质量评估（SQD / SQI 0~100 分）模块
 */

#ifndef EEG_SQD_H
#define EEG_SQD_H

#include "eeg_types.h"

#ifdef __cplusplus
extern "C" {
#endif

/**
 * @brief 分层评估单通道 512 点脑电信号质量（推荐接口）
 *
 * 第 1 层（硬件接触/导联层）：
 *   - 蓝牙帧头硬件 leadoff 标志位
 *   - 全窗 512 点双向满量程饱和检测 (|x| >= 200,000 uV，修复原版仅检测正向且只查后半窗的缺陷)
 *   - 全窗直线/死电极检测 (20 点累计波动 < 5 uV 或带通标准差 < 0.8 uV)
 *
 * 第 2 层（生理伪迹与 0~100 连续质量分，参考 PREP Deviation & Noisiness 准则）：
 *   - 全窗阶跃跳变 (max |Δx| > 1000 uV)
 *   - 带通稳健幅值 (1.4826 * MAD > 220 uV 或 std > 450 uV)
 *   - 25 Hz / 50 Hz 窄带工频干扰与 55~100 Hz 高频肌电比
 *
 * @param raw_512    512 点原始脑电数据 (uV)
 * @param filt1_512  可选：已通过 2-65Hz 预处理滤波的 512 点数据（若传 NULL 则自动用去直流原始信号估算）
 * @param hw_leadoff 可选：硬件帧头导联脱落标志（0=正常, 1=脱落）
 * @param out_detail 输出详细分级报告（包含 0~100 连续 sqi_score）
 * @return 综合主状态码 EegSqdFlag
 */
EegSqdFlag eeg_sqi_evaluate_512(const double raw_512[EEG_FFT_WIN],
                                const double filt1_512[EEG_FFT_WIN],
                                int hw_leadoff,
                                EegSqiDetail *out_detail);

/** 兼容接口：单通道 512 点信号质量检测（内部调用 eeg_sqi_evaluate_512） */
EegSqdFlag eeg_sqd_detect_512(const double data_512[EEG_FFT_WIN]);

/** 短帧信号质量快速检测（用于睡眠检测 16 点数据包） */
EegSqdFlag eeg_sqd_detect_short(const double *data, size_t len);

#ifdef __cplusplus
}
#endif

#endif /* EEG_SQD_H */
