/**
 * @file eeg_report.c
 * @brief 脑电指标百分制映射、平滑、量化与正念综合评分实现
 */

#include "eeg_report.h"
#include "eeg_dsp.h"

#include <string.h>

static inline int linear_map_int(double x0, double x1, double y0, double y1, double val) {
    double a = (y0 - y1) / (x0 - x1);
    double b = y0 - a * x0;
    return (int)(a * val + b);
}

static inline int clamp_int(int v, int lo, int hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

int eeg_map_stress(double stress) {
    const double x1_0 = -0.171671, x1_1 = -0.3;
    const double y1_0 = 50.0, y1_1 = 20.0;
    const double a = (y1_0 - y1_1) / (x1_0 - x1_1);
    const double b = y1_0 - a * x1_0;

    int res = linear_map_int(x1_0, x1_1, y1_0, y1_1, stress);
    if (res >= 80) {
        res = linear_map_int(0.1, (80.0 - b) / a, 99.0, 80.0, stress);
    }
    if (res <= 20) {
        res = linear_map_int((20.0 - b) / a, -0.5, 20.0, 0.0, stress);
    }
    return clamp_int(res, 0, 100);
}

int eeg_map_focus(double focus) {
    int res;
    if (focus >= 0.2182 && focus <= 0.4593) {
        res = linear_map_int(0.2182, 0.4593, 90.0, 50.0, focus);
    } else if (focus > 0.4593) {
        res = linear_map_int(0.4593, 2.0, 50.0, 10.0, focus);
        if (res < 0) res = 0;
    } else {
        res = linear_map_int(-0.5, 0.2182, 99.0, 90.0, focus);
        if (res > 100) res = 100;
    }
    return res;
}

int eeg_map_fatigue(double fatigue) {
    int res = linear_map_int(0.479253, 0.9585, 50.0, 90.0, fatigue);
    if (res >= 90) {
        res = linear_map_int(0.9585, 1.5, 90.0, 99.0, fatigue);
    }
    if (res <= 10) {
        res = linear_map_int(-1.0, 0.0, 0.0, 10.0, fatigue);
    }
    return clamp_int(res, 0, 100);
}

EegStatus eeg_smooth_3pt(const double *input, size_t len, double *output) {
    if (!input || !output) return EEG_ERR_NULL_PTR;
    if (len == 0) return EEG_OK;
    if (len < 3) {
        if (output != input) memcpy(output, input, len * sizeof(double));
        return EEG_OK;
    }

    double prev = input[0];
    output[0] = prev;
    for (size_t i = 1; i + 1 < len; ++i) {
        double curr = input[i];
        output[i] = (prev + curr + input[i + 1]) / 3.0;
        prev = curr;
    }
    output[len - 1] = input[len - 1];
    return EEG_OK;
}

EegStatus eeg_quantize_baseline(const double *input,
                                size_t len,
                                double base_high,
                                double base_low,
                                double *output) {
    if (!input || !output) return EEG_ERR_NULL_PTR;
    double span = base_high - base_low;
    if (span <= 1e-12) return EEG_ERR_INVALID_ARG;

    for (size_t i = 0; i < len; ++i) {
        double v = (input[i] - base_low) / span;
        if (v < 0.0) v = 0.0;
        else if (v > 1.0) v = 1.0;
        output[i] = v;
    }
    return EEG_OK;
}

EegStatus eeg_calc_mindfulness_score(const double *series,
                                     size_t len,
                                     EegMindfulnessScore *out_score) {
    if (!series || !out_score) return EEG_ERR_NULL_PTR;
    if (len == 0) return EEG_ERR_INVALID_ARG;

    double mean = 0.0, std_val = 0.0;
    eeg_mean_std(series, len, &mean, &std_val);

    double max_val = 0.0;
    size_t valid_cnt = 0;
    double valid_sum = 0.0;
    for (size_t i = 0; i < len; ++i) {
        if (series[i] > max_val) max_val = series[i];
        if (series[i] > 0.38) {
            valid_cnt++;
            valid_sum += series[i];
        }
    }

    double potential = (max_val - mean) * 100.0 + 50.0;
    if (potential > 100.0) potential = 100.0;

    double percent = (double)valid_cnt * 100.0 / (double)len;
    double val = (valid_cnt == 0) ? 0.0 : (valid_sum * 100.0 / (double)valid_cnt);

    out_score->potential = potential;
    out_score->percent   = percent;
    out_score->score     = (int)(percent * 0.3 + val * 0.7);
    out_score->stability = (int)((1.0 - std_val) * mean * 100.0);
    return EEG_OK;
}

int eeg_user_rank(double mean_score) {
    if (mean_score >= 85.0) return 5;
    if (mean_score >= 70.0) return 4;
    if (mean_score >= 55.0) return 3;
    if (mean_score >= 40.0) return 2;
    return 1;
}
