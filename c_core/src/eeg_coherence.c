/**
 * @file eeg_coherence.c
 * @brief 单遍高性能 Welch 幅值平方相干性实现
 *
 * 相比原始实现的优化：
 *  1. 原 `mscohere_fun` 分别调用 pwelch(x) + pwelch(y) + cpsd(x,y)，共执行 12 次 FFT；
 *     本实现在单遍分段循环中同步累计 Sxx, Syy, Re(Sxy), Im(Sxy)，仅需 6 次 FFT（直接减半）。
 *  2. 结合查表 Radix-2 FFT，彻底消除冗余三角函数与位反转循环。
 *  3. 修复原 C++ `coherence.h` 末尾分段越界读取 Bug，并移除 NR3 第三方依赖。
 */

#include "eeg_coherence.h"
#include "eeg_dsp.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

static double g_coh_hamming_256[EEG_COH_NFFT];
static int    g_coh_win_ready = 0;

static void ensure_coh_win_256(void) {
    if (!g_coh_win_ready) {
        const double denom = (double)(EEG_COH_NFFT - 1);
        for (int i = 0; i < EEG_COH_NFFT; ++i) {
            g_coh_hamming_256[i] = 0.54 - 0.46 * cos(EEG_TWO_PI * (double)i / denom);
        }
        g_coh_win_ready = 1;
    }
}

EegStatus eeg_mscohere_512(const double x[EEG_FFT_WIN],
                           const double y[EEG_FFT_WIN],
                           double out_coh[EEG_COH_SPEC_LEN]) {
    if (!x || !y || !out_coh) {
        return EEG_ERR_NULL_PTR;
    }
    ensure_coh_win_256();

    double sxx[EEG_COH_SPEC_LEN]   = {0.0};
    double syy[EEG_COH_SPEC_LEN]   = {0.0};
    double sxy_r[EEG_COH_SPEC_LEN] = {0.0};
    double sxy_i[EEG_COH_SPEC_LEN] = {0.0};

    double seg_x[EEG_COH_NFFT], seg_y[EEG_COH_NFFT];
    double x_re[EEG_COH_NFFT], x_im[EEG_COH_NFFT];
    double y_re[EEG_COH_NFFT], y_im[EEG_COH_NFFT];

    /* 512 点信号，段长 256，重叠 128 -> 共 3 段，起点分别为 0, 128, 256 */
    const int step = EEG_COH_NFFT - EEG_COH_NOVERLAP;
    for (int seg = 0; seg < 3; ++seg) {
        const int offset = seg * step;
        for (int j = 0; j < EEG_COH_NFFT; ++j) {
            double w = g_coh_hamming_256[j];
            seg_x[j] = x[offset + j] * w;
            seg_y[j] = y[offset + j] * w;
        }

        eeg_fft_real_256(seg_x, x_re, x_im, NULL);
        eeg_fft_real_256(seg_y, y_re, y_im, NULL);

        /* 单遍同步累计自谱与互谱（常数缩放因子在比值中自动消去） */
        for (int k = 0; k < EEG_COH_SPEC_LEN; ++k) {
            double xr = x_re[k], xi = x_im[k];
            double yr = y_re[k], yi = y_im[k];
            sxx[k]   += xr * xr + xi * xi;
            syy[k]   += yr * yr + yi * yi;
            sxy_r[k] += xr * yr + xi * yi;
            sxy_i[k] += xi * yr - xr * yi;
        }
    }

    for (int k = 0; k < EEG_COH_SPEC_LEN; ++k) {
        double denom = sxx[k] * syy[k];
        if (denom > 1e-300) {
            double c = (sxy_r[k] * sxy_r[k] + sxy_i[k] * sxy_i[k]) / denom;
            /* 浮点误差保护，保证相干性严格落在 [0, 1] */
            if (c < 0.0) c = 0.0;
            else if (c > 1.0) c = 1.0;
            out_coh[k] = c;
        } else {
            out_coh[k] = 0.0;
        }
    }
    return EEG_OK;
}

