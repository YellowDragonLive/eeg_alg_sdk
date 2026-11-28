/**
 * @file eeg_protocol.c
 * @brief 蓝牙数据帧解析实现（原始二进制零转换路径 + 十六进制字符串兼容路径）
 */

#include "eeg_protocol.h"

#include <string.h>

#define BLE_BIT5 0x20u
#define BLE_BIT6 0x40u
#define EEG_ADC24_UV_SCALE 0.02404054005940755 /* (2420000 / 8388608 / 12) */

/* ============================================================================
 * 原始二进制帧解析（推荐：bleak bytearray 零 hex 转换直入 C 层）
 * ========================================================================== */

EegStatus eeg_parse_ble_bytes(const uint8_t *raw, size_t byte_len, EegBleFrame *out_frame) {
    if (!raw || !out_frame) {
        return EEG_ERR_NULL_PTR;
    }
    memset(out_frame, 0, sizeof(*out_frame));

    if (byte_len < 3) {
        return EEG_ERR_INVALID_ARG;
    }

    out_frame->frame_index = (int)raw[0];
    const uint8_t declared_bytes = raw[1];
    const size_t len = (byte_len - 3) / 8;

    if (declared_bytes < 3 || len != (size_t)((declared_bytes - 3) / 8)) {
        out_frame->frame_ok = 0;
        return EEG_OK;
    }

    out_frame->frame_ok = 1;
    out_frame->group_count = len;

    size_t j = 0;
    for (size_t i = 0; i < len; ++i) {
        const size_t base = 2 + i * 8;
        if (base + 7 >= byte_len) {
            out_frame->frame_ok = 0;
            return EEG_OK;
        }
        const uint8_t header = raw[base];
        if (header == 0x80u) {
            out_frame->has_4sec_flag = 1;
            out_frame->time_flag_pos = (int)i;
            int64_t cnt = 0;
            for (size_t m = 0; m < 6; ++m) {
                cnt = (cnt << 8) | raw[base + 7 - m];
            }
            out_frame->time_counter = cnt;
            if (out_frame->group_count > 0) {
                out_frame->group_count--;
            }
        } else {
            if (j >= EEG_MAX_BLE_FRAME_POINTS) {
                break;
            }
            out_frame->af7_leadoff[j] = (header & BLE_BIT6) ? 1 : 0;
            out_frame->af8_leadoff[j] = (header & BLE_BIT5) ? 1 : 0;

            int32_t raw_af7 = ((int32_t)raw[base + 2] << 16) |
                              ((int32_t)raw[base + 3] << 8)  |
                              ((int32_t)raw[base + 4]);
            if (raw_af7 & 0x800000) {
                raw_af7 = raw_af7 - 0xffffff + 1;
            }
            out_frame->af7_data[j] = (double)raw_af7 * EEG_ADC24_UV_SCALE;

            int32_t raw_af8 = ((int32_t)raw[base + 5] << 16) |
                              ((int32_t)raw[base + 6] << 8)  |
                              ((int32_t)raw[base + 7]);
            if (raw_af8 & 0x800000) {
                raw_af8 = raw_af8 - 0xffffff + 1;
            }
            out_frame->af8_data[j] = (double)raw_af8 * EEG_ADC24_UV_SCALE;
            j++;
        }
    }
    return EEG_OK;
}

