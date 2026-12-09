#include "image.hpp"
#include "ocr.hpp"

#include <json.hpp>
#include <fcntl.h>
#include <io.h>

#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <fstream>
#include <iostream>
#include <optional>
#include <regex>
#include <thread>
#include <unordered_map>

using Json = nlohmann::json;
using Clock = std::chrono::steady_clock;
namespace fs = std::filesystem;

namespace {

constexpr std::size_t MAX_MESSAGE = 256 * 1024;
constexpr float MIN_CONFIDENCE = 0.88f;
constexpr float TEST_CONFIDENCE = 0.92f;
constexpr std::array<int, 5> SHOP_CLICK_X{430, 564, 699, 833, 968};

struct Options {
    fs::path models;
    fs::path profile;
    fs::path outputDir;
    std::string provider = "auto";
    std::string capture = "auto";
    std::optional<int> probeSamples;
    std::optional<int> intervalMs;
    int device = 0;
    bool cpuFallback = false;
    bool authorizedTestInput = false;
};

struct Champion {
    std::string id;
    int cost;
};

struct SlotPoint {
    std::string slot;
    int x;
    int y;
};

struct Context {
    std::string season;
    float minConfidence = MIN_CONFIDENCE;
    std::unordered_map<std::string, Champion> champions;
    std::vector<SlotPoint> board;
    std::vector<SlotPoint> bench;
    std::vector<std::pair<Region, Frame>> emptyBench;
};

double elapsed(Clock::time_point start) {
    return std::chrono::duration<double, std::milli>(Clock::now() - start).count();
}

auto unixMillisecondsNow() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::system_clock::now().time_since_epoch()).count();
}

int integerOption(const std::wstring& value, int min, int max, const char* message) {
    if (value.empty() || value.size() > 4 || value.find_first_not_of(L"0123456789") != std::wstring::npos) {
        throw std::runtime_error(message);
    }
    const int parsed = std::stoi(value);
    if (parsed < min || parsed > max) throw std::runtime_error(message);
    return parsed;
}

Options parseOptions(int count, wchar_t** args) {
    Options options;
    for (int index = 1; index < count; ++index) {
        const std::wstring flag = args[index];
        if (flag == L"--allow-cpu-fallback") {
            options.cpuFallback = true;
            continue;
        }
        if (flag == L"--authorized-test-input") {
            options.authorizedTestInput = true;
            continue;
        }
        if (++index >= count) throw std::runtime_error("命令行参数缺少值");
        const fs::path value(args[index]);
        if (flag == L"--models") options.models = value;
        else if (flag == L"--profile") options.profile = value;
        else if (flag == L"--probe-window") options.probeSamples = integerOption(value.wstring(), 1, 120, "--probe-window 需要 1 到 120 次采样");
        else if (flag == L"--interval-ms") options.intervalMs = integerOption(value.wstring(), 250, 5000, "--interval-ms 需要 250 到 5000 毫秒");
        else if (flag == L"--output-dir" && !value.empty()) options.outputDir = value;
        else if (flag == L"--provider") options.provider = value.string();
        else if (flag == L"--capture") options.capture = value.string();
        else if (flag == L"--device") {
            std::size_t end = 0;
            options.device = std::stoi(value.wstring(), &end);
            if (end != value.wstring().size() || options.device < 0 || options.device > 31) throw std::runtime_error("--device 无效");
        } else throw std::runtime_error("不支持的命令行参数");
    }
    if (options.probeSamples) {
        if (!options.models.empty() || !options.profile.empty() || options.authorizedTestInput || options.cpuFallback ||
            options.provider != "auto" || options.device != 0) throw std::runtime_error("窗口采样不允许推理或游戏输入参数");
    } else {
        if (options.intervalMs || !options.outputDir.empty()) throw std::runtime_error("采样参数需要 --probe-window");
        if (options.models.empty()) throw std::runtime_error("请传入 --models <模型目录>");
    }
    if (options.provider != "auto" && options.provider != "cpu" && options.provider != "directml" && options.provider != "cuda") {
        throw std::runtime_error("--provider 仅支持 auto、cpu、directml、cuda");
    }
    if (options.capture != "auto" && options.capture != "dxgi" && options.capture != "gdi") {
        throw std::runtime_error("--capture 仅支持 auto、dxgi、gdi");
    }
    return options;
}

