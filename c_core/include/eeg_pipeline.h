/**
 * @file eeg_pipeline.h
 * @brief 线程安全的双通道实时脑电处理管线（支持浮点数组与 BLE 原始二进制帧直通）
 */

#ifndef EEG_PIPELINE_H
#define EEG_PIPELINE_H

#include "eeg_types.h"

#ifdef __cplusplus
extern "C" {
#endif

/** 不透明的实时脑电处理会话上下文（每个设备/线程独享一个实例） */
typedef struct EegContext EegContext;

/** 创建并初始化一个新的脑电实时处理上下文 */
EegContext *eeg_context_create(void);

/** 重置上下文内部滤波器与缓冲区状态（可复用于新一次采集，无需重新分配内存） */
void eeg_context_reset(EegContext *ctx);

/** 销毁上下文并释放所有内存 */
void eeg_context_destroy(EegContext *ctx);

/**
 * @brief 输入一帧双通道脑电数据并执行实时预处理、质量检测、频谱分析与指标计算
 */
EegStatus eeg_context_process(EegContext *ctx,
                              const double *af7,
                              const double *af8,
                              size_t len,
                              EegResult *out_result);

/**
 * @brief 便捷接口：输入交错拼接的 58 点数组 [AF7(0..28), AF8(29..57)]
 */
EegStatus eeg_context_process_packet58(EegContext *ctx,
                                       const double packet58[58],
                                       EegResult *out_result);

/**
 * @brief 方案 A 融合快路径：单次 FFI 调用直接完成“原始 BLE 二进制帧解码 + 实时脑电管线计算”
 *
 * 适用于 Python bleak 通知回调将 `bytearray` 原始字节零拷贝直传 C99 核心库，
 * 彻底消除 `.hex()` 字符串转换与 Python 逐点循环开销。
 *
 * @param ctx         实时脑电上下文
 * @param raw_bytes   BLE 特征收到的原始字节流
 * @param byte_len    字节长度
 * @param is_ks1092   0 = 标准 24-bit 帧 (每组 8 字节)；1 = KS1092 帧 (每组 6 字节)
 * @param out_frame   可选输出解析后的原始帧（不需要可传 NULL）
 * @param out_result  输出实时计算结果（若帧校验失败则 sqd_valid/is_valid 为 0）
 * @return EEG_OK 成功（即使帧校验未通过也返回 EEG_OK，可通过 out_frame->frame_ok 判断）
 */
EegStatus eeg_context_process_ble_bytes(EegContext *ctx,
                                        const uint8_t *raw_bytes,
                                        size_t byte_len,
                                        int is_ks1092,
                                        EegBleFrame *out_frame,
                                        EegResult *out_result);

#ifdef __cplusplus
}
#endif

#endif /* EEG_PIPELINE_H */
