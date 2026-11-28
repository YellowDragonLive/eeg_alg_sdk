/**
 * @file test_c_core.c
 * @brief C99 核心库自动化单元测试（覆盖 FFT、SOS 滤波、Quickselect、SQD、相干性、睡眠检测、多实例隔离与蓝牙协议解析）
 */

#include "eeg_coherence.h"
#include "eeg_dsp.h"
#include "eeg_pipeline.h"
#include "eeg_protocol.h"
#include "eeg_report.h"
#include "eeg_sleep.h"
#include "eeg_sqd.h"

#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void test_fft_accuracy(void) {
    /* 验证 512 点与 256 点查表 FFT 与解析正弦波频谱一致 */
    double x512[512], re[512], im[512], mag[512];
    const int k_bin = 17;
    for (int i = 0; i < 512; ++i) {
        x512[i] = cos(EEG_TWO_PI * (double)k_bin * (double)i / 512.0);
    }
    eeg_fft_real_512(x512, re, im, mag);
    assert(fabs(mag[k_bin] - 256.0) < 1e-9);
    assert(fabs(mag[0]) < 1e-9);
    assert(fabs(mag[10]) < 1e-9);

    double x256[256], re2[256], im2[256], mag2[256];
    for (int i = 0; i < 256; ++i) {
        x256[i] = sin(EEG_TWO_PI * 11.0 * (double)i / 256.0);
    }
    eeg_fft_real_256(x256, re2, im2, mag2);
    assert(fabs(mag2[11] - 128.0) < 1e-9);
    assert(fabs(im2[11] + 128.0) < 1e-9);
    printf("[PASS] test_fft_accuracy\n");
}

static void test_median_and_quickselect(void) {
    double odd[7]  = {9.0, 1.0, 5.0, 3.0, 7.0, 2.0, 8.0};
    double even[6] = {10.0, 2.0, 8.0, 4.0, 6.0, 12.0};
    assert(fabs(eeg_median(odd, 7) - 5.0) < 1e-12);
    assert(fabs(eeg_median(even, 6) - 7.0) < 1e-12);
    assert(fabs(eeg_kth_smallest(odd, 7, 0) - 1.0) < 1e-12);
    assert(fabs(eeg_kth_smallest(odd, 7, 6) - 9.0) < 1e-12);
    printf("[PASS] test_median_and_quickselect\n");
}

static void test_sqd_all_flags(void) {
    double sig[EEG_FFT_WIN];

    /* 1. 正常 10 Hz 脑电模拟信号 */
    for (int i = 0; i < EEG_FFT_WIN; ++i) {
        sig[i] = 25.0 * sin(EEG_TWO_PI * 10.0 * (double)i / 250.0) +
                 10.0 * cos(EEG_TWO_PI * 6.0 * (double)i / 250.0);
    }
    assert(eeg_sqd_detect_512(sig) == EEG_SQD_OK);

    /* 2. 电极脱落 (> 201600 uV) */
    for (int i = 0; i < EEG_FFT_WIN; ++i) sig[i] = 250000.0;
    assert(eeg_sqd_detect_512(sig) == EEG_SQD_LEAD_OFF);

    /* 3. 剧烈跳变 (> 1000 uV) */
    for (int i = 0; i < EEG_FFT_WIN; ++i) {
        sig[i] = 20.0 * sin(EEG_TWO_PI * 10.0 * (double)i / 250.0);
    }
    sig[400] += 1500.0;
    assert(eeg_sqd_detect_512(sig) == EEG_SQD_SPIKE_JUMP);

    /* 4. 直线异常 */
    for (int i = 0; i < EEG_FFT_WIN; ++i) sig[i] = 12.34;
    assert(eeg_sqd_detect_512(sig) == EEG_SQD_FLATLINE);

    /* 5. 50 Hz 强工频干扰 */
    for (int i = 0; i < EEG_FFT_WIN; ++i) {
        sig[i] = 15.0 * sin(EEG_TWO_PI * 10.0 * (double)i / 250.0) +
                 100.0 * sin(EEG_TWO_PI * 50.0 * (double)i / 250.0);
    }
    assert(eeg_sqd_detect_512(sig) == EEG_SQD_INTERF_50HZ);

    /* 6. 负向满量程饱和与 0~100 分层 SQI 验证 */
    for (int i = 0; i < EEG_FFT_WIN; ++i) sig[i] = -201666.0;
    EegSqiDetail det;
    assert(eeg_sqi_evaluate_512(sig, NULL, 0, &det) == EEG_SQD_LEAD_OFF);
    assert(det.contact_flag == EEG_SQD_LEAD_OFF && det.sqi_score == 0.0);

    /* 7. 正常信号 SQI 应接近高分 (>= 85) */
    for (int i = 0; i < EEG_FFT_WIN; ++i) {
        sig[i] = 15.0 * sin(EEG_TWO_PI * 10.0 * (double)i / 250.0);
    }
    assert(eeg_sqi_evaluate_512(sig, sig, 0, &det) == EEG_SQD_OK);
    assert(det.contact_flag == EEG_SQD_OK && det.sqi_score >= 85.0);
    printf("[PASS] test_sqd_all_flags\n");
}

