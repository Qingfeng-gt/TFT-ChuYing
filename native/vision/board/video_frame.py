"""S19 录像增强。对准备阶段的完整截图或指定时间的本地录像执行只读识别。"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
import time

from PIL import Image

import candidate_recovery
import test_frame
import video_recovery
import video_clip

HERE = Path(__file__).resolve().parent
CANDIDATE = HERE.parents[2] / 'dataset-export/s19-generalization-1213/candidate'


class VideoPipeline:
    def __init__(self, base):
        self.base = base

    def close(self):
        self.base.close()

    def run(self, path: Path, out: Path, threshold: float, topk: int, seconds=None):
        if path.suffix.lower() in video_clip.EXTENSIONS:
            if seconds is None:
                raise ValueError('请选择录像的时间点（秒）')
            return video_clip.analyze_clip(self, path, out, float(seconds), threshold, topk)
        return self.analyze(path, out, threshold, topk)

    def analyze(self, image_path: Path, out_path: Path, threshold: float, topk: int) -> dict:
        if threshold != candidate_recovery.HIGH or topk < 1:
            raise ValueError('录像增强需要默认占位阈值 0.35 和正数 topk')
        if image_path.resolve() == out_path.resolve():
            raise ValueError('输出路径不能覆盖原图')
        start = time.perf_counter()
        result = self.base.analyze(image_path, out_path, threshold, max(2, topk))
        result['labels'] = {}  # Never overlay previous corrections on an evaluation.
        timings = result['timings']['python']
        decode = time.perf_counter()
        with Image.open(image_path) as original:
            image = original.convert('RGB')
        classify = time.perf_counter()
        video_recovery.recover(result, image, self.base.hero_classifier, topk)
        if topk == 1:
            for d in result['detections']:
                d['heroes'] = d.get('heroes', [])[:1]
            for item in result['equipment']:
                item['predictions'] = item['predictions'][:1]
        render = time.perf_counter()
        if result['videoRecovery']['added'] or any('originalSlot' in d for d in result['detections']):
            canvas = image.resize(video_recovery.CLIENT_SIZE, Image.Resampling.LANCZOS)
            test_frame.annotate(canvas, result['detections'], result['equipment']).save(out_path, quality=92)
        end = time.perf_counter()
        timings['decodeMs'] = round(timings['decodeMs'] + (classify - decode) * 1000, 1)
        timings['classifyMs'] = round(timings['classifyMs'] + (render - classify) * 1000, 1)
        timings['annotateMs'] = round(timings['annotateMs'] + (end - render) * 1000, 1)
        timings['totalMs'] = round((end - start) * 1000, 1)
        return result


def make_pipeline(candidate: Path = CANDIDATE, exe=None, full_state_exe=None):
    for name in candidate_recovery.PAIR:
        if not (candidate / name).is_file():
            raise FileNotFoundError(f'录像增强缺少 94 类候选模型文件 {candidate / name}')
    pilot = test_frame.find_board_pilot(exe)
    if not pilot:
        raise FileNotFoundError('录像增强需要 board-pilot.exe，请先运行 native/vision/setup-board-detector.ps1')
    settings = dict(TFT_REVIEW_MODEL=str(candidate.resolve()), TFT_BASELINE='0',
                    TFT_S19_RECOVERY='1', TFT_S19_MULTIVIEW='1')
    previous = {k: os.getenv(k) for k in settings}
    try:
        os.environ.update(settings)
        # Pipeline checks both file digests before it starts native processes.
        base = test_frame.Pipeline(pilot, test_frame.find_full_state(full_state_exe))
    finally:
        for k, value in previous.items():
            if value is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = value
    return VideoPipeline(base)


def serve(pipeline):
    """Same image protocol as test_frame.serve, without the review/write channel."""
    for line in sys.stdin:
        if not line.strip():
            continue
        request_id = None
        try:
            req = json.loads(line)
            request_id = req.get('id')
            if 'review' in req:
                raise ValueError('录像增强只读，不能写入纠错库')
            result = pipeline.run(Path(req['imagePath']), Path(req['out']),
                                  float(req.get('threshold', .35)), int(req.get('topk', 5)), req.get('seconds'))
            reply = dict(id=request_id, result=result)
        except Exception as error:
            reply = dict(id=request_id, error=str(error))
        print(json.dumps(reply, ensure_ascii=False, separators=(',', ':')), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('image', type=Path, nargs='?')
    parser.add_argument('--candidate', type=Path, default=CANDIDATE, help='已校验的 94 类模型目录')
    parser.add_argument('--exe', help='board-pilot.exe 路径')
    parser.add_argument('--full-state-exe', help='full-state.exe 路径')
    parser.add_argument('--topk', type=int, default=5)
    parser.add_argument('--at', type=float, help='读取本地录像的时间点（秒）')
    parser.add_argument('--out', type=Path, help='叠框图输出路径')
    parser.add_argument('--serve', action='store_true')
    args = parser.parse_args()
    if not args.serve and not args.image:
        parser.error('请指定准备阶段的完整截图或录像路径')
    try:
        pipeline = make_pipeline(args.candidate, args.exe, args.full_state_exe)
    except (ValueError, OSError) as error:
        parser.error(str(error))
    try:
        if args.serve:
            serve(pipeline)
        else:
            out = args.out or HERE / 'runs/test-frame' / f'{args.image.stem}-video.jpg'
            result = pipeline.run(args.image, out, .35, args.topk, args.at)
            print(json.dumps(result, ensure_ascii=False, indent=2))
    except (ValueError, OSError) as error:
        parser.error(str(error))
    finally:
        pipeline.close()


if __name__ == '__main__':
    main()