std::vector<SlotPoint> readPoints(const Json& points) {
    if (!points.is_object() || points.size() > 28) throw std::runtime_error("棋盘点位配置无效");
    std::vector<SlotPoint> result;
    for (const auto& [id, point] : points.items()) {
        const auto x = point.at("x").get<int>();
        const auto y = point.at("y").get<int>();
        if (x < 25 || x > 1255 || y < 120 || y > 719) throw std::runtime_error("棋盘点位越界");
        result.push_back({id, x, y});
    }
    return result;
}

Context parseContext(const Json& params, IWICImagingFactory* factory) {
    Context context;
    context.season = params.value("season", "");
    if (context.season != "S18" && context.season != "S19") throw std::runtime_error("该布局仅支持 S18、S19 标准模式");
    context.minConfidence = params.value("minConfidence", MIN_CONFIDENCE);
    if (!std::isfinite(context.minConfidence) || context.minConfidence < 0.8f || context.minConfidence > 0.99f) {
        throw std::runtime_error("minConfidence 应在 0.80 至 0.99 之间");
    }
    const auto& champions = params.at("champions");
    if (!champions.is_array() || champions.size() > 256) throw std::runtime_error("棋子字典无效");
    for (const auto& value : champions) {
        const int cost = value.at("cost").get<int>();
        if (cost <= 0 || cost > 20) continue;
        context.champions.emplace(value.at("name").get<std::string>(), Champion{value.at("id").get<std::string>(), cost});
    }
    context.board = readPoints(params.value("boardPoints", Json::object()));
    context.bench = readPoints(params.value("benchPoints", Json::object()));
    if (params.contains("benchTemplatesDir") && params.contains("benchRegions")) {
        const auto folder = fs::u8path(params.at("benchTemplatesDir").get<std::string>());
        const auto& regions = params.at("benchRegions");
        for (int slot = 1; slot <= 9; ++slot) {
            const auto key = "SLOT_" + std::to_string(slot);
            const auto& region = regions.at(key);
            const auto& from = region.at("leftTop");
            const auto& to = region.at("rightBottom");
            const Region box{from.at("x"), from.at("y"), to.at("x"), to.at("y")};
            if (box.left < 0 || box.top < 0 || box.right > 1280 || box.bottom > 720 || box.left >= box.right || box.top >= box.bottom) {
                throw std::runtime_error("备战席模板坐标无效");
            }
            const auto path = folder / (key + ".png");
            if (!fs::is_regular_file(path)) {
                context.emptyBench.clear();
                break;
            }
            auto image = decodeImage(factory, path);
            if (image.width != box.right - box.left || image.height != box.bottom - box.top) throw std::runtime_error("备战席模板尺寸不匹配");
            context.emptyBench.emplace_back(box, std::move(image));
        }
    }
    return context;
}

int scaleX(int reference, const Frame& frame) {
    return static_cast<int>(std::lround(reference * frame.width / 1280.0));
}

int scaleY(int reference, const Frame& frame) {
    return static_cast<int>(std::lround(reference * frame.height / 720.0));
}

Region scaleRegion(const Region& ref, const Frame& frame) {
    return {scaleX(ref.left, frame), scaleY(ref.top, frame), scaleX(ref.right, frame), scaleY(ref.bottom, frame), ref.minimumChannel};
}

bool darkFrame(const Frame& frame) {
    for (int row = 1; row < 12; ++row) {
        for (int col = 1; col < 24; ++col) {
            const auto pixel = (static_cast<std::size_t>(frame.height * row / 12) * frame.width + frame.width * col / 24) * 4;
            if (std::max({frame.bgra[pixel], frame.bgra[pixel + 1], frame.bgra[pixel + 2]}) > 12) return false;
        }
    }
    return true;
}