EegStatus eeg_parse_ks1092_bytes(const uint8_t *raw, size_t byte_len, EegBleFrame *out_frame) {
    if (!raw || !out_frame) {
        return EEG_ERR_NULL_PTR;
    }
    memset(out_frame, 0, sizeof(*out_frame));

    if (byte_len < 3) {
        return EEG_ERR_INVALID_ARG;
    }

    out_frame->frame_index = (int)raw[0];
    const uint8_t declared_bytes = raw[1];
    const size_t len = (byte_len - 3) / 6;

    if (declared_bytes < 3 || len != (size_t)((declared_bytes - 3) / 6)) {
        out_frame->frame_ok = 0;
        return EEG_OK;
    }

    out_frame->frame_ok = 1;
    out_frame->group_count = len;

    size_t j = 0;
    for (size_t i = 0; i < len; ++i) {
        const size_t base = 2 + i * 6;
        if (base + 5 >= byte_len) {
            out_frame->frame_ok = 0;
            return EEG_OK;
        }
        const uint8_t header = raw[base];
        if (header == 0x80u) {
            out_frame->has_4sec_flag = 1;
            out_frame->time_flag_pos = (int)i;
            int64_t cnt = 0;
            for (size_t m = 0; m < 4; ++m) {
                cnt = (cnt << 8) | raw[base + 5 - m];
            }
            out_frame->time_counter = cnt;
            if (out_frame->group_count > 0) {
                out_frame->group_count--;
            }
        } else {
            if (j >= EEG_MAX_BLE_FRAME_POINTS) {
                break;
            }
            out_frame->af7_leadoff[j] = (header & BLE_BIT6) ? 1 : 0;
            out_frame->af8_leadoff[j] = (header & BLE_BIT5) ? 1 : 0;

            int32_t raw_af7 = ((int32_t)raw[base + 2] << 8) | (int32_t)raw[base + 3];
            int32_t raw_af8 = ((int32_t)raw[base + 4] << 8) | (int32_t)raw[base + 5];
            out_frame->af7_data[j] = (double)(600 * raw_af7 * 6) / 4096.0;
            out_frame->af8_data[j] = (double)(600 * raw_af8 * 6) / 4096.0;
            j++;
        }
    }
    return EEG_OK;
}

/* ============================================================================
 * 十六进制字符串兼容路径（复用原有协议）
 * ========================================================================== */

static inline int hex_nibble(char ch) {
    if (ch >= '0' && ch <= '9') return ch - '0';
    if (ch >= 'a' && ch <= 'f') return ch - 'a' + 10;
    if (ch >= 'A' && ch <= 'F') return ch - 'A' + 10;
    return -1;
}

static inline uint8_t hex_byte(char hi, char lo) {
    int h = hex_nibble(hi);
    int l = hex_nibble(lo);
    if (h < 0 || l < 0) return 0u;
    return (uint8_t)((h << 4) | l);
}

EegStatus eeg_parse_ble_frame(const char *hex_str, EegBleFrame *out_frame) {
    if (!hex_str || !out_frame) return EEG_ERR_NULL_PTR;
    const size_t slen = strlen(hex_str);
    if (slen < 6 || (slen & 1u) != 0) {
        memset(out_frame, 0, sizeof(*out_frame));
        return EEG_ERR_INVALID_ARG;
    }
    const size_t blen = slen / 2;
    if (blen > 512) return EEG_ERR_INVALID_ARG;
    uint8_t buf[512];
    for (size_t i = 0; i < blen; ++i) {
        buf[i] = hex_byte(hex_str[2 * i], hex_str[2 * i + 1]);
    }
    return eeg_parse_ble_bytes(buf, blen, out_frame);
}

EegStatus eeg_parse_ks1092_frame(const char *hex_str, EegBleFrame *out_frame) {
    if (!hex_str || !out_frame) return EEG_ERR_NULL_PTR;
    const size_t slen = strlen(hex_str);
    if (slen < 6 || (slen & 1u) != 0) {
        memset(out_frame, 0, sizeof(*out_frame));
        return EEG_ERR_INVALID_ARG;
    }
    const size_t blen = slen / 2;
    if (blen > 512) return EEG_ERR_INVALID_ARG;
    uint8_t buf[512];
    for (size_t i = 0; i < blen; ++i) {
        buf[i] = hex_byte(hex_str[2 * i], hex_str[2 * i + 1]);
    }
    return eeg_parse_ks1092_bytes(buf, blen, out_frame);
}
