import rulesJson from '../config/dafaFinderRules.json';
import type { ZeroRandomnessPolicy } from './zeroRandomnessGate';
import type { DocumentSummary, LegalRow, StoredDafaSummaryRecord } from '../types';
import {
  isAnusuchiRow,
  isLinkingCompendiumFolder,
  canonicalPdfKey,
} from './urlUtils';
import {
  normalizeSectionLookupKey,
  normalizeAnusuchiLookupKey,
} from './summaryDocIds';
import {
  foldNepaliPhonetic,
  nepaliWordsToDigits,
  normalizeSearchText,
  toAsciiDigits,
} from './legalSearch';
import { toDevaDigits } from './summaryCoverage';

export interface DafaFinderRulesConfig {
  version: string;
  startupDataPolicy: {
    preferStaticShardsOnBoot: boolean;
    skipAutoTursoDeltaOnBoot: boolean;
    adminExplicitSyncOnly: boolean;
  };
  scopeLockPolicy: {
    lockSingleExactSectionWhenPdfAndNumberKnown: boolean;
    maxExactSectionHits: number;
    allowActRulesPairing: boolean;
    maxCrossLawDocsPerFolder: number;
    maxCrossLawSectionsPerDoc: number;
    deterministicFirstThenAiBrain: boolean;
    skipAiBrainOnExactSectionHit: boolean;
  };
  zeroRandomnessPolicy: ZeroRandomnessPolicy;
  stretchedVowelRules: Array<{ pattern: string; replace: string }>;
  romanLegalMap: Record<string, string>;
  sectionUnitAliases: Record<string, string>;
  romanFillerTokens: string[];
  devaFillerTokens: string[];
  compoundScopePairs: Array<{
    id: string;
    labelNe: string;
    folderPrefixes: string[];
    pattern: string;
  }>;
}

export const DAFA_FINDER_RULES = rulesJson as DafaFinderRulesConfig;

const COMPILED_STRETCHED_RULES = DAFA_FINDER_RULES.stretchedVowelRules.map(r => ({
  regex: new RegExp(r.pattern, 'gi'),
  replace: r.replace,
}));

const COMPILED_COMPOUND_SCOPES = DAFA_FINDER_RULES.compoundScopePairs.map(pair => ({
  ...pair,
  regex: new RegExp(pair.pattern, 'iu'),
}));

const ROMAN_FILLER_SET = new Set(
  DAFA_FINDER_RULES.romanFillerTokens.map(t => t.toLowerCase())
);
const DEVA_FILLER_SET = new Set(DAFA_FINDER_RULES.devaFillerTokens);

const ROMAN_SUFFIX_TO_DEVA: Record<string, string> = {
  a: 'क',
  k: 'क',
  ka: 'क',
  b: 'ख',
  kh: 'ख',
  kha: 'ख',
  c: 'ग',
  g: 'ग',
  ga: 'ग',
  d: 'घ',
  gh: 'घ',
  gha: 'घ',
  ng: 'ङ',
  ch: 'च',
  cha: 'च',
  chh: 'छ',
  chha: 'छ',
  j: 'ज',
  ja: 'ज',
  jh: 'झ',
  jha: 'झ',
};

export interface ExtractedSectionParam {
  rawMatch: string;
  unitLabel: string;
  isAnusuchi: boolean;
  impliesRules: boolean;
  key: string;
  baseKey: string;
  subClause?: string;
  displayNum: string;
}

/**
 * Normalizes stretched Romanized Nepali words (e.g. "dharaa" -> "dhara", "dafaa" -> "dafa",
 * "sambidhaan" -> "sambidhan", "niyamabali" -> "niyamawali") and maps known legal tokens to Devanagari.
 */
