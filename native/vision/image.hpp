#pragma once

#include <windows.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <wincodec.h>
#include <wrl/client.h>

#include <cstdint>
#include <filesystem>
#include <stdexcept>
#include <string>
#include <vector>

using Microsoft::WRL::ComPtr;

struct Frame {
    int width = 0;
    int height = 0;
    std::vector<std::uint8_t> bgra;
};

struct WindowUnavailable : std::runtime_error {
    using std::runtime_error::runtime_error;
};

struct CaptureTarget {
    HWND window = nullptr;
    DWORD processId = 0;
    RECT rect{};
    ULONGLONG tick = 0;
};

void check(HRESULT status, const char* operation);
Frame makeFrame(int width, int height);
Frame decodeImage(IWICImagingFactory* factory, const std::filesystem::path& path);
void savePng(IWICImagingFactory* factory, const Frame& frame, const std::filesystem::path& path);
std::string jpegPreview(IWICImagingFactory* factory, const Frame& frame);
enum class ClickResult { blocked, submitted, partial };
ClickResult clickGamePoint(const CaptureTarget& target, int x, int y);

class Capture {
public:
    explicit Capture(std::string backend) : backend_(std::move(backend)) {}
    Frame window(std::string& actual, CaptureTarget* target);

private:
    void initialize(HMONITOR monitor);
    Frame duplicate(const RECT& rect, HMONITOR monitor);
    void reset();

    std::string backend_;
    HMONITOR monitor_ = nullptr;
    RECT outputRect_{};
    ComPtr<ID3D11Device> device_;
    ComPtr<ID3D11DeviceContext> context_;
    ComPtr<IDXGIOutputDuplication> duplication_;
    ComPtr<ID3D11Texture2D> staging_;
    int stagingWidth_ = 0;
    int stagingHeight_ = 0;
    ULONGLONG retryAfter_ = 0;
};
