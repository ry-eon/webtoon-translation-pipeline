import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "웹툰 번역 파이프라인 데모",
  description: "말풍선 검출 → OCR → 맥락 기반 번역 → 자동 평가. 단계별 측정과 모델 교체, A/B 비교가 내장된 파이프라인 데모.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ko">
      <body>{children}</body>
    </html>
  );
}