export function normalizeRomanizedLegalText(raw: string): string {
  if (!raw) return '';
  let text = String(raw).normalize('NFC');
  // Insert space when a letter (NOT a Devanagari digit!) is glued to a digit (e.g. "dharaa5" -> "dharaa 5", "धारा५" -> "धारा ५", keeping "धारा ५४" intact!)
  text = text.replace(/([a-zA-Z\u0900-\u0965\u0970-\u097F])(\d|[०-९])/g, '$1 $2');
  text = text.replace(/(\d|[०-९])(ma|ko|ka|ki|le|lai|मा|को|का|की|ले|लाई)\b/giu, '$1 $2');

  for (const rule of COMPILED_STRETCHED_RULES) {
    text = text.replace(rule.regex, rule.replace);
  }

  return text
    .split(/(\s+|[।,.;:!?()[\]{}/-]+)/)
    .map(part => {
      if (!/^[a-zA-Z]+$/.test(part)) return part;
      const lower = part.toLowerCase();
      const direct = DAFA_FINDER_RULES.romanLegalMap[lower];
      if (direct) return direct;
      for (const suf of ['lai', 'bata', 'ko', 'ma', 'ka', 'ki', 'le']) {
        if (lower.length > suf.length + 2 && lower.endsWith(suf)) {
          const stem = lower.slice(0, -suf.length);
          const mappedStem = DAFA_FINDER_RULES.romanLegalMap[stem];
          if (mappedStem) {
            const mappedSuf = DAFA_FINDER_RULES.romanLegalMap[suf] || '';
            return `${mappedStem} ${mappedSuf}`.trim();
          }
        }
      }
      return part;
    })
    .join('');
}

/**
 * Shared deterministic multi-section extractor for BOTH typing and voice queries.
 * Handles single queries ("धारा ५४", "dafa 8(1)") AND multi-section queries like
 * "धारा ११ र १२ तुलना", "dafa 5, 8 ra 10", "धारा ५ र धारा ९", "अनुसूची १ र २".
 */
