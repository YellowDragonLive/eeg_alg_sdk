/**
 * @file eeg_dsp.c
 * @brief 高性能数字信号处理基础原语实现
 */

#include "eeg_dsp.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

/* ============================================================================
 * 预计算 FFT 查表结构（N=256 与 N=512，惰性一次初始化，只读线程安全）
 * ========================================================================== */

typedef struct {
    int      initialized;
    uint16_t bitrev_512[512];
    double   tw_re_512[256];
    double   tw_im_512[256];
    uint16_t bitrev_256[256];
    double   tw_re_256[128];
    double   tw_im_256[128];
} EegFftTables;

static EegFftTables g_fft_tables = {0};

static void init_fft_table_one(size_t n, int log2n,
                               uint16_t *bitrev,
                               double *tw_re,
                               double *tw_im) {
    for (size_t i = 0; i < n; ++i) {
        size_t rev = 0;
        size_t x = i;
        for (int b = 0; b < log2n; ++b) {
            rev = (rev << 1) | (x & 1u);
            x >>= 1;
        }
        bitrev[i] = (uint16_t)rev;
    }
    const double step = EEG_TWO_PI / (double)n;
    for (size_t i = 0; i < n / 2; ++i) {
        double angle = step * (double)i;
        tw_re[i] = cos(angle);
        tw_im[i] = -sin(angle);
    }
}

static void ensure_fft_tables(void) {
    /* 表内容完全确定，即使极低概率并发首次初始化也是幂等写入 */
    if (!g_fft_tables.initialized) {
        init_fft_table_one(512, 9,
                           g_fft_tables.bitrev_512,
                           g_fft_tables.tw_re_512,
                           g_fft_tables.tw_im_512);
        init_fft_table_one(256, 8,
                           g_fft_tables.bitrev_256,
                           g_fft_tables.tw_re_256,
                           g_fft_tables.tw_im_256);
        g_fft_tables.initialized = 1;
    }
}

/**
 * @brief 核心 Radix-2 Cooley-Tukey 迭代蝶形 FFT（使用预计算查表）
 */
static void fft_radix2_cached(const double *input,
                              size_t n,
                              const uint16_t *bitrev,
                              const double *tw_re,
                              const double *tw_im,
                              double *re,
                              double *im,
                              double *mag) {
    /* 1. 位反转重排并清零虚部 */
    for (size_t i = 0; i < n; ++i) {
        re[i] = input[bitrev[i]];
        im[i] = 0.0;
    }

    /* 2. 第 1 级（len = 2，旋转因子恒为 1，无乘法） */
    for (size_t i = 0; i < n; i += 2) {
        double a = re[i];
        double b = re[i + 1];
        re[i]     = a + b;
        re[i + 1] = a - b;
    }

    /* 3. 第 2..log2(n) 级蝶形运算 */
    for (size_t len = 4; len <= n; len <<= 1) {
        size_t half = len >> 1;
        size_t stride = n / len; /* 查表步长 */
        for (size_t i = 0; i < n; i += len) {
            for (size_t j = 0; j < half; ++j) {
                size_t tw_idx = j * stride;
                double wr = tw_re[tw_idx];
                double wi = tw_im[tw_idx];

                size_t u = i + j;
                size_t v = u + half;

                double tr = wr * re[v] - wi * im[v];
                double ti = wr * im[v] + wi * re[v];

                re[v] = re[u] - tr;
                im[v] = im[u] - ti;
                re[u] = re[u] + tr;
                im[u] = im[u] + ti;
            }
        }
    }

    /* 4. 仅在调用方需要时计算幅值，避免多余的 sqrt */
    if (mag != NULL) {
        for (size_t i = 0; i < n; ++i) {
            mag[i] = sqrt(re[i] * re[i] + im[i] * im[i]);
        }
    }
}

void eeg_fft_real_512(const double input[512],
                      double out_re[512],
                      double out_im[512],
                      double out_mag[512]) {
    ensure_fft_tables();
    fft_radix2_cached(input, 512,
                      g_fft_tables.bitrev_512,
                      g_fft_tables.tw_re_512,
                      g_fft_tables.tw_im_512,
                      out_re, out_im, out_mag);
}

void eeg_fft_real_256(const double input[256],
                      double out_re[256],
                      double out_im[256],
                      double out_mag[256]) {
    ensure_fft_tables();
    fft_radix2_cached(input, 256,
                      g_fft_tables.bitrev_256,
                      g_fft_tables.tw_re_256,
                      g_fft_tables.tw_im_256,
                      out_re, out_im, out_mag);
}

