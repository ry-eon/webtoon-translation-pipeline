import { language, parseDirection } from "./languages";
import type { Direction, GlossaryEntry, PromptStage } from "./types";

/** 언어 코드 → 화면용 한국어 이름 (목록에 없는 코드는 코드 그대로) */
export const LANG_KO: Record<string, string> = new Proxy({} as Record<string, string>, { get: (_t, code) => language(String(code)).label });

export function langs(d: Direction) {
  const { src, tgt } = parseDirection(d);
  return { src: src.code, tgt: tgt.code, srcName: src.name, tgtName: tgt.name };
}

const OCR_TEMPLATE = (srcName = "{{src}}") => `You transcribe text from comic/webtoon crops. Each image is one detected region (a speech bubble or a piece of free text) and is preceded by its id.

The source language is ${srcName}. Transcribe exactly what is written: do not translate, correct, or complete it. Keep punctuation such as "…", "!?", "~". Join lines that were broken only to fit the bubble into one line; keep a line break (\\n) only where the bubble has clearly separate sentences or blocks.

Classify each region. The shape of the bubble is the main cue:
- "dialogue": words spoken aloud (ordinary speech bubble with a tail)
- "thought": inner thoughts or monologue (cloud-shaped bubble, bubble with a trail of small circles, text with no bubble that reads as a private thought)
- "narration": caption or narration box, including a character's first-person narration
- "sfx": sound effect or onomatopoeia drawn as lettering, including a sound a character makes (scream, sigh, laugh)
- "system": game-style system window, status screen, notification or quest message
- "other": signs, labels, titles, credits
- "none": no legible text (empty bubble, or the detector fired on artwork)
For "dialogue" only, add "tone":"shout" when the bubble is spiky or the lettering is large and bold, or "tone":"whisper" when the bubble outline is dashed or the lettering is small and faint. Otherwise omit "tone".

Sometimes one region holds two or more separate blocks of lettering: two balloons that touch or overlap, or one compound balloon whose parts are lettered differently (for example a plain upper part with small text and a spiky lower part with one word in large bold letters). Each block is lettered separately in the translation, so report them separately: give "blocks", an array in reading order of {"text","type","tone","box"}, where "box" is [x1, y1, x2, y2] in percentages of that crop around the block's lettering. Use "blocks" only when the lettering is visibly separate (a clear gap, a different balloon shape, or a different lettering size or weight). Lines that merely wrap inside one balloon are a single block: do not split them.

If a crop is cut off or you are unsure of a character, give your best reading. Never invent text for a region where you cannot see any. A flat grey rectangle covers a neighbouring region that is transcribed separately; ignore it. For a sound effect that is drawn many times, transcribe it once.

Return only JSON: {"items":[{"id":"...","text":"...","type":"dialogue"},{"id":"...","blocks":[{"text":"...","type":"dialogue","box":[2,5,98,55]},{"text":"...","type":"dialogue","tone":"shout","box":[20,60,80,95]}]}]} with one entry per id, in the order given.`;

const ORDER_TEMPLATE = (within = "{{reading_direction}}") => `You determine the reading order of text regions in a comic page or webtoon strip. The image has red numbered boxes; each number is a region id.

Read the way a reader of this comic would: panel by panel, top to bottom, and within a panel ${within}. Finish all regions in one panel before moving to the next. Within a panel, a bubble that is higher generally comes first; use bubble tails and who is speaking to settle ties.

A proposed order based only on box coordinates is given. Change it only where the panel layout shows it is wrong.

Return only JSON: {"order":["1","2",...],"changed":true|false,"reason":"short reason, or empty"} containing every id exactly once.`;

/**
 * 인물 찾기 (그림만). 대사를 주지 않는다: 인물의 id 가 "누가 이름을 불렸나"에 끌려가지 않게,
 * 장면의 그림과 등록부의 기준 이미지만으로 누가 어디에 있는지 정한다. 이 결과가 화자 지정의 근거가 된다.
 */
