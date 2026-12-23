/**
 * Custom word list — the fix-up step that runs AFTER transcription.
 *
 * A speech engine guesses at names and special terms. This module rewrites the
 * known wrong spellings to the spelling the user asked for. It is deterministic:
 * the same text and the same list always give the same result.
 *
 * Pure TypeScript. No database, no settings, no platform imports.
 *
 * Rules of the exact rewrite (spec: docs/research/murmur-youtube-comparison-2026-08-20.md):
 *  - The longest trigger wins, so "Vexa Prime" beats "Vexa".
 *  - Whole words only. A rule for "quill" never touches "quillon" or "tranquill".
 *    Letters with accents count as letters ("caf" does not match inside "café").
 *  - Glued or hyphenated forms still match: a rule for "vexa prime" also fixes
 *    "vexaprime" and "vexa-prime".
 *  - Matching ignores case. The correct spelling is also a trigger, so wrong
 *    casing is fixed too.
 *  - Text and triggers are compared in Unicode NFC form.
 *  - The result reports which words were fixed and how often.
 *  - Applying the list to its own output changes nothing.
 *
 * Optional deterministic extensions (adapted clean-room from cjpais/Handy text.rs, MIT):
 *  - Fuzzy phonetic/edit-distance pass (`options.fuzzy`): matches 1..3-word ASCII
 *    n-grams (min 4-char key, never crossing internal punctuation, skipping single
 *    common English stopwords) within <=25% length delta using normalized Levenshtein
 *    distance with a 0.3x Soundex phonetic multiplier.
 *  - Two-tier disfluency cleanup (`options.stripFillers` / `cleanTranscriptDisfluencies`):
 *    collapses 3+ consecutive alphabetic word stutters and removes universal non-lexical
 *    fillers ("uh", "umm", "hmm") plus language-gated fillers ("um", "ah", "eh" for English),
 *    transferring sentence-opening capitalization ("Um, so I think" -> "So I think").
 *
 * Engine note: patterns use the `u` flag, `\p{…}` classes and lookahead only
 * (no lookbehind). Tested on Node; pure ES2020 compatible with Hermes.
 */

/** One entry: the spelling the user wants, and the wrong forms the engine writes. */
export interface WordRule {
  /** The correct spelling, exactly as it should appear. */
  word: string;
  /** Wrong spellings to replace with `word`. Optional: with none, only casing is fixed. */
  soundsLike?: string[];
}

export interface WordListProblem {
  /** Index of the rule in the input list. */
  rule: number;
  /** The entry text that was skipped. */
  text: string;
  reason: 'empty' | 'too_long' | 'duplicate' | 'too_many_rules';
}

export interface WordFix {
  /** The correct spelling that was written. */
  word: string;
  /** How many times a different spelling was replaced by it. */
  count: number;
}

export interface WordListOptions {
  /** Enable Soundex + bounded Levenshtein n-gram matching after exact rules. Default false. */
  fuzzy?: boolean;
  /** Max combined fuzzy distance to accept (default 0.18; 0 = exact only). */
  fuzzyThreshold?: number;
  /** Strip spoken fillers ("um", "uh", "hmm") and 3+ word stutters. Default false. */
  stripFillers?: boolean;
  /** BCP-47 / ISO-639 language tag gating language-specific fillers (default 'en'). */
  language?: string;
}

export interface WordListResult {
  text: string;
  /** Fixes that changed the text, most frequent first. Empty when nothing changed. */
  fixes: WordFix[];
  /** Spoken fillers or 3+ word stutters removed when `stripFillers` is true. */
  disfluenciesRemoved?: number;
  /** False only if the rewrite did not settle within the pass limit (see MAX_PASSES). */
  settled: boolean;
}

export interface FuzzyKeyEntry {
  readonly word: string;
  readonly key: string;
  readonly soundex: string | null;
  readonly firstPart: string;
  readonly lastPart: string;
}