static void test_coherence_synthetic(void) {
    /* 完美线性相关信号（相位差 90 度：sin vs cos），在 10 Hz 处相干性应接近 1.0 */
    double x[EEG_FFT_WIN], y[EEG_FFT_WIN];
    for (int i = 0; i < EEG_FFT_WIN; ++i) {
        double t = (double)i / 250.0;
        x[i] = sin(EEG_TWO_PI * 9.0 * t) + sin(EEG_TWO_PI * 10.0 * t) +
               sin(EEG_TWO_PI * 11.0 * t) + sin(EEG_TWO_PI * 12.0 * t);
        y[i] = cos(EEG_TWO_PI * 9.0 * t) + cos(EEG_TWO_PI * 10.0 * t) +
               cos(EEG_TWO_PI * 11.0 * t) + cos(EEG_TWO_PI * 12.0 * t);
    }
    double coh[EEG_COH_SPEC_LEN];
    assert(eeg_mscohere_512(x, y, coh) == EEG_OK);
    /* 10 Hz 对应 bin = round(10 * 256 / 250) = 10 */
    assert(coh[10] > 0.999);

    EegCoherenceBands bands;
    assert(eeg_band_coherence_512(x, y, &bands) == EEG_OK);
    assert(bands.alpha > 0.99);

    /* 测试通用 Welch 相干性（原 C++ coherence.h 场景：N=1000, SN=256, D=150，无越界） */
    double gx[1000], gy[1000], gcoh[129], gfreq[129];
    for (int i = 0; i < 1000; ++i) {
        gx[i] = sin((double)i * 0.25);
        gy[i] = cos((double)i * 0.25);
    }
    assert(eeg_welch_coherence(gx, gy, 1000, 256, 150, EEG_WIN_HANN, 1.0, gcoh, gfreq) == EEG_OK);
    for (int k = 0; k < 129; ++k) {
        assert(gcoh[k] >= 0.0 && gcoh[k] <= 1.0);
    }
    printf("[PASS] test_coherence_synthetic\n");
}

static void test_multi_context_isolation(void) {
    /* 验证多个独立 EegContext 并发交替调用互不干扰 */
    EegContext *c1 = eeg_context_create();
    EegContext *c2 = eeg_context_create();
    assert(c1 != NULL && c2 != NULL);

    double a7[29], a8[29], b7[29], b8[29];
    EegResult r1, r2;
    int valid1 = 0, valid2 = 0;
    for (int pkt = 0; pkt < 30; ++pkt) {
        for (int i = 0; i < 29; ++i) {
            double t = (double)(pkt * 29 + i) / 250.0;
            a7[i] = 30.0 * sin(EEG_TWO_PI * 10.0 * t);
            a8[i] = 30.0 * sin(EEG_TWO_PI * 10.0 * t + 0.1);
            b7[i] = 30.0 * sin(EEG_TWO_PI * 20.0 * t);
            b8[i] = 30.0 * sin(EEG_TWO_PI * 20.0 * t + 0.1);
        }
        assert(eeg_context_process(c1, a7, a8, 29, &r1) == EEG_OK);
        assert(eeg_context_process(c2, b7, b8, 29, &r2) == EEG_OK);
        if (r1.is_valid) {
            valid1++;
            /* c1 为 10 Hz 主导 -> Alpha 相对能量最高 */
            assert(r1.energy.alpha_relative > 80.0);
        }
        if (r2.is_valid) {
            valid2++;
            /* c2 为 20 Hz 主导 -> Beta 相对能量最高 */
            assert(r2.energy.beta_relative > 80.0);
        }
    }
    assert(valid1 >= 2 && valid2 >= 2);
    eeg_context_destroy(c1);
    eeg_context_destroy(c2);
    printf("[PASS] test_multi_context_isolation\n");
}

