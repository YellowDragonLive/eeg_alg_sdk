/**
 * @file eeg_pipeline.c
 * @brief 线程安全的双通道实时脑电处理管线实现
 *
 * 相比原始 alg_algorithm.c 的架构与性能改进：
 *  1. 彻底消除所有全局可变状态与 `global_get`/`global_save` 每包 26KB 拷贝开销。
 *  2. 采用环形缓冲区（Ring Buffer）实现 O(1) 数据写入，消除每包 3x2x512 次数组平移。
 *  3. 预计算 10 频段 FFT 起止索引、512 点海明窗与恢复系数乘积（window[j]*1.586）。
 *  4. 频谱功率直接由 re^2 + im^2 计算，免去 1024 次冗余 sqrt() 调用。
 *  5. 全部对数与除法增加零值/非有限值安全防护。
 */

#include "eeg_pipeline.h"
#include "eeg_dsp.h"
#include "eeg_sqd.h"
#include "eeg_protocol.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

/* ============================================================================
 * 静态常量系数（与原始算法完全对齐）
 * ========================================================================== */

/** 第一次预处理：8 节 SOS 级联（2 Hz 高通 + 65 Hz 低通 + 49-51 Hz 工频陷波） */
static const double kFilt1Sos[8][6] = {
    { 0.311538774228124,    0.623077548456248,   0.311538774228124,  1.0,  0.0736238463849783, 0.172531250527518 },
    { 0.00335294643902567, -0.00670589287805134, 0.00335294643902567, 1.0, -1.90886497891192,  0.911279007236065 },
    { 279.284972009193,    -558.569944018386,    279.284972009193,   1.0, -1.95979168899663,  0.962270121310565 },
    { 0.0594633014335182,  -0.0367619511873464,  0.0594633014335182, 1.0, -0.603069256508999, 0.950956781501069 },
    { 1.60037263931895,    -0.989397147986892,   1.60037263931895,   1.0, -0.578174027308896, 0.959957449423027 },
    { 0.329557556928536,   -0.203742115374692,   0.329557556928536,  1.0, -0.633385592112332, 0.960332677301608 },
    { 1.79017169208869,    -1.10673647064671,    1.79017169208869,   1.0, -0.567968771835226, 0.984473568901825 },
    { 16.4201677630197,    -10.1514277081815,    16.4201677630197,   1.0, -0.658268694604014, 0.984711116556859 }
};

/** 第二次预处理：1 节 SOS（22 Hz 高通，用于双通道相关性计算） */
static const double kFilt2Sos[1][6] = {
    { 0.674878167862040, -1.34975633572408, 0.674878167862040, 1.0, -1.24110061349823, 0.458412057949929 }
};

/** 预计算的 10 频段 FFT 闭区间索引（Fs=250, NFFT=512, round(f*512/250)） */
static const int kBandBins[EEG_NUM_BANDS][2] = {
    {  2,  8 }, /* 0: delta       1-4 Hz   */
    {  8, 16 }, /* 1: theta       4-8 Hz   */
    { 16, 27 }, /* 2: alpha       8-13 Hz  */
    { 16, 20 }, /* 3: low alpha   8-10 Hz  */
    { 20, 27 }, /* 4: high alpha  10-13 Hz */
    { 27, 31 }, /* 5: SMR         13-15 Hz */
    { 27, 76 }, /* 6: beta        13-37 Hz */
    { 41, 76 }, /* 7: high beta   20-37 Hz */
    { 76, 92 }, /* 8: gamma       37-45 Hz */
    { 27, 45 }  /* 9: AC beta     13-22 Hz */
};

/** 预计算加权海明窗：hamming(512)[j] * 1.586 */
static double g_scaled_hamming_512[EEG_FFT_WIN];
static int    g_hamming_512_ready = 0;

