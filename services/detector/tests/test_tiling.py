from app.tiling import Box, iou, mark_clipped, merge_boxes, plan_tiles


def test_single_tile_for_short_image():
    assert plan_tiles(800, 1000) == [(0, 1000)]


def test_tiles_cover_image_with_overlap():
    tiles = plan_tiles(800, 12000, tile_ratio=1.5, overlap=0.25)
    assert tiles[0][0] == 0 and tiles[-1][1] == 12000
    for (a0, a1), (b0, b1) in zip(tiles, tiles[1:]):
        assert b0 < a1  # 겹침
        assert a1 - a0 == 1200


def test_duplicate_from_two_tiles_is_merged():
    a = Box(100, 1000, 300, 1100, 0, 0.9, tiles=[0])
    b = Box(102, 1001, 299, 1102, 0, 0.8, tiles=[1])
    out = merge_boxes([a, b])
    assert len(out) == 1 and out[0].score == 0.9


def test_clipped_fragment_dropped_when_whole_exists():
    tiles = [(0, 1200), (900, 2100)]
    whole = Box(100, 850, 300, 1100, 0, 0.9, tiles=[0])
    frag2 = Box(100, 900, 300, 1100, 0, 0.7, tiles=[1])
    mark_clipped([whole], tiles[0], 2100)
    mark_clipped([frag2], tiles[1], 2100)
    assert not whole.clipped and frag2.clipped
    out = merge_boxes([whole, frag2])
    assert len(out) == 1 and iou(out[0], whole) == 1.0


def test_two_fragments_are_unioned():
    # 겹침 영역보다 큰 말풍선: 양쪽 타일에서 모두 잘림
    top = Box(100, 800, 400, 1200, 0, 0.8, clipped=True, tiles=[0])
    bottom = Box(105, 900, 398, 1400, 0, 0.85, clipped=True, tiles=[1])
    out = merge_boxes([top, bottom])
    assert len(out) == 1
    assert (out[0].y1, out[0].y2) == (800, 1400)


def test_different_classes_not_merged():
    a = Box(100, 100, 300, 300, 0, 0.9, tiles=[0])
    b = Box(110, 110, 290, 290, 1, 0.9, tiles=[0])
    assert len(merge_boxes([a, b])) == 2