EegStatus eeg_fft_real_generic(const double *input,
                               size_t n,
                               double *out_re,
                               double *out_im) {
    if (!input || !out_re || !out_im) {
        return EEG_ERR_NULL_PTR;
    }
    if (n < 2 || (n & (n - 1)) != 0) {
        return EEG_ERR_INVALID_ARG;
    }
    if (n == 512) {
        eeg_fft_real_512(input, out_re, out_im, NULL);
        return EEG_OK;
    }
    if (n == 256) {
        eeg_fft_real_256(input, out_re, out_im, NULL);
        return EEG_OK;
    }

    /* 计算 log2(n) */
    int log2n = 0;
    for (size_t tmp = n; tmp > 1; tmp >>= 1) {
        log2n++;
    }

    /* 位反转重排 */
    for (size_t i = 0; i < n; ++i) {
        size_t rev = 0, x = i;
        for (int b = 0; b < log2n; ++b) {
            rev = (rev << 1) | (x & 1u);
            x >>= 1;
        }
        out_re[i] = input[rev];
        out_im[i] = 0.0;
    }

    /* 迭代 Cooley-Tukey 蝶形 */
    for (size_t len = 2; len <= n; len <<= 1) {
        size_t half = len >> 1;
        double angle = -EEG_TWO_PI / (double)len;
        double wlen_r = cos(angle);
        double wlen_i = sin(angle);
        for (size_t i = 0; i < n; i += len) {
            double wr = 1.0, wi = 0.0;
            for (size_t j = 0; j < half; ++j) {
                size_t u = i + j;
                size_t v = u + half;
                double tr = wr * out_re[v] - wi * out_im[v];
                double ti = wr * out_im[v] + wi * out_re[v];
                out_re[v] = out_re[u] - tr;
                out_im[v] = out_im[u] - ti;
                out_re[u] += tr;
                out_im[u] += ti;

                double next_wr = wr * wlen_r - wi * wlen_i;
                wi = wr * wlen_i + wi * wlen_r;
                wr = next_wr;
            }
        }
    }
    return EEG_OK;
}

/* ============================================================================
 * 二阶级联 IIR 滤波器 (SOS)
 * ========================================================================== */

void eeg_sos_init(EegSosState *state, int num_sections) {
    if (!state) return;
    memset(state, 0, sizeof(*state));
    state->num_sections = (num_sections > EEG_MAX_SOS_SECTIONS)
                              ? EEG_MAX_SOS_SECTIONS
                              : num_sections;
}

void eeg_sos_filter_block(const double (*sos)[6],
                          EegSosState *state,
                          const double *input,
                          double *output,
                          size_t len) {
    if (!sos || !state || !input || !output || len == 0) {
        return;
    }
    const int nsec = state->num_sections;
    if (output != input) {
        memcpy(output, input, len * sizeof(double));
    }

    /* 逐节原地滤波：系数与延迟寄存器全程驻留 CPU 寄存器，无 2D 栈数组拷贝 */
    for (int s = 0; s < nsec; ++s) {
        const double b0 = sos[s][0];
        const double b1 = sos[s][1];
        const double b2 = sos[s][2];
        const double a1 = sos[s][4];
        const double a2 = sos[s][5];

        double x2 = state->z[s][0];
        double x1 = state->z[s][1];
        double y2 = state->z[s + 1][0];
        double y1 = state->z[s + 1][1];

        for (size_t i = 0; i < len; ++i) {
            double x0 = output[i];
            double y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
            output[i] = y0;
            x2 = x1;
            x1 = x0;
            y2 = y1;
            y1 = y0;
        }

        state->z[s][0] = x2;
        state->z[s][1] = x1;
        if (s == nsec - 1) {
            state->z[nsec][0] = y2;
            state->z[nsec][1] = y1;
        }
    }
}

/* ============================================================================
 * 环形缓冲区 (Ring Buffer)
 * ========================================================================== */

void eeg_ring_init(EegRingBuffer *rb, double *storage, size_t capacity) {
    if (!rb || !storage || capacity == 0) return;
    rb->data = storage;
    rb->capacity = capacity;
    rb->head = 0;
    memset(storage, 0, capacity * sizeof(double));
}

void eeg_ring_push(EegRingBuffer *rb, const double *samples, size_t len) {
    if (!rb || !samples || len == 0) return;
    const size_t cap = rb->capacity;

    /* 若单次写入超过容量，仅保留末尾 cap 个最新样本 */
    if (len >= cap) {
        samples += (len - cap);
        len = cap;
        memcpy(rb->data, samples, cap * sizeof(double));
        rb->head = 0;
        return;
    }

    size_t first = cap - rb->head;
    if (first >= len) {
        memcpy(rb->data + rb->head, samples, len * sizeof(double));
        rb->head += len;
        if (rb->head == cap) rb->head = 0;
    } else {
        memcpy(rb->data + rb->head, samples, first * sizeof(double));
        size_t second = len - first;
        memcpy(rb->data, samples + first, second * sizeof(double));
        rb->head = second;
    }
}

void eeg_ring_extract(const EegRingBuffer *rb,
                      size_t delay_end,
                      double *out,
                      size_t count) {
    if (!rb || !out || count == 0 || count > rb->capacity) return;
    const size_t cap = rb->capacity;
    /* 最新样本位于 (head - 1 + cap) % cap；窗口结束位置回退 delay_end */
    size_t end = (rb->head + cap - (delay_end % cap)) % cap;
    size_t start = (end + cap - count) % cap;

    if (start + count <= cap) {
        memcpy(out, rb->data + start, count * sizeof(double));
    } else {
        size_t first = cap - start;
        memcpy(out, rb->data + start, first * sizeof(double));
        memcpy(out + first, rb->data, (count - first) * sizeof(double));
    }
}