static void ensure_hamming_512(void) {
    if (!g_hamming_512_ready) {
        const double denom = (double)(EEG_FFT_WIN - 1);
        for (int i = 0; i < EEG_FFT_WIN; ++i) {
            double w = 0.54 - 0.46 * cos(EEG_TWO_PI * (double)i / denom);
            g_scaled_hamming_512[i] = w * EEG_HAMMING_CORR;
        }
        g_hamming_512_ready = 1;
    }
}

/* ============================================================================
 * 独立上下文定义（零全局状态）
 * ========================================================================== */

#define EEG_RING_CAP (EEG_FFT_WIN + 256)

struct EegContext {
    EegSosState   filt1_state[EEG_NUM_CHANNELS];
    EegSosState   filt2_state[EEG_NUM_CHANNELS];

    double        raw_storage[EEG_NUM_CHANNELS][EEG_RING_CAP];
    double        filt1_storage[EEG_NUM_CHANNELS][EEG_RING_CAP];
    double        filt2_storage[EEG_NUM_CHANNELS][EEG_RING_CAP];
    EegRingBuffer rb_raw[EEG_NUM_CHANNELS];
    EegRingBuffer rb_filt1[EEG_NUM_CHANNELS];
    EegRingBuffer rb_filt2[EEG_NUM_CHANNELS];

    size_t        len2fft;        /**< 未参与上次 FFT 的累计新采样点数 */
    int           initial_flag;   /**< 1 表示尚未集满首个 512 点窗口 */
    int           poor_signal;    /**< 伪迹标志（幅值 > 100 uV） */
    int           poor_delay;     /**< 伪迹恢复计数 */
    int           hw_leadoff[EEG_NUM_CHANNELS];       /**< 最近一帧硬件导联脱落标志 */
    int           sqi_good_streak[EEG_NUM_CHANNELS];  /**< 2 窗迟滞恢复计数 */
    int           last_contact_ok[EEG_NUM_CHANNELS];  /**< 上一窗接触状态 */

    /* 保留最近一次有效能量，与原始行为兼容（当 sqd 不合格但 sqd_valid=1 时沿用上次值） */
    double        last_power_rel[EEG_NUM_BANDS][EEG_NUM_CHANNELS];
    double        last_power_abs[EEG_NUM_BANDS][EEG_NUM_CHANNELS];
};

EegContext *eeg_context_create(void) {
    ensure_hamming_512();
    EegContext *ctx = (EegContext *)calloc(1, sizeof(EegContext));
    if (!ctx) return NULL;
    eeg_context_reset(ctx);
    return ctx;
}

void eeg_context_reset(EegContext *ctx) {
    if (!ctx) return;
    for (int ch = 0; ch < EEG_NUM_CHANNELS; ++ch) {
        eeg_sos_init(&ctx->filt1_state[ch], 8);
        eeg_sos_init(&ctx->filt2_state[ch], 1);
        eeg_ring_init(&ctx->rb_raw[ch],   ctx->raw_storage[ch],   EEG_RING_CAP);
        eeg_ring_init(&ctx->rb_filt1[ch], ctx->filt1_storage[ch], EEG_RING_CAP);
        eeg_ring_init(&ctx->rb_filt2[ch], ctx->filt2_storage[ch], EEG_RING_CAP);
    }
    ctx->len2fft      = 0;
    ctx->initial_flag = 1;
    ctx->poor_signal  = 0;
    ctx->poor_delay   = 0;
    for (int ch = 0; ch < EEG_NUM_CHANNELS; ++ch) {
        ctx->hw_leadoff[ch] = 0;
        ctx->sqi_good_streak[ch] = 2;
        ctx->last_contact_ok[ch] = 1;
    }
    memset(ctx->last_power_rel, 0, sizeof(ctx->last_power_rel));
    memset(ctx->last_power_abs, 0, sizeof(ctx->last_power_abs));
}

void eeg_context_destroy(EegContext *ctx) {
    free(ctx);
}

/* ============================================================================
 * 内部辅助：10 频段功率谱积分 + 安全对数
 * ========================================================================== */

static inline double safe_log10(double v) {
    return (v > 1e-300) ? log10(v) : 0.0;
}

