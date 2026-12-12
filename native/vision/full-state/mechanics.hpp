#pragma once

// S19 compact friendly health bars; use UI evidence in addition to YOLO body boxes.
struct HealthBar {int x,y,width;};
struct SlotMatch {
    const Slot* first=nullptr; const Slot* second=nullptr;
    double distance=1e9, alternate=1e9;
    void consider(const Slot& s,double d){
        if(d<distance){second=first;alternate=distance;first=&s;distance=d;}
        else if(d<alternate){second=&s;alternate=d;}
    }
    Json diagnostic() const {
        return {{"nearestSlot",first?Json(first->id):Json(nullptr)},{"nearestDistance",distance},
                {"secondSlot",second?Json(second->id):Json(nullptr)},{"secondDistance",alternate}};
    }
};
bool hitGreen(const uint8_t* p){return p[1]>=105 && p[2]<=60 && p[0]<=80 && p[1]>=p[2]+70 && p[1]>=p[0]+65;}
std::vector<HealthBar> findHealthBars(const Frame& f,const Geometry& g){
    auto [l,t,right,bottom]=g.roi;
    std::vector<HealthBar> out;
    for(int y=t+6;y<bottom-54;++y){
        int first=-1,last=-1,green=0;
        auto end=[&](){
            if(first<0)return;
            int w=last-first+1,dark=0;
            if(w>=38 && w<=46 && green>=30){
                for(int x=first;x<=last;++x) dark+=brightness(pix(f,x,y-2))<55;
                if(2*dark>w && std::none_of(out.begin(),out.end(),[&](const HealthBar& b){return std::abs(first-b.x)<4 && y-b.y<=4;}))
                    out.push_back({first,y,w});
            }
            first=last=-1;green=0;
        };
        for(int x=l;x<right-5;++x)if(hitGreen(pix(f,x,y))){
            if(last>=0 && x-last>3)end();
            if(first<0)first=x;
            last=x;++green;
        }
        end();
    }
    return out;
}
SlotMatch locateBar(const HealthBar& bar,const Geometry& g){
    SlotMatch m;
    for(const auto& s:g.slots){
        int col=s.id.back()-'0';
        double off=s.bench?40-col*3.:30-col*2.5;
        double dx=(s.x-bar.x-off)/30.,dy=(s.y-bar.y-53)/27.;
        m.consider(s,dx*dx+dy*dy);
    }
    return m;
}
Json overheadStar(const Frame& f,const HealthBar& bar){
    int copper=0,silver=0,gold=0;
    for(int y=bar.y-5;y<=bar.y+7;++y)for(int x=bar.x-13;x<bar.x-1;++x){
        auto p=pix(f,x,y);int b=p[0],g=p[1],r=p[2];
        if(r>115 && r>g+20 && r>b+50 && g>b+18)++copper;
        if(b>122 && g>100 && b>r+20 && g>r+15 && b-g<65)++silver;
        if(r>170 && g>140 && r>g && g>b+45)++gold;
    }
    if(copper>=8 && silver<=4 && gold<=4)return {{"status","candidate"},{"value",1},{"source","overhead_tier_badge"}};
    if(silver>=8 && copper<=4 && gold<=4)return {{"status","candidate"},{"value",2},{"source","overhead_tier_badge"}};
    if(gold>=8 && copper<=4 && silver<=4)return {{"status","candidate"},{"value",3},{"source","overhead_tier_badge"}};
    return unknown("overhead_tier_badge_not_verified");
}
Json overheadEquipment(const Frame& f,const Catalog& c,const HealthBar& b){
    if(b.x<12 || b.x+54>=f.width || b.y+30>=f.height)return unknown("attached_badges_outside_frame");
    Json found=Json::array();
    for(int pos=0;pos<3;++pos){
        int x=b.x-5+17*pos,y=b.y+8;
        // Search only tightly aligned icons; exclude the outline from template comparison.
        auto match=c.matchNear(f,x,y,15,15,2,2);
        if(match.at("status")!="candidate")break; // Later badges without earlier ones can't be assigned safely.
        match["position"]=pos+1;
        found.push_back(std::move(match));
    }
    auto out=unknown("attached_equipment_list_not_verified");
    out["visibleCandidates"]=std::move(found);
    return out;
}

