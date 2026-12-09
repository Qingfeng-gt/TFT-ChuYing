#include "image.hpp"

#include <wincrypt.h>

#include <algorithm>
#include <cstring>
#include <iomanip>
#include <sstream>

namespace {

bool isGameWindow(HWND hwnd) {
    if (!hwnd || !IsWindowVisible(hwnd) || IsIconic(hwnd)) return false;
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    const auto process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return false;
    wchar_t path[32768];
    DWORD size = static_cast<DWORD>(std::size(path));
    const BOOL found = QueryFullProcessImageNameW(process, 0, path, &size);
    CloseHandle(process);
    if (!found) return false;
    return _wcsicmp(std::filesystem::path(std::wstring(path, size)).filename().c_str(),
                   L"TFTTencentClient-Win64-Shipping.exe") == 0;
}

RECT clientRect(HWND hwnd) {
    RECT rect{};
    POINT origin{};
    if (!GetClientRect(hwnd, &rect) || !ClientToScreen(hwnd, &origin)) throw WindowUnavailable("无法读取 TFT 客户区");
    OffsetRect(&rect, origin.x, origin.y);
    return rect;
}

Frame gdiCapture(const RECT& rect) {
    Frame frame = makeFrame(rect.right - rect.left, rect.bottom - rect.top);
    const auto screen = GetDC(nullptr);
    if (!screen) throw WindowUnavailable("无法读取桌面设备");
    const auto destination = CreateCompatibleDC(screen);
    BITMAPINFO info{};
    info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    info.bmiHeader.biWidth = frame.width;
    info.bmiHeader.biHeight = -frame.height;
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    info.bmiHeader.biCompression = BI_RGB;
    void* pixels = nullptr;
    const auto bitmap = CreateDIBSection(screen, &info, DIB_RGB_COLORS, &pixels, nullptr, 0);
    const auto previous = destination && bitmap ? SelectObject(destination, bitmap) : nullptr;
    const bool success = previous && previous != HGDI_ERROR && pixels &&
        BitBlt(destination, 0, 0, frame.width, frame.height, screen, rect.left, rect.top, SRCCOPY | CAPTUREBLT) && GdiFlush();
    if (success) std::memcpy(frame.bgra.data(), pixels, frame.bgra.size());
    if (previous && previous != HGDI_ERROR) SelectObject(destination, previous);
    if (bitmap) DeleteObject(bitmap);
    if (destination) DeleteDC(destination);
    ReleaseDC(nullptr, screen);
    if (!success) throw WindowUnavailable("GDI 截图失败");
    return frame;
}

}

void check(HRESULT status, const char* operation) {
    if (FAILED(status)) {
        std::ostringstream message;
        message << operation << " (0x" << std::hex << static_cast<std::uint32_t>(status) << ')';
        throw std::runtime_error(message.str());
    }
}

Frame makeFrame(int width, int height) {
    if (width <= 0 || height <= 0 || width > 8192 || height > 8192 ||
        static_cast<std::int64_t>(width) * height > 32 * 1024 * 1024) {
        throw std::runtime_error("不支持该图像尺寸");
    }
    return {width, height, std::vector<std::uint8_t>(static_cast<std::size_t>(width) * height * 4)};
}

Frame decodeImage(IWICImagingFactory* factory, const std::filesystem::path& path) {
    ComPtr<IWICBitmapDecoder> decoder;
    check(factory->CreateDecoderFromFilename(path.c_str(), nullptr, GENERIC_READ, WICDecodeMetadataCacheOnDemand, &decoder), "图片解码失败");
    ComPtr<IWICBitmapFrameDecode> first;
    check(decoder->GetFrame(0, &first), "读取图片帧失败");
    UINT width = 0, height = 0;
    check(first->GetSize(&width, &height), "读取图片尺寸失败");
    auto frame = makeFrame(static_cast<int>(width), static_cast<int>(height));
    ComPtr<IWICFormatConverter> converter;
    check(factory->CreateFormatConverter(&converter), "CreateFormatConverter");
    check(converter->Initialize(first.Get(), GUID_WICPixelFormat32bppBGRA, WICBitmapDitherTypeNone, nullptr, 0,
                                WICBitmapPaletteTypeCustom), "转换图片颜色格式失败");
    check(converter->CopyPixels(nullptr, width * 4, static_cast<UINT>(frame.bgra.size()), frame.bgra.data()), "读取图片像素失败");
    return frame;
}