static void test_sleep_detector_safety(void) {
    EegSleepContext *sctx = eeg_sleep_create();
    assert(sctx != NULL);
    double a7[16], a8[16];
    for (int pkt = 0; pkt < 2100; ++pkt) {
        for (int i = 0; i < 16; ++i) {
            double t = (double)(pkt * 16 + i) / 250.0;
            a7[i] = 20.0 * sin(EEG_TWO_PI * 13.0 * t);
            a8[i] = 20.0 * sin(EEG_TWO_PI * 13.0 * t);
        }
        int sp = eeg_sleep_process(sctx, a7, a8);
        assert(sp >= 0);
    }
    eeg_sleep_destroy(sctx);
    printf("[PASS] test_sleep_detector_safety\n");
}

static void test_report_and_protocol(void) {
    assert(eeg_map_focus(0.3) >= 50 && eeg_map_focus(0.3) <= 90);
    assert(eeg_map_stress(-0.2) >= 0 && eeg_map_stress(-0.2) <= 100);
    assert(eeg_map_fatigue(0.7) >= 50 && eeg_map_fatigue(0.7) <= 90);

    EegBleFrame frame;
    const char *sample_hex =
        "81eb00c9cdf25d0b7c9500cacdf3e10b7fcb00cbcdf59d0b83d400cccdf5a90b83f4"
        "00cdcdf63b0b82eb00cecdf8500b824e00cfcdf8b70b864a00d0cdfbd50b8a7000d1"
        "cdffa60b8c4e00d2ce007c0b8c1600d3ce03540b8fb100d4ce06460b902700d5ce07"
        "f30b910c00d6ce0a4d0b942900d7ce0b310b9a0d00d8ce0ade0b9c6b00d9ce0cea0b"
        "9d1000dace0fc10b9f7900dbce10c50ba20a00dcce11730ba21900ddce126d0ba331"
        "00dece14140ba6c900dfce11fe0ba96f00e0ce0ff00bae8d00e1ce10760bba2700e2"
        "ce11370bcb8d00e3ce10a00be51800e4ce0fa00c049400e5ce105e0c2a8e52";
    assert(eeg_parse_ble_frame(sample_hex, &frame) == EEG_OK);
    assert(frame.frame_ok == 1);
    assert(frame.group_count == 29);
    /* 验证二进制零转换解析与 hex 解析完全等价，并测试单次融合管线 */
    uint8_t raw_bin[256];
    size_t hex_len = strlen(sample_hex);
    size_t bin_len = hex_len / 2;
    for (size_t i = 0; i < bin_len; ++i) {
        unsigned int b = 0;
        sscanf(sample_hex + 2 * i, "%2x", &b);
        raw_bin[i] = (uint8_t)b;
    }
    EegBleFrame bin_frame;
    assert(eeg_parse_ble_bytes(raw_bin, bin_len, &bin_frame) == EEG_OK);
    assert(bin_frame.frame_ok == 1 && bin_frame.group_count == frame.group_count);
    for (size_t i = 0; i < frame.group_count; ++i) {
        assert(fabs(bin_frame.af7_data[i] - frame.af7_data[i]) < 1e-12);
        assert(fabs(bin_frame.af8_data[i] - frame.af8_data[i]) < 1e-12);
    }
    EegContext *bctx = eeg_context_create();
    EegResult bres;
    int got_sqd = 0;
    for (int k = 0; k < 25; ++k) {
        assert(eeg_context_process_ble_bytes(bctx, raw_bin, bin_len, 0, NULL, &bres) == EEG_OK);
        if (bres.sqd_valid) got_sqd++;
    }
    assert(got_sqd >= 2);
    eeg_context_destroy(bctx);
    printf("[PASS] test_report_and_protocol\n");
}

int main(void) {
    test_fft_accuracy();
    test_median_and_quickselect();
    test_sqd_all_flags();
    test_coherence_synthetic();
    test_multi_context_isolation();
    test_sleep_detector_safety();
    test_report_and_protocol();
    printf("ALL C CORE UNIT TESTS PASSED!\n");
    return 0;
}
