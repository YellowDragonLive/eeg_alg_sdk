/**
 * @file eeg_types.h
 * @brief 脑电信号处理 SDK 公共数据结构、常量与状态码定义（含双层分级 SQI）
 */

#ifndef EEG_TYPES_H
#define EEG_TYPES_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* ============================================================================
 * 基础信号与算法常量
 * ========================================================================== */

#define EEG_SAMPLE_RATE          250     /**< 默认采样率 (Hz) */
#define EEG_NUM_CHANNELS         2       /**< 通道数：0=AF7(左), 1=AF8(右) */
#define EEG_FFT_WIN              512     /**< 实时频谱分析滑动窗长（约 2.048 秒） */
#define EEG_FFT_STEP             125     /**< 实时算法计算步长（0.5 秒 = 125 点） */
#define EEG_BLE_PACKET_LEN       29      /**< 标准蓝牙单包采样点数 */
#define EEG_SLEEP_PACKET_LEN     16      /**< 睡眠检测模式单包采样点数 */
#define EEG_COH_NFFT             256     /**< 相干性 Welch 分段 FFT 长度 */
#define EEG_COH_NOVERLAP         128     /**< 相干性 Welch 分段重叠点数（50% 重叠） */
#define EEG_COH_SPEC_LEN         (EEG_COH_NFFT / 2 + 1) /**< 单边相干谱长度 = 129 */
#define EEG_NUM_BANDS            10      /**< 频段划分总数 */
#define EEG_MAX_BLE_FRAME_POINTS 50      /**< 单帧蓝牙数据包最大采样组数 */

#define EEG_PI                   3.14159265358979323846
#define EEG_TWO_PI               6.28318530717958647692
#define EEG_HAMMING_CORR         1.586   /**< 海明窗幅度恢复系数 */

/* ============================================================================
 * 返回状态码
 * ========================================================================== */

typedef enum {
    EEG_OK                =  0,  /**< 执行成功 */
    EEG_ERR_NULL_PTR      = -1,  /**< 空指针参数 */
    EEG_ERR_INVALID_ARG   = -2,  /**< 参数非法 */
    EEG_ERR_NO_MEMORY     = -3,  /**< 内存分配失败 */
    EEG_ERR_NOT_FOUND     = -4,  /**< 目标不存在 */
    EEG_ERR_CAPACITY_FULL = -5   /**< 容量已满 */
} EegStatus;

/* ============================================================================
 * 分层信号质量标志 (SQD / SQI)
 * ========================================================================== */

typedef enum {
    EEG_SQD_OK             = 0,  /**< 信号正常 */
    EEG_SQD_LEAD_OFF       = 1,  /**< 第 1 层：电极脱落 / 双向满量程饱和 (|x| >= 200 mV) */
    EEG_SQD_INTERF_25HZ    = 2,  /**< 第 2 层：25 Hz 窄带干扰 */
    EEG_SQD_INTERF_50HZ    = 3,  /**< 第 2 层：50 Hz 工频干扰 */
    EEG_SQD_SPIKE_JUMP     = 4,  /**< 第 2 层：全窗剧烈跳变 (|Δx| > 1000 uV) */
    EEG_SQD_FLATLINE       = 5,  /**< 第 1 层：信号呈直线 / 死电极 */
    EEG_SQD_HIGH_AMP       = 6,  /**< 第 2 层：带通高幅伪迹 / 电极虚接松动 (bp_mad > 220 uV) */
    EEG_SQD_DC_OFFSET      = 7,  /**< 第 1 层：超高直流偏置 */
    EEG_SQD_NAN_METRIC     = 11, /**< 指标计算出现 NaN */
    EEG_SQD_INF_METRIC     = 12  /**< 指标计算出现 Inf */
} EegSqdFlag;