EegStatus eeg_band_coherence_512(const double x[EEG_FFT_WIN],
                                 const double y[EEG_FFT_WIN],
                                 EegCoherenceBands *out_bands) {
    if (!x || !y || !out_bands) {
        return EEG_ERR_NULL_PTR;
    }
    double coh[EEG_COH_SPEC_LEN];
    EegStatus st = eeg_mscohere_512(x, y, coh);
    if (st != EEG_OK) return st;

    double s = 0.0;
    for (int i = 2; i <= 4; ++i) s += coh[i];
    out_bands->delta = s / 3.0;

    s = 0.0;
    for (int i = 5; i <= 8; ++i) s += coh[i];
    out_bands->theta = s / 4.0;

    s = 0.0;
    for (int i = 9; i <= 13; ++i) s += coh[i];
    out_bands->alpha = s / 5.0;

    s = 0.0;
    for (int i = 14; i <= 37; ++i) s += coh[i];
    out_bands->beta = s / 24.0;

    s = 0.0;
    for (int i = 38; i <= 46; ++i) s += coh[i];
    out_bands->gamma = s / 9.0;

    return EEG_OK;
}

EegStatus eeg_welch_coherence(const double *x,
                              const double *y,
                              size_t len,
                              size_t seg_len,
                              size_t noverlap,
                              EegWindowType win_type,
                              double fs,
                              double *out_coh,
                              double *out_freq) {
    if (!x || !y || !out_coh) {
        return EEG_ERR_NULL_PTR;
    }
    if (seg_len < 2 || (seg_len & (seg_len - 1)) != 0 ||
        noverlap >= seg_len || len < seg_len) {
        return EEG_ERR_INVALID_ARG;
    }

    const size_t spec_len = seg_len / 2 + 1;
    const size_t step = seg_len - noverlap;

    /* 一次连续分配全部工作区，降低内存碎片并保证释放简单 */
    const size_t total_doubles = seg_len * 7 + spec_len * 4;
    double *workspace = (double *)calloc(total_doubles, sizeof(double));
    if (!workspace) {
        return EEG_ERR_NO_MEMORY;
    }

    double *win   = workspace;
    double *seg_x = win + seg_len;
    double *seg_y = seg_x + seg_len;
    double *x_re  = seg_y + seg_len;
    double *x_im  = x_re + seg_len;
    double *y_re  = x_im + seg_len;
    double *y_im  = y_re + seg_len;
    double *sxx   = y_im + seg_len;
    double *syy   = sxx + spec_len;
    double *sxy_r = syy + spec_len;
    double *sxy_i = sxy_r + spec_len;

    /* 生成窗函数 */
    for (size_t j = 0; j < seg_len; ++j) {
        if (win_type == EEG_WIN_HANN) {
            win[j] = 0.5 * (1.0 - cos(EEG_TWO_PI * (double)j / (double)seg_len));
        } else if (win_type == EEG_WIN_HAMMING) {
            win[j] = 0.54 - 0.46 * cos(EEG_TWO_PI * (double)j / (double)(seg_len - 1));
        } else {
            win[j] = 1.0;
        }
    }

    /* 严格边界检查：start + seg_len <= len，彻底修复原 C++ coherence.h 越界 Bug */
    for (size_t start = 0; start + seg_len <= len; start += step) {
        for (size_t j = 0; j < seg_len; ++j) {
            seg_x[j] = x[start + j] * win[j];
            seg_y[j] = y[start + j] * win[j];
        }
        eeg_fft_real_generic(seg_x, seg_len, x_re, x_im);
        eeg_fft_real_generic(seg_y, seg_len, y_re, y_im);

        for (size_t k = 0; k < spec_len; ++k) {
            double xr = x_re[k], xi = x_im[k];
            double yr = y_re[k], yi = y_im[k];
            sxx[k]   += xr * xr + xi * xi;
            syy[k]   += yr * yr + yi * yi;
            sxy_r[k] += xr * yr + xi * yi;
            sxy_i[k] += xi * yr - xr * yi;
        }
    }

    for (size_t k = 0; k < spec_len; ++k) {
        double denom = sxx[k] * syy[k];
        if (denom > 1e-300) {
            double c = (sxy_r[k] * sxy_r[k] + sxy_i[k] * sxy_i[k]) / denom;
            if (c < 0.0) c = 0.0;
            else if (c > 1.0) c = 1.0;
            out_coh[k] = c;
        } else {
            out_coh[k] = 0.0;
        }
        if (out_freq) {
            out_freq[k] = (fs > 0.0) ? ((double)k * fs / (double)seg_len) : 0.0;
        }
    }

    free(workspace);
    return EEG_OK;
}