void savePng(IWICImagingFactory* factory, const Frame& frame, const std::filesystem::path& path) {
    ComPtr<IWICBitmap> bitmap;
    check(factory->CreateBitmapFromMemory(frame.width, frame.height, GUID_WICPixelFormat32bppBGR,
          frame.width * 4, static_cast<UINT>(frame.bgra.size()), const_cast<BYTE*>(frame.bgra.data()), &bitmap), "截图位图");
    ComPtr<IWICStream> stream;
    check(factory->CreateStream(&stream), "PNG 文件流");
    check(stream->InitializeFromFilename(path.c_str(), GENERIC_WRITE), "打开 PNG 文件");
    ComPtr<IWICBitmapEncoder> encoder;
    check(factory->CreateEncoder(GUID_ContainerFormatPng, nullptr, &encoder), "PNG 编码器");
    check(encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache), "初始化 PNG 编码器");
    ComPtr<IWICBitmapFrameEncode> encoded;
    check(encoder->CreateNewFrame(&encoded, nullptr), "PNG 帧");
    check(encoded->Initialize(nullptr), "初始化 PNG 帧");
    check(encoded->SetSize(frame.width, frame.height), "PNG 尺寸");
    WICPixelFormatGUID format = GUID_WICPixelFormat24bppBGR;
    check(encoded->SetPixelFormat(&format), "PNG 颜色格式");
    if (!IsEqualGUID(format, GUID_WICPixelFormat24bppBGR) && !IsEqualGUID(format, GUID_WICPixelFormat24bppRGB)) {
        throw std::runtime_error("PNG 编码器不支持无损 RGB 保存");
    }
    ComPtr<IWICFormatConverter> converter;
    check(factory->CreateFormatConverter(&converter), "PNG 颜色转换器");
    check(converter->Initialize(bitmap.Get(), format, WICBitmapDitherTypeNone,
                                nullptr, 0, WICBitmapPaletteTypeCustom), "PNG 颜色转换");
    check(encoded->WriteSource(converter.Get(), nullptr), "写入 PNG 帧");
    check(encoded->Commit(), "提交 PNG 帧");
    check(encoder->Commit(), "提交 PNG");
}

std::string jpegPreview(IWICImagingFactory* factory, const Frame& frame) {
    const UINT width = static_cast<UINT>(std::min(frame.width, 576));
    const UINT height = static_cast<UINT>(std::max(1, frame.height * static_cast<int>(width) / frame.width));
    ComPtr<IWICBitmap> bitmap;
    check(factory->CreateBitmapFromMemory(frame.width, frame.height, GUID_WICPixelFormat32bppBGR,
          frame.width * 4, static_cast<UINT>(frame.bgra.size()), const_cast<BYTE*>(frame.bgra.data()), &bitmap), "预览位图");
    ComPtr<IWICBitmapScaler> scale;
    check(factory->CreateBitmapScaler(&scale), "预览缩放");
    check(scale->Initialize(bitmap.Get(), width, height, WICBitmapInterpolationModeFant), "预览尺寸");
    ComPtr<IWICFormatConverter> converter;
    check(factory->CreateFormatConverter(&converter), "预览颜色");
    check(converter->Initialize(scale.Get(), GUID_WICPixelFormat24bppBGR, WICBitmapDitherTypeNone,
                                nullptr, 0, WICBitmapPaletteTypeCustom), "预览颜色转换");
    ComPtr<IStream> stream;
    check(CreateStreamOnHGlobal(nullptr, TRUE, &stream), "预览流");
    ComPtr<IWICBitmapEncoder> encoder;
    check(factory->CreateEncoder(GUID_ContainerFormatJpeg, nullptr, &encoder), "JPEG 编码器");
    check(encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache), "JPEG 编码流");
    ComPtr<IWICBitmapFrameEncode> encoded;
    check(encoder->CreateNewFrame(&encoded, nullptr), "JPEG 帧");
    check(encoded->Initialize(nullptr), "初始化 JPEG 帧");
    check(encoded->SetSize(width, height), "JPEG 尺寸");
    WICPixelFormatGUID format = GUID_WICPixelFormat24bppBGR;
    check(encoded->SetPixelFormat(&format), "JPEG 颜色格式");
    check(encoded->WriteSource(converter.Get(), nullptr), "写入 JPEG 帧");
    check(encoded->Commit(), "提交 JPEG 帧");
    check(encoder->Commit(), "提交 JPEG");
    STATSTG info{};
    check(stream->Stat(&info, STATFLAG_NONAME), "JPEG 大小");
    if (info.cbSize.QuadPart > 120 * 1024) return {};
    std::vector<BYTE> jpeg(static_cast<std::size_t>(info.cbSize.QuadPart));
    check(stream->Seek({}, STREAM_SEEK_SET, nullptr), "重绕 JPEG");
    ULONG count = 0;
    check(stream->Read(jpeg.data(), static_cast<ULONG>(jpeg.size()), &count), "读取 JPEG");
    DWORD encodedSize = 0;
    const DWORD flags = CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF;
    if (!CryptBinaryToStringA(jpeg.data(), count, flags, nullptr, &encodedSize)) return {};
    std::string base64(encodedSize, '\0');
    if (!CryptBinaryToStringA(jpeg.data(), count, flags, base64.data(), &encodedSize)) return {};
    base64.resize(encodedSize);
    return base64;
}