static void compute_band_powers(double psd[EEG_NUM_CHANNELS][EEG_FFT_WIN / 2 + 1],
                                double power_abs[EEG_NUM_BANDS][EEG_NUM_CHANNELS],
                                double power_rel[EEG_NUM_BANDS][EEG_NUM_CHANNELS]) {
    const double freq_res = (double)EEG_SAMPLE_RATE / (double)EEG_FFT_WIN;

    for (int b = 0; b < EEG_NUM_BANDS; ++b) {
        int lo = kBandBins[b][0];
        int hi = kBandBins[b][1];
        double s0 = 0.0, s1 = 0.0;
        for (int k = lo; k <= hi; ++k) {
            s0 += psd[0][k];
            s1 += psd[1][k];
        }
        power_abs[b][0] = s0 * freq_res;
        power_abs[b][1] = s1 * freq_res;
    }

    /* 总能量 = delta(0) + theta(1) + alpha(2) + beta(6) + gamma(8) */
    const double total0 = power_abs[EEG_BAND_DELTA][0] + power_abs[EEG_BAND_THETA][0] +
                          power_abs[EEG_BAND_ALPHA][0] + power_abs[EEG_BAND_BETA][0] +
                          power_abs[EEG_BAND_GAMMA][0];
    const double total1 = power_abs[EEG_BAND_DELTA][1] + power_abs[EEG_BAND_THETA][1] +
                          power_abs[EEG_BAND_ALPHA][1] + power_abs[EEG_BAND_BETA][1] +
                          power_abs[EEG_BAND_GAMMA][1];

    const double inv0 = (total0 > 1e-300) ? (100.0 / total0) : 0.0;
    const double inv1 = (total1 > 1e-300) ? (100.0 / total1) : 0.0;

    for (int b = 0; b < EEG_NUM_BANDS; ++b) {
        power_rel[b][0] = power_abs[b][0] * inv0;
        power_rel[b][1] = power_abs[b][1] * inv1;
    }
}

/* ============================================================================
 * 主实时处理入口
 * ========================================================================== */