int probeWindow(const Options& options, Capture& capture, IWICImagingFactory* factory) {
    std::ofstream manifest;
    if (!options.outputDir.empty()) {
        if (!fs::create_directory(options.outputDir)) throw std::runtime_error("采样输出必须是尚不存在的目录");
        manifest.open(options.outputDir / "capture.ndjson", std::ios::binary);
        if (!manifest) throw std::runtime_error("无法写入 capture.ndjson");
    }

    const auto interval = std::chrono::milliseconds(options.intervalMs.value_or(1000));
    int successes = 0;
    for (int sample = 1; sample <= *options.probeSamples; ++sample) {
        if (sample > 1) std::this_thread::sleep_for(interval);
        Json record = {{"sample", sample}};
        const auto started = Clock::now();
        try {
            std::string source;
            const auto frame = capture.window(source, nullptr);
            record["captureMs"] = elapsed(started);
            record["capturedAtMs"] = unixMillisecondsNow();
            record["capture"] = source;
            record["geometry"] = {{"width", frame.width}, {"height", frame.height}};
            if (darkFrame(frame)) throw WindowUnavailable("跳过黑屏");
            if (manifest.is_open()) {
                const auto saveStart = Clock::now();
                const auto name = "frame-" + std::to_string(sample) + ".png";
                const auto temp = options.outputDir / (name + ".tmp");
                savePng(factory, frame, temp);
                fs::rename(temp, options.outputDir / name);
                record["file"] = name;
                record["saveMs"] = elapsed(saveStart);
            }
            ++successes;
        } catch (const WindowUnavailable& error) {
            if (!record.contains("captureMs")) record["captureMs"] = elapsed(started);
            record["unavailable"] = error.what();
        }
        const auto line = record.dump();
        if (manifest.is_open() && !(manifest << line << std::endl)) throw std::runtime_error("写入 capture.ndjson 失败");
        std::cout << line << std::endl;
    }
    return successes ? 0 : 2;
}

Json occupiedSlots(const Frame& frame, const std::vector<SlotPoint>& points, int regionTop, int regionBottom) {
    Json slots = Json::object();
    for (const auto& entry : points) {
        const int center = static_cast<int>(std::lround(entry.x + (entry.x - 640) * 0.045));
        const auto roi = scaleRegion({std::max(0, center - 21), std::max(entry.y - 120, regionTop), std::min(1280, center + 21),
                                      std::min(entry.y - 28, regionBottom)}, frame);
        const int minPixels = std::max(16, scaleX(24, frame));
        const int minRows = std::max(1, scaleY(2, frame));
        int matched = 0;
        for (int row = roi.top; row < roi.bottom; ++row) {
            int green = 0;
            for (int col = roi.left; col < roi.right; ++col) {
                const std::size_t pixel = (static_cast<std::size_t>(row) * frame.width + col) * 4;
                if (frame.bgra[pixel] < 60 && frame.bgra[pixel + 1] > 150 && frame.bgra[pixel + 2] < 60) ++green;
            }
            matched = green >= minPixels ? matched + 1 : 0;
            if (matched >= minRows) {
                slots[entry.slot] = {{"status", "occupied"}, {"confidence", 0.8}};
                break;
            }
        }
    }
    return slots;
}

