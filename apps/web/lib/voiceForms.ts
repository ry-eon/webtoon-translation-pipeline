/**
 * 번역문에서 인물별 말투 표지를 센다: 일인칭, 상대를 부르는 말, 문장 끝 어미 계열.
 * 짝 비교는 한 줄씩 보기 때문에 "같은 인물이 한 쪽 안에서 あんた 와 あなた 를 섞어 쓴다" 같은 차이를 세지 못한다.
 * 이 표는 판정이 아니라 세기다: 어느 쪽이 낫다고 말하지 않고, 한 인물에게 쓰인 꼴이 몇 가지인지만 보여 준다.
 * 낱말 목록이 언어마다 필요하다. 지금은 일본어와 한국어만 있다.
 */
type Forms = { first: [string, RegExp][]; second: [string, RegExp][]; endings: [string, RegExp][] };

const FORMS: Record<string, Forms> = {
  ja: {
    first: [
      ["私", /私|わたし|わたくし/g],
      ["あたし", /あたし/g],
      ["わし", /わし|ワシ/g],
      ["俺", /俺|おれ|オレ/g],
      ["僕", /僕|ぼく|ボク/g],
    ],
    second: [
      ["あなた", /あなた|貴方/g],
      ["あんた", /あんた/g],
      ["お前", /お前|おまえ/g],
      ["おぬし", /おぬし|お主/g],
      ["君", /君|きみ/g],
      ["貴様", /貴様|きさま/g],
    ],
    // 문장 끝에서만 본다. 위에서부터 먼저 맞는 것 하나
    endings: [
      ["〜じゃ", /(じゃ|じゃな|じゃぞ|じゃよ|じゃろう?|のう)$/],
      ["〜だい/かい", /(だい|かい)$/],
      ["〜です/ます", /(です|ます|ません|でしょう|ました|ください)(よ|ね|か|わ)?$/],
      ["〜わ/のよ", /(わ|わよ|わね|のよ|のね|かしら)$/],
      ["〜ぞ/ぜ", /(ぞ|ぜ)$/],
    ],
  },
  // 한국어는 낱말 경계로 본다: "나"·"저"·"너"가 다른 낱말 속에도 들어 있어서 어절 첫머리의 대명사 꼴만 센다
  ko: {
    first: [
      ["나", /(?<![가-힣])(나|내|난|날|나는|내가|나도|나를|나한테|나랑|나만)(?![가-힣])/g],
      ["저", /(?<![가-힣])(저|제|전|저는|제가|저도|저를|저한테|저랑|저만|저의)(?![가-힣])/g],
    ],
    second: [
      ["너", /(?<![가-힣])(너|네|넌|널|너는|네가|니가|너도|너를|너한테|너랑|너만)(?![가-힣])/g],
      ["당신", /당신/g],
      ["자네", /자네/g],
      ["그대", /그대/g],
    ],
    endings: [
      ["합쇼체", /(습니다|입니다|ㅂ니다|니다|습니까|입니까|니까|십시오|시오)$/],
      ["해요체", /[가-힣](요|죠)$/],
      ["하게·하오체", /(구먼|구려|게나|다네|라네|는가|던가|하오|이오|시게)$/],
// 명사나 꾸미는 말로 끝난 조각("…기발한", "고수!")은 세지 않도록 흔한 어미로 끝난 문장만 센다.
      // 반말을 둘로 나눈다: 윗사람이 내려 말하는 꼴(〜다/〜냐: "…줬을 게다!", "…없는 게냐?!")과 또래끼리의 꼴(〜어/〜야)
      ["해라체(〜다/〜냐)", /(다|냐|니|라|마|자)$/],
      ["해체(〜어/〜야)", /(어|아|야|지|네|군|래|걸|까|해|거든|잖아|데|줘|봐|돼|뭐|여|셔|져|려|워)$/],
    ],
  },
};

export const voiceFormsSupported = (lang: string) => lang in FORMS;

export interface VoiceCount {
  first: Record<string, number>;
  second: Record<string, number>;
  endings: Record<string, number>;
  lines: number;
  /** 일인칭이나 호칭이 두 가지 이상 쓰였다 */
  mixed: boolean;
}

export function countVoiceForms(lang: string, lines: string[]): VoiceCount | null {
  const f = FORMS[lang];
  if (!f) return null;
  const out: VoiceCount = { first: {}, second: {}, endings: {}, lines: lines.length, mixed: false };
  const bump = (o: Record<string, number>, k: string, n = 1) => (o[k] = (o[k] ?? 0) + n);
  for (const raw of lines) {
    // 일본어는 줄바꿈이 낱말 가운데에 들어가므로 공백을 지우고, 한국어는 낱말 경계가 필요하므로 남긴다
    // 더듬는 표기("제, 제발", "ㅈ-제발")의 앞 글자가 대명사로 세이지 않게 지운다
    const text = lang === "ko" ? raw.replace(/\s+/g, " ").replace(/([가-힣ㄱ-ㅎ])[,\-]\s*(?=[가-힣])/g, (m, c, i, all) => (all[i + m.length] === c || /[ㄱ-ㅎ]/.test(c) ? "" : m)) : raw.replace(/\s+/g, "");
    for (const [k, re] of f.first) {
      const n = (text.match(re) ?? []).length;
      if (n) bump(out.first, k, n);
    }
    for (const [k, re] of f.second) {
      const n = (text.match(re) ?? []).length;
      if (n) bump(out.second, k, n);
    }
    const sentences = lang === "ko" ? raw.split(/[.!?…~♪]+/).map((x) => x.trim().replace(/[\s,]+$/, "")) : text.split(/[。!?！？…~〜♪、,]+/);
    for (const s of sentences.filter(Boolean)) {
      const hit = f.endings.find(([, re]) => re.test(s));
      if (hit) bump(out.endings, hit[0]);
    }
  }
  out.mixed = Object.keys(out.first).length > 1 || Object.keys(out.second).length > 1;
  return out;
}
