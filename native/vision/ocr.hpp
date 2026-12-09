#pragma once

#include "image.hpp"
#include <onnxruntime_cxx_api.h>

#include <memory>

struct Region {
    int left;
    int top;
    int right;
    int bottom;
    bool minimumChannel = false;
};

struct Text {
    std::string value;
    float confidence = 0;
};

struct OcrTimings {
    double preprocess = 0;
    double inference = 0;
    double postprocess = 0;
};

class Ocr {
public:
    Ocr(const std::filesystem::path& models, const std::string& requested, bool fallback, int device,
        const std::filesystem::path& profile);
    ~Ocr();

    Ocr(const Ocr&) = delete;
    Ocr& operator=(const Ocr&) = delete;

    std::vector<Text> recognize(const Frame& frame, const std::vector<Region>& regions, OcrTimings& timings);
    const std::string& provider() const { return provider_; }
    const std::string& fallbackNotice() const { return fallbackNotice_; }

private:
    void open(const std::filesystem::path& model, const std::string& provider, int device, const std::filesystem::path& profile);

    HMODULE library_ = nullptr;
    std::unique_ptr<Ort::Env> env_;
    std::unique_ptr<Ort::Session> session_;
    std::vector<std::string> keys_;
    std::string provider_;
    std::string fallbackNotice_;
    std::string input_;
    std::string output_;
    bool profiling_ = false;
};