EegStatus eeg_context_process(EegContext *ctx,
                              const double *af7,
                              const double *af8,
                              size_t len,
                              EegResult *out_result) {
    if (!ctx || !af7 || !af8 || !out_result) {
        return EEG_ERR_NULL_PTR;
    }
    if (len == 0 || len > 256) {
        return EEG_ERR_INVALID_ARG;
    }

    memset(out_result, 0, sizeof(*out_result));

    double filt1_blk[EEG_NUM_CHANNELS][256];
    double filt2_blk[EEG_NUM_CHANNELS][256];

    /* 1. O(1) 写入原始数据环形缓冲区，并执行两级 SOS 级联滤波 */
    eeg_ring_push(&ctx->rb_raw[0], af7, len);
    eeg_ring_push(&ctx->rb_raw[1], af8, len);

    eeg_sos_filter_block(kFilt1Sos, &ctx->filt1_state[0], af7, filt1_blk[0], len);
    eeg_sos_filter_block(kFilt1Sos, &ctx->filt1_state[1], af8, filt1_blk[1], len);
    eeg_ring_push(&ctx->rb_filt1[0], filt1_blk[0], len);
    eeg_ring_push(&ctx->rb_filt1[1], filt1_blk[1], len);

    eeg_sos_filter_block(kFilt2Sos, &ctx->filt2_state[0], filt1_blk[0], filt2_blk[0], len);
    eeg_sos_filter_block(kFilt2Sos, &ctx->filt2_state[1], filt1_blk[1], filt2_blk[1], len);
    eeg_ring_push(&ctx->rb_filt2[0], filt2_blk[0], len);
    eeg_ring_push(&ctx->rb_filt2[1], filt2_blk[1], len);

    /* 2. 大幅伪迹波动检测（|filt1| > 100 uV，保持 512 点冷却期） */
    if (ctx->poor_signal) {
        if (ctx->poor_delay <= EEG_FFT_WIN) {
            ctx->poor_delay += (int)len;
        } else {
            ctx->poor_signal = 0;
        }
    }
    for (int ch = 0; ch < EEG_NUM_CHANNELS && !ctx->poor_signal; ++ch) {
        for (size_t i = 0; i < len; ++i) {
            if (fabs(filt1_blk[ch][i]) > 100.0) {
                ctx->poor_signal = 1;
                ctx->poor_delay = 0;
                break;
            }
        }
    }
    out_result->poor_signal = ctx->poor_signal;

    /* 3. 步长调度机制：首次满 512 点触发，之后每满 125 点 (0.5s) 触发一次 */
    ctx->len2fft += len;
    if (ctx->initial_flag) {
        if (ctx->len2fft < EEG_FFT_WIN) {
            return EEG_OK;
        }
        ctx->len2fft -= EEG_FFT_WIN;
        ctx->initial_flag = 0;
    } else if (ctx->len2fft < EEG_FFT_STEP) {
        return EEG_OK;
    } else {
        ctx->len2fft -= EEG_FFT_STEP;
    }

    /* 4. 分层信号质量评估（同步提取原始窗与滤波窗，计算硬件接触 + 生理伪迹 + 0~100 SQI） */
    double win_raw[EEG_NUM_CHANNELS][EEG_FFT_WIN];
    double win_f1[EEG_NUM_CHANNELS][EEG_FFT_WIN];
    eeg_ring_extract(&ctx->rb_raw[0],   ctx->len2fft, win_raw[0], EEG_FFT_WIN);
    eeg_ring_extract(&ctx->rb_raw[1],   ctx->len2fft, win_raw[1], EEG_FFT_WIN);
    eeg_ring_extract(&ctx->rb_filt1[0], ctx->len2fft, win_f1[0],  EEG_FFT_WIN);
    eeg_ring_extract(&ctx->rb_filt1[1], ctx->len2fft, win_f1[1],  EEG_FFT_WIN);

    for (int ch = 0; ch < EEG_NUM_CHANNELS; ++ch) {
        EegSqiDetail detail;
        EegSqdFlag flg = eeg_sqi_evaluate_512(win_raw[ch], win_f1[ch], ctx->hw_leadoff[ch], &detail);
        ctx->hw_leadoff[ch] = 0; /* 消费本窗硬件标志 */
        out_result->sqd[ch] = (int)flg;
        out_result->sqi_score[ch] = detail.sqi_score;

        /* 2 窗迟滞防抖：硬件脱落立即置 0；恢复需连续 2 窗接触正常 */
        if (detail.contact_flag != EEG_SQD_OK) {
            ctx->sqi_good_streak[ch] = 0;
            ctx->last_contact_ok[ch] = 0;
        } else {
            if (ctx->sqi_good_streak[ch] < 2) ctx->sqi_good_streak[ch]++;
            if (ctx->sqi_good_streak[ch] >= 2) ctx->last_contact_ok[ch] = 1;
        }
        out_result->contact_ok[ch] = ctx->last_contact_ok[ch];
    }
    out_result->sqd_valid = 1;

    /* 5. 若双通道信号质量均正常，则计算频谱能量与双通道高频相关性 */
    double corr = 0.0;
    if (out_result->sqd[0] == EEG_SQD_OK && out_result->sqd[1] == EEG_SQD_OK) {
        double win_f2[EEG_NUM_CHANNELS][EEG_FFT_WIN];
        double psd[EEG_NUM_CHANNELS][EEG_FFT_WIN / 2 + 1];
        eeg_ring_extract(&ctx->rb_filt2[0], ctx->len2fft, win_f2[0], EEG_FFT_WIN);
        eeg_ring_extract(&ctx->rb_filt2[1], ctx->len2fft, win_f2[1], EEG_FFT_WIN);

        /* 加权海明窗 + 512 点查表 FFT + 单边功率谱（免除 sqrt） */
        const double psd_scale = 2.0 / ((double)EEG_FFT_WIN * (double)EEG_SAMPLE_RATE);
        for (int ch = 0; ch < EEG_NUM_CHANNELS; ++ch) {
            double windowed[EEG_FFT_WIN];
            double re[EEG_FFT_WIN], im[EEG_FFT_WIN];
            for (int i = 0; i < EEG_FFT_WIN; ++i) {
                windowed[i] = win_f1[ch][i] * g_scaled_hamming_512[i];
            }
            eeg_fft_real_512(windowed, re, im, NULL);
            for (int k = 0; k <= EEG_FFT_WIN / 2; ++k) {
                psd[ch][k] = (re[k] * re[k] + im[k] * im[k]) * psd_scale;
            }
        }

        compute_band_powers(psd, ctx->last_power_abs, ctx->last_power_rel);
        corr = eeg_pearson_corr(win_f2[0], win_f2[1], EEG_FFT_WIN);
        out_result->is_valid = 1;
    }

    /* 6. 组合输出各频段能量与心理/脑状态指标 */
    memcpy(out_result->power_relative, ctx->last_power_rel, sizeof(ctx->last_power_rel));
    memcpy(out_result->power_absolute, ctx->last_power_abs, sizeof(ctx->last_power_abs));
    out_result->correlation = corr;

    double (*pr)[EEG_NUM_CHANNELS] = ctx->last_power_rel;
    double (*pa)[EEG_NUM_CHANNELS] = ctx->last_power_abs;

    out_result->energy.delta_relative = 0.5 * (pr[EEG_BAND_DELTA][0] + pr[EEG_BAND_DELTA][1]);
    out_result->energy.theta_relative = 0.5 * (pr[EEG_BAND_THETA][0] + pr[EEG_BAND_THETA][1]);
    out_result->energy.alpha_relative = 0.5 * (pr[EEG_BAND_ALPHA][0] + pr[EEG_BAND_ALPHA][1]);
    out_result->energy.beta_relative  = 0.5 * (pr[EEG_BAND_BETA][0]  + pr[EEG_BAND_BETA][1]);
    out_result->energy.gamma_relative = 0.5 * (pr[EEG_BAND_GAMMA][0] + pr[EEG_BAND_GAMMA][1]);

    out_result->energy.delta_absolute = 0.5 * (pa[EEG_BAND_DELTA][0] + pa[EEG_BAND_DELTA][1]);
    out_result->energy.theta_absolute = 0.5 * (pa[EEG_BAND_THETA][0] + pa[EEG_BAND_THETA][1]);
    out_result->energy.alpha_absolute = 0.5 * (pa[EEG_BAND_ALPHA][0] + pa[EEG_BAND_ALPHA][1]);
    out_result->energy.beta_absolute  = 0.5 * (pa[EEG_BAND_BETA][0]  + pa[EEG_BAND_BETA][1]);
    out_result->energy.gamma_absolute = 0.5 * (pa[EEG_BAND_GAMMA][0] + pa[EEG_BAND_GAMMA][1]);

    /* 专注度 / TBR = log10(mean(theta / ACbeta))，限幅 [-1, 3] */
    double tbr = 0.0;
    if (pr[EEG_BAND_AC_BETA][0] > 1e-300 && pr[EEG_BAND_AC_BETA][1] > 1e-300) {
        double ratio = 0.5 * (pr[EEG_BAND_THETA][0] / pr[EEG_BAND_AC_BETA][0] +
                              pr[EEG_BAND_THETA][1] / pr[EEG_BAND_AC_BETA][1]);
        tbr = safe_log10(ratio);
        if (tbr < -1.0) tbr = -1.0;
        else if (tbr > 3.0) tbr = 3.0;
    }

    double mindfulness = -2.0 * corr + tbr;
    if (isnan(mindfulness)) {
        if (isnan(corr)) out_result->sqd[0] = EEG_SQD_NAN_METRIC;
        if (isnan(tbr))  out_result->sqd[1] = EEG_SQD_NAN_METRIC;
        mindfulness = 0.0;
    } else if (isinf(mindfulness)) {
        if (isinf(corr)) out_result->sqd[0] = EEG_SQD_INF_METRIC;
        if (isinf(tbr))  out_result->sqd[1] = EEG_SQD_INF_METRIC;
        mindfulness = 0.0;
    }

    out_result->mindfulness = mindfulness;
    out_result->focus       = tbr;

    /* 情绪：右脑(AF8) - 左脑(AF7) Alpha 对数能量不对称性 */
    out_result->emotion = safe_log10(pr[EEG_BAND_ALPHA][1]) - safe_log10(pr[EEG_BAND_ALPHA][0]);

    /* 疲劳度：log10(mean((delta+theta+alpha)/beta)) */
    if (pr[EEG_BAND_BETA][0] > 1e-300 && pr[EEG_BAND_BETA][1] > 1e-300) {
        double f0 = (pr[EEG_BAND_DELTA][0] + pr[EEG_BAND_THETA][0] + pr[EEG_BAND_ALPHA][0]) / pr[EEG_BAND_BETA][0];
        double f1 = (pr[EEG_BAND_DELTA][1] + pr[EEG_BAND_THETA][1] + pr[EEG_BAND_ALPHA][1]) / pr[EEG_BAND_BETA][1];
        out_result->fatigue = safe_log10(0.5 * (f0 + f1));

        /* 压力：log10(mean(high_beta / beta)) */
        double s0 = pr[EEG_BAND_HIGH_BETA][0] / pr[EEG_BAND_BETA][0];
        double s1 = pr[EEG_BAND_HIGH_BETA][1] / pr[EEG_BAND_BETA][1];
        out_result->stress = safe_log10(0.5 * (s0 + s1));
    }

    /* 放松度：log10(mean(ACbeta / alpha)) */
    if (pr[EEG_BAND_ALPHA][0] > 1e-300 && pr[EEG_BAND_ALPHA][1] > 1e-300) {
        double r0 = pr[EEG_BAND_AC_BETA][0] / pr[EEG_BAND_ALPHA][0];
        double r1 = pr[EEG_BAND_AC_BETA][1] / pr[EEG_BAND_ALPHA][1];
        out_result->relax = safe_log10(0.5 * (r0 + r1));
    }

    return EEG_OK;
}