bool matchesEmptyBench(const Frame& frame, const Region& region, const Frame& exemplar) {
    std::size_t sum = 0, samples = 0;
    for (int y = 1; y < exemplar.height - 1; ++y) {
        for (int x = 1; x < exemplar.width - 1; ++x) {
            const int px = region.left + (2 * x + 1) * (region.right - region.left) / (2 * exemplar.width);
            const int py = region.top + (2 * y + 1) * (region.bottom - region.top) / (2 * exemplar.height);
            const auto actual = (static_cast<std::size_t>(py) * frame.width + px) * 4;
            const auto expected = (static_cast<std::size_t>(y) * exemplar.width + x) * 4;
            int difference = 0;
            for (int channel = 0; channel < 3; ++channel) {
                difference = std::max(difference, std::abs(static_cast<int>(frame.bgra[actual + channel]) - exemplar.bgra[expected + channel]));
            }
            if (difference > 42) return false;
            sum += difference;
            ++samples;
        }
    }
    return samples && sum <= samples * 6;
}

Json numberField(int value, float confidence) {
    return {{"status", "known"}, {"value", value}, {"confidence", confidence}};
}

void drawRegions(Frame& frame, const std::vector<Region>& rois) {
    const auto mark = [&](int x, int y) {
        const std::size_t index = (static_cast<std::size_t>(y) * frame.width + x) * 4;
        frame.bgra[index] = 254;
        frame.bgra[index + 1] = 220;
        frame.bgra[index + 2] = 30;
    };
    for (const auto& region : rois) {
        constexpr int edge = 2;
        for (int delta = 0; delta < edge; ++delta) {
            for (int col = region.left; col < region.right; ++col) {
                mark(col, region.top + delta);
                mark(col, region.bottom - 1 - delta);
            }
            for (int row = region.top; row < region.bottom; ++row) {
                mark(region.left + delta, row);
                mark(region.right - 1 - delta, row);
            }
        }
    }
}