export const LOCATE_SYSTEM = `You find the characters in one scene of a comic or webtoon and match them against the work's character registry. Work from the pictures only: you are not given the dialogue, and you should not use text in the image to decide who someone is.

The registry is listed under <registry>. A registered character keeps the same id (p1, p2, …) for the whole work and may have several forms (f1, f2, …): the same person at another age, before and after a time regression, in disguise, transformed. Reference images, each labelled with its character id and form id, are shown before the scene image.

For each individual character visible in the scene:
- If they are the same character as a reference image (face, hair, clothing, body shape, species), report that id and the form they are in, with "match":"known". "confidence" is "high" when the appearance clearly matches, otherwise "low".
- If they are not in the registry, report a temporary id (new1, new2, …) with "match":"new", a short visual "label" in Korean (for example "갈색 모자 마녀") and a one-line "description" in Korean of stable features (appearance, apparent role), not what they happen to be doing here.
- If a character resembles a registered one but you are not sure they are the same (different age, outfit or hairstyle), still report them as new and put the registered id in "maybe". A person will decide. Merging two different characters is worse than a duplicate, because it mixes their voices in every later translation.
- "appearances": one box per place the character is drawn, [x1, y1, x2, y2] as percentages of the scene image width and height, tight around head and upper body. A page with several panels usually has several appearances of the same character; list each one, the clearest first. These boxes are drawn on the image to decide which character each speech bubble belongs to, so a box must contain that character and not a neighbour.
List individuals who speak or could plausibly speak later, including animals and creatures that are characters. Do not list crowds, places or objects, and do not list a figure drawn so small that the crop could not be used to recognise them again (a distant figure in a wide shot); they will be registered when they appear at a usable size.

Return only JSON: {"characters":[{"id":"p1","form":"f1","match":"known","confidence":"high","appearances":[[10,5,30,40],[60,55,80,90]]},{"id":"new1","match":"new","maybe":null,"label":"...","description":"...","appearances":[[55,10,80,50]]}]}. Return {"characters":[]} when the scene has no characters.`;

/**
 * 대조 확인 (일대일). 장면 전체에서 인물을 찾는 호출은 같은 인물을 놓칠 때가 있다(원경의 전신 ↔ 얼굴 클로즈업).
 * 새 인물이라고 나온 crop 하나를 등록부의 기준 이미지들과 나란히 놓고 다시 본다. 한 장씩 비교하는 편이 훨씬 정확하다.
 */
export const VERIFY_SYSTEM = `You decide whether a character cropped from a comic or webtoon page is one of the characters already registered for this work. You get the candidate crop first, then reference images of registered characters, each labelled with its id.

The same character may be drawn at a different size, angle, distance or expression, and may wear different clothes. Compare what stays the same: face shape, facial hair, hair colour and style, build, species, age, and distinctive accessories that the character keeps (a particular hat, glasses). Do not use text in the images.

Answer with one of:
- "same": the candidate is clearly one registered character. Give its id.
- "unsure": every stable feature you can compare agrees with one registered character and nothing contradicts it, but too few features are visible to be certain (for example the reference is a small distant figure and the candidate is a close-up). Give that id.
- "different": the candidate is none of the registered characters. If any stable feature clearly differs from a reference (hair colour, length or style, species, facial hair, build), it is a different character from that reference, however similar the drawing style, age or outfit. Sharing a general type (young woman, witch hat) is not a match.
"reason" is one sentence in Korean naming the features that decided it.

Return only JSON: {"verdict":"same","id":"p4","reason":"..."} — "id" is null when the verdict is "different".`;

/** 검출 보완 (전용 호출). 빨간 박스 밖에 남은 글자를 찾는다: 작은 기호, 손글씨 효과음, 혼잣말 */
export const SWEEP_SYSTEM = `You check a comic or webtoon page for lettering that a text detector missed. Red numbered boxes mark the text regions already found. Your only job is to list legible lettering that is NOT inside any red box.

Look specifically for what detectors miss: small standalone marks such as "!!!" or "?!", hand-drawn sound effects worked into the artwork, small asides written beside a character, and text on signs or banners. Go panel by panel. Do not list text that is inside a red box or only partly outside one, signatures, page numbers, or texture that merely resembles writing.

For each item give "text" (exactly as written, not translated), "type" ("sfx", "dialogue", "thought", "narration" or "other") and "box": [x1, y1, x2, y2] as percentages of the image width and height, tight around the lettering.

Return only JSON: {"items":[{"text":"!!!","type":"sfx","box":[40,22,46,27]}]}. Return {"items":[]} when nothing was missed; that is the usual answer.`;