export interface CompiledWordList {
  /** Number of triggers in use. */
  readonly size: number;
  /** Entries that were skipped, with the reason. */
  readonly problems: readonly WordListProblem[];
  /** Internal. */
  readonly pattern: RegExp | null;
  /** Internal: normalized trigger key → correct spelling. */
  readonly replacements: ReadonlyMap<string, string>;
  /** Internal: canonical keys of all target words, protected from fuzzy overwrite. */
  readonly canonicalKeys: ReadonlySet<string>;
  /** Internal: pre-indexed ASCII keys for optional fuzzy matching. */
  readonly fuzzyKeys: readonly FuzzyKeyEntry[];
}

export interface DisfluencyOptions {
  /** BCP-47 / ISO-639 output language code, or null if unknown (default 'en'). */
  language?: string | null;
  /** Collapse 3+ consecutive identical alphabetic words ("I I I" -> "I"). Default true. */
  collapseStutters?: boolean;
}

export interface DisfluencyResult {
  text: string;
  removedCount: number;
}

export const MAX_WORD_RULES = 2000;
export const MAX_WORD_LENGTH = 100;
export const DEFAULT_FUZZY_THRESHOLD = 0.18;
const MIN_FUZZY_KEY_LEN = 4;
const MAX_FUZZY_CANDIDATE_LEN = 50;
/** A rewrite can expose a longer match (a fixed word next to another word). Passes
 *  repeat until the text stops changing; real lists settle in one or two. */
const MAX_PASSES = 4;

const GAP = /[\s-]+/u;
const WORD_CHAR_SINGLE = /[\p{L}\p{N}\p{M}]/u;
const ASCII_ALNUM = /^[a-z0-9]+$/;
const ASCII_ALPHA = /^[a-z]+$/;
// Escaped inside the pattern. Triggers are split on spaces and hyphens first, so a
// hyphen never reaches the pattern (and `\-` is not legal there in unicode mode).
const REGEX_SPECIALS = /[.*+?^${}()|[\]\\/]/g;

/** Common single English words protected from lone-word Soundex collisions (e.g. "their" vs "Thor"). */
const FUZZY_SINGLE_STOPWORDS = new Set([
  'about', 'after', 'again', 'also', 'back', 'been', 'before', 'being', 'between', 'both',
  'came', 'come', 'comes', 'could', 'does', 'done', 'down', 'each', 'even', 'every',
  'first', 'from', 'good', 'great', 'have', 'here', 'into', 'just', 'keep', 'knew',
  'know', 'last', 'like', 'long', 'look', 'made', 'make', 'many', 'more', 'most',
  'much', 'must', 'need', 'next', 'none', 'only', 'other', 'over', 'said', 'same',
  'seem', 'should', 'some', 'still', 'such', 'take', 'than', 'that', 'their', 'them',
  'then', 'there', 'these', 'they', 'thing', 'think', 'this', 'those', 'through', 'time',
  'under', 'very', 'want', 'well', 'were', 'what', 'when', 'where', 'which', 'while',
  'will', 'with', 'work', 'would', 'year', 'your',
]);

/** Short function words that may never be absorbed at the start or end of a multi-word
 *  fuzzy n-gram unless the target custom phrase itself starts/ends with that word. */
const FUZZY_BOUNDARY_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'for', 'from', 'if',
  'in', 'into', 'is', 'it', 'of', 'on', 'or', 'so', 'the', 'to', 'up', 'was',
  'we', 'were', 'with',
]);

/** Non-lexical vocalizations safe to strip regardless of spoken language. */
const UNIVERSAL_FILLERS = [
  'uhhh', 'uhh', 'uhm', 'umm', 'ehh', 'ehm', 'ahm', 'hmm', 'mmm', 'uh', 'hm', 'ммм', 'хм',
];

const LANGUAGE_GATED_FILLERS: Readonly<Record<string, readonly string[]>> = {
  en: ['um', 'ah', 'eh'],
  de: ['ähm', 'äh'],
  fr: ['euh'],
};

function tidy(s: unknown): string {
  return typeof s === 'string' ? s.normalize('NFC').trim().replace(/\s+/gu, ' ') : '';
}

/** The parts of a trigger, lower-cased, with gaps removed — its identity for matching. */
function parts(trigger: string): string[] {
  return trigger.toLowerCase().split(GAP).filter((p) => p.length > 0);
}

const keyOf = (trigger: string): string => parts(trigger).join('');