export function extractAllDafaOrSectionParams(query: string): ExtractedSectionParam[] {
  if (!query) return [];
  const mapped = toAsciiDigits(nepaliWordsToDigits(normalizeRomanizedLegalText(query)));
  const unitTokenPattern =
    '(अनुसूची|अनुसुची|परिच्छेद|उपदफा|उपधारा|उपनियम|दफा|धारा|नियम|निर्देशन|बुँदा|बुंदा)';
  const numPartPattern =
    '(\\d{1,4})(?:\\s*\\(\\s*(\\d{1,3}|[क-हa-z])\\s*\\)|\\s*(?!र(?=$|[\\s,/\\d०-९]))([कखगघङचछजझञटठडढण])(?![\\u0900-\\u097F])|\\s*(?!(?:or|ra|ma|ko|ka|ki|le)(?![a-z]))([a-z]{1,2})(?![a-z]))?';
  const re = new RegExp(
    `(?:को\\s+|का\\s+|की\\s+|मा\\s+)?${unitTokenPattern}\\s*(?:नं\\.?|नम्बर|न\\.?)?\\s*${numPartPattern}`,
    'giu'
  );
  const continuationRe = new RegExp(
    `^\\s*(?:,|/|र|तथा|वा|अनि|ra|and|or|&|-)\\s*(?:${unitTokenPattern}\\s*)?(?:नं\\.?|नम्बर|न\\.?)?\\s*${numPartPattern}`,
    'iu'
  );

  const results: ExtractedSectionParam[] = [];
  const seen = new Set<string>();

  const pushExtracted = (
    rawMatch: string,
    rawUnit: string,
    numPart: string,
    parenSub: string,
    devaSuffix: string,
    romanSuffixRaw: string
  ) => {
    const romanSuffix = romanSuffixRaw ? ROMAN_SUFFIX_TO_DEVA[romanSuffixRaw.toLowerCase()] || '' : '';
    const numVal = parseInt(numPart, 10);
    // BS enactment years (e.g. "ऐन २०१९", "नियम २०२१") are NOT section numbers.
    if (numVal >= 1950 && numVal <= 2150 && !parenSub && !devaSuffix && !romanSuffix) {
      return false;
    }
    const isAnusuchi = /अनुसूची|अनुसुची/.test(rawUnit);
    const impliesRules = rawUnit === 'नियम' || rawUnit === 'उपनियम';
    const unitLabel = DAFA_FINDER_RULES.sectionUnitAliases[rawUnit] || rawUnit;
    const suffix = devaSuffix || romanSuffix;
    const baseKey = normalizeSectionLookupKey(numPart);
    const key = normalizeSectionLookupKey(suffix ? `${numPart}${suffix}` : numPart);
    const dedupeId = `${isAnusuchi ? 'anu' : 'sec'}:${key || baseKey}:${parenSub || ''}`;
    if (seen.has(dedupeId)) return true;
    seen.add(dedupeId);
    const fullRaw = suffix ? `${numPart}${suffix}` : parenSub ? `${numPart}(${parenSub})` : numPart;
    results.push({
      rawMatch,
      unitLabel,
      isAnusuchi,
      impliesRules,
      key: key || baseKey,
      baseKey: baseKey || key,
      subClause: parenSub || undefined,
      displayNum: toDevaDigits(fullRaw),
    });
    return true;
  };

  let lastConsumedEnd = -1;
  for (const m of mapped.matchAll(re)) {
    if (!m[1] || !m[2]) continue;
    const matchStart = m.index ?? 0;
    if (matchStart < lastConsumedEnd) continue;
    const rawUnit = m[1];
    const ok = pushExtracted(m[0], rawUnit, m[2], m[3] || '', m[4] || '', m[5] || '');
    if (!ok) continue;

    // Consume conjoined bare numbers referencing the same unit (e.g. "धारा ११ र १२", "दफा ५, ६ र ७")
    let cursor = matchStart + m[0].length;
    lastConsumedEnd = cursor;
    for (let hop = 0; hop < 5; hop++) {
      const cont = continuationRe.exec(mapped.slice(cursor));
      if (!cont || !cont[2]) break;
      const nextUnit = cont[1] || rawUnit;
      const added = pushExtracted(cont[0].trim(), nextUnit, cont[2], cont[3] || '', cont[4] || '', cont[5] || '');
      if (!added) break;
      cursor += cont[0].length;
      lastConsumedEnd = cursor;
    }
  }

  if (results.length > 0) return results;

  // Fallback for reversed ordinal + unit (e.g. "पहिलो अनुसूची" -> "1 अनुसूची")
  const reversedOrdinalMatch = mapped.match(
    /(?:^|\s)(\d{1,3})\s*(?:नं\.?|नम्बर)?\s*(अनुसूची|अनुसुची)(?=$|[\s।,.;:!?])/iu
  );
  if (reversedOrdinalMatch && reversedOrdinalMatch[1]) {
    const numPart = reversedOrdinalMatch[1];
    const numVal = parseInt(numPart, 10);
    if (numVal > 0 && numVal < 1950) {
      const key = normalizeSectionLookupKey(numPart);
      return [
        {
          rawMatch: reversedOrdinalMatch[0],
          unitLabel: 'अनुसूची',
          isAnusuchi: true,
          impliesRules: false,
          key,
          baseKey: key,
          displayNum: toDevaDigits(numPart),
        },
      ];
    }
  }

  return [];
}

/**
 * Shared deterministic section/dhara/dafa/niyam/anusuchi extractor for BOTH typing and voice queries.
 * Returns the first extracted section (delegates to extractAllDafaOrSectionParams).
 */
export function extractDafaOrSectionParam(query: string): ExtractedSectionParam | null {
  const all = extractAllDafaOrSectionParams(query);
  return all.length > 0 ? all[0] : null;
}

/**
 * Detects compound multi-folder queries with OR without conjunctions:
 * e.g. "ऐन नियम", "ऐन-नियम", "ऐन र नियमावली", "ain niyam", "act and rules".
 */