// Raw appearance prototypes built from separate S19 screenshot/log pairs. No log access at inference.
struct UnitLook {
    std::array<double,6*6*5> pixels{};
    std::array<double,28> palette{};
};
UnitLook unitLook(const Frame& f,int x,int y){
    UnitLook d; double weight=0;
    for(int j=0;j<6;++j)for(int i=0;i<6;++i){
        auto k=(j*6+i)*5;
        for(int dy=0;dy<7;++dy)for(int dx=0;dx<7;++dx){
            int u=x+6+i*7+dx,v=y+1+j*7+dy;
            auto p=pix(f,u,v),h=pix(f,u+1,v),t=pix(f,u,v+1);
            for(int c=0;c<3;++c)d.pixels[k+c]+=p[c]/(49.*255);
            auto lum=[](const uint8_t* q){return (q[0]+2.*q[1]+q[2])/(4*255.);};
            d.pixels[k+3]+=std::abs(lum(p)-lum(h))/49;d.pixels[k+4]+=std::abs(lum(p)-lum(t))/49;
            if(i==0 || i==5)continue;
            int hi=brightness(p),lo=std::min({p[0],p[1],p[2]});
            int c=hi==p[2]?0:hi==p[1]?1:2;
            int sub=(p[(c+1)%3]>=p[(c+2)%3]);
            int b=hi-lo<35?24+hi/64:8*c+4*sub+hi/64;
            double w=(.4+double(hi-lo)/255.);d.palette[b]+=w;weight+=w;
        }
    }
    for(auto& n:d.palette)n/=weight;
    return d;
}
double appearanceScore(const UnitLook& a,const UnitLook& b){
    double color=0,edge=0,palette=0;
    for(size_t i=0;i<a.pixels.size();++i){
        double diff=std::abs(a.pixels[i]-b.pixels[i]);
        if(i%5<3)color+=diff/108;else edge+=diff/72;
    }
    for(size_t i=0;i<a.palette.size();++i)palette+=std::abs(a.palette[i]-b.palette[i])/2;
    return 1.-.62*color-.18*edge-.20*palette;
}
struct Appearance {
    struct Ref {std::string id,name,zone;Icon legacy;UnitLook look;};
    std::vector<Ref> refs;
    std::vector<std::pair<int,Icon>> tierRefs;
    std::vector<std::pair<std::string,Icon>> itemRefs;
    bool v2=false;
    double identityMin=.83,identityMargin=.035;
    explicit Appearance(const fs::path& manifest,IWICImagingFactory* factory){
        if(manifest.empty())return;
        std::ifstream f(manifest);if(!f)throw std::runtime_error("Could not open appearance manifest");
        auto j=Json::parse(f);
        v2=j.value("version",1)==2;
        identityMin=j.value("identityMin",identityMin);identityMargin=j.value("identityMargin",identityMargin);
        auto load=[&](const Json& v,int width,int height){
            auto im=decodeImage(factory,manifest.parent_path()/fs::u8path(v.at("crop").get<std::string>()));
            if(im.width!=width || im.height!=height)throw std::runtime_error("Invalid appearance crop size");
            return im;
        };
        for(auto& v:j.at("references")){
            auto im=load(v,54,48);
            refs.push_back({v.at("id"),v.at("name"),v.at("zone"),icon(im,9,2,36,40),unitLook(im,0,0)});
        }
        if(v2){
            for(const auto& v:j.at("stars")){auto im=load(v,14,15);tierRefs.emplace_back(v.at("tier"),icon(im,0,0,14,15));}
            for(const auto& v:j.at("items")){auto im=load(v,15,15);itemRefs.emplace_back(v.at("id"),icon(im,0,0,15,15));}
        }
    }
    Json identify(const Frame& f,const HealthBar& b,const Slot& s) const {
        if(refs.empty())return unknown("appearance_gallery_not_configured");
        auto zone=s.bench?"bench":"board";
        std::map<std::string,std::pair<double,std::string>> scores;
        for(int dx:{-3,0,3})for(int dy:{-4,0,4}){
            int x=b.x-6+dx,y=b.y+25+dy;
            if(x<0 || y<0 || x+54>f.width || y+48>f.height)continue;
            auto look=v2?unitLook(f,x,y):UnitLook{};
            auto legacy=!v2?icon(f,x+9,y+2,36,40):Icon{};
            for(const auto& r:refs){
                double score=(v2?appearanceScore(look,r.look):similarity(legacy,r.legacy))-(r.zone==zone?0.:.02);
                auto& best=scores[r.id];if(score>best.first)best={score,r.name};
            }
        }
        std::vector<std::pair<std::string,std::pair<double,std::string>>> top(scores.begin(),scores.end());
        std::stable_sort(top.begin(),top.end(),[](const auto& a,const auto& b){return a.second.first>b.second.first;});
        auto o=unknown("appearance_retrieval_unvalidated_or_out_of_catalog");o["candidates"]=Json::array();
        for(size_t k=0;k<std::min<size_t>(3,top.size());++k){
            const auto& [id,v]=top[k];o["candidates"].push_back({{"id",id},{"name",v.second},{"score",v.first}});
        }
        if(v2 && top.size()>1){
            double gap=top[0].second.first-top[1].second.first;
            o["margin"]=gap;
            if(top[0].second.first>=identityMin && gap>=identityMargin){
                o["value"]=o["candidates"][0];o["status"]="candidate";o.erase("reason");
                o["source"]="train_only_3d_crop_retrieval";
            }
        }
        return o;
    }
    Json star(const Frame& f,const HealthBar& b) const {
        if(!v2)return overheadStar(f,b);
        std::array<double,5> scores{};
        for(int dx:{-1,0,1})for(int dy:{-1,0,1}){
            int x=b.x-15+dx,y=b.y-7+dy;
            if(x<0 || y<0 || x+14>f.width || y+15>f.height)continue;
            auto a=icon(f,x,y,14,15);
            for(const auto& [tier,ref]:tierRefs)if(tier>=1 && tier<=3)
                scores[tier]=std::max(scores[tier],similarity(a,ref));
        }
        int best=1;for(int k=2;k<=3;++k)if(scores[k]>scores[best])best=k;
        double gap=1.;for(int k=1;k<=3;++k)if(k!=best)gap=std::min(gap,scores[best]-scores[k]);
        auto old=overheadStar(f,b);
        // A color-only result cannot override a strong conflicting screen template.
        if(scores[best]>=.86 && gap>=.016 && (old["value"].is_null() || old["value"]==best))
            return {{"status","candidate"},{"value",best},{"score",scores[best]},{"source","overhead_tier_training_hud"}};
        auto out=unknown("tier_badge_not_clear");out["tierTemplateScores"]={scores[1],scores[2],scores[3]};return out;
    }
    Json equipment(const Frame& f,const Catalog& c,const HealthBar& b) const {
        if(!v2)return overheadEquipment(f,c,b);
        auto out=unknown("attached_equipment_list_not_verified");out["visibleCandidates"]=Json::array();
        out["positions"]=Json::array();
        for(int pos=0;pos<3;++pos){
            std::map<std::string,double> scores;
            for(int dy:{-1,0,1})for(int dx:{-1,0,1}){
                int x=b.x-5+17*pos+dx,y=b.y+8+dy;
                if(x<0 || y<0 || x+15>f.width || y+15>f.height)continue;
                auto a=icon(f,x,y,15,15);
                for(const auto& [id,v]:c.items)scores[id]=std::max(scores[id],similarity(a,v));
                for(const auto& [id,v]:itemRefs)scores[id]=std::max(scores[id],similarity(a,v)-.035);
            }
            auto m=c.matchScores(scores,.837,.027);m["position"]=pos+1;
            if(m.at("status")=="known"){
                m["status"]="candidate";m["source"]="s19_attached_badge";
                // No orphan slot assignment: preserve the score but abstain when
                // a preceding icon could not be verified.
                if(out["visibleCandidates"].size()==static_cast<size_t>(pos))out["visibleCandidates"].push_back(m);
                else {m["status"]="unknown";m["value"]=nullptr;m["reason"]="preceding_badge_not_verified";}
            }
            out["positions"].push_back(std::move(m));
        }
        return out;
    }
};

