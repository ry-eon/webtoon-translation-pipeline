"""ONNX Runtime 기반 RT-DETR-v2 말풍선/텍스트 검출기."""
from __future__ import annotations

import os
import time
from typing import Dict, List, Tuple

import numpy as np
import onnxruntime as ort
from PIL import Image

from .tiling import Box, mark_clipped, merge_boxes, plan_tiles

LABELS = {0: "bubble", 1: "text_bubble", 2: "text_free"}
INPUT_SIZE = 640
MODEL_ID = "ogkalu/comic-text-and-bubble-detector"


class Detector:
    def __init__(self, model_path: str):
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = int(os.environ.get("ORT_THREADS", "2"))
        self.session = ort.InferenceSession(
            model_path, sess_options=opts, providers=["CPUExecutionProvider"]
        )
        self.model_file = os.path.basename(model_path)

    def _infer_tile(self, tile: Image.Image, conf: float) -> List[Box]:
        w, h = tile.size
        # 학습 전처리와 동일: 비율 무시 640x640 bilinear 리사이즈, 0~1 스케일, 정규화 없음
        arr = np.asarray(
            tile.resize((INPUT_SIZE, INPUT_SIZE), Image.BILINEAR), dtype=np.float32
        )
        arr = (arr / 255.0).transpose(2, 0, 1)[None]
        labels, boxes, scores = self.session.run(
            None,
            {"images": arr, "orig_target_sizes": np.array([[w, h]], dtype=np.int64)},
        )
        out: List[Box] = []
        for lab, box, score in zip(labels[0], boxes[0], scores[0]):
            if score < conf:
                continue
            x1, y1, x2, y2 = (float(v) for v in box)
            x1, x2 = max(0.0, x1), min(float(w), x2)
            y1, y2 = max(0.0, y1), min(float(h), y2)
            if x2 - x1 < 2 or y2 - y1 < 2:
                continue
            out.append(Box(x1, y1, x2, y2, int(lab), float(score)))
        return out

    def detect(
        self,
        image: Image.Image,
        conf: float = 0.4,
        tile_ratio: float = 1.5,
        overlap: float = 0.25,
        iou_thr: float = 0.5,
    ) -> Dict:
        image = image.convert("RGB")
        width, height = image.size
        tiles: List[Tuple[int, int]] = plan_tiles(width, height, tile_ratio, overlap)

        t0 = time.perf_counter()
        all_boxes: List[Box] = []
        raw_count = 0
        for idx, (y0, y1) in enumerate(tiles):
            found = self._infer_tile(image.crop((0, y0, width, y1)), conf)
            raw_count += len(found)
            for b in found:  # 타일 좌표 → 원본 좌표
                b.y1 += y0
                b.y2 += y0
                b.tiles = [idx]
            mark_clipped(found, (y0, y1), height)
            all_boxes.extend(found)
        t1 = time.perf_counter()

        merged = merge_boxes(all_boxes, iou_thr=iou_thr)
        merged.sort(key=lambda b: (b.y1, b.x1))
        t2 = time.perf_counter()

        return {
            "model": {"id": MODEL_ID, "file": self.model_file, "license": "Apache-2.0"},
            "image": {"width": width, "height": height},
            "params": {
                "conf": conf,
                "tile_ratio": tile_ratio,
                "overlap": overlap,
                "iou": iou_thr,
            },
            "tiles": [{"index": i, "y0": a, "y1": b} for i, (a, b) in enumerate(tiles)],
            "boxes": [
                {
                    "id": f"d{i}",
                    "cls": b.cls,
                    "label": LABELS.get(b.cls, str(b.cls)),
                    "score": round(b.score, 4),
                    "x1": round(b.x1, 1),
                    "y1": round(b.y1, 1),
                    "x2": round(b.x2, 1),
                    "y2": round(b.y2, 1),
                    "merged_from_tiles": b.tiles,
                }
                for i, b in enumerate(merged)
            ],
            "stats": {"raw_boxes": raw_count, "merged_boxes": len(merged)},
            "timing_ms": {
                "inference": round((t1 - t0) * 1000, 1),
                "merge": round((t2 - t1) * 1000, 2),
            },
        }
