import { redirect } from "next/navigation";

/** 예전 주소. 결과물 보기는 메인 화면의 보기 방식으로 옮겼다 */
export default async function ViewPage({ searchParams }: { searchParams: Promise<{ sample?: string }> }) {
  const { sample } = await searchParams;
  redirect(`/?mode=read${sample ? `&sample=${encodeURIComponent(sample)}` : ""}`);
}
