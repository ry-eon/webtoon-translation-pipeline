"""Pepper&Carrot SVG 에서 텍스트 블록을 뽑는다 (flowRoot / text 요소 하나 = 블록 하나)."""
import html, json, re, sys

def blocks(path):
    s = open(path, encoding="utf-8").read()
    out = []
    for m in re.finditer(r"<(flowRoot|text)\b[\s\S]*?</\1>", s):
        body = m.group(0)
        lines = re.findall(r"<(?:flowPara|tspan)\b[^>]*>([\s\S]*?)</(?:flowPara|tspan)>", body)
        if m.group(1) == "text":
            # 줄 단위 tspan(sodipodi:role="line")만 줄로 본다
            lines = re.findall(r'<tspan\b[^>]*sodipodi:role="line"[^>]*>([\s\S]*?)</tspan>', body) or lines
        clean = [html.unescape(re.sub(r"<[^>]+>", "", l)).strip() for l in lines]
        text = " ".join(l for l in clean if l)
        if text:
            out.append(text)
    return out

if __name__ == "__main__":
    print(json.dumps({p: blocks(p) for p in sys.argv[1:]}, ensure_ascii=False, indent=1))