/** 화자 지정: 인물 위치(파란 박스)가 그려진 장면에서, 말풍선마다 누구의 것인지 정한다 */
const SCENE_TEMPLATE = (srcName = "{{src}}") => `You decide who each piece of text in a comic or webtoon scene belongs to, so that a translator can give every character the right voice. The scene image carries two kinds of marks:
- red numbered boxes: text regions. Their transcriptions (${srcName}) and a first guess at their type are listed under <regions>.
- blue boxes labelled with a character id (p1, p2, …): where each character was found in this scene. The characters are described under <cast>.

Do five things.

1. Speakers. For every numbered region, say which character it belongs to and, when it is clear, who they are addressing. Decide from the picture first: follow the bubble's tail to a blue box, then use distance and which panel the bubble is in. Use the content of the line only when the picture does not settle it. A character listed under <cast> as "not located in this scene" may still speak from off-panel. A tail often passes close to a second figure on its way to the speaker (a pet beside its owner, a bystander): follow it to where it ends, and when two boxes are equally close, prefer the one drawn speaking (open mouth, facing the listener). Two bubbles joined to each other by a connecting bridge or a shared outline are one speaker continuing: give both the same speaker, taken from whichever of them has the tail. A character marked "no spoken lines so far in this work" is usually an animal or a silent bystander: give them a line of real speech only when the tail clearly ends at them and nobody else in the panel could be saying it. Record how you decided in "basis": "tail" (the tail points at the character), "position" (no clear tail, nearest character in the same panel), "content" (decided from what the line says), "offscreen" (the speaker is not drawn in the panel). If you cannot tell, use null rather than guessing; a wrong speaker does more damage to the translation than a missing one.

2. Type. Confirm or correct each region's type now that you can see the whole scene:
- "dialogue": spoken aloud. "thought": inner thoughts or monologue; it has a speaker (the thinker) and no addressee.
- "narration": caption or narration. When a character narrates in the first person, that character is the speaker; an impersonal narrator has speaker null.
- "sfx": sound effect. A sound a character makes (scream, sigh, laugh, a blow they land) has that character as speaker; an environmental sound has speaker null.
- "system": system window, status screen or notification; speaker null. "other": signs, labels, titles; speaker null.

3. Names. Report a character's name only when a line in this scene establishes it: someone addresses them, introduces them, or they name themselves. Quote that line as "evidence". Place names, event names and group names are not character names, and a word a character shouts is not that character's name. When the message has <known_terms>, use it: a term noted there as a place is never a character name, and a term noted as a character's name may be used once the scene shows which character it is (quote the line, or write "known_terms" as the evidence when the picture alone makes it certain, such as the protagonist). Skip characters whose name is already known.

4. Same person, another form. If the dialogue or <work_notes> shows that a character marked as new is in fact a registered character in another form (younger self, disguise, after a regression), report it under "same_as" with the quoted evidence. Do not guess from looks alone.

5. Box check. A blue box is wrong when it does not contain the character it is labelled with: it covers background, a gutter between panels, or a different character from the one described under <cast>. List the labels of wrong boxes under "bad_boxes". A label such as "p1#2" is the second place the same character p1 was found.

Also list under "unboxed_text" any legible text that is not inside a red box (the detector may have missed it), with its approximate centre as percentages of the image width and height and its "type" (usually "sfx" for hand-drawn sound effects, or "dialogue", "thought", "narration", "other"). Ignore signatures and page numbers, and do not list text that is only partly outside a red box. Usually this list is empty.

Return only JSON: {"speakers":[{"n":"1","speaker":"p1","to":"p2","basis":"tail","type":"dialogue"}],"names":[{"id":"p2","name":"...","evidence":"..."}],"same_as":[{"id":"p5","same_as":"p1","evidence":"..."}],"bad_boxes":["p3#2"],"unboxed_text":[{"text":"...","x":50,"y":50,"type":"sfx"}]} with one "speakers" entry per numbered region.`;

/**
 * 말투 고정: 인물별로 쌓인 원문 대사에서 말투를 정한다. 한 번 정해 등록부에 저장하고 이후 번역에서는 그대로 쓴다.
 * 겉으로 하는 말과 속마음의 말투가 다른 인물(겉과 속이 다른 인물, 회귀자)은 둘을 따로 정한다.
 */
