/**
 * @file eeg_protocol.h
 * @brief 脑电蓝牙数据帧解析模块（支持零转换原始二进制字节流 & 兼容十六进制字符串）
 */

#ifndef EEG_PROTOCOL_H
#define EEG_PROTOCOL_H

#include "eeg_types.h"

#ifdef __cplusplus
extern "C" {
#endif

/**
 * @brief 零拷贝解析标准双通道脑电原始二进制蓝牙帧（推荐 PC/bleak 直连使用）
 *
 * 帧布局（每组 8 字节）：
 *   [0] frame_index | [1] declared_bytes | [2 .. 2+8*N-1] 采样组 | [末尾] 校验尾字节
 * 相比 hex 字符串版本省去 2x 内存与 ASCII 编解码开销。
 *
 * @param raw        bleak/蓝牙栈收到的原始字节指针
 * @param byte_len   字节长度
 * @param out_frame  输出解析结果
 * @return EEG_OK 成功解析（需进一步检查 out_frame->frame_ok），否则返回参数错误
 */
EegStatus eeg_parse_ble_bytes(const uint8_t *raw, size_t byte_len, EegBleFrame *out_frame);

/**
 * @brief 零拷贝解析 KS1092 芯片原始二进制蓝牙帧（每组 6 字节）
 */
EegStatus eeg_parse_ks1092_bytes(const uint8_t *raw, size_t byte_len, EegBleFrame *out_frame);

/**
 * @brief 兼容接口：解析标准双通道脑电蓝牙十六进制字符串帧（每组 16 hex 字符）
 */
EegStatus eeg_parse_ble_frame(const char *hex_str, EegBleFrame *out_frame);

/**
 * @brief 兼容接口：解析 KS1092 芯片蓝牙十六进制字符串帧（每组 12 hex 字符）
 */
EegStatus eeg_parse_ks1092_frame(const char *hex_str, EegBleFrame *out_frame);

#ifdef __cplusplus
}
#endif

#endif /* EEG_PROTOCOL_H */