Json observe(Ocr& ocr, Capture& capture, IWICImagingFactory* factory, const Context& context, const Json& params, CaptureTarget* target = nullptr) {
    const auto captureStart = Clock::now();
    const bool fromFile = params.contains("imagePath");
    std::string source = "file";
    Frame frame;
    try {
        frame = fromFile ? decodeImage(factory, fs::u8path(params.at("imagePath").get<std::string>())) : capture.window(source, target);
    } catch (const WindowUnavailable& error) {
        return {{"unavailable", error.what()}};
    }
    const auto captured = unixMillisecondsNow();
    const auto captureMs = elapsed(captureStart);
    Json result = {{"provider", ocr.provider()}, {"capture", source}, {"geometry", {{"width", frame.width}, {"height", frame.height}}}};
    if (!fromFile) result["capturedAtMs"] = captured;
    if (!context.season.empty()) result["season"] = context.season;
    const auto preview = [&](const std::vector<Region>& regions) {
        if (!params.value("preview", false)) return;
        drawRegions(frame, regions);
        const auto jpeg = jpegPreview(factory, frame);
        if (!jpeg.empty()) result["preview"] = jpeg;
    };
    if (frame.width < 960 || std::abs(frame.width * 9 - frame.height * 16) > 32 || darkFrame(frame)) {
        if (!fromFile) return {{"unavailable", "画面为空或不是受支持的 16:9 标准布局"}};
        result["notice"] = "图片为空或不是受支持的 16:9 标准布局";
        result["timings"] = {{"captureMs", captureMs}};
        preview({});
        return result;
    }

    enum Reading { Gold, Level, Xp, NormalRound, FirstRound, Phase, Refresh, BuyXp, Choose, Settings, Surrender, ShopName, ShopPrice = ShopName + 5 };
    std::array<Region, ShopPrice + 5> reference{{
        {671, 591, 702, 607, true}, {228, 588, 258, 606}, {307, 589, 348, 606},
        {510, 4, 538, 20}, {548, 4, 575, 20}, {598, 97, 682, 121},
        {238, 675, 276, 694}, {237, 624, 311, 643}, {583, 132, 697, 162}, {315, 120, 366, 148}, {598, 286, 683, 317},
        {370, 695, 466, 713}, {504, 695, 600, 713}, {639, 695, 735, 713}, {773, 695, 869, 713}, {908, 695, 1004, 713},
        {478, 696, 492, 713, true}, {612, 696, 626, 713, true}, {747, 696, 761, 713, true},
        {881, 696, 895, 713, true}, {1016, 696, 1030, 713, true},
    }};
    if (context.season == "S19") reference[Choose] = {582, 120, 698, 150};
    std::vector<Region> regions;
    for (const auto& referenceRegion : reference) regions.push_back(scaleRegion(referenceRegion, frame));
    OcrTimings timings;
    auto readings = ocr.recognize(frame, regions, timings);
    const auto parsing = Clock::now();
    for (auto& reading : readings) reading.value.erase(std::remove(reading.value.begin(), reading.value.end(), ' '), reading.value.end());
    if (fromFile && params.value("ocrText", false)) {
        const auto raw = [&](std::size_t index) {
            return Json{{"text", readings[index].value}, {"confidence", readings[index].confidence}};
        };
        result["ocrText"] = {{"round", raw(NormalRound)}, {"firstRound", raw(FirstRound)},
                             {"phase", raw(Phase)}, {"modal", raw(Choose)}};
        for (std::size_t slot = 0; slot < SHOP_CLICK_X.size(); ++slot) {
            result["ocrText"]["shop"].push_back({{"name", raw(ShopName + slot)}, {"price", raw(ShopPrice + slot)}});
        }
    }

    static const std::regex gold(R"(^[0-9]{1,3}$)");
    static const std::regex level(R"(^([1-9][0-9]?)级$)");
    static const std::regex xp(R"(^([0-9]{1,3})/([0-9]{1,3})$)");
    static const std::regex round(R"(^[1-9]-[1-9]$)");
    const auto confident = [&](std::size_t index) { return readings[index].confidence >= context.minConfidence; };
    if (confident(Gold) && std::regex_match(readings[Gold].value, gold)) {
        result["gold"] = numberField(std::stoi(readings[Gold].value), readings[Gold].confidence);
    }
    std::smatch match;
    if (confident(Level) && std::regex_match(readings[Level].value, match, level) && std::stoi(match[1].str()) <= 15) {
        result["level"] = numberField(std::stoi(match[1].str()), readings[Level].confidence);
        if (confident(Xp) && std::regex_match(readings[Xp].value, match, xp)) {
            const int current = std::stoi(match[1].str()), total = std::stoi(match[2].str());
            if (total > 0 && current <= total) {
                result["xp"] = {{"status", "known"}, {"current", current}, {"total", total}, {"confidence", readings[Xp].confidence}};
            }
        }
    }
    const bool normal = confident(NormalRound) && std::regex_match(readings[NormalRound].value, round) && readings[NormalRound].value[0] != '1';
    const bool stageOne = confident(FirstRound) && std::regex_match(readings[FirstRound].value, round) && readings[FirstRound].value[0] == '1';
    if (normal != stageOne) result["round"] = readings[normal ? NormalRound : FirstRound].value;
    if (confident(Phase)) {
        if (readings[Phase].value == "备战环节") result["phase"] = "planning";
        if (readings[Phase].value == "战斗环节") result["phase"] = "combat";
    }
    int offers = 0;
    for (std::size_t slot = 0; slot < SHOP_CLICK_X.size(); ++slot) {
        const auto& text = readings[ShopName + slot];
        const auto champion = context.champions.find(text.value);
        if (!confident(ShopName + slot) || champion == context.champions.end()) continue;
        ++offers;
        const auto& price = readings[ShopPrice + slot];
        const bool verifiedPrice = confident(ShopPrice + slot) && price.value == std::to_string(champion->second.cost);
        result["shop"]["SHOP_SLOT_" + std::to_string(slot + 1)] = {
            {"status", "identified"}, {"unitId", champion->second.id}, {"cost", verifiedPrice ? Json(champion->second.cost) : Json(nullptr)},
            {"confidence", verifiedPrice ? std::min(text.confidence, price.confidence) : text.confidence},
        };
    }
    const auto says = [&](std::size_t index, const char* value, float confidence) {
        return readings[index].value == value && readings[index].confidence >= confidence;
    };
    const bool refresh = says(Refresh, "刷新", std::max(0.9f, context.minConfidence));
    const bool buyXp = says(BuyXp, "购买经验值", std::max(0.9f, context.minConfidence));
    result["shopControls"] = {{"refresh", refresh}, {"level", buyXp}};
    if (says(Choose, "选择一个", 0.8f) || says(Settings, "设置", 0.8f) || says(Surrender, "确认投降", 0.8f)) {
        result["modalStatus"] = "other";
    } else if (refresh && buyXp && offers >= 2 && result.contains("round")) {
        result["shopStatus"] = "open";
        result["modalStatus"] = "none";
    }
    if (result.value("phase", "unknown") == "planning") {
        result["board"] = occupiedSlots(frame, context.board, 165, 420);
        result["bench"] = occupiedSlots(frame, context.bench, 420, 500);
        if (result.value("modalStatus", "unknown") == "none") {
            for (std::size_t slot = 0; slot < context.emptyBench.size(); ++slot) {
                const auto key = "SLOT_" + std::to_string(slot + 1);
                if (result["bench"].contains(key)) continue;
                const auto& [roi, exemplar] = context.emptyBench[slot];
                if (matchesEmptyBench(frame, scaleRegion(roi, frame), exemplar)) {
                    result["bench"][key] = {{"status", "empty"}, {"confidence", 0.95}};
                }
            }
        }
    }
    result["timings"] = {{"captureMs", captureMs}, {"preprocessMs", timings.preprocess}, {"inferenceMs", timings.inference},
                         {"postprocessMs", timings.postprocess + elapsed(parsing)}};
    preview(regions);
    return result;
}