/* ============================================================================
 * 统计与 O(N) 快速选择算法 (Quickselect)
 * ========================================================================== */

void eeg_mean_std(const double *data, size_t len, double *out_mean, double *out_std) {
    if (!data || len == 0) {
        if (out_mean) *out_mean = 0.0;
        if (out_std)  *out_std  = 0.0;
        return;
    }
    double sum = 0.0;
    for (size_t i = 0; i < len; ++i) {
        sum += data[i];
    }
    double mean = sum / (double)len;
    if (out_mean) *out_mean = mean;

    if (out_std) {
        if (len < 2) {
            *out_std = 0.0;
            return;
        }
        double var_sum = 0.0;
        for (size_t i = 0; i < len; ++i) {
            double d = data[i] - mean;
            var_sum += d * d;
        }
        *out_std = sqrt(var_sum / (double)(len - 1));
    }
}

double eeg_rms(const double *data, size_t len) {
    if (!data || len == 0) return 0.0;
    double sum_sq = 0.0;
    for (size_t i = 0; i < len; ++i) {
        sum_sq += data[i] * data[i];
    }
    return sqrt(sum_sq / (double)len);
}

double eeg_pearson_corr(const double *x, const double *y, size_t len) {
    if (!x || !y || len < 2) return 0.0;
    double mean_x = 0.0, mean_y = 0.0;
    for (size_t i = 0; i < len; ++i) {
        mean_x += x[i];
        mean_y += y[i];
    }
    mean_x /= (double)len;
    mean_y /= (double)len;

    double sxx = 0.0, syy = 0.0, sxy = 0.0;
    for (size_t i = 0; i < len; ++i) {
        double dx = x[i] - mean_x;
        double dy = y[i] - mean_y;
        sxx += dx * dx;
        syy += dy * dy;
        sxy += dx * dy;
    }
    double denom = sqrt(sxx * syy);
    if (denom <= 1e-15) {
        return 0.0;
    }
    return sxy / denom;
}

static inline void swap_double(double *a, double *b) {
    double t = *a;
    *a = *b;
    *b = t;
}

/**
 * @brief 原地 Hoare Quickselect（三数取中枢轴），平均时间复杂度 O(N)
 */
static double quickselect_inplace(double *arr, size_t len, size_t k) {
    size_t left = 0;
    size_t right = len - 1;
    while (left < right) {
        size_t mid = left + ((right - left) >> 1);
        /* 三数取中排序，避免已排序/近似有序数组退化 */
        if (arr[mid] < arr[left])  swap_double(&arr[left], &arr[mid]);
        if (arr[right] < arr[left]) swap_double(&arr[left], &arr[right]);
        if (arr[right] < arr[mid]) swap_double(&arr[mid], &arr[right]);

        double pivot = arr[mid];
        swap_double(&arr[mid], &arr[right]);

        size_t store = left;
        for (size_t i = left; i < right; ++i) {
            if (arr[i] < pivot) {
                swap_double(&arr[store], &arr[i]);
                store++;
            }
        }
        swap_double(&arr[store], &arr[right]);

        if (k == store) {
            return arr[store];
        } else if (k < store) {
            if (store == 0) break;
            right = store - 1;
        } else {
            left = store + 1;
        }
    }
    return arr[k];
}

double eeg_kth_smallest(const double *data, size_t len, size_t k) {
    if (!data || len == 0 || k >= len) return 0.0;
    double stack_buf[2048];
    double *buf = (len <= 2048) ? stack_buf : (double *)malloc(len * sizeof(double));
    if (!buf) return 0.0;

    memcpy(buf, data, len * sizeof(double));
    double ans = quickselect_inplace(buf, len, k);

    if (buf != stack_buf) free(buf);
    return ans;
}

double eeg_median(const double *data, size_t len) {
    if (!data || len == 0) return 0.0;
    if (len == 1) return data[0];

    double stack_buf[2048];
    double *buf = (len <= 2048) ? stack_buf : (double *)malloc(len * sizeof(double));
    if (!buf) return 0.0;

    memcpy(buf, data, len * sizeof(double));
    double med;
    if ((len & 1u) != 0) {
        med = quickselect_inplace(buf, len, len / 2);
    } else {
        /* 偶数长度：先求上中位数，再在左侧 O(N) 扫最大值作为下中位数 */
        size_t hi_idx = len / 2;
        double hi = quickselect_inplace(buf, len, hi_idx);
        double lo = buf[0];
        for (size_t i = 1; i < hi_idx; ++i) {
            if (buf[i] > lo) lo = buf[i];
        }
        med = 0.5 * (lo + hi);
    }

    if (buf != stack_buf) free(buf);
    return med;
}