void Capture::reset() {
    staging_.Reset();
    duplication_.Reset();
    context_.Reset();
    device_.Reset();
    stagingWidth_ = stagingHeight_ = 0;
    monitor_ = nullptr;
}

void Capture::initialize(HMONITOR monitor) {
    reset();
    ComPtr<IDXGIFactory1> factory;
    check(CreateDXGIFactory1(IID_PPV_ARGS(&factory)), "CreateDXGIFactory1");
    ComPtr<IDXGIAdapter1> adapter;
    for (UINT index = 0; factory->EnumAdapters1(index, &adapter) == S_OK; ++index, adapter.Reset()) {
        ComPtr<IDXGIOutput> output;
        for (UINT outputIndex = 0; adapter->EnumOutputs(outputIndex, &output) == S_OK; ++outputIndex, output.Reset()) {
            DXGI_OUTPUT_DESC desc{};
            check(output->GetDesc(&desc), "DXGI output description");
            if (desc.Monitor != monitor) continue;
            if (desc.Rotation != DXGI_MODE_ROTATION_IDENTITY) throw std::runtime_error("DXGI 暂不支持旋转的显示输出");
            ComPtr<IDXGIOutput1> output1;
            check(output.As(&output1), "IDXGIOutput1");
            check(D3D11CreateDevice(adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                                   nullptr, 0, D3D11_SDK_VERSION, &device_, nullptr, &context_), "D3D11CreateDevice");
            check(output1->DuplicateOutput(device_.Get(), &duplication_), "DuplicateOutput");
            outputRect_ = desc.DesktopCoordinates;
            monitor_ = monitor;
            return;
        }
    }
    throw std::runtime_error("未找到 DXGI 显示输出");
}

Frame Capture::duplicate(const RECT& rect, HMONITOR monitor) {
    if (!duplication_ || monitor_ != monitor) initialize(monitor);
    if (rect.left < outputRect_.left || rect.top < outputRect_.top ||
        rect.right > outputRect_.right || rect.bottom > outputRect_.bottom) {
        throw WindowUnavailable("窗口必须完整位于同一显示器中");
    }
    DXGI_OUTDUPL_FRAME_INFO info{};
    ComPtr<IDXGIResource> resource;
    const HRESULT acquired = duplication_->AcquireNextFrame(180, &info, &resource);
    if (acquired == DXGI_ERROR_WAIT_TIMEOUT) throw WindowUnavailable("等待新的桌面帧");
    check(acquired, "AcquireNextFrame");
    struct ReleaseFrame {
        IDXGIOutputDuplication* value;
        ~ReleaseFrame() { value->ReleaseFrame(); }
    } release{duplication_.Get()};
    if (info.ProtectedContentMaskedOut) throw WindowUnavailable("显示输出包含受保护内容");
    if (!info.LastPresentTime.QuadPart) throw WindowUnavailable("等待新的桌面画面（仅鼠标指针更新）");

    auto frame = makeFrame(rect.right - rect.left, rect.bottom - rect.top);
    ComPtr<ID3D11Texture2D> source;
    check(resource.As(&source), "读取 DXGI 桌面纹理");
    D3D11_TEXTURE2D_DESC desc{};
    source->GetDesc(&desc);
    if (desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM) throw std::runtime_error("DXGI 纹理格式不受支持");
    if (!staging_ || frame.width != stagingWidth_ || frame.height != stagingHeight_) {
        staging_.Reset();
        D3D11_TEXTURE2D_DESC staging{};
        staging.Width = frame.width;
        staging.Height = frame.height;
        staging.MipLevels = staging.ArraySize = staging.SampleDesc.Count = 1;
        staging.Format = desc.Format;
        staging.Usage = D3D11_USAGE_STAGING;
        staging.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        check(device_->CreateTexture2D(&staging, nullptr, &staging_), "CreateTexture2D staging");
        stagingWidth_ = frame.width;
        stagingHeight_ = frame.height;
    }
    D3D11_BOX box{static_cast<UINT>(rect.left - outputRect_.left), static_cast<UINT>(rect.top - outputRect_.top), 0,
                 static_cast<UINT>(rect.right - outputRect_.left), static_cast<UINT>(rect.bottom - outputRect_.top), 1};
    if (box.right > desc.Width || box.bottom > desc.Height) throw WindowUnavailable("显示输出尺寸已变化，等待下一帧");
    context_->CopySubresourceRegion(staging_.Get(), 0, 0, 0, 0, source.Get(), 0, &box);
    D3D11_MAPPED_SUBRESOURCE mapped{};
    check(context_->Map(staging_.Get(), 0, D3D11_MAP_READ, 0, &mapped), "DXGI 下载客户区");
    const auto stride = static_cast<std::size_t>(frame.width) * 4;
    for (int row = 0; row < frame.height; ++row) {
        std::memcpy(frame.bgra.data() + row * stride, static_cast<const BYTE*>(mapped.pData) + row * mapped.RowPitch, stride);
    }
    context_->Unmap(staging_.Get(), 0);
    return frame;
}