/** American Soundex 4-character phonetic code for ASCII alphabetic words; null otherwise. */
export function soundexCode(word: string): string | null {
  const lower = word.toLowerCase();
  if (lower.length === 0 || !ASCII_ALPHA.test(lower)) return null;
  const digitOf = (ch: string): string => {
    switch (ch) {
      case 'b': case 'f': case 'p': case 'v': return '1';
      case 'c': case 'g': case 'j': case 'k': case 'q': case 's': case 'x': case 'z': return '2';
      case 'd': case 't': return '3';
      case 'l': return '4';
      case 'm': case 'n': return '5';
      case 'r': return '6';
      default: return '0'; // a, e, i, o, u, y, h, w
    }
  };
  const first = lower[0].toUpperCase();
  let out = first;
  let prev = digitOf(lower[0]);
  for (let i = 1; i < lower.length && out.length < 4; i++) {
    const ch = lower[i];
    if (ch === 'h' || ch === 'w') continue;
    const d = digitOf(ch);
    if (d !== '0' && d !== prev) out += d;
    prev = d;
  }
  return out.padEnd(4, '0');
}

/** Bounded DP Levenshtein edit distance over Unicode code points. */
export function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  const ac = Array.from(a);
  const bc = Array.from(b);
  if (ac.length === 0) return bc.length;
  if (bc.length === 0) return ac.length;
  let prev = new Array<number>(bc.length + 1);
  let curr = new Array<number>(bc.length + 1);
  for (let j = 0; j <= bc.length; j++) prev[j] = j;
  for (let i = 1; i <= ac.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= bc.length; j++) {
      const cost = ac[i - 1] === bc[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[bc.length];
}

function buildAsciiMatchKey(raw: string): string {
  let out = '';
  for (const ch of raw.toLowerCase()) {
    if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) out += ch;
  }
  return out;
}