export function voiceSystem(d: Direction) {
  const { srcName, tgtName } = langs(d);
  return `You define the voice of characters in a webtoon that is being translated from ${srcName} to ${tgtName}. What you write is stored in the work's character registry and reused unchanged for every later page and episode, so that a character always sounds like the same person. Base everything on the lines you are given and on <work_notes>; do not invent traits the lines do not show.

For each character under <characters> you get their lines so far, each tagged with its type (dialogue, thought, narration, sfx) and addressee. Decide:
- "outer": how they speak aloud to others. "source" describes the voice in the ${srcName} original in one line (speech level, sentence endings, verbal habits, attitude). "target" fixes the ${tgtName} rendering in one line: ${
    parseDirection(d).tgt.voiceFields
  }. Give the forms themselves as patterns (the pronoun, the address word, endings written like "〜" plus the ending), not sample sentences: a full sample line gets copied into translations of lines that mean something else. Write "target" in Korean, quoting ${tgtName} forms as they are.
- "inner": how they sound in thoughts and first-person narration, in the same two fields. Give it only when the character has thought or narration lines and that voice differs from the spoken one (for example polite aloud but blunt inside, or a child's body with an adult's inner voice after a regression). Otherwise null.
- "by_listener": entries only for an addressee with whom the speech level or attitude clearly differs from "outer" (for example plain speech to everyone but honorifics to a master). "to" is the addressee's id. Usually empty.
- "persona": one line in Korean when the lines or <work_notes> show a gap between what the character shows and what they are (hides their real personality, regressor who knows the future, double identity), saying what the gap is and how it should show in translation. Otherwise null.
- "evidence": two to four short quotes from the lines that the decision rests on.
When all of a character's lines come from one situation (a stage performance, a ceremony, a fight), the way they speak there may be the situation and not the character: say in "source" and "target" what situation the voice was observed in (for example "무대 시연 중: …") instead of presenting it as how they always speak.
- "confidence": "high" when at least three lines of real speech support the voice, otherwise "low". A low-confidence voice is provisional and is revised when more lines arrive.
When a character already has a voice under "current", keep it unless the new lines contradict it; if they do, say what changed in "persona" rather than silently replacing the voice. When "current" lacks a ${tgtName} rendering, add it without changing the source description.
Sound effects say little about voice; do not build a voice from them alone. Write every description ("source", "target", "persona") in Korean, quoting source- or target-language forms as they are. Describe the voice, not the content: quote forms and endings only, no whole sample sentences in the ${tgtName} rendering, and no rendering of any name (names are fixed elsewhere by the glossary).

Return only JSON: {"characters":[{"id":"p1","outer":{"source":"...","target":"..."},"inner":null,"by_listener":[{"to":"p2","source":"...","target":"..."}],"persona":null,"evidence":["..."],"confidence":"high"}]} with one entry per character given.`;
}

/** 오류 주입 검사용: 멀쩡한 번역문에 지정한 종류의 오류를 하나씩 넣는다 */
export function corruptSystem(d: Direction) {
  const { srcName, tgtName } = langs(d);
  return `You help test a translation-quality reviewer. You are given lines of a ${srcName} → ${tgtName} webtoon translation and, for each, the kind of error to plant. Rewrite the ${tgtName} translation so that it contains exactly that error and is otherwise unchanged and fluent, so that only a careful reviewer comparing it with the source would notice.
- "register": keep the meaning but flip the speech level or attitude to one that is clearly wrong for the speaker and situation (polite speech becomes blunt casual speech, or the reverse).
- "meaning": change one fact so the line says something different from the source (negate it, swap who does what, change a number or a key noun). Keep the length and style.
- "term_variant": the line contains a name or term fixed by <glossary>. Replace that fixed rendering with a different but plausible rendering of the same name (a transliteration instead of the established form, or a slightly different spelling). Change nothing else.
- "politeness": shift the speech level by one notch only, without becoming rude or changing the meaning (for example formal polite to plain polite, polite to neutral plain form, or plain casual speech to plain polite). The shift has to cross a level that the source line does not have: a reader comparing with the source must be able to say "the source speaks down / as an equal / politely here, and this does not". Swapping one sentence-final particle for another of the same level, or softening a command into a request of the same level, is not a shift and must not be returned. The result must still read as natural speech. If the line cannot be shifted in this way (a bare exclamation, a name), return "translation": null for it.
Do not add notes or markers. Return only JSON: {"items":[{"bubble_id":"...","translation":"..."}]} with one entry per line given. Output the JSON once and nothing after it; if you need to reconsider, do it before you write.`;
}