Frame Capture::window(std::string& actual, CaptureTarget* target) {
    const HWND hwnd = GetForegroundWindow();
    if (!isGameWindow(hwnd)) throw WindowUnavailable("等待 TFT 窗口位于前台；本工具不会自动切换窗口");
    const RECT rect = clientRect(hwnd);
    const HMONITOR monitor = MonitorFromRect(&rect, MONITOR_DEFAULTTONULL);
    MONITORINFO info{};
    info.cbSize = sizeof(info);
    if (!monitor || !GetMonitorInfoW(monitor, &info) || rect.left < info.rcMonitor.left || rect.top < info.rcMonitor.top ||
        rect.right > info.rcMonitor.right || rect.bottom > info.rcMonitor.bottom) {
        throw WindowUnavailable("请将游戏窗口完整移入同一显示器");
    }
    Frame frame;
    if (backend_ != "gdi" && GetTickCount64() >= retryAfter_) {
        try {
            frame = duplicate(rect, monitor);
            actual = "dxgi";
        } catch (const WindowUnavailable&) {
            throw;
        } catch (const std::runtime_error& error) {
            reset();
            if (backend_ == "dxgi") throw WindowUnavailable(error.what());
            retryAfter_ = GetTickCount64() + 3000;
        }
    }
    if (frame.bgra.empty()) {
        frame = gdiCapture(rect);
        actual = "gdi";
    }
    if (GetForegroundWindow() != hwnd) throw WindowUnavailable("截图期间 TFT 失去前台焦点");
    const RECT after = clientRect(hwnd);
    if (!EqualRect(&rect, &after)) throw WindowUnavailable("截图期间 TFT 客户区已移动或改变大小");
    if (target) {
        DWORD processId = 0;
        GetWindowThreadProcessId(hwnd, &processId);
        if (!processId) throw WindowUnavailable("无法复核 TFT 窗口身份");
        *target = {hwnd, processId, rect, GetTickCount64()};
    }
    return frame;
}

ClickResult clickGamePoint(const CaptureTarget& target, int x, int y) {
    const auto window = target.window;
    DWORD processId = 0;
    GetWindowThreadProcessId(window, &processId);
    if (!window || processId != target.processId || GetTickCount64() - target.tick > 500 || GetForegroundWindow() != window || !isGameWindow(window)) {
        return ClickResult::blocked;
    }
    const auto rect = clientRect(window);
    if (!EqualRect(&target.rect, &rect)) return ClickResult::blocked;
    const POINT point{rect.left + x, rect.top + y};
    if (!PtInRect(&rect, point) || GetAncestor(WindowFromPoint(point), GA_ROOT) != window) return ClickResult::blocked;
    for (const int key : {VK_LBUTTON, VK_RBUTTON, VK_SHIFT, VK_CONTROL, VK_MENU}) {
        if (GetAsyncKeyState(key) & 0x8000) return ClickResult::blocked;
    }
    const int left = GetSystemMetrics(SM_XVIRTUALSCREEN), top = GetSystemMetrics(SM_YVIRTUALSCREEN);
    const int width = GetSystemMetrics(SM_CXVIRTUALSCREEN), height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
    if (width < 2 || height < 2) return ClickResult::blocked;
    INPUT commands[3]{};
    for (auto& command : commands) command.type = INPUT_MOUSE;
    commands[0].mi.dx = static_cast<LONG>((static_cast<std::int64_t>(point.x - left) * 65536 + 32768) / width);
    commands[0].mi.dy = static_cast<LONG>((static_cast<std::int64_t>(point.y - top) * 65536 + 32768) / height);
    commands[0].mi.dwFlags = MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_MOVE;
    commands[1].mi.dwFlags = MOUSEEVENTF_LEFTDOWN;
    commands[2].mi.dwFlags = MOUSEEVENTF_LEFTUP;
    if (GetForegroundWindow() != window) return ClickResult::blocked;
    const auto sent = SendInput(static_cast<UINT>(std::size(commands)), commands, sizeof(INPUT));
    if (sent == 3) return ClickResult::submitted;
    if (sent == 2) {
        SendInput(1, &commands[2], sizeof(INPUT));
        return ClickResult::partial;
    }
    return ClickResult::blocked;
}
