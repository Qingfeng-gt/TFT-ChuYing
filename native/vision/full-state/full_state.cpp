#include "occupancy.hpp"
#include "ocr.hpp"
#include <map>
#include <optional>


namespace {
Json unknown(const char* why) {return {{"status","unknown"},{"value",nullptr},{"reason",why}};}
Json known(Json value, const char* source, double score=1.) {
    return {{"status","known"},{"value",std::move(value)},{"source",source},{"confidence",score}};
}
Json na(const char* why) {return {{"status","notApplicable"},{"value",nullptr},{"reason",why}};}
std::optional<int> number(const Text& t,int max,float conf=.86f) {
    if(t.confidence<conf || t.value.empty() || t.value.size()>3 || t.value.find_first_not_of("0123456789")!=std::string::npos) return {};
    int n=std::stoi(t.value); if(n>max) return {}; return n;
}
Json ocrNumber(const Text& t,int max) {auto n=number(t,max); return n?known(*n,"ocr",t.confidence):unknown("unverified_ocr");}
const uint8_t* pix(const Frame& f, int x,int y) {return f.bgra.data()+(size_t(y)*f.width+x)*4;}
int brightness(const uint8_t* p){return std::max({p[0],p[1],p[2]});}
constexpr int iconSize=16;
using Icon=std::array<double,iconSize*iconSize*3>;
Icon icon(const Frame& f,int l,int t,int w,int h){
    Icon result{}; size_t k=0;
    for(int y=0;y<iconSize;++y) for(int x=0;x<iconSize;++x){
        auto p=pix(f,l+(2*x+1)*w/(2*iconSize),t+(2*y+1)*h/(2*iconSize));
        for(int c=0;c<3;++c) result[k++]=p[c];
    }
    return result;
}
double similarity(const Icon& a, const Icon& b) {
    double err=0; for(size_t i=0;i<a.size();++i) err+=std::abs(a[i]-b[i]); return 1-err/(255*a.size());
}
struct Catalog {
    Json champions=Json::object(), traits=Json::object();
    std::vector<std::pair<std::string,Icon>> items; std::map<std::string,std::string> itemNames;
    Catalog(const fs::path& path,IWICImagingFactory* factory){
        std::ifstream f(path); if(!f) throw std::runtime_error("catalog.json is missing: run export_catalog.mjs");
        auto j=Json::parse(f);
        for(auto& c:j.at("champions")) champions[c.at("name").get<std::string>()]=c;
        for(auto& t:j.at("traits")) traits[t.at("name").get<std::string>()]=t;
        for(auto& it:j.at("items")){
            auto a=decodeImage(factory,fs::u8path(it.at("path").get<std::string>()));
            auto id=it.at("id").get<std::string>();
            items.emplace_back(id,icon(a,0,0,a.width,a.height));
            itemNames[id]=it.value("name",id);
        }
        if(champions.empty() || traits.empty() || items.empty()) throw std::runtime_error("Incomplete S19 catalog");
    }
    Json matchScores(const std::map<std::string,double>& scores,double minimum,double margin) const {
        double best=0,second=0; std::string id;
        for(const auto& [key,score]:scores){if(score>best){second=best;best=score;id=key;}else second=std::max(second,score);}
        if(best>=minimum && best-second>=margin){auto out=known(id,"color_template",best);out["name"]=itemNames.at(id);return out;}
        auto out=unknown("item_template_not_verified"); if(!id.empty()) out["candidate"]={{"id",id},{"name",itemNames.at(id)},{"score",best},{"margin",best-second}}; return out;
    }
    Json match(const Icon& a) const {
        std::map<std::string,double> scores;
        for(const auto& [id,b]:items)scores[id]=std::max(scores[id],similarity(a,b));
        return matchScores(scores,.80,.035);
    }
    Json matchNear(const Frame& f,int x,int y,int w,int h,int sx,int sy) const {
        std::map<std::string,double> scores;
        for(int dy=-sy;dy<=sy;++dy)for(int dx=-sx;dx<=sx;++dx){
            if(x+dx<0 || y+dy<0 || x+w+dx>f.width || y+h+dy>f.height)continue;
            const auto a=icon(f,x+dx,y+dy,w,h);
            for(const auto& [id,b]:items)scores[id]=std::max(scores[id],similarity(a,b));
        }
        auto result=matchScores(scores,.83,.04);
        if(result.at("status")=="known")result["status"]="candidate";
        return result;
    }
};
} // namespace
#include "mechanics.hpp"
namespace {
bool stackBadge(const Frame& f,int y){
    auto isGold=[&](int x,int py){const auto p=pix(f,x,py);return p[2]>=175 && p[1]>=125 && p[1]>=p[0]+65 && p[2]<p[1]+96;};
    int rails=0,base=0;
    for(int dy=0;dy<10;++dy)rails+=isGold(9,y+dy) && isGold(19,y+dy);
    for(int x=9;x<=19;++x)base+=isGold(x,y+9);
    return rails>=8 && base>=9;
}
struct Reads {
    std::vector<Region> rois; std::map<std::string,size_t> index; std::vector<Text> values;
    void add(const std::string& key,int a,int b,int c,int d,bool gray=false) {index.emplace(key,rois.size()); rois.push_back({a,b,c,d,gray});}
    void run(Ocr& ocr,const Frame& f){
        for(size_t i=values.size();i<rois.size();i+=24){auto j=std::min(rois.size(),i+24);OcrTimings duration;
            auto batch=ocr.recognize(f,{rois.begin()+i,rois.begin()+j},duration);
            if(batch.size()!=j-i)throw std::runtime_error("Incomplete OCR batch");
            for(auto& t:batch){t.value.erase(std::remove(t.value.begin(),t.value.end(),' '),t.value.end());values.push_back(std::move(t));}
        }
    }
    const Text& at(const std::string& k) const {static const Text missing{};auto it=index.find(k);return it==index.end()?missing:values.at(it->second);}
    Json raw() const {Json j=Json::object();for(auto& [k,i]:index) j[k]={{"text",values[i].value},{"confidence",values[i].confidence}};return j;}
};
constexpr int shopXs[]{370,504,639,773,908};
void readFixed(Reads& r,const Frame& f){
    r.add("gold",674,589,703,609,true);r.add("level",229,588,258,606);r.add("xp",307,589,349,606);
    r.add("roundLate",509,3,539,20);r.add("roundEarly",547,3,577,20);r.add("phase",598,97,682,121);r.add("modal",582,120,698,150);
    r.add("buy",238,623,315,645);r.add("buyPrice",249,644,264,658,true);
    r.add("reroll",239,674,276,694);r.add("rerollPrice",249,694,264,708,true);r.add("freeCount",305,673,322,693);
    for(int i=0;i<5;++i){auto k=std::to_string(i+1);int x=shopXs[i];r.add("shopName"+k,x,695,x+96,714);r.add("shopPrice"+k,x+106,696,x+123,714,true);}
    for(int i=0;i<8;++i){auto k=std::to_string(i+1);int y=int(std::lround(136+53.5*i));r.add("selfHp"+k,1188,y-10,1219,y+10,true);r.add("otherHp"+k,1217,y-8,1237,y+8,true);}
    for(int i=0;i<10;++i)if(stackBadge(f,176+36*i))r.add("inventoryStack"+std::to_string(i+1),8,175+36*i,21,187+36*i,true);
    for(int i=0;i<9;++i){auto k=std::to_string(i+1);int y=176+35*i;r.add("traitName"+k,92,y,168,y+15);r.add("traitCount"+k,72,y+3,88,y+21);}
}
bool says(const Text& t,const char* s,float conf=.88f){return t.confidence>=conf && t.value==s;}
int ownPlateEdge(const Frame& f,int y){
    int n=0;
    for(int yy=y-11;yy<=y+11;++yy)for(int x=1183;x<1195;++x){const auto p=pix(f,x,yy);
        n+=p[2]>75 && p[1]>60 && p[2]>p[0]+24 && p[1]>p[0]+10 && p[2]>p[1];
    }return n;
}
int neutralInk(const Frame& f,int x,int y,int w,int h){
    int n=0;for(int yy=y;yy<y+h;++yy)for(int xx=x;xx<x+w;++xx){auto p=pix(f,xx,yy);auto lo=std::min({p[0],p[1],p[2]});n+=lo>=148 && brightness(p)-lo<=58;}return n;
}
Json playerPanel(const Frame& f,const Reads& r){
    Json player={{"hp",unknown("own_rank_plate_not_verified")},{"rank",unknown("own_rank_plate_not_verified")},{"leaderboard",Json::array()}};
    std::vector<std::pair<int,int>> possible;
    std::array<std::optional<int>,8> small;
    for(int i=0;i<8;++i){
        auto k=std::to_string(i+1);int y=int(std::lround(136+53.5*i));
        small[i]=number(r.at("otherHp"+k),100,.83f);
        auto big=number(r.at("selfHp"+k),100), ink=number(r.at("selfHp"+k),100,.70f);
        int edge=ownPlateEdge(f,y),leftInk=neutralInk(f,1190,y-8,28,16),rightInk=neutralInk(f,1218,y-6,18,12);
        if(big && edge>=40 && leftInk>=40 && (rightInk>=55 || (*big==100 && i==0 && edge>=90)))possible.emplace_back(i,*big);
        Json row={{"row",i+1},{"self",unknown("self_plate_not_verified")},{"hp",unknown("row_hp_not_verified")},
                  {"plateEvidence",{{"edge",edge},{"leftInk",leftInk},{"rightInk",rightInk}}}};
        if(ink)row["largeNumberCandidate"]=*ink;
        if(small[i])row["hp"]=known(*small[i],"leaderboard_row_ocr",r.at("otherHp"+k).confidence);
        player["leaderboard"].push_back(std::move(row));
    }
    if(possible.size()==1){
        auto [idx,hp]=possible.front();int comparable=0,contradictions=0;
        for(int i=0;i<8;++i)if(i!=idx && small[i]){++comparable;contradictions+=(i<idx?*small[i]<hp:*small[i]>hp);}
        if(comparable>=4 && contradictions==0){
            auto confidence=r.at("selfHp"+std::to_string(idx+1)).confidence;
            player["hp"]=known(hp,"large_self_badge_and_ocr",confidence);
            player["rank"]=known(idx+1,"displayed_leaderboard_position",confidence);
            auto& row=player["leaderboard"][idx];row["hp"]=player["hp"];row["self"]=known(true,"large_self_badge");
        }
    }
    return player;
}
Json shopStar(const Frame& f,int i){
    constexpr int xs[]{367,501,636,770,905};int x=xs[i], group=0;bool any=false;
    auto ink=[&](int x,int y){auto p=pix(f,x,y);int lo=std::min({p[0],p[1],p[2]});return lo>=135 && brightness(p)-lo<=95;};
    for(int j=0;j<4;++j){if(j>=2 && group!=j)break; int cx=x+9+12*j;int middle=0,tip=0;
        for(int dy=0;dy<=5;++dy)for(int dx=-4;dx<=4;++dx){if(ink(cx+dx,615+dy)){any=true;if(dy>=2)++middle;if(dy<=2 && std::abs(dx)<=1)++tip;}}
        bool star=middle>=9 && tip>=1;
        if(star && group==j)++group;
    }
    if(group>=2)return {{"status","candidate"},{"value",group},{"source","visible_shop_star_badges"}};
    if(!any)return {{"status","candidate"},{"value",1},{"source","no_upgrade_badge_on_visible_shop_card"}};
    return unknown("explicit_star_badge_not_confirmed");
}
Json inventory(const Frame& f,const Catalog& c,const Reads& r){
    Json slots=Json::array(),visibleCounts=Json::object(),quantities=Json::object();int empty=0,verified=0;
    for(int i=0;i<10;++i){
        int y=177+36*i;const auto a=icon(f,10,y,23,22);double max=*std::max_element(a.begin(),a.end());Json item;
        bool badge=stackBadge(f,y-1);
        if(max<=23){item={{"status","candidate"},{"value",nullptr},{"reason","dark_slot_interior"}};++empty;}
        else item=c.match(a);
        item["slot"]=i+1;item["stackBadgeVisible"]=badge;
        item["quantity"]=unknown(badge?"stack_badge_digit_not_verified":"no_verified_stack_quantity");
        if(badge){const auto& t=r.at("inventoryStack"+std::to_string(i+1));if(auto qty=number(t,99,.86f);qty && *qty>=2)item["quantity"]=known(*qty,"gold_stack_badge_ocr",t.confidence);}
        else if(item["status"]=="known")item["quantity"]={{"status","candidate"},{"value",1},{"source","no_stack_badge_on_visible_icon"}};
        if(item["status"]=="known"){
            auto id=item["value"].get<std::string>();visibleCounts[id]=visibleCounts.value(id,0)+1;++verified;
            auto& qty=item["quantity"];
            if(qty["status"]=="known")quantities[id]=quantities.value(id,0)+qty["value"].get<int>();
        }
        slots.push_back(std::move(item));
    }
    return {{"slots",std::move(slots)},{"visibleIconCounts",std::move(visibleCounts)},{"confirmedStackQuantityLowerBounds",std::move(quantities)},
            {"total",unknown("not_all_inventory_slots_or_counts_are_verified")},{"emptySlotCandidates",empty},{"identifiedIcons",verified}};
}
Json shownTraits(const Frame& f,const Reads& r,const Catalog& c){
    Json rows=Json::array(),active=Json::array();
    for(int i=0;i<9;++i){int y=176+35*i, colored=0, lit=0;for(int yy=y+2;yy<y+25;++yy) for(int x=44;x<64;++x){auto p=pix(f,x,yy); if(brightness(p)>=42)++lit;if(p[2]>p[0]+28 && p[1]>p[0]+7 && p[2]>=76)++colored;}
        auto k=std::to_string(i+1);auto& t=r.at("traitName"+k);Json row={{"row",i+1},{"name",unknown("no_catalog_match")},{"active",unknown("badge_tier_unverified")}};
        if(lit>=30 && t.confidence>=.78f && c.traits.contains(t.value)){
            const auto& entry=c.traits.at(t.value);row["name"]=known(t.value,"ocr_catalog",t.confidence);row["id"]=entry.at("id");
            auto n=number(r.at("traitCount"+k),30, colored>=225 && t.confidence>=.95f?.60f:.86f);
            if(n)row["count"]=known(*n,"ocr",r.at("traitCount"+k).confidence);
            if(n && !entry.at("levels").empty()){
                int need=entry.at("levels").front();
                if(*n>=need && colored>=65){row["active"]=known(true,"trait_count_catalog_and_colored_badge");active.push_back({{"id",entry.at("id")},{"name",t.value},{"count",*n}});}
            }
        }
        rows.push_back(std::move(row));
    }
    return {{"rows",std::move(rows)},{"observedActive",std::move(active)},{"active",unknown("visible_rows_may_be_truncated_or_unreadable")}};
}
void initializeSlots(const Geometry& g,Json& o,const char* why){
    o["board"]=Json::object();o["bench"]=Json::object();
    for(const auto& s:g.slots)o[s.bench?"bench":"board"][s.id]={{"status","unknown"},{"reason",why},{"identity",unknown(why)},{"star",unknown(why)},{"equipment",unknown(why)}};
}
Json slots(const Frame& f,const Geometry& g,Detector& detector,const Catalog& c,const Appearance& appearance,Json& o,bool debug){
    auto [l,t,right,bottom]=g.roi;auto crop=makeFrame(right-l,bottom-t);
    for(int y=0;y<crop.height;++y)std::copy_n(pix(f,l,t+y),size_t(crop.width)*4,crop.bgra.data()+size_t(y)*crop.width*4);
    Json times=Json::object(),boxes=Json::array(),raw=Json::array();
    auto hits=detector.detect(crop,.35f,times,debug?&raw:nullptr);
    std::map<std::string,std::vector<HealthBar>> assigned;
    Json marks=Json::array();
    for(auto& bar:findHealthBars(f,g)){
        auto m=locateBar(bar,g);auto d=m.diagnostic();d["greenRun"]={bar.x,bar.y,bar.width};
        if(m.first && m.distance<=1 && m.alternate-m.distance>=.20){assigned[m.first->id].push_back(bar);d["slot"]=m.first->id;}
        marks.push_back(std::move(d));
    }
    for(const auto& s:g.slots){
        auto it=assigned.find(s.id);if(it==assigned.end() || it->second.size()!=1)continue;
        auto& bar=it->second.front();auto& cell=o[s.bench?"bench":"board"].at(s.id);
        cell={{"status","occupied"},{"source","compact_healthbar_geometry"},{"healthBar",{bar.x,bar.y,bar.width}},
              {"identity",appearance.identify(f,bar,s)},{"star",appearance.star(f,bar)},{"equipment",appearance.equipment(f,c,bar)}};
    }
    std::map<std::string,int> yoloUsed;
    for(auto b:hits){
        b.l+=l;b.r+=l;b.t+=t;b.b+=t;double x=(b.l+b.r)/2,y=b.b-8;SlotMatch m;
        for(const auto& s:g.slots)m.consider(s,std::hypot((s.x-x)/38.,(s.y-y)/(s.bench?32.:29.)));
        Json hit=m.diagnostic();hit["xyxy"]=boxJson(b);hit["score"]=b.score;hit["slot"]=nullptr;hit["anchor"]={x,y};
        if(m.first && m.distance<=.95 && m.alternate-m.distance>=.13){
            auto& cell=o[m.first->bench?"bench":"board"].at(m.first->id);
            if(!yoloUsed[m.first->id]++){
                if(cell["status"]=="occupied")cell["source"]="healthbar_and_yolo";
                else {cell["status"]="occupied";cell["source"]="yolo_pilot";cell.erase("reason");}
                cell["bodyBox"]=boxJson(b);cell["yoloScore"]=b.score;hit["slot"]=m.first->id;
            }else hit["unmappedReason"]="duplicate_slot";
        }else hit["unmappedReason"]=m.distance>.95?"out_of_grid":"ambiguous_slot";
        boxes.push_back(std::move(hit));
    }
    if(debug){for(auto& v:raw){auto& q=v["xyxy"];for(int i=0;i<4;++i)q[i]=q[i].get<float>()+(i%2?t:l);}o["visionDiagnostics"]={{"healthBars",std::move(marks)},{"yoloRawAbove015",std::move(raw)}};}
    o["timings"]["boardYolo"]=times;return boxes;
}
Json observe(IWICImagingFactory* factory,Ocr& ocr,Detector& detector,const Geometry& g,const Catalog& c,const Appearance& appearance,const Json& p){
    auto start=Clock::now();auto f=decodeImage(factory,fs::u8path(p.at("imagePath").get<std::string>()));
    Json o={{"kind","s19.full_state.experimental"},{"source","file"},{"authoritative",false},{"decisionReady",false},
        {"quality",{{"status","partial"},{"blockers",{"own_board_not_verified","occupancy_not_validated_across_matches","unit_identity_not_validated","unit_equipment_and_inventory_completeness_not_validated","phase_may_be_unknown"}}}},
        {"geometry",{{"width",f.width},{"height",f.height}}}};
    const bool debug=p.value("diagnostics",false);
    initializeSlots(g,o,"scene_gate_not_passed");
    if(f.width!=1280 || f.height!=720 || f.width!=g.width || f.height!=g.height){o["quality"]={{"status","unsupported"},{"blockers",{"requires_1280x720_client_image"}}};return o;}
    Reads r;readFixed(r,f);auto textStart=Clock::now();r.run(ocr,f);
    const auto& early=r.at("roundEarly");const auto& late=r.at("roundLate");
    auto round=[](const Text& t,char min){return t.confidence>=.9f && t.value.size()==3 && t.value[0]>=min && t.value[0]<='9' && t.value[1]=='-' && t.value[2]>='1' && t.value[2]<='9';};
    bool a=round(early,'1') && early.value.front()=='1', b=round(late,'2');
    o["round"]=a!=b?known(a?early.value:late.value,"ocr",a?early.confidence:late.confidence):unknown("round_not_verified");
    o["stage"]=a!=b?known((a?early.value:late.value)[0]-'0',"round_ocr"):unknown("round_not_verified");
    auto& phase=r.at("phase");
    o["phase"]=says(phase,"备战环节")?known("planning","ocr",phase.confidence):says(phase,"战斗环节")?known("combat","ocr",phase.confidence):unknown("phase_banner_not_visible");
    if(says(r.at("modal"),"选择一个",.8f)) o["phase"]=known("choice_modal","ocr",r.at("modal").confidence);
    const bool visible=o["round"].at("status")=="known" && (says(r.at("reroll"),"刷新") || says(r.at("buy"),"购买经验值")) && o["phase"].at("value")!="choice_modal";
    o["hudVisible"]=visible;
    if(visible){
        for(int i=0;i<5;++i){auto k=std::to_string(i+1);const auto& text=r.at("shopName"+k);int x=shopXs[i];
            if(text.confidence<.86f || !c.champions.contains(text.value))r.add("shopNameTight"+k,x-1,697,x+65,713);
        }
        r.run(ocr,f);
    }
    o["timings"]["ocrMs"]=ms(textStart);
    o["gold"]=visible?ocrNumber(r.at("gold"),999):unknown("hud_not_verified");
    o["level"]=unknown("level_hud_not_verified");o["xp"]=unknown("xp_not_verified");o["nextLevel"]=unknown("xp_or_purchase_price_not_verified");
    if(visible){std::smatch m;
        static const std::regex level("^([1-9]|10)级$"),xp("^([0-9]{1,3})/([0-9]{1,3})$");
        const auto& l=r.at("level");const auto& e=r.at("xp");
        if(l.confidence>=.86f && std::regex_match(l.value,m,level)){
            int lv=std::stoi(m[1]);o["level"]=known(lv,"ocr",l.confidence);
            constexpr int totals[]{0,2,2,6,10,20,36,60,68,68};
            if(lv==10)o["nextLevel"]=na("max_level_per_s19_local_rules");
            if(lv<10 && e.confidence>=.86f && std::regex_match(e.value,m,xp)){
                int current=std::stoi(m[1]),target=std::stoi(m[2]);
                if(target==totals[lv] && current<target){
                    o["xp"]=known({{"current",current},{"target",target}},"ocr_s19_rules",e.confidence);int deficit=target-current;
                    Json n={{"xpRemaining",deficit},{"purchaseCostGold",unknown("standard_buy_price_not_verified")},{"additionalGold",unknown("gold_or_buy_price_not_verified")}};
                    if(says(r.at("buy"),"购买经验值") && number(r.at("buyPrice"),4)==4){
                        int cost=((deficit+3)/4)*4;n["purchaseCostGold"]=known(cost,"derived_s19_standard_xp_purchase");
                        if(o["gold"].at("status")=="known") n["additionalGold"]=known(std::max(0,cost-o["gold"].at("value").get<int>()),"derived");
                    }o["nextLevel"]=known(std::move(n),"derived_xp_remaining",std::min(l.confidence,e.confidence));
                }
            }
        }
    }
    o["shop"]=Json::array();for(int i=0;i<5;++i){auto k=std::to_string(i+1);const auto& t=r.at("shopName"+k);const auto& tight=r.at("shopNameTight"+k);auto price=number(r.at("shopPrice"+k),10);
        Json s={{"slot",i+1},{"unit",unknown("shop_slot_not_verified")},{"costGold",unknown("shop_price_not_verified")},{"star",unknown("no_verified_offer")}};
        const Text* name=nullptr; const char* source="ocr_catalog";
        auto exact=[&](const Text& v){return v.confidence>=.86f && c.champions.contains(v.value);};
        if(exact(t))name=&t;
        if(exact(tight) && (!name || (tight.value==t.value && tight.confidence>t.confidence)))name=&tight;
        if(exact(t) && exact(tight) && t.value!=tight.value)name=nullptr;
        if(visible && !name && t.value==tight.value && std::min(t.confidence,tight.confidence)>=.50f && c.champions.contains(t.value) && price && *price==c.champions.at(t.value).at("cost")){name=&t;source="ocr_two_crops_and_catalog_cost";}
        if(visible && name){
            auto& champ=c.champions.at(name->value);s["unit"]=known({{"id",champ.at("id")},{"name",name->value}},source,name->confidence);s["star"]=shopStar(f,i);
            if(price && *price==champ.at("cost")) s["costGold"]=known(*price,"ocr_catalog",r.at("shopPrice"+k).confidence);
            else if(price) s["costGold"]={{"status","candidate"},{"value",*price},{"reason","catalog_cost_mismatch_or_special_offer"}};
        }o["shop"].push_back(std::move(s));
    }
    o["shopReroll"]={{"count",unknown("free_counter_not_verified")},{"costGold",unknown("reroll_price_not_verified")},{"hasFree",unknown("free_status_not_verified")}};
    if(visible && says(r.at("reroll"),"刷新")){
        auto price=number(r.at("rerollPrice"),10); auto qty=number(r.at("freeCount"),99);
        if(price){o["shopReroll"]["costGold"]=known(*price,"ocr",r.at("rerollPrice").confidence);
            if(*price==0)o["shopReroll"]["hasFree"]=known(true,"current_button_shows_zero_price",r.at("rerollPrice").confidence);
            if(*price==0 && qty && *qty>0){o["shopReroll"]["count"]=known(*qty,"counter_ocr_and_zero_price",std::min(r.at("freeCount").confidence,r.at("rerollPrice").confidence));o["shopReroll"]["hasFree"]=known(true,"counter_ocr_and_zero_price");}
            if(*price>0 && (!qty || *qty==0))o["shopReroll"]["hasFree"]=known(false,"current_button_shows_paid_price",r.at("rerollPrice").confidence);
        }
    }
    o["player"]={{"hp",unknown("own_rank_plate_not_verified")},{"rank",unknown("own_rank_plate_not_verified")},{"leaderboard",Json::array()}};
    o["inventory"]=unknown("hud_not_verified");o["traits"]=unknown("hud_not_verified");
    if(visible){
        o["player"]=playerPanel(f,r);o["inventory"]=inventory(f,c,r);o["traits"]=shownTraits(f,r,c);
        if(o["phase"].at("value")!="combat"){
            initializeSlots(g,o,"no_verified_occupancy_evidence");
            o["boardDetections"]=slots(f,g,detector,c,appearance,o,debug);
        }
    }
    if(debug)o["ocr"]=r.raw();
    if(o["phase"].at("value")=="combat")initializeSlots(g,o,"combat_slots_are_not_formation");
    o["timings"]["totalMs"]=ms(start);return o;
}
}
int wmain(int argc,wchar_t** argv){
    if(argc!=5 && argc!=6){std::cerr<<"full-state.exe <ocr-model-dir> <board-onnx> <geometry.json> <catalog.json> [appearance.json]\n";return 2;}
    try{Com com;ComPtr<IWICImagingFactory> factory;check(CoCreateInstance(CLSID_WICImagingFactory,nullptr,CLSCTX_INPROC_SERVER,IID_PPV_ARGS(&factory)),"WIC factory");
        Geometry g(argv[3]);Catalog c(argv[4],factory.Get()); Appearance appearance(argc==6?fs::path(argv[5]):fs::path{},factory.Get()); Ocr ocr(argv[1],"cpu",false,0,{}); Detector board(argv[2]);
        std::string line;while(std::getline(std::cin,line)){
            if(line.empty())continue;Json reply={{"version",1},{"id",nullptr}};
            try{if(line.size()>262144)throw std::runtime_error("request too large");auto req=Json::parse(line);reply["id"]=req.at("id");
                if(req.at("version")!=1 || req.at("method")!="observe")throw std::runtime_error("only file observe v1 is supported");
                reply["result"]=observe(factory.Get(),ocr,board,g,c,appearance,req.at("params"));
            }catch(const std::exception& e){reply["error"]={{"message",e.what()}};}
            std::cout<<reply.dump(-1,' ',false,Json::error_handler_t::replace)<<std::endl;
        }
    }catch(const std::exception& e){std::cerr<<e.what()<<'\n';return 1;}
}