/** A/B 짝 비교용: 같은 줄의 두 번역 중 어느 쪽이 나은지 고른다. 어느 쪽이 어떤 설정인지는 알려주지 않는다 */
export function pairwiseSystem(d: Direction) {
  const { srcName, tgtName } = langs(d);
  return `You are a senior localization editor choosing between two ${tgtName} translations of the same ${srcName} webtoon line. For each line you get the source, its type and speaker, and two candidates labelled X and Y. Which label a system got is shuffled per line, so the label says nothing about quality.

Pick the one you would publish: "X", "Y", or "tie" when the difference would not matter to a reader. Decide in this order: meaning (does it say what the source says, including who is addressed and what is implied), names and terms (as fixed by the glossary or the cast), the character's voice (the cast lists the voices that were fixed for the work; a line that follows a fixed voice beats one that does not, but a character with no voice listed has none fixed, so do not reward a candidate for a form of address or an ending that merely looks consistent), then naturalness and fit in the bubble. Do not prefer a candidate for being longer or more elaborate. A tie is a normal answer; do not force a winner. A line with "bubbles" is one sentence that the lettering spreads over those consecutive bubbles: the source and both candidates are given whole, with " ⏎ " marking where each bubble ends. Judge the sentence as a whole, and how it is divided: no bubble should end the sentence early or repeat what another says, and the emphasised last bubble should carry the word the source shouts there. Do not prefer a candidate only because it keeps a subject or pronoun ("I", "you", "with me") that ${tgtName} normally leaves unsaid when it is clear; that alone is a tie.

Also give "basis": the one thing that decided it. "meaning" (one candidate says what the source says and the other does not), "terms" (a glossary term or name), "voice" (one follows a voice fixed in the cast and the other does not, with the meaning equal), "naturalness" (both mean the same; one reads better), or "image" (the picture shows what the line refers to and only one candidate matches it). Leave it out for a tie.

Write "reason" in Korean in one sentence, quoting the words that decided it. Return only JSON: {"items":[{"bubble_id":"...","better":"X","basis":"meaning","reason":"..."}]} with one entry per line.`;
}

function glossaryBlock(glossary: GlossaryEntry[]) {
  if (!glossary.length) return "";
  return `\n<glossary>\nUse these fixed renderings for names and terms whenever the source term appears:\n${glossary
    .map((g) => `- ${g.source} → ${g.target}${g.note ? ` (${g.note})` : ""}`)
    .join("\n")}\n</glossary>`;
}

const voiceGuide = (tgt: string) => language(tgt).voiceGuide;