/** 单通道分层信号质量详细报告（硬件接触层 + 生理伪迹层 + 0~100 连续分） */
typedef struct {
    int    contact_flag;     /**< 第 1 层接触标志：0=正常, 1=脱落饱和, 5=直线死电极 */
    int    artifact_flag;    /**< 第 2 层伪迹标志：0=正常, 2=25Hz, 3=50Hz, 4=跳变, 6=高幅伪迹 */
    int    overall_flag;     /**< 综合主状态码 (EegSqdFlag) */
    double sqi_score;        /**< 0.0 ~ 100.0 连续信号质量指数 */
    double bp_mad;           /**< 带通稳健幅值 1.4826 * MAD (uV) */
    double abs_max;          /**< 全窗最大绝对幅值 (uV) */
    double max_diff;         /**< 全窗最大相邻采样跳变 (uV) */
    double hf_emg_ratio;     /**< 55~100Hz 高频肌电与 1~45Hz 脑电能量比 */
} EegSqiDetail;

/* ============================================================================
 * 10 频段索引与窗函数类型
 * ========================================================================== */

typedef enum {
    EEG_BAND_DELTA       = 0,
    EEG_BAND_THETA       = 1,
    EEG_BAND_ALPHA       = 2,
    EEG_BAND_LOW_ALPHA   = 3,
    EEG_BAND_HIGH_ALPHA  = 4,
    EEG_BAND_SMR         = 5,
    EEG_BAND_BETA        = 6,
    EEG_BAND_HIGH_BETA   = 7,
    EEG_BAND_GAMMA       = 8,
    EEG_BAND_AC_BETA     = 9
} EegBandIndex;

typedef enum {
    EEG_WIN_HAMMING = 0,
    EEG_WIN_HANN    = 1,
    EEG_WIN_RECT    = 2
} EegWindowType;

/* ============================================================================
 * 输出数据结构
 * ========================================================================== */

typedef struct {
    double alpha_relative;
    double beta_relative;
    double theta_relative;
    double delta_relative;
    double gamma_relative;
    double alpha_absolute;
    double beta_absolute;
    double theta_absolute;
    double delta_absolute;
    double gamma_absolute;
} EegBandEnergy;

/** 实时脑电算法综合输出指标（含双通道 0~100 分层 SQI） */
typedef struct {
    double mindfulness;
    double focus;
    double emotion;
    double stress;
    double fatigue;
    double relax;
    double correlation;
    EegBandEnergy energy;
    double power_relative[EEG_NUM_BANDS][EEG_NUM_CHANNELS];
    double power_absolute[EEG_NUM_BANDS][EEG_NUM_CHANNELS];
    int    is_valid;
    int    sqd_valid;
    int    sqd[EEG_NUM_CHANNELS];        /**< 左右通道综合质量码 (EegSqdFlag) */
    int    poor_signal;                  /**< 大幅伪迹标志 */
    double sqi_score[EEG_NUM_CHANNELS];  /**< 左右通道连续信号质量分 (0~100) */
    int    contact_ok[EEG_NUM_CHANNELS]; /**< 第 1 层硬件接触是否正常 (1=正常, 0=异常) */
} EegResult;

typedef struct {
    double delta;
    double theta;
    double alpha;
    double beta;
    double gamma;
} EegCoherenceBands;

typedef struct {
    uint32_t frame_ok;
    int      frame_index;
    size_t   group_count;
    double   af7_data[EEG_MAX_BLE_FRAME_POINTS];
    int      af7_leadoff[EEG_MAX_BLE_FRAME_POINTS];
    double   af8_data[EEG_MAX_BLE_FRAME_POINTS];
    int      af8_leadoff[EEG_MAX_BLE_FRAME_POINTS];
    int      has_4sec_flag;
    int      time_flag_pos;
    int64_t  time_counter;
} EegBleFrame;

typedef struct {
    int    stability;
    double potential;
    double percent;
    int    score;
} EegMindfulnessScore;

typedef struct {
    double mean;
    double max;
    int    rank;
} EegFocusSummary;

#ifdef __cplusplus
}
#endif

#endif /* EEG_TYPES_H */
