"""말풍선 검출 API (Hugging Face Space 배포용).

- 업로드 이미지는 메모리에서만 처리하고 저장하지 않는다.
- IP당 rate limit, 파일 크기·해상도 제한.
"""
from __future__ import annotations

import io
import os
import threading
import time
from collections import defaultdict, deque
from typing import Deque, Dict, Optional

from fastapi import FastAPI, File, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from PIL import Image

from .detector import LABELS, MODEL_ID, Detector

MAX_BYTES = int(os.environ.get("MAX_UPLOAD_BYTES", 10 * 1024 * 1024))
MAX_WIDTH = int(os.environ.get("MAX_WIDTH", 2400))
MAX_HEIGHT = int(os.environ.get("MAX_HEIGHT", 30000))
MAX_PIXELS = int(os.environ.get("MAX_PIXELS", 40_000_000))
RATE_LIMIT = int(os.environ.get("RATE_LIMIT_PER_MIN", 12))
MODEL_PATH = os.environ.get(
    "MODEL_PATH", os.path.join(os.path.dirname(__file__), "..", "models", "detector.onnx")
)
ALLOWED_ORIGINS = [
    o.strip() for o in os.environ.get("ALLOWED_ORIGINS", "*").split(",") if o.strip()
]

Image.MAX_IMAGE_PIXELS = MAX_PIXELS  # decompression bomb 방지

app = FastAPI(title="Webtoon bubble detector", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_methods=["GET", "POST"],
    allow_headers=["*"],
)

_detector: Optional[Detector] = None
_infer_lock = threading.Lock()  # CPU Space: 동시 추론 1개로 제한
_hits: Dict[str, Deque[float]] = defaultdict(deque)
_hits_lock = threading.Lock()


def get_detector() -> Detector:
    global _detector
    if _detector is None:
        _detector = Detector(MODEL_PATH)
    return _detector


def client_ip(request: Request) -> str:
    # HF Space / 프록시 뒤에서는 X-Forwarded-For 의 첫 값이 실제 클라이언트
    fwd = request.headers.get("x-forwarded-for")
    if fwd:
        return fwd.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


def check_rate_limit(ip: str, now: Optional[float] = None) -> None:
    now = time.monotonic() if now is None else now
    with _hits_lock:
        q = _hits[ip]
        while q and now - q[0] > 60:
            q.popleft()
        if len(q) >= RATE_LIMIT:
            retry = int(60 - (now - q[0])) + 1
            raise HTTPException(
                status_code=429,
                detail=f"rate limit: {RATE_LIMIT} requests/min",
                headers={"Retry-After": str(retry)},
            )
        q.append(now)
        if len(_hits) > 10000:  # 메모리 보호
            for k in [k for k, v in _hits.items() if not v]:
                del _hits[k]


@app.on_event("startup")
def _warmup() -> None:
    if os.path.exists(MODEL_PATH):
        get_detector()


@app.get("/")
def root():
    return {
        "service": "webtoon-bubble-detector",
        "model": MODEL_ID,
        "endpoints": ["GET /health", "POST /detect"],
    }


@app.get("/health")
def health():
    return {
        "ok": True,
        "model": MODEL_ID,
        "model_loaded": _detector is not None,
        "labels": LABELS,
        "limits": {
            "max_bytes": MAX_BYTES,
            "max_width": MAX_WIDTH,
            "max_height": MAX_HEIGHT,
            "rate_limit_per_min": RATE_LIMIT,
        },
    }


@app.post("/detect")
def detect(
    request: Request,
    file: UploadFile = File(...),
    conf: float = Query(0.4, ge=0.05, le=0.95),
    tile_ratio: float = Query(1.5, ge=0.5, le=4.0),
    overlap: float = Query(0.25, ge=0.0, le=0.6),
    iou: float = Query(0.5, ge=0.1, le=0.9),
):
    check_rate_limit(client_ip(request))

    t0 = time.perf_counter()
    data = file.file.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise HTTPException(413, f"file too large (max {MAX_BYTES // (1024 * 1024)}MB)")
    try:
        image = Image.open(io.BytesIO(data))
        image.load()
    except Exception:
        raise HTTPException(400, "not a valid image")
    w, h = image.size
    if w > MAX_WIDTH or h > MAX_HEIGHT or w * h > MAX_PIXELS:
        raise HTTPException(
            413, f"image too large: {w}x{h} (max {MAX_WIDTH}x{MAX_HEIGHT})"
        )
    if w < 32 or h < 32:
        raise HTTPException(400, "image too small")
    t1 = time.perf_counter()

    with _infer_lock:
        result = get_detector().detect(
            image, conf=conf, tile_ratio=tile_ratio, overlap=overlap, iou_thr=iou
        )
    del data, image  # 저장하지 않고 폐기

    result["timing_ms"]["decode"] = round((t1 - t0) * 1000, 1)
    result["timing_ms"]["total"] = round((time.perf_counter() - t0) * 1000, 1)
    return result