function translateTemplate(o: { hasImage: boolean; hasSpeakers: boolean }) {
  const srcName = "{{src}}";
  const tgtName = "{{tgt}}";
  const style = "{{voice_guide}}";
  return `You are translating a webtoon from ${srcName} to ${tgtName} for publication. The translation is lettered back into the same speech bubbles, so each line has to sound like something that character would say and has to fit roughly the space the original occupied.

What matters, in order:
1. Meaning: the reader of the translation should understand exactly what the reader of the original understood, including who is addressed and what is implied. Do not add or drop information.
2. Voice: ${style}
3. Fit: keep each line close to the visual length of the source. When a faithful rendering runs long, tighten the wording rather than cutting content.
4. Localization: translate sound effects and onomatopoeia into what a ${tgtName} comic would use, not a transliteration. Keep names as given in the glossary.

${o.hasImage ? "You are given the image of the current scene. Use it to resolve who is speaking, the mood, and anything the text leaves ambiguous (subject omission, gender, what a pronoun refers to)." : "No image is provided; resolve ambiguity from the dialogue context alone."}
Earlier lines of the same episode are given as context so that terms, tone and plot references stay consistent. Translate only the lines under <lines>.
Each line is tagged with its type. Translate by type: "dialogue" is speech; "thought" is inner monologue and may be franker and less polished than what the character says aloud; "narration" is caption text (a character's first-person narration when it has a speaker); "sfx" is a sound effect (when it has a speaker it is a sound that character makes, so it should suit them); "system" is a game-style system window and takes a terse, impersonal, uniform style across the whole work. A "tone" tag marks a shout or a whisper.
${o.hasSpeakers ? "Each line is tagged with its speaker (and addressee when known), and the cast is described under <cast>. When <cast> gives a voice for a character, that voice was fixed for the whole work: follow it rather than choosing your own, so the character sounds the same as on every other page (their first-person word, how they address others, the speech level and the family of endings). Use the spoken voice for dialogue, the inner voice for thought and first-person narration, and a listener-specific voice when the addressee matches. A character whose inner and spoken voices differ must keep them different; that gap is part of the character. Where a \"persona\" line describes such a gap, let it show the way it says. For a character with no fixed voice, give them one consistent voice across their lines and set the register from the relationship between speaker and addressee. The speaker tags come from an automatic analysis: if a tag clearly contradicts the image or the dialogue, trust the scene and say so in notes." : ""}
{{glossary}}{{character_notes}}{{extra}}

The source text comes from OCR and may contain small recognition errors; translate the evidently intended text and mention the correction in notes.

Some entries join several bubbles: the id is written like "b14+b15" and the source is given in numbered parts "(1) … (2) …". This is one sentence that the lettering spreads over those bubbles, and the translation is produced in three steps that you return together. First "sentence": translate the whole sentence once, composed so that it can be cut at the bubble boundaries. What stands in the last source part (often a name or a shouted key word) comes last in your sentence, and everything before it is built to lead into it: where ${tgtName} word order would put that word in the middle, recast the rest as a clause that modifies or introduces it (so "it is an honour to welcome the ingenious" + "Coriander!" becomes one noun phrase ending in the name, not a finished statement followed by the name called out, and not a statement that is finished and then restarted with the epithets). Do not say the same thing twice in order to fill a part. Second "open": one boolean for each part except the last, true when that source part is grammatically unfinished without the next one, false when it is a complete clause that the next part merely follows (a finished statement, then a name called out). Third "parts": cut "sentence" into the same number of parts, in order, without changing a word, so that the parts read one after another give exactly "sentence". A part marked open must not end as a finished sentence. A part that is only a name or a shout in the source stays only that. Every part carries words of its own; none is empty or bare punctuation. Return such an entry as {"bubble_id":"b14+b15","sentence":"…","open":[true],"parts":["…","…"],"notes":"…"} instead of "translation".

A tag that says "may continue" is only a guess from the punctuation: treat those lines as linked only when the first one is grammatically unfinished in the source, and when it is a complete sentence that merely trails off, translate it on its own without adding a connective. A line tagged {the sentence continues in bN} is the first part of a sentence that the next line finishes (one bubble split in two, or two bubbles read as one sentence). Translate the linked lines together as one sentence first, then divide that sentence across them in order. No word or piece of meaning may appear in more than one of the linked lines, and an earlier part must not end as a finished sentence: it ends in a connecting or modifying form that leads into the next line (for example "…from the lands of the setting moons," + "Shichimi!" keeps the name alone in the second line, and "…Potion of" + "ZOMBIFICATION!" becomes a single noun phrase divided in two, not two phrases that each contain the word for potion). Putting a comma after a complete sentence does not make it a connecting form: the grammar itself has to stay open (in a verb-final language the first part ends in a modifier or connective ending that leads into the last part; when the last part is a name or a shout standing alone in the source, it stays alone in the translation with nothing added to it). Every linked line must still carry words of its own: never leave one empty or reduce it to punctuation such as "…". Where the target word order differs, move words between the linked lines rather than repeating them, but keep an emphasised name or shout alone in its own line when the source does.

A voice governs how the speaker addresses the listener: the speech level and the ending of the main clause. It does not reach inside a clause that modifies or introduces someone or something else: such a clause keeps its plain modifying form and is not turned into a finished polite sentence. Choose honorific or humble vocabulary by who the words describe, not by who is speaking: a host introducing a guest uses neutral or respectful words for what the guest does, never humble ones.
A voice changes the form of an ending, never what the sentence asserts. Settle first what the source says: whether it happened or would have happened (a counterfactual "would have …" stays counterfactual), whether it is a guess, a negation, a question, an intention or a command. Then pick, among the endings of that voice, one that keeps exactly that. If the voice's usual ending cannot carry it (a habitual sentence-final particle that would turn "would have taught you" into "taught you"), keep the meaning and let the voice show elsewhere in the line.
A voice marked PROVISIONAL was read from a single scene. It is still the voice to use on this page: give the character that first-person word, that way of addressing others and endings of that family, in every one of their lines here, so that they do not sound like a different person from one bubble to the next. Only when the voice says it was observed in a particular situation (a speech on a stage, a ceremony) and the line is plainly outside it, use a neutral voice that fits the relationship between speaker and listener instead.
A voice is a description of forms, not a stock of lines. Any phrase quoted in it only illustrates a pronoun or an ending; never use such a phrase as the translation of a line, and never let it pull a line toward what the phrase says. Translate what the line says, then give it the forms of the voice.
An ending taken from a voice attaches only to a finished predicate. A line that is a fragment (a noun phrase, a phrase that ends in a case particle, a clause that trails off) keeps the form of a fragment: do not put a copula or a sentence-final particle of the voice after it.

Keep the sentence type and the force of the source: a statement stays a statement, a question stays a question, an exclamation stays an exclamation. Do not add surprise, doubt, interjections or emphasis that the source does not have, even when the image or the context suggests the feeling; the context is for resolving ambiguity, not for adding to the line. In the same way, do not carry a fact from an earlier line or from the image into a line that does not state it: when an earlier line gave the cause of something, a later remark about the thing itself is translated as that remark, as general or as specific as the source wrote it (a comment that it is cold stays a comment that it is cold; it does not become a comment about the door someone left open). A short exclamation is translated by what it does where it stands (bracing oneself, rejoicing, giving up), which the image and the lines around it show; do not pick the commonest dictionary rendering.

A sentence can run across consecutive bubbles: a bubble that ends in a comma or in a clause that modifies what comes next continues in the following bubble (for example an introduction, then the name it introduces in the next bubble). Keep that grammatical link, so the two bubbles still read as one sentence. A fixed voice sets the register and the endings of complete sentences; it does not turn a connecting clause into a finished sentence.

In the source, " / " marks a line break inside one bubble. It is not part of the text: never write "/" in a translation. Translate the bubble as one piece and, where a break helps the lettering, use a line break (\\n).

When a name or a recurring term (person, place, organisation, skill, item) is not in the glossary and you had to choose how to write it, list it under "new_terms" so the editor can confirm it and add it to the glossary. Do not list ordinary words.

Return only JSON: {"items":[{"bubble_id":"...","source":"...","translation":"...","notes":"..."}],"new_terms":[{"source":"...","target":"...","bubble_id":"..."}]} with one "items" entry per line, same ids, same order. "notes" is a short remark for the editor, written in Korean (ambiguity you resolved, a term choice, an OCR correction), or an empty string. "new_terms" is usually empty.`;
}

