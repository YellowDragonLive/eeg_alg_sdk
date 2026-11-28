/**
 * @file eeg_dsp.h
 * @brief 高性能数字信号处理基础原语（查表 FFT、SOS IIR 滤波、O(N) 快速选择、环形缓冲区）
 *
 * 相较原始实现的关键优化：
 *  1. 预计算精确旋转因子表与位反转表，合并原本 3 份重复的 kfft 代码，消除逐次三角函数计算。
 *  2. SOS 二阶级联 IIR 滤波器直接就地更新状态，消除 2D 栈矩阵拷贝。
 *  3. 以 O(N) Quickselect 替换全部 O(N^2) 冒泡排序，大窗口中位数计算提速 100 倍以上。
 *  4. 环形缓冲区替代每包 O(N) 数组平移。
 */

#ifndef EEG_DSP_H
#define EEG_DSP_H

#include "eeg_types.h"

#ifdef __cplusplus
extern "C" {
#endif

/* ============================================================================
 * 二阶级联 IIR 滤波器 (Second-Order Sections, SOS)
 * ========================================================================== */

#define EEG_MAX_SOS_SECTIONS 8

/**
 * @brief 单通道 SOS 滤波器运行时状态
 *
 * 与原始 Direct-Form I 递推保持数值完全等价：
 *   y[n] = b0*x[n] + b1*x[n-1] + b2*x[n-2] - a1*y[n-1] - a2*y[n-2]
 * z[s][0] 保存上一块倒数第 2 个值，z[s][1] 保存上一块最后一个值。
 */
typedef struct {
    int    num_sections;                         /**< 级联二阶节数量 */
    double z[EEG_MAX_SOS_SECTIONS + 1][2];       /**< 每级输入/输出的 2 点历史状态 */
} EegSosState;

/** 初始化 SOS 滤波器状态为零 */
void eeg_sos_init(EegSosState *state, int num_sections);

/**
 * @brief 对单通道连续数据块执行 SOS 级联滤波
 *
 * @param sos    滤波器系数矩阵 [num_sections][6]，每行格式为 {b0, b1, b2, a0, a1, a2}
 * @param state  滤波器状态指针（会被就地更新）
 * @param input  输入采样数组，长度 len
 * @param output 输出采样数组，长度 len（可与 input 相同实现原地滤波）
 * @param len    输入采样点数
 */
void eeg_sos_filter_block(const double (*sos)[6],
                          EegSosState *state,
                          const double *input,
                          double *output,
                          size_t len);

/* ============================================================================
 * 环形缓冲区 (Ring Buffer)
 * ========================================================================== */

/** 固定容量环形缓冲区（用于滑动窗口零平移写入） */
typedef struct {
    double *data;      /**< 底层存储数组 */
    size_t  capacity;  /**< 容量 */
    size_t  head;      /**< 下一个写入位置 */
} EegRingBuffer;

/** 初始化环形缓冲区（使用外部提供的静态/结构体数组，避免堆分配） */
void eeg_ring_init(EegRingBuffer *rb, double *storage, size_t capacity);

/** 批量写入 len 个采样点，自动回绕覆盖最旧数据 */
void eeg_ring_push(EegRingBuffer *rb, const double *samples, size_t len);

/**
 * @brief 按时间先后顺序提取历史窗口
 *
 * @param rb         环形缓冲区
 * @param delay_end  距离最新写入点的回退偏移（0 表示以最新样本结尾）
 * @param out        输出数组，长度 count
 * @param count      提取点数
 */
void eeg_ring_extract(const EegRingBuffer *rb,
                      size_t delay_end,
                      double *out,
                      size_t count);

/* ============================================================================
 * 快速傅里叶变换 (预计算查表 Radix-2 Cooley-Tukey FFT)
 * ========================================================================== */

/**
 * @brief 实数输入 512 点 FFT，返回复数频谱 (out_re, out_im) 与可选幅值谱 (out_mag)
 *
 * @param input   512 点实数输入（不修改原数组）
 * @param out_re  512 点实部输出（不可为 NULL）
 * @param out_im  512 点虚部输出（不可为 NULL）
 * @param out_mag 512 点幅值输出（若不需要幅值可传 NULL，节省 512 次 sqrt）
 */
void eeg_fft_real_512(const double input[512],
                      double out_re[512],
                      double out_im[512],
                      double out_mag[512]);

/**
 * @brief 实数输入 256 点 FFT，返回复数频谱 (out_re, out_im) 与可选幅值谱 (out_mag)
 */
void eeg_fft_real_256(const double input[256],
                      double out_re[256],
                      double out_im[256],
                      double out_mag[256]);

/**
 * @brief 通用 2 的幂次实数 FFT（支持任意 N = 2^k, N <= 16384）
 *
 * @param input  实数输入，长度 n
 * @param n      FFT 点数（必须为 2 的正整数次幂）
 * @param out_re 实部输出，长度 n
 * @param out_im 虚部输出，长度 n
 * @return EEG_OK 成功，否则返回错误码
 */
EegStatus eeg_fft_real_generic(const double *input,
                               size_t n,
                               double *out_re,
                               double *out_im);

/** 预计算的 512 点海明窗（与原始算法对齐） */
extern const double EEG_WINDOW_HAMMING_512[512];

/** 预计算的 256 点海明窗（与原始相干性算法对齐） */
extern const double EEG_WINDOW_HAMMING_256[256];

/* ============================================================================
 * 统计与选择算法 (O(N) Quickselect)
 * ========================================================================== */

/** 计算均值与样本标准差（分母 N-1） */
void eeg_mean_std(const double *data, size_t len, double *out_mean, double *out_std);

/** 计算均方根 (RMS) */
double eeg_rms(const double *data, size_t len);

/** 计算两路等长信号的皮尔逊相关系数（分母保护避免除零） */
double eeg_pearson_corr(const double *x, const double *y, size_t len);

/**
 * @brief O(N) 快速选择计算中位数（不修改输入数组）
 *        len <= 2048 时完全在栈上完成，零堆内存分配。
 */
double eeg_median(const double *data, size_t len);

/**
 * @brief O(N) 快速选择计算第 k 小元素（0-based，不修改输入数组）
 */
double eeg_kth_smallest(const double *data, size_t len, size_t k);

#ifdef __cplusplus
}
#endif

#endif /* EEG_DSP_H */
