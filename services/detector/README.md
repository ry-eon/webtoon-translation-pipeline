---
title: Webtoon Bubble Detector
emoji: 💬
colorFrom: indigo
colorTo: pink
sdk: docker
app_port: 7860
license: apache-2.0
---

# Webtoon bubble detector

`ogkalu/comic-text-and-bubble-detector` (RT-DETR-v2, Apache-2.0)를 ONNX Runtime(CPU)으로 서빙하는 FastAPI 서버.
세로로 긴 웹툰 이미지를 겹침을 둔 타일로 나눠 검출하고, 원본 좌표로 복원해 병합한다.

## API

### `POST /detect`
multipart `file` (이미지). 쿼리: `conf`(0.4) `tile_ratio`(1.5) `overlap`(0.25) `iou`(0.5)

```json
{
  "model": {"id": "ogkalu/comic-text-and-bubble-detector", "file": "detector.onnx", "license": "Apache-2.0"},
  "image": {"width": 800, "height": 12000},
  "tiles": [{"index": 0, "y0": 0, "y1": 1200}],
  "boxes": [{"id": "d0", "cls": 1, "label": "text_bubble", "score": 0.93,
             "x1": 120.0, "y1": 340.5, "x2": 410.2, "y2": 520.0, "merged_from_tiles": [0]}],
  "stats": {"raw_boxes": 41, "merged_boxes": 33},
  "timing_ms": {"decode": 35.1, "inference": 2210.4, "merge": 0.4, "total": 2250.2}
}
```

클래스: `0 bubble`(말풍선 외곽) / `1 text_bubble`(말풍선 안 텍스트) / `2 text_free`(말풍선 밖 텍스트·효과음)

### `GET /health`
모델 로드 여부와 제한값.

## 제한
- IP당 분당 12회 (`RATE_LIMIT_PER_MIN`), 초과 시 429 + `Retry-After`
- 파일 10MB, 2400x30000px 이하
- 업로드 이미지는 메모리에서만 처리하고 저장하지 않음

## 로컬 실행
```bash
python -m venv .venv && .venv/bin/pip install -r requirements.txt pytest
mkdir -p models && curl -L -o models/detector.onnx \
  https://huggingface.co/ogkalu/comic-text-and-bubble-detector/resolve/main/detector.onnx
.venv/bin/uvicorn app.main:app --port 7860
.venv/bin/pytest
```