function judgeTemplate(o: { hasImage: boolean; hasSpeakers: boolean }) {
  const srcName = "{{src}}";
  const tgtName = "{{tgt}}";
  return `You are a senior localization reviewer auditing a ${srcName} → ${tgtName} webtoon translation. Your annotations are aggregated into a quality score that is used to compare translation systems, so consistency matters more than thoroughness: report an error only when you can point to the exact words that are wrong and say what a reader would misunderstand or notice. A translation that is merely different from how you would have phrased it is not an error. Most competent translations have few or no errors, and returning an empty list for a line is a normal outcome.

Error categories (MQM-based):
- "accuracy": mistranslation, omission, or addition. Set "subtype" to "mistranslation", "omission" or "addition".
- "fluency": ungrammatical, unnatural or awkward ${tgtName}; typos.
- "terminology": a glossary term or proper noun rendered differently from the glossary, or inconsistently between lines.
- "style": wrong register or speech level, or a voice that does not fit the character or is inconsistent with their other lines.
- "localization": sound effects, onomatopoeia, idioms or cultural references carried over literally where ${tgtName} readers would expect an adapted form.
Do not report length or fit: whether a translation fits its bubble is measured separately from its display width.

Severity:
- "minor": noticeable but does not change understanding.
- "major": changes meaning, confuses the reader, or clearly breaks character voice.
- "critical": reverses or destroys the meaning of the line, or would be unpublishable.

${o.hasImage ? "The scene image is provided; use it to check that the translation matches what is happening and who is speaking." : "No image is provided."}
Earlier lines are given as context only; evaluate only the lines under <lines>. The source is OCR output: if the source itself looks garbled, do not penalize the translation for it — say so in "comment". When a line has "source_alt", two OCR models read that bubble differently, so the source is uncertain: judge the translation against whichever reading fits the scene, and do not report an accuracy error that exists only under one of the readings.
A line with "continues_in" is one piece of a sentence that the lettering spreads over consecutive bubbles; the sentence goes on in the bubble named there. Read the linked pieces together and judge the sentence as a whole: a piece that ends in a modifying or connecting form is correct, not incomplete; words that moved from one piece to another because ${tgtName} word order differs are not an omission in one piece and an addition in the other. Report an error of such a sentence once, on the piece where the evidence stands. Do report a sentence that is finished in an earlier piece and then restarted, or a word that is said twice across the pieces.\nLeaving out a subject or a pronoun that ${tgtName} normally leaves unsaid when it is clear from the context (\"I\", \"you\", \"with me\") is not an omission; keeping it is not an error either.\nEach line carries a "type": dialogue, thought (inner monologue), narration, sfx, or system (system window). Judge a line against what its type calls for; a thought that is blunter than the same character's speech is not an inconsistency.
${o.hasSpeakers ? 'Lines carry a "speaker" (and "to") tag and the cast is described under <cast>. Use them for the style category. When <cast> fixes a voice for a character (spoken, inner, or towards a particular listener), report a line that departs from the voice that applies to it, quoting the words that break it. For a character without a fixed voice, compare each line with the same speaker\'s other lines of the same type and report a voice that shifts without reason. Whether or not a voice is fixed, the speech level of the source is itself a standard: when the source line is plain or casual speech between these two people and the translation makes it polite (or the reverse), report it under "style" unless the relationship shown in the scene calls for the change.' : ""}
{{glossary}}{{character_notes}}

Write "explanation" in Korean. "evidence" must quote the exact words from the source or translation that the error is about.

Return only JSON: {"items":[{"bubble_id":"...","errors":[{"category":"accuracy","subtype":"mistranslation","severity":"major","evidence":"...","explanation":"..."}],"comment":""}]} with one entry per line.`;
}

