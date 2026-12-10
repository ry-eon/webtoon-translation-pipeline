"""세로로 긴 웹툰 이미지를 위한 타일 분할 / 박스 병합.

모델(RT-DETR-v2)은 640x640으로 리사이즈된 입력으로 학습됐다. 800x12000 같은
세로 스트립을 통째로 640x640에 넣으면 말풍선이 수 픽셀로 뭉개지므로,
가로 폭 기준으로 일정 비율의 타일로 잘라 검출한 뒤 원본 좌표로 복원한다.

타일 경계에 걸린 말풍선은 양쪽 타일에서 잘린 박스로 나타난다. 처리 규칙:
  1. 타일의 '내부 절단선'에 닿은 박스는 clipped 로 표시한다.
  2. clipped 박스가 (다른 타일에서 온) 온전한 박스에 대부분 포함되면 버린다.
  3. clipped 박스끼리 겹치면 같은 물체의 위/아래 조각으로 보고 합친다(union).
  4. 마지막으로 클래스별 NMS.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import List, Tuple


@dataclass
class Box:
    x1: float
    y1: float
    x2: float
    y2: float
    cls: int
    score: float
    clipped: bool = False
    tiles: List[int] = field(default_factory=list)

    @property
    def area(self) -> float:
        return max(0.0, self.x2 - self.x1) * max(0.0, self.y2 - self.y1)


def plan_tiles(
    width: int, height: int, tile_ratio: float = 1.5, overlap: float = 0.25
) -> List[Tuple[int, int]]:
    """(y0, y1) 타일 구간 목록. 타일 높이 = width * tile_ratio.

    이미지가 타일 하나에 들어가면 [(0, height)] 하나만 반환한다.
    """
    if width <= 0 or height <= 0:
        raise ValueError("invalid image size")
    if not 0.0 <= overlap < 0.9:
        raise ValueError("overlap must be in [0, 0.9)")
    tile_h = max(64, int(round(width * tile_ratio)))
    if height <= tile_h * 1.15:  # 살짝 넘는 정도는 자르지 않는다
        return [(0, height)]
    stride = max(1, int(round(tile_h * (1.0 - overlap))))
    tiles: List[Tuple[int, int]] = []
    y = 0
    while True:
        y1 = min(height, y + tile_h)
        if y1 == height:
            # 마지막 타일은 높이를 유지한 채 위로 당겨 붙인다(작은 꼬리 타일 방지)
            tiles.append((max(0, height - tile_h), height))
            break
        tiles.append((y, y1))
        y += stride
    return tiles


def _inter(a: Box, b: Box) -> float:
    w = min(a.x2, b.x2) - max(a.x1, b.x1)
    h = min(a.y2, b.y2) - max(a.y1, b.y1)
    return w * h if w > 0 and h > 0 else 0.0


def iou(a: Box, b: Box) -> float:
    i = _inter(a, b)
    u = a.area + b.area - i
    return i / u if u > 0 else 0.0


def iomin(a: Box, b: Box) -> float:
    """교집합 / 작은 박스 넓이. 잘린 조각이 온전한 박스에 포함되는지 판단용."""
    m = min(a.area, b.area)
    return _inter(a, b) / m if m > 0 else 0.0


def _x_overlap(a: Box, b: Box) -> float:
    w = min(a.x2, b.x2) - max(a.x1, b.x1)
    m = min(a.x2 - a.x1, b.x2 - b.x1)
    return w / m if m > 0 and w > 0 else 0.0


def mark_clipped(
    boxes: List[Box], tile: Tuple[int, int], height: int, margin: float = 4.0
) -> None:
    """타일의 내부 절단선(이미지 끝이 아닌 변)에 닿은 박스를 clipped 로 표시."""
    y0, y1 = tile
    for b in boxes:
        top_cut = y0 > 0 and b.y1 <= y0 + margin
        bottom_cut = y1 < height and b.y2 >= y1 - margin
        b.clipped = bool(top_cut or bottom_cut)


def nms(boxes: List[Box], iou_thr: float) -> List[Box]:
    out: List[Box] = []
    for b in sorted(boxes, key=lambda b: b.score, reverse=True):
        if all(iou(b, k) < iou_thr for k in out):
            out.append(b)
    return out


def merge_boxes(
    boxes: List[Box], iou_thr: float = 0.5, contain_thr: float = 0.7
) -> List[Box]:
    """여러 타일에서 모은 박스(원본 좌표)를 클래스별로 병합."""
    result: List[Box] = []
    for cls in sorted({b.cls for b in boxes}):
        group = [b for b in boxes if b.cls == cls]
        whole = [b for b in group if not b.clipped]
        clipped = [b for b in group if b.clipped]

        # 2. 온전한 박스에 포함되는 조각 제거
        clipped = [
            c for c in clipped if not any(iomin(c, w) >= contain_thr for w in whole)
        ]

        # 3. 조각끼리 합치기 (서로 다른 타일, 가로로 거의 같은 위치, 세로로 겹침)
        merged = True
        while merged:
            merged = False
            for i in range(len(clipped)):
                for j in range(i + 1, len(clipped)):
                    a, b = clipped[i], clipped[j]
                    if set(a.tiles) == set(b.tiles):
                        continue
                    if _inter(a, b) > 0 and _x_overlap(a, b) >= 0.7:
                        clipped[i] = Box(
                            min(a.x1, b.x1),
                            min(a.y1, b.y1),
                            max(a.x2, b.x2),
                            max(a.y2, b.y2),
                            cls,
                            max(a.score, b.score),
                            clipped=True,
                            tiles=sorted(set(a.tiles) | set(b.tiles)),
                        )
                        del clipped[j]
                        merged = True
                        break
                if merged:
                    break

        # 4. NMS. 합쳐진 조각은 점수가 같으면 온전한 박스보다 뒤로 가게 살짝 낮춘다.
        kept = nms(whole + clipped, iou_thr)
        # NMS 후에도 남은 '작은 박스가 큰 박스에 거의 포함'되는 중복 제거
        final: List[Box] = []
        for b in sorted(kept, key=lambda b: b.area, reverse=True):
            if any(iomin(b, k) >= 0.9 and b.clipped for k in final):
                continue
            final.append(b)
        result.extend(final)
    return result
