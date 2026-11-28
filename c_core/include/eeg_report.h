/**
 * @file eeg_report.h
 * @brief 脑电指标百分制映射、曲线平滑、正念评分与后处理报告模块
 */

#ifndef EEG_REPORT_H
#define EEG_REPORT_H

#include "eeg_types.h"

#ifdef __cplusplus
extern "C" {
#endif

/** 将单点压力原始值映射到 [0, 100] 整数评分 */
int eeg_map_stress(double stress);

/** 将单点专注度原始值映射到 [0, 100] 整数评分 */
int eeg_map_focus(double focus);

/** 将单点疲劳度原始值映射到 [0, 100] 整数评分 */
int eeg_map_fatigue(double fatigue);

/** 对序列执行 3 点滑动均值平滑（边界保持原值） */
EegStatus eeg_smooth_3pt(const double *input, size_t len, double *output);

/** 按上下基线对序列进行归一化量化（输出范围 [0, 1]） */
EegStatus eeg_quantize_baseline(const double *input,
                                size_t len,
                                double base_high,
                                double base_low,
                                double *output);

/** 计算正念训练综合评分（稳定性、潜力值、有效占比、总分） */
EegStatus eeg_calc_mindfulness_score(const double *series,
                                     size_t len,
                                     EegMindfulnessScore *out_score);

/** 根据专注度均值计算用户等级 (1 ~ 5) */
int eeg_user_rank(double mean_score);

#ifdef __cplusplus
}
#endif

#endif /* EEG_REPORT_H */