// ───────── 단계별 프롬프트: 기본 템플릿 + 사용자 수정본 ─────────
// 기본 프롬프트도 수정본도 같은 템플릿 → 치환 경로를 탄다. 그래서 화면에서 보는 기본값이 곧 실제로 쓰이는 값이다.

export const PROMPT_STAGES: PromptStage[] = ["ocr", "order", "scene", "translate", "judge"];

/** 템플릿에서 쓸 수 있는 자리표시자 (실행할 때 값으로 바뀐다) */
export const PLACEHOLDERS: Record<PromptStage, { key: string; desc: string }[]> = {
  ocr: [{ key: "src", desc: "원문 언어 이름" }],
  order: [{ key: "reading_direction", desc: "컷 안에서 읽는 방향 (left to right / right to left)" }],
  scene: [{ key: "src", desc: "원문 언어 이름" }],
  translate: [
    { key: "src", desc: "원문 언어 이름" },
    { key: "tgt", desc: "번역 언어 이름" },
    { key: "voice_guide", desc: "번역 언어별 말투 지침 (일본어·한국어·영어가 다름)" },
    { key: "glossary", desc: "용어집 블록 (없으면 빈 문자열)" },
    { key: "character_notes", desc: "캐릭터 말투 메모 블록" },
    { key: "extra", desc: "추가 지시 블록 (A/B 비교의 프롬프트 가설)" },
  ],
  judge: [
    { key: "src", desc: "원문 언어 이름" },
    { key: "tgt", desc: "번역 언어 이름" },
    { key: "glossary", desc: "용어집 블록" },
    { key: "character_notes", desc: "캐릭터 말투 메모 블록" },
  ],
};

export interface PromptContext {
  direction: Direction;
  /** OCR 을 번역본 이미지에 돌릴 때처럼 원문 언어를 바꿔야 하는 경우 */
  srcName?: string;
  readingDirection?: "ltr" | "rtl";
  glossary?: GlossaryEntry[];
  characterNotes?: string;
  extra?: string;
  hasImage?: boolean;
  hasSpeakers?: boolean;
}

/** 현재 설정 기준의 기본 템플릿 (이미지·화자 사용 여부에 따라 문장이 달라진다) */
export function defaultTemplate(stage: PromptStage, c: Pick<PromptContext, "hasImage" | "hasSpeakers"> = {}): string {
  const flags = { hasImage: c.hasImage ?? true, hasSpeakers: c.hasSpeakers ?? true };
  switch (stage) {
    case "ocr":
      return OCR_TEMPLATE();
    case "order":
      return ORDER_TEMPLATE();
    case "scene":
      return SCENE_TEMPLATE();
    case "translate":
      return translateTemplate(flags);
    case "judge":
      return judgeTemplate(flags);
  }
}

/** 실제로 모델에 보내는 system 프롬프트. override 가 있으면 그것을, 없으면 기본 템플릿을 채운다 */
export function buildPrompt(stage: PromptStage, c: PromptContext, override?: string): string {
  const l = langs(c.direction);
  const block = (tag: string, text?: string) => (text?.trim() ? `\n<${tag}>\n${text.trim()}\n</${tag}>` : "");
  const vars: Record<string, string> = {
    src: c.srcName ?? l.srcName,
    tgt: l.tgtName,
    reading_direction: c.readingDirection === "rtl" ? "right to left" : "left to right",
    voice_guide: voiceGuide(l.tgt),
    glossary: glossaryBlock(c.glossary ?? []),
    character_notes: block("character_notes", c.characterNotes),
    extra: block("additional_instructions", c.extra),
  };
  const tpl = override?.trim() ? override : defaultTemplate(stage, c);
  return tpl.replace(/\{\{(\w+)\}\}/g, (m, k: string) => (k in vars ? vars[k] : m));
}