export function detectCompoundFolderScope(query: string): {
  id: string;
  labelNe: string;
  folderPrefixes: string[];
} | null {
  if (!query) return null;
  const normalized = toAsciiDigits(nepaliWordsToDigits(normalizeRomanizedLegalText(query)));
  for (const spec of COMPILED_COMPOUND_SCOPES) {
    if (spec.regex.test(normalized)) {
      return {
        id: spec.id,
        labelNe: spec.labelNe,
        folderPrefixes: spec.folderPrefixes,
      };
    }
  }
  return null;
}

/**
 * Strips question/filler words (both Romanized & Devanagari) and optional scope/unit noise
 * so only substantive legal topic tokens remain (e.g. ["नागरिकता", "नागरिक"]).
 */
export function extractSubstantiveTopicTokens(query: string): string[] {
  if (!query) return [];
  const mapped = toAsciiDigits(nepaliWordsToDigits(normalizeRomanizedLegalText(query)));
  const cleaned = mapped
    .replace(
      /(?:अनुसूची|अनुसुची|दफा|धारा|नियम|उपदफा|उपधारा|उपनियम|ऐन|नियमावली|अध्यादेश|निर्देशिका|कार्यविधि|संविधान|संबिधान|संहिता)(?:हरू|हरु)?(?:मा|को|का|की|भित्र|बाट)?/giu,
      ' '
    )
    .replace(/[^\u0900-\u097Fa-zA-Z0-9\s]/g, ' ');

  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const raw of cleaned.split(/\s+/)) {
    const t = raw.trim();
    if (!t || t.length < 2) continue;
    if (/^\d+$/.test(t)) continue;
    if (ROMAN_FILLER_SET.has(t.toLowerCase())) continue;
    if (DEVA_FILLER_SET.has(t)) continue;

    // Strip common trailing Nepali case suffixes while keeping root length >= 2
    const stripped = t.length > 4 ? t.replace(/(?:को|का|की|मा|ले|लाई|बाट|हरू|हरु)$/u, '') : t;
    if (stripped.length < 2 || DEVA_FILLER_SET.has(stripped)) continue;
    if (!seen.has(stripped)) {
      seen.add(stripped);
      tokens.push(stripped);
    }
  }
  return tokens;
}

/**
 * Deterministically finds exact section/dhara/dafa/niyam/anusuchi row(s) inside scopedRows.
 * Never returns fuzzy substring hits like "धारा १६८(५)" when the user asked for "धारा ५"!
 */
export function findExactSectionRowsInDocs(
  param: ExtractedSectionParam,
  scopedRows: LegalRow[]
): LegalRow[] {
  if (!param || !Array.isArray(scopedRows) || scopedRows.length === 0) return [];

  const targetKey = param.key;
  const targetBaseKey = param.baseKey;
  const exactMatches: LegalRow[] = [];
  const baseMatches: LegalRow[] = [];

  for (const row of scopedRows) {
    const isAnu = isAnusuchiRow(row);
    if (param.isAnusuchi) {
      if (!isAnu && !row.anusuchi_id) continue;
      const anuKey = normalizeAnusuchiLookupKey(row.anusuchi_id || row.section_id || row.title_name || '');
      const targetAnuKey = normalizeAnusuchiLookupKey(`अनुसूची ${param.displayNum}`);
      if (anuKey && targetAnuKey && anuKey === targetAnuKey) {
        exactMatches.push(row);
      } else {
        const rawAnuNum = normalizeSectionLookupKey(
          String(row.anusuchi_id || '').replace(/अनुसूची|अनुसुची/giu, '')
        );
        if (rawAnuNum && rawAnuNum === targetKey) exactMatches.push(row);
      }
      continue;
    }

    // Non-anusuchi section/dhara/dafa/niyam lookup: strictly ignore schedules!
    if (isAnu) continue;
    const rawSec = String(row.section_id || '').trim();
    const rowKey = normalizeSectionLookupKey(rawSec);
    if (!rowKey) continue;

    if (rowKey === targetKey) {
      exactMatches.push(row);
    } else if (targetBaseKey !== targetKey && rowKey === targetBaseKey) {
      baseMatches.push(row);
    } else if (!targetKey && targetBaseKey && rowKey === targetBaseKey) {
      baseMatches.push(row);
    }
  }

  // Prefer canonical (non-compendium) rows first if duplicates exist
  const sortCanonicalFirst = (list: LegalRow[]) =>
    list.sort((a, b) => {
      const aComp = isLinkingCompendiumFolder(a.folder_name || a.pdf_path) ? 1 : 0;
      const bComp = isLinkingCompendiumFolder(b.folder_name || b.pdf_path) ? 1 : 0;
      if (aComp !== bComp) return aComp - bComp;
      return (a.order_index || 0) - (b.order_index || 0);
    });

  if (exactMatches.length > 0) return sortCanonicalFirst(exactMatches);
  if (baseMatches.length > 0) return sortCanonicalFirst(baseMatches);
  return [];
}

