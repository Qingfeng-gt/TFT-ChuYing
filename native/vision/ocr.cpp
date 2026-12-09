#include "ocr.hpp"

#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <fstream>
#include <iostream>

namespace {

using Clock = std::chrono::steady_clock;
constexpr int HEIGHT = 48;
constexpr int WIDTH = 320;

double elapsed(Clock::time_point start) {
    return std::chrono::duration<double, std::milli>(Clock::now() - start).count();
}

HMODULE loadRuntime() {
    wchar_t buffer[32768];
    const DWORD length = GetModuleFileNameW(nullptr, buffer, static_cast<DWORD>(std::size(buffer)));
    if (!length || length >= std::size(buffer)) throw std::runtime_error("无法定位 tft-vision.exe");
    const auto file = std::filesystem::path(std::wstring(buffer, length)).parent_path() / L"onnxruntime.dll";
    const auto handle = LoadLibraryExW(file.c_str(), nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
    if (!handle) throw std::runtime_error("无法加载识别程序同目录的 onnxruntime.dll 或其依赖 (" + std::to_string(GetLastError()) + ")");
    return handle;
}

template<class Function>
Function symbol(HMODULE library, const char* name) {
    const auto value = GetProcAddress(library, name);
    if (!value) throw std::runtime_error(std::string("ONNX Runtime 缺少导出: ") + name);
    return reinterpret_cast<Function>(value);
}

void copyRegion(const Frame& frame, const Region& region, float* destination) {
    if (region.left < 0 || region.top < 0 || region.right > frame.width || region.bottom > frame.height ||
        region.left >= region.right || region.top >= region.bottom) throw std::runtime_error("OCR ROI 坐标无效");
    const int sourceWidth = region.right - region.left;
    const int sourceHeight = region.bottom - region.top;
    const int outputWidth = std::min(WIDTH, std::max(1, (sourceWidth * HEIGHT + sourceHeight - 1) / sourceHeight));
    for (int row = 0; row < HEIGHT; ++row) {
        const auto sourceY = std::clamp((row + 0.5) * sourceHeight / HEIGHT - 0.5, 0.0, sourceHeight - 1.0);
        const int top = static_cast<int>(sourceY), bottom = std::min(top + 1, sourceHeight - 1);
        const float dy = static_cast<float>(sourceY - top);
        for (int col = 0; col < outputWidth; ++col) {
            const auto sourceX = std::clamp((col + 0.5) * sourceWidth / outputWidth - 0.5, 0.0, sourceWidth - 1.0);
            const int left = static_cast<int>(sourceX), right = std::min(left + 1, sourceWidth - 1);
            const float dx = static_cast<float>(sourceX - left);
            const auto pixel = [&](int y, int x, int channel) {
                const auto index = (static_cast<std::size_t>(region.top + y) * frame.width + region.left + x) * 4;
                if (region.minimumChannel) return std::min({frame.bgra[index], frame.bgra[index + 1], frame.bgra[index + 2]});
                return frame.bgra[index + channel];
            };
            for (int channel = 0; channel < 3; ++channel) {
                const float upper = pixel(top, left, channel) * (1 - dx) + pixel(top, right, channel) * dx;
                const float lower = pixel(bottom, left, channel) * (1 - dx) + pixel(bottom, right, channel) * dx;
                destination[(channel * HEIGHT + row) * WIDTH + col] = (upper * (1 - dy) + lower * dy) / 127.5f - 1.0f;
            }
        }
    }
}

}

Ocr::Ocr(const std::filesystem::path& models, const std::string& requested, bool fallback, int device,
         const std::filesystem::path& profile) {
    std::ifstream dictionary(models / L"ppocr_keys_v1.txt", std::ios::binary);
    if (!dictionary) throw std::runtime_error("模型目录缺少 ppocr_keys_v1.txt");
    keys_.emplace_back();
    std::string key;
    while (std::getline(dictionary, key)) {
        if (!key.empty() && key.back() == '\r') key.pop_back();
        if (key.empty() || key.size() > 16 || keys_.size() >= 6624) throw std::runtime_error("PP-OCR 字符表格式不匹配");
        keys_.push_back(key);
    }
    keys_.push_back(" ");
    if (keys_.size() != 6625) throw std::runtime_error("PP-OCR 字符表应包含 6623 个字符");
    const auto model = models / L"ch_PP-OCRv4_rec_infer.onnx";
    if (!std::filesystem::is_regular_file(model)) throw std::runtime_error("模型目录缺少 ch_PP-OCRv4_rec_infer.onnx");
    library_ = loadRuntime();
    const auto getApiBase = symbol<decltype(&OrtGetApiBase)>(library_, "OrtGetApiBase");
    const auto api = getApiBase()->GetApi(ORT_API_VERSION);
    if (!api) throw std::runtime_error("ONNX Runtime DLL 版本低于构建所用 SDK");
    Ort::InitApi(api);
    env_ = std::make_unique<Ort::Env>(ORT_LOGGING_LEVEL_ERROR, "tft-vision");
    const auto installed = Ort::GetAvailableProviders();
    const auto has = [&](const char* name) { return std::find(installed.begin(), installed.end(), name) != installed.end(); };
    std::vector<std::string> candidates;
    if (requested == "auto") {
        if (has("CUDAExecutionProvider")) candidates.emplace_back("cuda");
        if (has("DmlExecutionProvider")) candidates.emplace_back("directml");
        if (candidates.empty() || fallback) candidates.emplace_back("cpu");
    } else {
        candidates.push_back(requested);
        if (requested != "cpu" && fallback) candidates.emplace_back("cpu");
    }

    std::string failures;
    for (const auto& candidate : candidates) {
        try {
            if (candidate == "cuda" && !has("CUDAExecutionProvider")) throw std::runtime_error("当前 ORT 包不含 CUDA EP");
            if (candidate == "directml" && !has("DmlExecutionProvider")) throw std::runtime_error("当前 ORT 包不含 DirectML EP");
            open(model, candidate, device, profile);
            auto input = makeFrame(96, 32);
            OcrTimings timings;
            recognize(input, {{0, 0, 96, 32}}, timings);
            provider_ = candidate;
            if (!failures.empty()) fallbackNotice_ = "已回退至 " + provider_ + ": " + failures;
            return;
        } catch (const std::exception& error) {
            session_.reset();
            if (!failures.empty()) failures += "; ";
            failures += candidate + ": " + error.what();
        }
    }
    throw std::runtime_error("推理会话初始化失败：" + failures);
}

Ocr::~Ocr() {
    if (profiling_ && session_) {
        try {
            Ort::AllocatorWithDefaultOptions allocator;
            const auto path = session_->EndProfilingAllocated(allocator);
            std::cerr << "ORT profile: " << path.get() << '\n';
        } catch (const std::exception&) {}
    }
}

void Ocr::open(const std::filesystem::path& model, const std::string& provider, int device, const std::filesystem::path& profile) {
    Ort::SessionOptions options;
    options.SetIntraOpNumThreads(3).SetGraphOptimizationLevel(GraphOptimizationLevel::ORT_ENABLE_EXTENDED);
    if (provider == "directml") {
        options.DisableMemPattern().SetExecutionMode(ExecutionMode::ORT_SEQUENTIAL);
        using AppendDml = OrtStatus*(ORT_API_CALL*)(OrtSessionOptions*, int);
        const auto append = symbol<AppendDml>(library_, "OrtSessionOptionsAppendExecutionProvider_DML");
        Ort::ThrowOnError(append(options, device));
    } else if (provider == "cuda") {
        OrtCUDAProviderOptions cuda;
        cuda.device_id = device;
        options.AppendExecutionProvider_CUDA(cuda);
    }
    profiling_ = !profile.empty();
    if (profiling_) options.EnableProfiling(profile.c_str());
    session_ = std::make_unique<Ort::Session>(*env_, model.c_str(), options);
    Ort::AllocatorWithDefaultOptions allocator;
    if (session_->GetInputCount() != 1 || session_->GetOutputCount() != 1) throw std::runtime_error("不支持该 OCR 模型结构");
    input_ = session_->GetInputNameAllocated(0, allocator).get();
    output_ = session_->GetOutputNameAllocated(0, allocator).get();
}

std::vector<Text> Ocr::recognize(const Frame& frame, const std::vector<Region>& regions, OcrTimings& timings) {
    if (regions.empty() || regions.size() > 24) throw std::runtime_error("OCR ROI 数量无效");
    const auto before = Clock::now();
    constexpr std::size_t imageSize = 3 * HEIGHT * WIDTH;
    std::vector<float> image(regions.size() * imageSize);
    for (std::size_t index = 0; index < regions.size(); ++index) copyRegion(frame, regions[index], image.data() + index * imageSize);
    const std::array<int64_t, 4> shape{static_cast<int64_t>(regions.size()), 3, HEIGHT, WIDTH};
    const auto memory = Ort::MemoryInfo::CreateCpu(OrtArenaAllocator, OrtMemTypeDefault);
    auto tensor = Ort::Value::CreateTensor<float>(memory, image.data(), image.size(), shape.data(), shape.size());
    timings.preprocess = elapsed(before);
    const auto inference = Clock::now();
    const char* inputName = input_.c_str();
    const char* outputName = output_.c_str();
    const auto outputs = session_->Run(Ort::RunOptions{nullptr}, &inputName, &tensor, 1, &outputName, 1);
    timings.inference = elapsed(inference);
    const auto decode = Clock::now();
    const auto& result = outputs.front();
    const auto info = result.GetTensorTypeAndShapeInfo();
    const auto dimensions = info.GetShape();
    if (info.GetElementType() != ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT || dimensions.size() != 3 ||
        dimensions[0] != shape[0] || dimensions[1] <= 0 || dimensions[1] > 512 || dimensions[2] != static_cast<int64_t>(keys_.size())) {
        throw std::runtime_error("PP-OCR 输出形状与字符表不匹配");
    }
    const auto steps = static_cast<std::size_t>(dimensions[1]);
    const float* values = result.GetTensorData<float>();
    std::vector<Text> replies(regions.size());
    for (std::size_t index = 0; index < regions.size(); ++index) {
        std::size_t previous = 0;
        auto& text = replies[index];
        float score = 1;
        for (std::size_t step = 0; step < steps; ++step) {
            const auto start = values + (index * steps + step) * keys_.size();
            const auto maximum = std::max_element(start, start + keys_.size());
            const auto token = static_cast<std::size_t>(maximum - start);
            if (token && token != previous) {
                text.value += keys_[token];
                score = std::min(score, std::clamp(*maximum, 0.0f, 1.0f));
            }
            previous = token;
        }
        text.confidence = text.value.empty() ? 0.0f : score;
    }
    timings.postprocess = elapsed(decode);
    return replies;
}