struct TestObservation {
    std::uint64_t id;
    CaptureTarget target;
    Json frame;
};

bool sameTarget(const CaptureTarget& first, const CaptureTarget& second) {
    return first.window && first.window == second.window && first.processId == second.processId && EqualRect(&first.rect, &second.rect);
}

bool verifiedShop(const Json& frame) {
    return frame.value("phase", "unknown") == "planning" && frame.value("shopStatus", "unknown") == "open" &&
        frame.value("modalStatus", "unknown") == "none" && frame.contains("round") && frame.contains("gold") &&
        frame.at("gold").at("confidence").get<float>() >= TEST_CONFIDENCE;
}

int verifiedOffer(const Json& frame, const std::string& slot, const std::string& unitId) {
    if (!verifiedShop(frame)) return 0;
    const auto& shop = frame.at("shop");
    if (!shop.contains(slot)) return 0;
    const auto& offer = shop.at(slot);
    if (offer.at("unitId") != unitId || offer.at("confidence").get<float>() < TEST_CONFIDENCE || !offer.at("cost").is_number_integer()) return 0;
    return offer.at("cost").get<int>();
}

bool emptyBench(const Json& unit) {
    return unit.value("status", "unknown") == "empty" && unit.value("confidence", 0.0f) >= TEST_CONFIDENCE;
}

