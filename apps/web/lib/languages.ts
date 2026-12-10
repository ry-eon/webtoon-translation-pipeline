/**
 * 언어 목록. 번역 방향은 여기서 고른 원문 언어와 번역 언어의 조합이다 ("ko-ja" 처럼 "원문-번역" 으로 적는다).
 * 언어를 추가하려면 이 배열에 항목 하나를 넣으면 된다: 화면의 선택지, 프롬프트의 언어 이름과 말투 지침,
 * 진단의 문자 검사가 모두 여기서 나온다. 코드에는 '-' 를 쓰지 않는다 (방향 문자열의 구분자와 겹친다).
 */
export interface Language {
  code: string;
  /** 프롬프트에 쓰는 영어 이름 */
  name: string;
  /** 화면에 쓰는 한국어 이름 */
  label: string;
  /** 이 언어의 글자를 세는 정규식 (다른 문자 체계의 언어와 구분하는 데 쓴다) */
  script: RegExp;
  /** 같은 문자를 쓰는 언어끼리는 글자만으로 구분할 수 없다: 같은 값이면 문자 검사를 건너뛴다 */
  scriptFamily: string;
  /** 번역 프롬프트: 이 언어에서 인물의 말투가 드러나는 곳 */
  voiceGuide: string;
  /** 말투 고정 프롬프트: 이 언어로 말투를 정할 때 적어야 하는 항목 */
  voiceFields: string;
}

const LATIN = /[A-Za-zÀ-ɏ]/g;
const latin = (code: string, name: string, label: string, extra = ""): Language => ({
  code,
  name,
  label,
  script: LATIN,
  scriptFamily: "latin",
  voiceGuide: `${name} carries tone through word choice, register and rhythm${extra}; give each speaker a consistent voice across bubbles.`,
  voiceFields: `register, forms of address${extra ? " (including formal and informal second person)" : ""}, vocabulary level, verbal tics`,
});

export const LANGUAGES: Language[] = [
  {
    code: "ko",
    name: "Korean",
    label: "한국어",
    script: /[가-힣]/g,
    scriptFamily: "hangul",
    voiceGuide: "Korean carries relationships through speech level (반말/존댓말) and endings; decide the level from who is speaking to whom and keep it consistent across bubbles.",
    voiceFields: "speech level (반말/해요체/합쇼체 등), sentence endings, how they address others",
  },
  {
    code: "ja",
    name: "Japanese",
    label: "일본어",
    // 가나만 센다 (한자는 한국어·중국어 원문에도 나온다)
    script: /[぀-ヿ]/g,
    scriptFamily: "kana",
    voiceGuide: "Japanese carries character through sentence endings, first-person pronouns and politeness level; choose these deliberately per speaker and keep them consistent across bubbles.",
    voiceFields: "first-person pronoun, second-person address, sentence endings, politeness level",
  },
  {
    code: "en",
    name: "English",
    label: "영어",
    script: LATIN,
    scriptFamily: "latin",
    voiceGuide: "English has no speech levels, so carry tone through word choice, contractions and rhythm.",
    voiceFields: "register, contractions, vocabulary level, verbal tics",
  },
  {
    code: "zh",
    name: "Simplified Chinese",
    label: "중국어 (간체)",
    script: /[一-鿿]/g,
    scriptFamily: "han",
    voiceGuide: "Chinese carries character through forms of address, sentence-final particles (吧/呢/啊/嘛) and the choice between plain and literary wording; choose these per speaker and keep them consistent across bubbles.",
    voiceFields: "how they refer to themselves and address others (你/您, kinship and title terms), sentence-final particles, plain versus literary wording",
  },
  {
    code: "zh_tw",
    name: "Traditional Chinese (Taiwan)",
    label: "중국어 (번체)",
    script: /[一-鿿]/g,
    scriptFamily: "han",
    voiceGuide: "Chinese carries character through forms of address, sentence-final particles (吧/呢/啊/嘛) and the choice between plain and literary wording; use Taiwan usage and Traditional characters, and keep each speaker consistent across bubbles.",
    voiceFields: "how they refer to themselves and address others (你/您, kinship and title terms), sentence-final particles, plain versus literary wording",
  },
  {
    code: "th",
    name: "Thai",
    label: "태국어",
    script: /[฀-๿]/g,
    scriptFamily: "thai",
    voiceGuide: "Thai carries relationships through pronouns and polite particles (ครับ/ค่ะ/นะ/จ้ะ); choose pronouns and particles from who is speaking to whom and keep them consistent across bubbles.",
    voiceFields: "first- and second-person pronouns, polite and sentence-final particles, level of formality",
  },
  {
    ...latin("id", "Indonesian", "인도네시아어"),
    voiceGuide: "Indonesian carries relationships through pronouns (aku/saya, kamu/Anda, kinship terms) and the choice between formal and colloquial forms; choose these per speaker and keep them consistent across bubbles.",
    voiceFields: "pronouns and forms of address (aku/saya, kamu/Anda, kinship terms), formal versus colloquial forms, particles (sih/deh/dong)",
  },
  {
    ...latin("vi", "Vietnamese", "베트남어"),
    voiceGuide: "Vietnamese carries relationships through kinship-based pronouns (anh/chị/em/tôi …) and final particles; choose the pronoun pair from the relationship between speaker and addressee and keep it consistent across bubbles.",
    voiceFields: "the pronoun pair used with each addressee (kinship-based), final particles, level of formality",
  },
  latin("es", "Spanish", "스페인어", " and the choice between tú and usted"),
  latin("fr", "French", "프랑스어", " and the choice between tu and vous"),
  latin("de", "German", "독일어", " and the choice between du and Sie"),
  latin("pt", "Portuguese (Brazil)", "포르투갈어 (브라질)", " and the choice between você and o senhor/a senhora"),
];

const BY_CODE = new Map(LANGUAGES.map((l) => [l.code, l]));

/** 목록에 없는 코드가 들어와도 깨지지 않게 일반 지침으로 채운다 (예전 결과 파일, 직접 고친 설정) */
export function language(code: string): Language {
  return BY_CODE.get(code) ?? { ...latin(code, code, code), scriptFamily: `unknown:${code}`, script: /\p{L}/gu };
}

/** "ko-ja" → 원문·번역 언어 */
export function parseDirection(d: string) {
  const [src, tgt] = d.split("-");
  return { src: language(src ?? "ko"), tgt: language(tgt ?? "ja") };
}

export const directionOf = (src: string, tgt: string) => `${src}-${tgt}`;
export const directionLabel = (d: string) => {
  const { src, tgt } = parseDirection(d);
  return `${src.label} → ${tgt.label}`;
};

/** 실제 모델로 돌려 결과를 확인한 방향. 나머지는 프롬프트만 준비된 상태다 */
export const VERIFIED_DIRECTIONS = ["ko-ja", "en-ko"];