function buildFuzzyEntriesForWord(word: string, out: FuzzyKeyEntry[], seen: Set<string>): void {
  const pushKey = (candidateRaw: string): void => {
    const clean = candidateRaw.trim();
    // Only pure-ASCII words (plus spaces, hyphens, apostrophes, &) enter the ASCII fuzzy index;
    // accented words rely on exact NFC matching so "Zoe" never fuzzy-collides with "zoé".
    if (!/^[A-Za-z0-9\s\-'&]+$/.test(clean)) return;
    const key = buildAsciiMatchKey(clean);
    if (key.length < MIN_FUZZY_KEY_LEN || !ASCII_ALNUM.test(key)) return;
    const tokenParts = clean
      .toLowerCase()
      .split(/[\s\-']+/)
      .map(buildAsciiMatchKey)
      .filter((p) => p.length > 0);
    if (tokenParts.length === 0) return;
    const dedup = `${word}\u0000${key}`;
    if (seen.has(dedup)) return;
    seen.add(dedup);
    out.push({
      word,
      key,
      soundex: soundexCode(key),
      firstPart: tokenParts[0],
      lastPart: tokenParts[tokenParts.length - 1],
    });
  };
  pushKey(word);
  if (word.includes('&')) pushKey(word.replace(/&/g, ' and '));
}

/** Check and index a word list once; reuse the result for every transcript. */
export function compileWordList(rules: readonly WordRule[]): CompiledWordList {
  const problems: WordListProblem[] = [];
  const replacements = new Map<string, string>();
  const canonicalKeys = new Set<string>();
  const fuzzyKeys: FuzzyKeyEntry[] = [];
  const seenFuzzy = new Set<string>();
  const triggers: { key: string; parts: string[] }[] = [];
  const splits = new Set<string>();

  const add = (rule: number, raw: unknown, word: string): void => {
    const text = tidy(raw);
    const key = keyOf(text);
    if (key.length === 0) return void problems.push({ rule, text, reason: 'empty' });
    if (text.length > MAX_WORD_LENGTH) return void problems.push({ rule, text, reason: 'too_long' });
    // The same letters may belong to one word only; the earlier entry wins.
    if (replacements.has(key) && replacements.get(key) !== word) return void problems.push({ rule, text, reason: 'duplicate' });
    replacements.set(key, word);
    // "zorblat" and "zor blat" share their letters but split differently: keep both
    // forms, so "zor-blat" is matched too. An exact repeat is dropped quietly.
    const split = parts(text);
    const splitKey = split.join(' ');
    if (splits.has(splitKey)) return;
    splits.add(splitKey);
    triggers.push({ key, parts: split });
  };

  // Correct spellings first, for every rule: a correct word must always map to
  // itself, so it can never be claimed as a wrong form of another word.
  const words: string[] = [];
  rules.forEach((r, i) => {
    if (i >= MAX_WORD_RULES) return void problems.push({ rule: i, text: tidy(r?.word), reason: 'too_many_rules' });
    const word = tidy(r?.word);
    words[i] = word;
    const k = keyOf(word);
    if (k.length > 0 && word.length <= MAX_WORD_LENGTH) {
      canonicalKeys.add(k);
      buildFuzzyEntriesForWord(word, fuzzyKeys, seenFuzzy);
    }
    add(i, word, word);
  });
  rules.forEach((r, i) => {
    if (i >= MAX_WORD_RULES || keyOf(words[i] ?? '').length === 0 || words[i].length > MAX_WORD_LENGTH) return;
    for (const variant of Array.isArray(r?.soundsLike) ? r.soundsLike : []) add(i, variant, words[i]);
  });

  // Longest trigger first; the regex engine tries alternatives in this order.
  triggers.sort((a, b) => b.key.length - a.key.length);
  const alternatives = triggers.map((t) => t.parts.map((p) => p.replace(REGEX_SPECIALS, '\\$&')).join('[\\s\\-]*'));
  const pattern = alternatives.length
    ? new RegExp(`(?:${alternatives.join('|')})(?![\\p{L}\\p{N}\\p{M}])`, 'giu')
    : null;
  return { size: triggers.length, problems, pattern, replacements, canonicalKeys, fuzzyKeys };
}

function lastCodePoint(s: string): string {
  if (s.length === 0) return '';
  const low = s.charCodeAt(s.length - 1);
  const isPair = s.length > 1 && low >= 0xdc00 && low <= 0xdfff;
  return isPair ? s.slice(-2) : s.slice(-1);
}

function onePass(text: string, list: CompiledWordList, counts: Map<string, number>): string {
  const pattern = new RegExp(list.pattern as RegExp); // own lastIndex: safe to share a compiled list
  let out = '';
  let from = 0;
  for (let m = pattern.exec(text); m !== null; m = pattern.exec(text)) {
    const start = m.index;
    // Whole words only: the character before the match must not be part of a word.
    // (The character after is checked inside the pattern.)
    if (start > 0 && WORD_CHAR_SINGLE.test(lastCodePoint(text.slice(0, start)))) {
      pattern.lastIndex = start + 1;
      continue;
    }
    const word = list.replacements.get(keyOf(m[0]));
    if (word === undefined) {
      pattern.lastIndex = start + 1;
      continue;
    }
    out += text.slice(from, start) + word;
    from = start + m[0].length;
    if (m[0] !== word) counts.set(word, (counts.get(word) ?? 0) + 1);
    if (m[0].length === 0) pattern.lastIndex = start + 1;
  }
  return out + text.slice(from);
}

function splitWordPunctuation(token: string): { prefix: string; core: string; suffix: string } {
  const chars = Array.from(token);
  let start = 0;
  while (start < chars.length && !WORD_CHAR_SINGLE.test(chars[start])) start++;
  if (start === chars.length) return { prefix: token, core: '', suffix: '' };
  let end = chars.length - 1;
  while (end >= start && !WORD_CHAR_SINGLE.test(chars[end])) end--;
  return {
    prefix: chars.slice(0, start).join(''),
    core: chars.slice(start, end + 1).join(''),
    suffix: chars.slice(end + 1).join(''),
  };
}

function findBestFuzzyMatch(
  candidateKey: string,
  spanTokens: readonly string[],
  list: CompiledWordList,
  threshold: number,
): { word: string; score: number } | null {
  if (
    candidateKey.length < MIN_FUZZY_KEY_LEN ||
    candidateKey.length > MAX_FUZZY_CANDIDATE_LEN ||
    !ASCII_ALNUM.test(candidateKey)
  ) {
    return null;
  }
  const spanLen = spanTokens.length;
  if (spanLen === 1 && FUZZY_SINGLE_STOPWORDS.has(candidateKey)) return null;

  const firstTok = spanTokens[0] ?? '';
  const lastTok = spanTokens[spanLen - 1] ?? '';
  const candSoundex = soundexCode(candidateKey);
  let bestWord: string | null = null;
  let bestScore = Infinity;

  for (const entry of list.fuzzyKeys) {
    if (spanLen >= 2) {
      if (FUZZY_BOUNDARY_STOPWORDS.has(firstTok) && entry.firstPart !== firstTok) continue;
      if (FUZZY_BOUNDARY_STOPWORDS.has(lastTok) && entry.lastPart !== lastTok) continue;
    }
    const maxLen = Math.max(candidateKey.length, entry.key.length);
    const lenDiff = Math.abs(candidateKey.length - entry.key.length);
    const maxAllowedDiff = Math.max(2, maxLen * 0.25);
    if (lenDiff > maxAllowedDiff) continue;

    const dist = levenshteinDistance(candidateKey, entry.key);
    const normDist = maxLen > 0 ? dist / maxLen : 1;
    const phonetic = candSoundex !== null && entry.soundex !== null && candSoundex === entry.soundex;
    const combined = phonetic ? normDist * 0.3 : normDist;

    if (combined < threshold && combined < bestScore) {
      bestScore = combined;
      bestWord = entry.word;
    }
  }
  if (bestWord === null && list.canonicalKeys.has(candidateKey)) {
    const exact = list.replacements.get(candidateKey);
    if (exact !== undefined) return { word: exact, score: 0 };
  }
  return bestWord !== null ? { word: bestWord, score: bestScore } : null;
}

function runFuzzyPass(
  text: string,
  list: CompiledWordList,
  threshold: number,
  counts: Map<string, number>,
): string {
  if (list.fuzzyKeys.length === 0 || threshold <= 0) return text;
  // Tokenize preserving exact whitespace runs so untouched formatting stays identical.
  const partsWithWs = text.split(/(\s+)/u);
  const wordIndices: number[] = [];
  for (let idx = 0; idx < partsWithWs.length; idx++) {
    if (idx % 2 === 0 && partsWithWs[idx].length > 0) wordIndices.push(idx);
  }
  if (wordIndices.length === 0) return text;

  const outParts = [...partsWithWs];
  let wi = 0;
  while (wi < wordIndices.length) {
    let best: { n: number; word: string; score: number } | null = null;

    for (let n = Math.min(3, wordIndices.length - wi); n >= 1; n--) {
      let crossesPunct = false;
      let validAscii = true;
      let ngramKey = '';
      const spanTokens: string[] = [];

      for (let k = 0; k < n; k++) {
        const rawTok = partsWithWs[wordIndices[wi + k]];
        const { core, suffix } = splitWordPunctuation(rawTok);
        if (k < n - 1 && suffix.length > 0) {
          crossesPunct = true;
          break;
        }
        // Skip tokens with non-ASCII letters (e.g. "zoé") or internal sentence punctuation.
        if (core.length === 0 || !/^[A-Za-z0-9'-]+$/.test(core)) {
          validAscii = false;
          break;
        }
        const tokKey = buildAsciiMatchKey(core);
        spanTokens.push(tokKey);
        ngramKey += tokKey;
      }
      if (crossesPunct || !validAscii) continue;

      const match = findBestFuzzyMatch(ngramKey, spanTokens, list, threshold);
      if (match && (best === null || match.score < best.score)) {
        best = { n, word: match.word, score: match.score };
      }
    }

    if (best !== null) {
      const firstIdx = wordIndices[wi];
      const lastIdx = wordIndices[wi + best.n - 1];
      const { prefix } = splitWordPunctuation(partsWithWs[firstIdx]);
      const { suffix } = splitWordPunctuation(partsWithWs[lastIdx]);
      const replacementToken = `${prefix}${best.word}${suffix}`;
      const originalSpan = partsWithWs.slice(firstIdx, lastIdx + 1).join('');
      if (replacementToken !== originalSpan) {
        outParts[firstIdx] = replacementToken;
        for (let p = firstIdx + 1; p <= lastIdx; p++) outParts[p] = '';
        counts.set(best.word, (counts.get(best.word) ?? 0) + 1);
      }
      wi += best.n;
    } else {
      wi += 1;
    }
  }
  return outParts.join('');
}

function opensSentence(kept: string): boolean {
  const trimmed = kept.trimEnd();
  if (trimmed.length === 0) return true;
  const last = lastCodePoint(trimmed);
  return last === '.' || last === '!' || last === '?' || last === '…';
}

function appendRestoringCapital(kept: string, segment: string, capitalOwed: { value: boolean }): string {
  if (!capitalOwed.value) return kept + segment;
  const chars = Array.from(segment);
  for (let i = 0; i < chars.length; i++) {
    if (WORD_CHAR_SINGLE.test(chars[i])) {
      capitalOwed.value = false;
      chars[i] = chars[i].toUpperCase();
      return kept + chars.join('');
    }
  }
  return kept + segment;
}

/**
 * Deterministic spoken-disfluency cleanup (adapted clean-room from cjpais/Handy text.rs, MIT):
 *  1. Collapses 3+ consecutive identical alphabetic words ("I I I think" -> "I think").
 *  2. Removes universal non-lexical fillers ("uh", "umm", "hmm") plus language-gated
 *     fillers ("um", "ah", "eh" when `language` begins with "en"), transferring
 *     sentence-initial capitalization ("Um, so I think" -> "So I think").
 */
export function cleanTranscriptDisfluencies(
  text: string,
  options?: DisfluencyOptions,
): DisfluencyResult {
  if (text.length === 0) return { text, removedCount: 0 };
  let current = text.normalize('NFC');
  let removedCount = 0;

  if (options?.collapseStutters !== false) {
    const tokens = current.split(/(\s+)/u);
    const wordsPos: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      if (i % 2 === 0 && tokens[i].length > 0) wordsPos.push(i);
    }
    const keptTokens = [...tokens];
    let idx = 0;
    while (idx < wordsPos.length) {
      const w = tokens[wordsPos[idx]];
      const lower = w.toLowerCase();
      if (/^[\p{L}]+$/u.test(lower)) {
        let run = 1;
        while (idx + run < wordsPos.length && tokens[wordsPos[idx + run]].toLowerCase() === lower) {
          run++;
        }
        if (run >= 3) {
          for (let drop = wordsPos[idx] + 1; drop <= wordsPos[idx + run - 1]; drop++) {
            keptTokens[drop] = '';
          }
          removedCount += run - 1;
          idx += run;
          continue;
        }
      }
      idx++;
    }
    current = keptTokens.join('');
  }

  const rawLang = options?.language === undefined ? 'en' : options.language;
  const baseLang = typeof rawLang === 'string' ? rawLang.toLowerCase().split(/[-_]/)[0] : '';
  const gated = LANGUAGE_GATED_FILLERS[baseLang] ?? [];
  const fillers = [...UNIVERSAL_FILLERS, ...gated];

  for (const filler of fillers) {
    const escaped = filler.replace(REGEX_SPECIALS, '\\$&');
    const re = new RegExp(`${escaped}(?![\\p{L}\\p{N}\\p{M}])(?:[,.]+|…)?`, 'giu');
    let kept = '';
    let resume = 0;
    const capitalOwed = { value: false };
    let matchedAny = false;

    for (let m = re.exec(current); m !== null; m = re.exec(current)) {
      if (m.index > 0 && WORD_CHAR_SINGLE.test(lastCodePoint(current.slice(0, m.index)))) {
        re.lastIndex = m.index + 1;
        continue;
      }
      matchedAny = true;
      removedCount += 1;
      kept = appendRestoringCapital(kept, current.slice(resume, m.index), capitalOwed);
      const firstChar = Array.from(m[0])[0] ?? '';
      const wasCap = firstChar !== firstChar.toLowerCase() && firstChar === firstChar.toUpperCase();
      if (wasCap && opensSentence(kept)) capitalOwed.value = true;
      resume = m.index + m[0].length;
    }
    if (matchedAny) {
      kept = appendRestoringCapital(kept, current.slice(resume), capitalOwed);
      current = kept;
    }
  }

  const normalized = current
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^ +| +$/gm, '')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim();

  if ((normalized.length === 0 || !WORD_CHAR_SINGLE.test(normalized)) && removedCount > 0) {
    return { text: '', removedCount };
  }
  return { text: normalized, removedCount };
}

/**
 * Rewrite `text` with a compiled word list (and optional deterministic fuzzy /
 * disfluency passes). With an empty list and no options, `text` is returned untouched.
 */
export function applyWordList(
  text: string,
  list: CompiledWordList,
  options?: WordListOptions,
): WordListResult {
  if (text.length === 0) return { text, fixes: [], settled: true };
  const runExact = list.pattern !== null;
  const runFuzzy = options?.fuzzy === true && list.fuzzyKeys.length > 0;
  const runFillers = options?.stripFillers === true;
  if (!runExact && !runFuzzy && !runFillers) return { text, fixes: [], settled: true };

  const counts = new Map<string, number>();
  let current = text.normalize('NFC');
  let disfluenciesRemoved = 0;

  if (runFillers) {
    const cleaned = cleanTranscriptDisfluencies(current, { language: options?.language ?? 'en' });
    // Never blank out an entire segment during in-place cleanup; preserve original if only fillers existed.
    if (cleaned.text.length > 0 && WORD_CHAR_SINGLE.test(cleaned.text)) {
      current = cleaned.text;
      disfluenciesRemoved = cleaned.removedCount;
    }
  }

  let settled = true;
  if (runExact) {
    settled = false;
    for (let pass = 0; pass < MAX_PASSES && !settled; pass++) {
      const next = onePass(current, list, counts);
      settled = next === current;
      current = next;
    }
  }

  if (runFuzzy) {
    const threshold = options?.fuzzyThreshold ?? DEFAULT_FUZZY_THRESHOLD;
    current = runFuzzyPass(current, list, threshold, counts);
    // Run one final exact pass in case a fuzzy fix exposed a multi-word exact rule.
    if (runExact) {
      const afterFuzzy = onePass(current, list, counts);
      if (afterFuzzy !== current) current = afterFuzzy;
    }
  }

  const fixes = [...counts]
    .map(([word, count]) => ({ word, count }))
    .sort((a, b) => b.count - a.count || a.word.localeCompare(b.word));
  return disfluenciesRemoved > 0
    ? { text: current, fixes, disfluenciesRemoved, settled }
    : { text: current, fixes, settled };
}

// ---------------------------------------------------------------------------
// The saved list (settings key `word_list`, the same JSON on Mac and iPhone)
// ---------------------------------------------------------------------------

/** Wrong spellings kept per word. */
export const MAX_SOUNDS_LIKE = 20;

/** One saved entry. `soundsLike` is always an array (empty = fix casing only). */
export type SavedWordRule = { word: string; soundsLike: string[] };

const CONTROL_RE = /[\u0000-\u001F\u007F]/g;

function cleanEntry(v: unknown): string {
  if (typeof v !== 'string') return '';
  return v.replace(CONTROL_RE, ' ').normalize('NFC').trim().replace(/\s+/gu, ' ').slice(0, MAX_WORD_LENGTH);
}

/**
 * Bound and tidy whatever came from the renderer or from the database: strings
 * only, no control characters, capped lengths and counts, no empty words, no
 * repeated wrong spellings inside one entry. Never throws.
 */
export function sanitizeWordRules(input: unknown): SavedWordRule[] {
  if (!Array.isArray(input)) return [];
  const out: SavedWordRule[] = [];
  for (const item of input) {
    if (out.length >= MAX_WORD_RULES) break;
    if (!item || typeof item !== 'object') continue;
    const word = cleanEntry((item as { word?: unknown }).word);
    if (word.length === 0) continue;
    const rawVariants = (item as { soundsLike?: unknown }).soundsLike;
    const seen = new Set<string>([word.toLowerCase()]);
    const soundsLike: string[] = [];
    for (const v of Array.isArray(rawVariants) ? rawVariants : []) {
      if (soundsLike.length >= MAX_SOUNDS_LIKE) break;
      const variant = cleanEntry(v);
      const key = variant.toLowerCase();
      if (variant.length === 0 || seen.has(key)) continue;
      seen.add(key);
      soundsLike.push(variant);
    }
    out.push({ word, soundsLike });
  }
  return out;
}