Json testBuy(Ocr& ocr, Capture& capture, IWICImagingFactory* factory, const Context& context,
             const TestObservation& initial, const Json& params, ULONGLONG deadline) {
    const auto result = [](const char* status, const char* code) { return Json{{"status", status}, {"code", code}}; };
    if (params.at("basedOnObservationId") != initial.id || GetTickCount64() - initial.target.tick > 2500) {
        return result("rejected", "stale-observation");
    }
    if (initial.target.rect.right - initial.target.rect.left != 1280 || initial.target.rect.bottom - initial.target.rect.top != 720) {
        return result("rejected", "layout-not-verified");
    }
    const auto slot = params.at("slot").get<std::string>();
    const auto unit = params.at("expectedUnitId").get<std::string>();
    std::size_t slotIndex = 0;
    while (slotIndex < SHOP_CLICK_X.size() && slot != "SHOP_SLOT_" + std::to_string(slotIndex + 1)) ++slotIndex;
    if (slotIndex == SHOP_CLICK_X.size()) return result("rejected", "invalid-slot");
    const int cost = verifiedOffer(initial.frame, slot, unit);
    if (cost <= 0) return result("rejected", "offer-unverified");
    const auto& initialRound = initial.frame.at("round");
    if (initialRound == "2-1" || initialRound == "3-2" || initialRound == "4-2") return result("rejected", "choice-round");
    const auto& initialGold = initial.frame.at("gold").at("value");
    if (initialGold.get<int>() < cost) return result("rejected", "insufficient-gold");
    CaptureTarget target;
    const auto fresh = observe(ocr, capture, factory, context, Json::object(), &target);
    if (!sameTarget(initial.target, target)) return result("rejected", "window-changed");
    if (verifiedOffer(fresh, slot, unit) != cost || fresh.at("round") != initialRound || fresh.at("gold").at("value") != initialGold) {
        return result("rejected", "shop-changed");
    }
    const auto beforeBench = initial.frame.value("bench", Json::object());
    const auto& freshBench = fresh.at("bench");
    std::vector<std::string> verifiedEmpty;
    for (const auto& [key, value] : freshBench.items()) {
        if (emptyBench(value) && beforeBench.contains(key) && emptyBench(beforeBench.at(key))) verifiedEmpty.push_back(key);
    }
    if (verifiedEmpty.empty()) return result("rejected", "bench-space-unconfirmed");
    if (GetTickCount64() >= deadline) return result("rejected", "authorization-expired");

    const auto sent = clickGamePoint(target, SHOP_CLICK_X[slotIndex], 656);
    if (sent == ClickResult::blocked) return result("rejected", "input-blocked");
    if (sent == ClickResult::partial) return result("unconfirmed", "input-partial");
    try {
        std::this_thread::sleep_for(std::chrono::milliseconds(320));
        CaptureTarget afterTarget;
        const auto after = observe(ocr, capture, factory, context, Json::object(), &afterTarget);
        if (sameTarget(target, afterTarget) && verifiedShop(after) && after.at("round") == initialRound &&
            after.at("gold").at("value").get<int>() == initialGold.get<int>() - cost && !after.at("shop").contains(slot)) {
            const auto& afterBench = after.at("bench");
            for (const auto& key : verifiedEmpty) {
                if (afterBench.contains(key) && afterBench.at(key).value("status", "unknown") == "occupied") {
                    return result("confirmed", "buy");
                }
            }
        }
    } catch (const std::exception&) {
        return result("unconfirmed", "verification-failed");
    }
    return result("unconfirmed", "buy-not-verified");
}

}