export interface CrossLawPairedDocHit {
  doc: DocumentSummary;
  folderPrefix: string;
  role: 'act' | 'rules' | 'constitution' | 'directive' | 'other';
  rows: LegalRow[];
}

function getDocRoleFromFolder(folderIdOrName: string): CrossLawPairedDocHit['role'] {
  const f = toAsciiDigits(folderIdOrName || '').trim();
  if (f.startsWith('1')) return 'constitution';
  if (f.startsWith('2')) return 'act';
  if (f.startsWith('4')) return 'rules';
  if (f.startsWith('5')) return 'directive';
  return 'other';
}

function scoreDocTopicRelevance(doc: DocumentSummary, foldedTopicTokens: string[]): number {
  const titleFold = foldNepaliPhonetic(normalizeSearchText(toAsciiDigits(doc.filename)));
  let score = 0;
  for (const tok of foldedTopicTokens) {
    if (!tok || tok.length < 2) continue;
    if (titleFold.includes(tok)) {
      score += 100 + Math.min(40, tok.length * 4);
    }
  }
  if (!isLinkingCompendiumFolder(doc.folderId || doc.folderName || doc.path)) {
    score += 20;
  }
  return score;
}

/**
 * Dynamically pairs matching documents across compound folders (e.g. "नागरिकता ऐन" + "नागरिकता नियमावली")
 * purely from the real PDF catalog and summary shards — zero hardcoded legal answers!
 */
