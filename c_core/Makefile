# ==============================================================================
# EEG Algorithm SDK - Makefile (C99 严格零警告构建)
# ==============================================================================

CC      ?= gcc
CFLAGS  := -std=c99 -O3 -fPIC -Wall -Wextra -Werror -Wpedantic -Iinclude
LDFLAGS := -lm

BUILD_DIR := build
SRCS      := src/eeg_dsp.c src/eeg_sqd.c src/eeg_pipeline.c \
             src/eeg_coherence.c src/eeg_sleep.c src/eeg_protocol.c \
             src/eeg_report.c
OBJS      := $(patsubst src/%.c,$(BUILD_DIR)/%.o,$(SRCS))

SHARED_LIB := $(BUILD_DIR)/libeeg_alg.so
STATIC_LIB := $(BUILD_DIR)/libeeg_alg.a
TEST_BIN   := $(BUILD_DIR)/test_c_core

.PHONY: all clean test

all: $(SHARED_LIB) $(STATIC_LIB)

$(BUILD_DIR):
	mkdir -p $(BUILD_DIR)

$(BUILD_DIR)/%.o: src/%.c | $(BUILD_DIR)
	$(CC) $(CFLAGS) -c $< -o $@

$(SHARED_LIB): $(OBJS)
	$(CC) -shared -o $@ $^ $(LDFLAGS)

$(STATIC_LIB): $(OBJS)
	ar rcs $@ $^

test: $(SHARED_LIB)
	$(CC) $(CFLAGS) ../tests/test_c_core.c -L$(BUILD_DIR) -leeg_alg -Wl,-rpath,$(CURDIR)/$(BUILD_DIR) $(LDFLAGS) -o $(TEST_BIN)
	./$(TEST_BIN)

clean:
	rm -rf $(BUILD_DIR)