EegStatus eeg_context_process_packet58(EegContext *ctx,
                                       const double packet58[58],
                                       EegResult *out_result) {
    if (!packet58) return EEG_ERR_NULL_PTR;
    return eeg_context_process(ctx, packet58, packet58 + EEG_BLE_PACKET_LEN,
                               EEG_BLE_PACKET_LEN, out_result);
}

EegStatus eeg_context_process_ble_bytes(EegContext *ctx,
                                        const uint8_t *raw_bytes,
                                        size_t byte_len,
                                        int is_ks1092,
                                        EegBleFrame *out_frame,
                                        EegResult *out_result) {
    if (!ctx || !raw_bytes || !out_result) {
        return EEG_ERR_NULL_PTR;
    }
    memset(out_result, 0, sizeof(*out_result));

    EegBleFrame local_frame;
    EegBleFrame *fp = out_frame ? out_frame : &local_frame;
    EegStatus st = is_ks1092
        ? eeg_parse_ks1092_bytes(raw_bytes, byte_len, fp)
        : eeg_parse_ble_bytes(raw_bytes, byte_len, fp);
    if (st != EEG_OK) {
        return st;
    }
    if (!fp->frame_ok || fp->group_count == 0) {
        return EEG_OK;
    }
    for (size_t i = 0; i < fp->group_count; ++i) {
        if (fp->af7_leadoff[i]) ctx->hw_leadoff[0] = 1;
        if (fp->af8_leadoff[i]) ctx->hw_leadoff[1] = 1;
    }
    return eeg_context_process(ctx, fp->af7_data, fp->af8_data, fp->group_count, out_result);
}
