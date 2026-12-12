// Frozen copy of the board-yolo detector and geometry for the unified experiment.
#include "image.hpp"
#include <onnxruntime_cxx_api.h>
#include <fstream>
#include <json.hpp>
#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <iostream>
#include <regex>

using Json = nlohmann::json;
using Clock = std::chrono::steady_clock;
namespace fs = std::filesystem;
namespace {
constexpr int S = 512;
constexpr float nmsIou = 0.45f;
double ms(Clock::time_point t) { return std::chrono::duration<double, std::milli>(Clock::now()-t).count(); }
struct Box { float l,t,r,b,score; };
float iou(const Box& a, const Box& b) {
    float i=std::max(0.f,std::min(a.r,b.r)-std::max(a.l,b.l))*std::max(0.f,std::min(a.b,b.b)-std::max(a.t,b.t));
    return i/((a.r-a.l)*(a.b-a.t)+(b.r-b.l)*(b.b-b.t)-i);
}
class Detector {
    Ort::Env env{ORT_LOGGING_LEVEL_ERROR,"board-pilot"};
    Ort::Session session{nullptr};
    std::string input,output;
public:
    explicit Detector(const fs::path& path) {
        Ort::SessionOptions opt; opt.SetIntraOpNumThreads(3).SetGraphOptimizationLevel(ORT_ENABLE_EXTENDED);
        session=Ort::Session(env,path.c_str(),opt);
        if (session.GetInputCount()!=1 || session.GetOutputCount()!=1) throw std::runtime_error("Expected one YOLO input and output");
        auto type=session.GetInputTypeInfo(0);
        auto info=type.GetTensorTypeAndShapeInfo();
        if (info.GetShape()!=std::vector<int64_t>{1,3,S,S} || info.GetElementType()!=ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT)
            throw std::runtime_error("Expected FP32 YOLO input [1,3,512,512]");
        Ort::AllocatorWithDefaultOptions alloc;
        input=session.GetInputNameAllocated(0,alloc).get(); output=session.GetOutputNameAllocated(0,alloc).get();
    }
    std::vector<Box> detect(const Frame& f, float threshold, Json& timing, Json* trace=nullptr) {
        auto start=Clock::now();
        const double gain=std::min(double(S)/f.width,double(S)/f.height);
        const int w=int(std::round(f.width*gain)), h=int(std::round(f.height*gain));
        const int px=(S-w)/2, py=(S-h)/2;
        const double sx=double(w)/f.width, sy=double(h)/f.height;
        std::vector<float> rgb(3*S*S,114.f/255);
        for(int y=0;y<h;++y) for(int x=0;x<w;++x) {
            const double ix=std::clamp((x+.5)/sx-.5,0.,double(f.width-1));
            const double iy=std::clamp((y+.5)/sy-.5,0.,double(f.height-1));
            const int l=int(ix), t=int(iy), r=std::min(l+1,f.width-1), b=std::min(t+1,f.height-1);
            const double dx=ix-l, dy=iy-t;
            for(int c=0;c<3;++c) {
                auto p=[&](int a,int b){return f.bgra[(size_t(b)*f.width+a)*4+(2-c)];};
                rgb[c*S*S+(y+py)*S+x+px]=float(std::round((p(l,t)*(1-dx)+p(r,t)*dx)*(1-dy)+(p(l,b)*(1-dx)+p(r,b)*dx)*dy)/255);
            }
        }
        std::array<int64_t,4> shape{1,3,S,S};
        auto mem=Ort::MemoryInfo::CreateCpu(OrtArenaAllocator,OrtMemTypeDefault);
        auto tensor=Ort::Value::CreateTensor<float>(mem,rgb.data(),rgb.size(),shape.data(),shape.size());
        timing["detectPreprocessMs"]=ms(start);
        start=Clock::now();
        const char* in=input.c_str(); const char* out=output.c_str();
        auto outputs=session.Run(Ort::RunOptions{nullptr},&in,&tensor,1,&out,1);
        timing["detectInferenceMs"]=ms(start);
        start=Clock::now();
        const auto info=outputs.front().GetTensorTypeAndShapeInfo();
        const auto dims=info.GetShape();
        if (dims!=std::vector<int64_t>{1,5,5376} || info.GetElementType()!=ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT)
            throw std::runtime_error("Expected raw YOLO11 FP32 output [1,5,5376]");
        constexpr int n=5376;
        const float* data=outputs.front().GetTensorData<float>();
        std::vector<Box> candidates, kept;
        for(int i=0;i<n;++i) {
            auto [x,y,w,h,s]=std::array<float,5>{data[i],data[n+i],data[2*n+i],data[3*n+i],data[4*n+i]};
            if(!std::isfinite(s) || s<(trace?std::min(.15f,threshold):threshold) || !std::isfinite(x) || !std::isfinite(y) || !std::isfinite(w) || !std::isfinite(h)) continue;
            Box box{x-w/2,y-h/2,x+w/2,y+h/2,s};
            if(box.l<box.r && box.t<box.b) candidates.push_back(box);
        }
        std::stable_sort(candidates.begin(),candidates.end(),[](auto& a,auto& b){return a.score>b.score;});
        auto x=[&](float v){return float(std::clamp((v-px)/sx,0.,double(f.width)));};
        auto y=[&](float v){return float(std::clamp((v-py)/sy,0.,double(f.height)));};
        std::vector<Box> result;
        for(const auto& a:candidates){
            Box b{x(a.l),y(a.t),x(a.r),y(a.b),a.score};
            const char* status="kept";
            if(a.score<threshold)status="below_threshold";
            else if(std::any_of(kept.begin(),kept.end(),[&](const Box& k){return iou(k,a)>nmsIou;}))status="nms";
            else{
                kept.push_back(a);
                if(b.r-b.l>=4 && b.b-b.t>=4)result.push_back(b);
                else status="clipped_tiny";
            }
            if(trace)trace->push_back({{"xyxy",{b.l,b.t,b.r,b.b}},{"score",b.score},{"status",status}});
        }
        timing["detectPostprocessMs"]=ms(start);
        return result;
    }
};
Json boxJson(const Box& b) { return Json::array({b.l,b.t,b.r,b.b}); }

struct Com {
    Com(){check(CoInitializeEx(nullptr,COINIT_MULTITHREADED),"CoInitializeEx");}
    ~Com(){CoUninitialize();}
};
struct Slot {std::string id; double x,y; bool bench;};
struct Geometry {
    int width,height;
    std::array<int,4> roi;
    std::vector<Slot> slots;
    explicit Geometry(const fs::path& path){
        std::ifstream file(path); if(!file) throw std::runtime_error("Could not open geometry config");
        auto j=Json::parse(file); width=j.at("width"); height=j.at("height"); roi=j.at("roi").get<std::array<int,4>>();
        if(!(0<=roi[0] && roi[0]<roi[2] && roi[2]<=width && 0<=roi[1] && roi[1]<roi[3] && roi[3]<=height))
            throw std::runtime_error("Geometry ROI out of bounds");
        for(const bool bench:{false,true}){
            const auto& zone=j.at(bench?"bench":"board");
            if(!zone.is_object() || zone.size()!=(bench?9:28)) throw std::runtime_error("Expected 28 board and 9 bench points");
            for(auto it=zone.begin();it!=zone.end();++it){
                double x=it.value().at("x"), y=it.value().at("y");
                if(!(roi[0]<=x && x<roi[2] && roi[1]<=y && y<roi[3])) throw std::runtime_error("Slot outside ROI");
                slots.push_back({it.key(),x,y,bench});
            }
        }
    }
};
}