export function pairCrossLawDocsAndRows(params: {
  query: string;
  folderPrefixes: string[];
  documents: DocumentSummary[];
  scopedRows: LegalRow[];
  getRec: (row: LegalRow) => StoredDafaSummaryRecord | undefined;
}): {
  topicTokens: string[];
  pairedDocs: CrossLawPairedDocHit[];
} | null {
  const topicTokens = extractSubstantiveTopicTokens(params.query);
  if (topicTokens.length === 0) return null;

  const foldedTopics = topicTokens.map(t => foldNepaliPhonetic(t)).filter(t => t.length >= 2);
  if (foldedTopics.length === 0) return null;

  const maxDocsPerFolder = DAFA_FINDER_RULES.scopeLockPolicy.maxCrossLawDocsPerFolder || 2;
  const maxSecsPerDoc = DAFA_FINDER_RULES.scopeLockPolicy.maxCrossLawSectionsPerDoc || 3;
  const pairedDocs: CrossLawPairedDocHit[] = [];

  for (const prefix of params.folderPrefixes) {
    const asciiPrefix = toAsciiDigits(prefix).replace(/\.+$/, '');
    const candidates = params.documents
      .filter(d => {
        const df = toAsciiDigits(d.folderId || d.folderName || '').replace(/\.+$/, '');
        return df === asciiPrefix || df.startsWith(`${asciiPrefix}.`) || df.startsWith(asciiPrefix);
      })
      .map(doc => ({ doc, score: scoreDocTopicRelevance(doc, foldedTopics) }))
      .filter(x => x.score >= 100)
      .sort((a, b) => b.score - a.score)
      .slice(0, maxDocsPerFolder);

    // Take the strongest matching PDF(s) per folder up to maxCrossLawDocsPerFolder
    const topScore = candidates[0]?.score || 0;
    const chosenDocs = candidates
      .filter((c, i) => i === 0 || c.score >= topScore - 20)
      .slice(0, maxDocsPerFolder);

    for (const { doc } of chosenDocs) {
      const cKey = canonicalPdfKey(doc.filename || doc.path);
      const docRows = params.scopedRows.filter(
        r => r.pdf_path === doc.path || (cKey && canonicalPdfKey(r.pdf_name || r.pdf_path) === cKey)
      );
      if (docRows.length === 0) continue;

      const isProcedureQuery = /(?:कसरी|पाउन|पाउने|योग्यता|प्रक्रिया|निवेदन|आवेदन|प्राप्ति|वंशज|जन्मको|अंगीकृत|अङ्गीकृत|कागजात|प्रमाणपत्र|kasari|pauna|paune|sakxu|sakchhu|prakriya|nibedan|aavedan|prapti|yogyata|kagajat|pramanpatra|how|get)/iu.test(
        params.query
      );

      const scoredRows = docRows
        .filter(r => !isAnusuchiRow(r))
        .map(row => {
          const rec = params.getRec(row);
          const titleRaw = row.title_name || '';
          const titleFold = foldNepaliPhonetic(normalizeSearchText(titleRaw));
          const sumFold = foldNepaliPhonetic(
            normalizeSearchText(
              `${rec?.summaryNepali || ''} ${rec?.updafaSummary || ''}`
            )
          );
          let sc = 0;
          for (const tok of foldedTopics) {
            if (titleFold.includes(tok)) sc += 65;
            if (sumFold.includes(tok)) sc += 25;
          }
          if (isProcedureQuery) {
            if (/(?:वंशज|अंगीकृत|अङ्गीकृत|जन्म|प्राप्ति|योग्यता|प्रक्रिया|निवेदन|प्रमाणपत्र|आवेदन|दर्ता|प्रदान|जारी|पाउन)/u.test(titleRaw)) {
              sc += 80;
            }
            if (/(?:निवेदन|कागजात|सिफारिस|प्रमाणीकरण|प्रक्रिया|प्रदान|जारी|अधिकार|शर्त)/u.test(rec?.summaryNepali || '')) {
              sc += 35;
            }
            // Prefer substantive procedure sections over preamble/short title/repeal/amendment headers
            if (/^(?:संक्षिप्त नाम|परिभाषा|खारेजी|बचाउ|प्रारम्भ|उद्देश्य)/u.test(titleRaw.replace(/^[०-९0-9.\s]+/, ''))) {
              sc -= 60;
            }
            if (/(?:संशोधन|संिोधन)\)\s*(?:नियमावली|ननयमावली|ऐन)/u.test(titleRaw)) {
              sc -= 140;
            }
          }
          return { row, sc };
        })
        .filter(x => x.sc > 0)
        .sort((a, b) => b.sc - a.sc || (a.row.order_index || 0) - (b.row.order_index || 0));

      const topRows = (scoredRows.length > 0 ? scoredRows.map(x => x.row) : docRows.slice(0, maxSecsPerDoc)).slice(
        0,
        maxSecsPerDoc
      );

      pairedDocs.push({
        doc,
        folderPrefix: prefix,
        role: getDocRoleFromFolder(doc.folderId || doc.folderName),
        rows: topRows,
      });
    }
  }

  if (pairedDocs.length < 2) {
    return null;
  }

  return { topicTokens, pairedDocs };
}
