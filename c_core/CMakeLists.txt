cmake_minimum_required(VERSION 3.12)
project(eeg_alg_sdk LANGUAGES C)

set(CMAKE_C_STANDARD 99)
set(CMAKE_C_STANDARD_REQUIRED ON)

set(EEG_SOURCES
    src/eeg_dsp.c
    src/eeg_sqd.c
    src/eeg_pipeline.c
    src/eeg_coherence.c
    src/eeg_sleep.c
    src/eeg_protocol.c
    src/eeg_report.c
)

add_library(eeg_alg SHARED ${EEG_SOURCES})
add_library(eeg_alg_static STATIC ${EEG_SOURCES})

foreach(target eeg_alg eeg_alg_static)
    target_include_directories(${target} PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}/include)
    if(MSVC)
        target_compile_options(${target} PRIVATE /W4 /O2)
    else()
        target_compile_options(${target} PRIVATE -O3 -Wall -Wextra -Werror -Wpedantic)
        target_link_libraries(${target} PUBLIC m)
    endif()
endforeach()
