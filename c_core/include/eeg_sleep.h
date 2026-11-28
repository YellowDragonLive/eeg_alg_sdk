/**
 * @file eeg_sleep.h
 * @brief 线程安全的实时入睡点与睡眠纺锤波（Spindle）检测模块
 *
 * 优化与修复：
 *  1. 封装为独立上下文 EegSleepContext，消除全局变量污染，支持多用户并发检测。
 *  2. 修复原 `eeg_filter_module_s` 中 `g_data_filt2_s` 数组越界读取 Bug。
 *  3. 用 O(N) Quickselect 替换 1875 点 RMS 历史窗口的 O(N^2) 冒泡排序，
 *     单次基线更新速度提升超过 100 倍且零堆内存分配。
 */

#ifndef EEG_SLEEP_H
#define EEG_SLEEP_H

#include "eeg_types.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct EegSleepContext EegSleepContext;

/** 创建睡眠检测上下文 */
EegSleepContext *eeg_sleep_create(void);

/** 重置睡眠检测上下文状态 */
void eeg_sleep_reset(EegSleepContext *ctx);

/** 销毁睡眠检测上下文 */
void eeg_sleep_destroy(EegSleepContext *ctx);

/**
 * @brief 输入一帧 16 点双通道脑电数据，返回检测到的入睡采样点位置
 *
 * @param ctx  睡眠检测上下文
 * @param af7  AF7 通道 16 点数据
 * @param af8  AF8 通道 16 点数据
 * @return 0 表示尚未检测到入睡；>0 表示入睡发生时的累计采样点序号；<0 表示错误
 */
int eeg_sleep_process(EegSleepContext *ctx,
                      const double af7[EEG_SLEEP_PACKET_LEN],
                      const double af8[EEG_SLEEP_PACKET_LEN]);

#ifdef __cplusplus
}
#endif

#endif /* EEG_SLEEP_H */
