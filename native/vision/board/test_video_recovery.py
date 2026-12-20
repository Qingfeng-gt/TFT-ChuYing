"""Image-only regression tests. No native processes, GPU or training data required."""
import io
import json
import unittest
from unittest.mock import Mock, patch

from PIL import Image, ImageDraw

import video_frame
import video_recovery as video


def scene():
    return Image.new('RGB', video.VIDEO_SIZE, (91, 103, 85))


def bar(image, x, y, color=(40, 198, 39), height=2):
    draw = ImageDraw.Draw(image)
    draw.rectangle((x-16, y-2, x+16, y+height+1), (12, 25, 16))
    draw.rectangle((x-14, y, x+14, y+height-1), color)


def rank(key='A', score=.82, second=.06):
    return [dict(key=key, name=key, score=score), dict(key='other', name='other', score=second)]


def output(*detections):
    return dict(detections=list(detections), board={}, bench={}, fullState={'phase': {'value': None}})


class VideoTests(unittest.TestCase):
    def setUp(self):
        self.image = scene()
        self.anchor = video.Anchor(402, 195, 402, 150)
        self.model = Mock()
        self.model.topk.return_value = rank()
        self.anchors = {'R1_C4': self.anchor, 'SLOT_5': video.Anchor(398, 351, 398, 313)}

    def run_read(self, result, topk=5):
        with patch.object(video, 'locate', return_value=self.anchors):
            video.recover(result, self.image, self.model, topk)

    def test_bright_pale_and_thick_bars(self):
        bar(self.image, 402, 150)
        bar(self.image, 398, 313, (158, 202, 169))
        bar(self.image, 320, 196, height=6)
        points = video.green_bars(self.image)
        self.assertEqual(len(points), 2)
        self.assertEqual(set(video.locate(points)), set(self.anchors))
        self.assertFalse(video.locate(points[:1]))
        self.assertFalse(video.locate(points * 100))

    def test_short_champions_and_tall_champions(self):
        anchors = video.locate([(349, 175), (293, 159), (455, 135), (428, 248), (486, 257)])
        self.assertIn('R1_C3', anchors)
        self.assertNotIn('R2_C3', anchors)
        large = video.Anchor(420, 195, 420, 117)
        self.model.topk.side_effect = [rank('wrong', .2)] + [rank('right', .55)] * 4
        boxes, views, passed = video.read_anchor(self.image, large, self.model, 1)
        self.assertTrue(passed)
        self.assertEqual(boxes, large.tall_boxes())
        self.assertEqual(views[0][0]['key'], 'right')

    def test_multiple_weak_or_conflicting_guesses_are_not_proof(self):
        self.assertFalse(video.stable([rank(score=.16)] * 4))
        self.assertFalse(video.stable([rank(score=.4, second=.2)] * 4))
        self.assertFalse(video.stable([rank()] * 3 + [rank('B')]))
        self.assertFalse(video.stable([rank()] * 3 + [rank()[:1]]))
        self.assertTrue(video.stable([rank(score=.41)] * 4))

    def test_supplement_and_keep_native_state_untouched(self):
        result = output()
        result['board']['R1_C4'] = dict(status='unknown', equipment={'value': []})
        self.model.topk.return_value = rank(score=.45)
        self.run_read(result, 1)
        self.assertEqual(result['videoRecovery']['added'], 2)
        self.assertEqual(result['board']['R1_C4']['status'], 'occupied')
        self.assertEqual(result['board']['R1_C4']['equipment']['value'], [])
        self.assertEqual(result['bench']['SLOT_5']['source'], 'videoBar')
        self.assertEqual(result['fullState'], {'phase': {'value': None}})
        for d in result['detections']:
            self.assertEqual(len(d['heroes']), 1)
            self.assertEqual(d['score'], 0)
            self.assertFalse(d['uncertain'])
            self.assertEqual(len(d['videoViews']), 4)
            self.assertEqual(d['cropBox'], video.client_box(self.anchors[d['slot']].boxes()[0]))
        self.assertIn('matchingTraits', result['detections'][0]['heroes'][0])

    def test_conflicting_detection_and_forge(self):
        old = dict(slot='R1_C4', uncertain=True, heroes=rank('B'))
        result = output(old)
        result['bench']['SLOT_5'] = dict(forge={'type': 'UNKNOWN'})
        self.run_read(result)
        self.assertTrue(old['uncertain'])
        self.assertEqual(len(result['detections']), 1)
        self.assertEqual(old['heroes'][0]['key'], 'B')
        self.assertNotIn('videoAgreement', old)
        self.model.topk.return_value = rank('B')
        self.run_read(result)
        self.assertFalse(old['uncertain'])
        self.assertTrue(old['videoAgreement'])
        self.assertEqual(result['videoRecovery']['confirmed'], 1)

    def test_unknown_phase_needs_grid_and_planning_preserves_native(self):
        d = dict(slot='R1_C4', heroes=rank(), uncertain=False)
        result = output(d)
        video.recover(result, self.image, self.model, 3)
        self.assertEqual(result['videoRecovery']['skipped'], 'noGrid')
        self.assertTrue(d['uncertain'])
        d['uncertain'] = False
        result['fullState']['phase']['value'] = 'planning'
        video.recover(result, self.image, self.model, 3)
        self.assertFalse(d['uncertain'])

    def test_skips_non_planning_errors_and_cropped_images(self):
        for phase, error, reason in [('choice_modal', None, 'phase'), ('combat', None, 'phase'),
                                      (None, 'fullStateError', 'error'), (None, 'recoveryError', 'error'),
                                      (None, None, 'size')]:
            with self.subTest(phase=phase, error=error):
                result = output(dict(slot='R1_C4', heroes=rank()))
                result['fullState']['phase']['value'] = phase
                if error:
                    result[error] = 'failed'
                im = scene() if reason != 'size' else scene().crop((0, 0, 640, 480))
                video.recover(result, im, self.model, 5)
                self.assertEqual(result['videoRecovery']['skipped'], reason)
                self.assertTrue(result['detections'][0]['uncertain'])
        self.model.topk.assert_not_called()

    def test_duplicates_unmapped_and_dark_tooltip(self):
        result = output(*(dict(slot=s, heroes=rank()) for s in ['R1_C4', 'R1_C4', None]))
        ImageDraw.Draw(self.image).rectangle((365, 320, 432, 366), (8, 16, 18))
        self.run_read(result)
        self.assertEqual(len(result['detections']), 3)
        self.assertTrue(all(d.get('uncertain') for d in result['detections']))
        self.model.topk.assert_not_called()

    def test_overlap_keeps_weak_box_for_review(self):
        weak = dict(slot='R2_C4', score=.36, xyxy=[569, 240, 635, 300], heroes=rank())
        self.run_read(output(weak))
        self.assertTrue(weak['uncertain'])
        self.assertEqual(weak['videoConflict'], 'R1_C4')

    def test_shifted_bench_keeps_both_heroes_and_original_slot(self):
        self.anchors = {
            'SLOT_8': video.Anchor(584, 351, 588, 305),
            'SLOT_9': video.Anchor(635, 351, 641, 305),
        }
        d = dict(slot='SLOT_9', xyxy=[840, 451, 910, 534], score=.72, heroes=rank('B'))
        result = output(d)
        self.run_read(result)
        self.assertEqual((d['originalSlot'], d['slot']), ('SLOT_9', 'SLOT_8'))
        self.assertEqual(result['detections'][1]['slot'], 'SLOT_9')
        self.assertEqual(result['detections'][1]['heroes'][0]['key'], 'A')
        self.assertEqual({s['status'] for s in result['bench'].values()}, {'occupied'})

    def test_real_bar_or_occupied_neighbor_prevents_reassignment(self):
        self.anchors = {
            'SLOT_8': video.Anchor(584, 351, 588, 305),
            'SLOT_9': video.Anchor(635, 351, 641, 305),
        }
        d = dict(slot='SLOT_9', xyxy=[840, 451, 910, 534], score=.72, heroes=rank('B'))
        result = output(d)
        result['bench']['SLOT_9'] = dict(healthBar={'x': 100})
        self.run_read(result)
        self.assertNotIn('originalSlot', d)
        result = output(d, dict(slot='SLOT_8', xyxy=[840, 451, 910, 534], score=.85, heroes=rank()))
        self.run_read(result)
        self.assertNotIn('originalSlot', d)

    def test_native_resolution_and_no_threshold_bypass(self):
        bar(self.image, 402, 150)
        bar(self.image, 398, 313)
        result = output()
        video.recover(result, self.image.resize((1280, 720)), self.model, 1)
        self.assertEqual(result['videoRecovery']['added'], 2)
        base = Mock()
        self.assertRaises(ValueError, video_frame.VideoPipeline(base).analyze, None, None, .15, 5)
        base.analyze.assert_not_called()

    def test_server_does_not_accept_reviews_and_recovers_after_error(self):
        pipeline = Mock()
        pipeline.run.return_value = {'frame': 'ok'}
        requests = ['{', '{"id":1,"review":{"action":"save"}}', '{"id":2,"imagePath":"a.png","out":"b.jpg"}']
        with patch('sys.stdin', io.StringIO('\n'.join(requests))), patch('sys.stdout', new_callable=io.StringIO) as out:
            video_frame.serve(pipeline)
        replies = [json.loads(line) for line in out.getvalue().splitlines()]
        self.assertIn('error', replies[0])
        self.assertIn('只读', replies[1]['error'])
        self.assertEqual(replies[2], dict(id=2, result={'frame': 'ok'}))
        pipeline.run.assert_called_once()


if __name__ == '__main__':
    unittest.main()