int wmain(int count, wchar_t** args) {
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
    if (count == 2 && std::wstring(args[1]) == L"--help") {
        std::cout << "tft-vision --models <dir> [--provider auto|cpu|directml|cuda] [--capture auto|dxgi|gdi] "
                     "[--device 0] [--allow-cpu-fallback] [--profile <prefix>] [--authorized-test-input]\n";
        std::cout << "tft-vision --probe-window <1..120> [--capture auto|dxgi|gdi] [--interval-ms 250..5000] [--output-dir <new-dir>]\n";
        return 0;
    }
    try {
        const auto authorizationDeadline = GetTickCount64() + 30'000;
        const Options options = parseOptions(count, args);
        SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
        check(CoInitializeEx(nullptr, COINIT_MULTITHREADED), "CoInitializeEx");
        struct Uninitialize { ~Uninitialize() { CoUninitialize(); } } apartment;
        ComPtr<IWICImagingFactory> factory;
        check(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory)), "WIC factory");
        Capture capture(options.capture);
        if (options.probeSamples) return probeWindow(options, capture, factory.Get());
        Context context;
        std::unique_ptr<Ocr> ocr;
        std::string sessionId;
        std::optional<TestObservation> lastObservation;
        CaptureTarget testTarget;
        std::uint64_t lastObservationId = 0;
        bool testUsed = false;
        std::string line;
        while (std::getline(std::cin, line)) {
            if (line.empty()) continue;
            if (line.size() >= MAX_MESSAGE) throw std::runtime_error("协议请求过大");
            Json reply = {{"version", 1}, {"id", nullptr}};
            try {
                const auto request = Json::parse(line);
                reply["id"] = request.at("id");
                if (request.at("version") != 1) throw std::runtime_error("协议版本不匹配");
                const auto method = request.at("method").get<std::string>();
                const auto& params = request.at("params");
                if (method == "hello") {
                    if (!sessionId.empty()) throw std::runtime_error("识别会话已初始化");
                    const auto id = params.at("sessionId").get<std::string>();
                    if (id.empty() || id.size() > 80) throw std::runtime_error("sessionId 无效");
                    context = parseContext(params, factory.Get());
                    if (!ocr) ocr = std::make_unique<Ocr>(options.models, options.provider, options.cpuFallback, options.device, options.profile);
                    sessionId = id;
                    reply["result"] = {{"provider", ocr->provider()}, {"fallback", ocr->fallbackNotice().empty() ? Json(nullptr) : Json(ocr->fallbackNotice())},
                                       {"testBuy", options.authorizedTestInput}};
                } else if (method == "observe") {
                    lastObservation.reset();
                    if (sessionId.empty() && !params.contains("imagePath")) throw std::runtime_error("窗口观察需要先初始化识别会话");
                    if (!sessionId.empty() && params.at("sessionId") != sessionId) throw std::runtime_error("观察会话不匹配");
                    if (!ocr) ocr = std::make_unique<Ocr>(options.models, options.provider, options.cpuFallback, options.device, options.profile);
                    CaptureTarget target;
                    auto observation = observe(*ocr, capture, factory.Get(), context, params, &target);
                    if (testTarget.window && !sameTarget(testTarget, target)) {
                        testUsed = true;
                        if (!params.contains("imagePath") && !observation.contains("unavailable")) {
                            observation = {{"unavailable", "测试窗口的位置、尺寸或身份已变化"}};
                        }
                    }
                    if (options.authorizedTestInput && !testUsed && !sessionId.empty() && target.window && !observation.contains("unavailable")) {
                        testTarget = target;
                        if (!params.at("observationId").is_number_unsigned()) throw std::runtime_error("observationId 无效");
                        const auto id = params.at("observationId").get<std::uint64_t>();
                        if (id <= lastObservationId) throw std::runtime_error("observationId 已过期");
                        auto frame = observation;
                        frame.erase("preview");
                        lastObservation = TestObservation{id, target, std::move(frame)};
                        lastObservationId = id;
                    }
                    reply["result"] = std::move(observation);
                } else if (method == "test-buy") {
                    if (!options.authorizedTestInput || testUsed || sessionId.empty() || params.at("sessionId") != sessionId) {
                        reply["result"] = {{"status", "rejected"}, {"code", "test-not-authorized"}};
                    } else {
                        testUsed = true;
                        reply["result"] = lastObservation ? testBuy(*ocr, capture, factory.Get(), context, *lastObservation, params, authorizationDeadline)
                            : Json{{"status", "rejected"}, {"code", "no-live-observation"}};
                        lastObservation.reset();
                    }
                } else {
                    throw std::runtime_error("不支持该请求");
                }
                auto encoded = reply.dump(-1, ' ', false, Json::error_handler_t::replace);
                if (encoded.size() >= MAX_MESSAGE) throw std::runtime_error("协议响应过大");
                std::cout << encoded << std::endl;
            } catch (const std::exception& error) {
                reply.erase("result");
                reply["error"] = std::string(error.what()).substr(0, 2048);
                std::cout << reply.dump(-1, ' ', false, Json::error_handler_t::replace) << std::endl;
            }
        }
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << std::endl;
        return 1;
    }
}
