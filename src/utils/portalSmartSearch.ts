import type {
  DocumentSummary,
  LegalRow,
  StoredDafaSummaryRecord,
  StoredPdfSummaryRecord,
} from '../types';
import {
  buildRowSummarySearchText,
  canonicalizeRomanToken,
  foldNepaliPhonetic,
  nepaliWordsToDigits,
  normalizeSearchText,
  searchLegalRowsWithFallback,
  toAsciiDigits,
} from './legalSearch';
import {
  canonicalDedupDocKey,
  canonicalPdfKey,
  getDisplaySectionId,
  getDisplaySectionTitle,
  getLegalAuthorityRank,
  isAnusuchiRow,
  isLinkingCompendiumFolder,
  rowBelongsToFolder,
} from './urlUtils';
import {
  buildDafaSummaryDocId,
  findBestDafaRecordForRow,
  getCachedCanonicalDafaLookupIndex,
  normalizeSectionLookupKey,
} from './summaryDocIds';
import {
  buildFocusedQuestionSpokenAndDisplay,
  cleanPdfTitleForSpeech,
  cleanSpokenNepali,
  convertAsciiDigitsToDevanagari,
  isConstitutionDocument,
  selectPinpointUpdafasForQuestion,
} from './cleanSpokenNepali';
import {
  analyzeLegalQueryIntent,
  transliterateRomanQuestionTokens,
  type AnalyzedLegalQuery,
} from './legalQueryIntent';
import {
  getCachedClientTtsAudioAsync,
  playTtsWavBase64AndWait,
  registerVoiceStopHook,
  setCachedClientTtsAudio,
  speakWithBrowserFallback,
  splitSpeechChunksProgressive,
  stopAllVoicePlayback,
  unlockVoiceAudioPlayback,
} from './voiceAudioPlayer';
import {
  computeLearnedRuleDeltaForRow,
  getLearnedTargetPdfHintsForQuery,
} from './searchQualityEngine';
import {
  buildLivePortalPdfRegistry,
  detectSearchScope4Tier,
  filterDocsAndRowsByFolderIds,
  type FolderPdfRegistryFile,
  type SearchScopeDecision,
} from './nepaliPhoneticMatch';
import {
  ensureSemanticBrainActiveForSearch,
  getSemanticBrainMeta,
  getSemanticBrainStatus,
  querySemanticBrainHybrid,
  rankClausesWithMiniLm,
  type SemanticBrainMeta,
} from './localSemanticBrain';
import {
  detectNepaliLegalIntent,
  getCachedNepaliBm25Index,
  scoreNepaliBm25Query,
} from './nepaliLegalRanker';
import { ensurePdfDafaShardLoaded } from '../services/tursoSummaryStore';
import {
  DAFA_FINDER_RULES,
  detectCompoundFolderScope,
  docTokenMatchScore,
  extractAllDafaOrSectionParams,
  extractBsYears,
  extractDafaOrSectionParam,
  findExactSectionRowsInDocs,
  isGenericDocWord,
  normalizeDocTokenForMatch,
  pairCrossLawDocsAndRows,
  type ExtractedSectionParam,
} from './dafaFinderRules';
import {
  applyZeroRandomnessGate,
  fuseWithReciprocalRankFusion,
} from './zeroRandomnessGate';

export interface MatchedPortalTargetDoc {
  doc: DocumentSummary;
  score: number;
  confident: boolean;
  matchedCoreTokens: number;
  totalCoreTokens: number;
  residualQuery: string;
}

export interface MultiTargetDocumentMatchResult {
  matchedDocs: MatchedPortalTargetDoc[];
  isMultiPdfLock: boolean;
  residualQuery: string;
}

export type PortalSearchPresetScope =
  | { type: 'portal' }
  | { type: 'folder'; folderId: string; folderName: string }
  | { type: 'pdf'; pdfPath: string; pdfName: string };

export interface ResolvedPortalSearchScope {
  scopeDecision: SearchScopeDecision;
  registry: FolderPdfRegistryFile;
  registryTotalPdfs: number;
  scopedDocs: DocumentSummary[];
  scopedRows: LegalRow[];
  scopedPdfSummaries: StoredPdfSummaryRecord[];
  lockedDocPaths: Set<string>;
  effectiveQuery: string;
  isCompendiumTargeted: boolean;
  explicitSection?: ExtractedSectionParam | null;
  compoundScope?: { id: string; labelNe: string; folderPrefixes: string[] } | null;
}

export interface LocalPortalAiAnswerItem {
  row: LegalRow;
  dafaRec?: StoredDafaSummaryRecord;
  pdfPath: string;
  pdfName: string;
  cleanPdfTitle: string;
  folderName: string;
  sectionCitation: string;
  sectionTitle: string;
  matchedUpdafaLabel?: string;
  matchedUpdafaTitle?: string;
  page: string;
  conciseSummary: string;
  displayDetail: string;
  spokenClause: string;
  score: number;
  minilmMatchedSentence?: string;
  minilmScore?: number;
  selectionMethod?: 'minilm' | 'lexical';
}

export interface LocalPortalAiSearchResult {
  scope: ResolvedPortalSearchScope;
  analyzedIntent: AnalyzedLegalQuery;
  items: LocalPortalAiAnswerItem[];
  spokenReply: string;
  usedSemanticAi: boolean;
  elapsedMs: number;
  rescuedRows: LegalRow[];
  usedMiniLmClauseRank?: boolean;
  brainMeta?: SemanticBrainMeta;
  exactLocked?: boolean;
  answerEngine?: 'rule-exact' | 'rule-cross-law' | 'ai-hybrid';
  abstained?: boolean;
  totalMatchedProvisionsCount?: number;
}

const TITLE_STOPWORDS = new Set([
  'नेपाल',
  'नेपालको',
  'सम्बन्धमा',
  'व्यवस्था',
  'गर्न',
  'बनेको',
  'संशोधन',
  'तथा',
  'एवं',
  'र',
  'को',
  'का',
  'की',
  'मा',
  'अन्तर्गत',
  'भित्र',
  'लागि',
  'बारे',
  'बारेमा',
  'सम्बन्धी',
  'सम्बन्धि',
  'अनुसार',
  'बमोजिम',
  'के',
  'हो',
  'छ',
  'छन्',
  'कति',
  'कहाँ',
  'कसरी',
  'कहिले',
  'कसले',
  'हेर्नुस्',
  'हेर्नुहोस्',
  'हेर',
  'खोज्नुहोस्',
  'खोज',
  'बताउनुहोस्',
  'भन्नुहोस्',
  'पढ',
  'सुनाऊ',
  'दफा',
  'धारा',
  'उपदफा',
  'उपधारा',
  'अनुसूची',
  'नियम',
  'ऐन',
  'नियमावली',
  'निर्देशिका',
  'अध्यादेश',
  'संहिता',
  'संविधान',
  'संबिधान',
  'कार्यविधि',
  'मापदण्ड',
  'प्रक्रिया',
]);

function stripFileExtAndDateTail(filename: string): string {
  return String(filename || '')
    .replace(/\.pdf$/i, '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[,–—_-]+\s*(?:२०|१९|20|19)[०-९0-9]{2}(?:-[०-९0-9]{1,2}){0,2}\s*$/u, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function toCoreTitleTokensLocal(text: string): string[] {
  const norm = normalizeSearchText(toAsciiDigits(nepaliWordsToDigits(text || '')));
  if (!norm) return [];
  return norm
    .split(/\s+/)
    .filter(
      t =>
        t.length >= 2 &&
        !TITLE_STOPWORDS.has(t) &&
        !/^(?:19|20)\d{2}$/.test(t) &&
        !/^\d+$/.test(t)
    );
}

function inferInstrumentTypeFromText(text: string): string {
  const s = normalizeSearchText(text);
  if (/संविधान|संबिधान|constitution/i.test(s)) return 'constitution';
  if (/अध्यादेश|ordinance/i.test(s)) return 'ordinance';
  if (/नियमावली|नियमहरु|नियमहरू|rules?/i.test(s)) return 'rules';
  if (/निर्देशिका|कार्यविधि|मापदण्ड|directive/i.test(s)) return 'directive';
  if (/ऐन|संहिता|act\b|code\b/i.test(s)) return 'act';
  return '';
}

function scoreSingleDocumentAgainstClause(
  clauseRaw: string,
  documents: DocumentSummary[]
): MatchedPortalTargetDoc | null {
  const cleanClause = (clauseRaw || '').trim();
  if (!cleanClause || documents.length === 0) return null;

  const translit = transliterateRomanQuestionTokens(cleanClause) || cleanClause;
  const asciiTranslit = toAsciiDigits(nepaliWordsToDigits(translit));
  const mappedQ = normalizeSearchText(
    asciiTranslit.replace(
      /(?:दफा|धारा|अनुसूची|अनुसुची|उपदफा|उपधारा|उपनियम|पृष्ठ|पेज|page|section|article)\s*[-–—:]?\s*[०-९0-9]+[क-ह]?/giu,
      ' '
    )
  );
  const qFolded = foldNepaliPhonetic(mappedQ);
  const qDocNorm = normalizeDocTokenForMatch(mappedQ);
  const qCompact = qDocNorm.replace(/\s+/g, '');
  const qTokens = toCoreTitleTokensLocal(mappedQ);
  const qYears = extractBsYears(mappedQ);
  let queryDocType = inferInstrumentTypeFromText(mappedQ);
  // Treat standalone "नियम ५" / "वन नियम ५" as rules preference when no ऐन/संहिता/संविधान is present.
  if (
    !queryDocType &&
    /(?:^|\s)(?:नियम|उपनियम)\s*[-–—:]?\s*\d{1,4}/u.test(asciiTranslit) &&
    !/(?:ऐन|संहिता|संविधान|संबिधान)/u.test(asciiTranslit)
  ) {
    queryDocType = 'rules';
  }

  // Guard: bare generic category ("ऐन", "नियमावली", "ऐन भित्र") with 0 substantive title tokens must NOT trigger Tier-1 PDF lock
  if (qTokens.length === 0 && queryDocType !== 'constitution') {
    return null;
  }

  let best: MatchedPortalTargetDoc | null = null;
  let bestDedupKey = '';
  let secondDistinctScore = 0;

  for (const doc of documents) {
    const baseTitle = stripFileExtAndDateTail(doc.filename);
    const fileNorm = normalizeSearchText(toAsciiDigits(baseTitle));
    const fileFolded = foldNepaliPhonetic(fileNorm);
    const fileDocNorm = normalizeDocTokenForMatch(baseTitle);
    const fileDocNoSpace = fileDocNorm.replace(/\s+/g, '');
    const fileDocToks = fileDocNorm.split(/\s+/).filter(Boolean);
    const fileCompact = fileDocNoSpace;
    const titleCoreTokens = toCoreTitleTokensLocal(baseTitle);
    const titleCoreDocNorm = titleCoreTokens.map(t => normalizeDocTokenForMatch(t)).filter(Boolean);
    const titleCoreNoSpace = titleCoreDocNorm.join('');
    const fileDocType = inferInstrumentTypeFromText(doc.filename);
    const fileYears = extractBsYears(doc.filename);
    const isLinking = isLinkingCompendiumFolder(doc.folderId || doc.folderName || doc.path);

    let score = 0;
    const exactTitleMatch =
      (fileNorm.length >= 4 && mappedQ.includes(fileNorm)) ||
      (fileFolded.length >= 4 && qFolded.includes(fileFolded)) ||
      (fileCompact.length >= 5 && qCompact.includes(fileCompact));

    if (exactTitleMatch) score += 240;

    let matchedTitleTokenCount = 0;
    const matchedQuerySet = new Set<string>();
    const matchedTitleIndices = new Set<number>();

    // First pass: score each query token against the document title using Branch-2
    // whole-word (len <= 3), nospace (len >= 4), edit-dist <= 1 (len >= 5), & compound split-half (len >= 6).
    for (const qt of qTokens) {
      const qn = normalizeDocTokenForMatch(qt).replace(/\s+/g, '');
      if (!qn || qn.length < 2) continue;

      const matchRatio = docTokenMatchScore(qt, fileDocNorm, fileDocNoSpace, fileDocToks);
      if (matchRatio > 0) {
        matchedQuerySet.add(qt);
        const weight = isGenericDocWord(qt) ? 40 : 200;
        score += Math.round(weight * matchRatio);

        // Credit every title core token covered by this query token (so "नावजाच" covers both "नाप" and "जाँच")
        titleCoreTokens.forEach((tTok, idx) => {
          const tn = normalizeDocTokenForMatch(tTok).replace(/\s+/g, '');
          if (!tn) return;
          if (tn === qn) {
            matchedTitleIndices.add(idx);
          } else if (qn.length >= 4 && tn.length >= 2) {
            // Check exact substring for compound queries like "नापजाच" -> covers "नाप" + "जाँच"
            if (qn.includes(tn)) {
              matchedTitleIndices.add(idx);
            } else if (qn.length >= 6 && docTokenMatchScore(tTok, qDocNorm, qCompact, qDocNorm.split(/\s+/).filter(Boolean)) > 0) {
              matchedTitleIndices.add(idx);
            } else if (matchRatio < 1.0 && tn.length <= 4 && qn.length >= 6) {
              // For fuzzy split-half match (e.g. "नावजाच" vs "नाप" + "जाँच"), credit the adjacent pair
              const prev = titleCoreTokens[idx - 1] ? normalizeDocTokenForMatch(titleCoreTokens[idx - 1]).replace(/\s+/g, '') : '';
              const next = titleCoreTokens[idx + 1] ? normalizeDocTokenForMatch(titleCoreTokens[idx + 1]).replace(/\s+/g, '') : '';
              if (
                (next && docTokenMatchScore(qn, `${tn} ${next}`, `${tn}${next}`, [tn, next]) > 0) ||
                (prev && docTokenMatchScore(qn, `${prev} ${tn}`, `${prev}${tn}`, [prev, tn]) > 0)
              ) {
                matchedTitleIndices.add(idx);
              }
            }
          }
        });
      } else if (/^[a-z]+$/i.test(qt)) {
        const rTok = canonicalizeRomanToken(qt);
        if (rTok && fileFolded.includes(rTok)) {
          matchedQuerySet.add(qt);
          score += 55;
        }
      }
    }

    // Second pass: catch any title core token directly present in qTokens/qCompact (e.g. 2-char distinctive tokens)
    titleCoreTokens.forEach((tTok, idx) => {
      if (matchedTitleIndices.has(idx)) return;
      const tn = normalizeDocTokenForMatch(tTok).replace(/\s+/g, '');
      if (!tn) return;
      const hitQ = qTokens.find(qt => {
        const qn = normalizeDocTokenForMatch(qt).replace(/\s+/g, '');
        if (!qn) return false;
        if (qn === tn) return true;
        // Never allow short tokens (len <= 3, like "वन"/"बन") to falsely substring-match longer words like "सम्बन्धी"
        if (tn.length <= 3 || qn.length <= 3) return false;
        return qn.includes(tn) || tn.includes(qn);
      });
      if (hitQ) {
        matchedTitleIndices.add(idx);
        matchedQuerySet.add(hitQ);
        score += isGenericDocWord(tTok) ? 25 : 78;
      } else if (tn.length >= 4 && qCompact.includes(tn)) {
        matchedTitleIndices.add(idx);
        score += isGenericDocWord(tTok) ? 20 : 65;
      }
    });

    // Small boost when a distinctive query token hits the compact title core without spaces
    for (const qt of qTokens) {
      if (matchedQuerySet.has(qt)) continue;
      const qn = normalizeDocTokenForMatch(qt).replace(/\s+/g, '');
      if (qn.length >= 4 && titleCoreNoSpace.includes(qn)) {
        matchedQuerySet.add(qt);
        score += isGenericDocWord(qt) ? 20 : 60;
      }
    }

    matchedTitleTokenCount = matchedTitleIndices.size;
    const unmatchedTitle = Math.max(0, titleCoreTokens.length - matchedTitleTokenCount);
    score -= unmatchedTitle * 10;

    const docTypeMatches = Boolean(queryDocType && fileDocType && queryDocType === fileDocType);
    const docTypeConflicts = Boolean(queryDocType && fileDocType && queryDocType !== fileDocType);
    if (docTypeMatches) score += 185;
    else if (docTypeConflicts) score -= 210;

    if (queryDocType === 'constitution' && fileDocType === 'constitution') {
      score += 180;
    }

    let exactYearHit = false;
    if (qYears.length > 0) {
      if (qYears.some(y => fileYears.includes(y))) {
        exactYearHit = true;
        score += 250;
      } else if (fileYears.length > 0) {
        score -= 120;
      }
    }

    score += isLinking ? -40 : 85;

    const isConstitutionHit = queryDocType === 'constitution' && fileDocType === 'constitution';
    const hasDistinctiveQueryMatch = Array.from(matchedQuerySet).some(qt => !isGenericDocWord(qt));
    const hasCoreHit =
      matchedTitleTokenCount >= 1 ||
      hasDistinctiveQueryMatch ||
      isConstitutionHit ||
      (docTypeMatches && exactYearHit);
    if (!hasCoreHit) continue;

    const totalCore = titleCoreTokens.length;
    const coverage = totalCore > 0 ? matchedTitleTokenCount / totalCore : 0;
    const confident =
      !docTypeConflicts &&
      (isConstitutionHit ||
        exactTitleMatch ||
        (docTypeMatches && exactYearHit) ||
        (docTypeMatches &&
          (matchedTitleTokenCount >= 1 || hasDistinctiveQueryMatch) &&
          (coverage >= 0.45 || matchedTitleTokenCount >= 2 || score >= 440)) ||
        (exactYearHit && (matchedTitleTokenCount >= 1 || hasDistinctiveQueryMatch) && coverage >= 0.4));

    const residualTokens = qTokens.filter(
      qt =>
        !matchedQuerySet.has(qt) &&
        !/^(?:ऐन|नियमावली|नियम|निर्देशिका|अध्यादेश|संहिता|संविधान|संबिधान|कार्यविधि)(?:हरू|हरु)?(?:मा|को|का|की|भित्र|अन्तर्गत|बाट)?$/u.test(
          qt
        )
    );
    const dedupKey = canonicalDedupDocKey(doc.filename || doc.path) || doc.path;

    const candidate: MatchedPortalTargetDoc = {
      doc,
      score,
      confident,
      matchedCoreTokens: matchedTitleTokenCount,
      totalCoreTokens: totalCore,
      residualQuery: residualTokens.join(' ').trim(),
    };

    if (!best || score > best.score) {
      if (best && bestDedupKey !== dedupKey && best.score > secondDistinctScore) {
        secondDistinctScore = best.score;
      }
      best = candidate;
      bestDedupKey = dedupKey;
    } else if (dedupKey !== bestDedupKey && score > secondDistinctScore) {
      secondDistinctScore = score;
    }
  }

  if (!best) return null;

  if (
    !best.confident &&
    !queryDocType &&
    best.matchedCoreTokens >= 2 &&
    best.totalCoreTokens > 0 &&
    best.matchedCoreTokens / best.totalCoreTokens >= 0.65 &&
    best.score >= secondDistinctScore + 30
  ) {
    best = { ...best, confident: true };
  }

  return best;
}

/**
 * Detects whether the user named ONE or MULTIPLE specific PDFs in the portal
 * (e.g. "जग्गा नापजाँच ऐन र मालपोत ऐनमा...", "मुलुकी देवानी संहिता र भूमि सम्बन्धी ऐन").
 * Does NOT falsely consume multi-folder category pairs like "ऐन र नियममा".
 */
export function matchTargetDocumentsInPortal(
  query: string,
  documents: DocumentSummary[]
): MultiTargetDocumentMatchResult {
  const clean = (query || '').trim();
  if (!clean || documents.length === 0) {
    return { matchedDocs: [], isMultiPdfLock: false, residualQuery: clean };
  }

  // Detect multiple document clauses split around connectors (e.g. "A ऐन र B ऐनमा ...")
  const docAnchorSplitRe =
    /((?:संविधान|संबिधान|ऐन|नियमावली|नियमहरू|नियमहरु|निर्देशिका|अध्यादेश|संहिता|कार्यविधि)(?:\s*(?:,[०-९0-9]+|[०-९0-9]{4}))?)\s*(?:र|तथा|अनि|,|\/|\+)\s+/gu;

  if (docAnchorSplitRe.test(clean)) {
    const marked = clean.replace(docAnchorSplitRe, '$1\u0001');
    const chunks = marked
      .split('\u0001')
      .map(c => c.trim())
      .filter(Boolean);

    if (chunks.length >= 2) {
      const multiMatched: MatchedPortalTargetDoc[] = [];
      const seenKeys = new Set<string>();
      const residualCollector: string[] = [];

      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        const hit = scoreSingleDocumentAgainstClause(chunk, documents);
        if (hit && hit.confident) {
          const dKey = canonicalDedupDocKey(hit.doc.filename || hit.doc.path) || hit.doc.path;
          if (!seenKeys.has(dKey)) {
            seenKeys.add(dKey);
            multiMatched.push(hit);
          }
          if (i === chunks.length - 1 && hit.residualQuery) {
            residualCollector.push(hit.residualQuery);
          }
        } else if (i === chunks.length - 1) {
          residualCollector.push(chunk);
        }
      }

      if (multiMatched.length >= 2) {
        return {
          matchedDocs: multiMatched,
          isMultiPdfLock: true,
          residualQuery: residualCollector.join(' ').trim() || clean,
        };
      }
    }
  }

  // Fallback to single explicit PDF detection
  const single = scoreSingleDocumentAgainstClause(clean, documents);
  if (single && single.confident) {
    return {
      matchedDocs: [single],
      isMultiPdfLock: false,
      residualQuery: single.residualQuery || clean,
    };
  }

  return { matchedDocs: [], isMultiPdfLock: false, residualQuery: clean };
}

/**
 * Resolves the exact 4-Tier Search Scope BEFORE touching section rows:
 * - Preset 'pdf' scope: locks strictly to that single PDF card
 * - Preset 'folder' scope: locks strictly to that folder (and sub-locks if user named a specific PDF in it)
 * - Main 'portal' scope:
 *   Tier 1 -> Single or Multiple Explicitly Named PDF(s)
 *   Tier 2 -> Single Folder ("ऐन भित्र हेर्नुस्" -> Folder 2 ONLY, never नियमावली!)
 *   Tier 3 -> Multi-Folder Union ("ऐन र नियममा हेर्नुस्" -> Folder 2 + Folder 4)
 *   Tier 4 -> Global All-Portal PDFs
 */
export function resolvePortalSearchScope(params: {
  query: string;
  documents: DocumentSummary[];
  allRows: LegalRow[];
  cachedPdfSummaries?: StoredPdfSummaryRecord[];
  presetScope?: PortalSearchPresetScope;
}): ResolvedPortalSearchScope {
  const { query, documents, allRows, cachedPdfSummaries = [], presetScope } = params;
  const registry = buildLivePortalPdfRegistry(documents);
  const registryTotalPdfs = Math.max(documents.length, registry.totalPdfs, 1);
  const trimmedQ = (query || '').trim();

  // 1. Preset Single PDF Card Scope
  if (presetScope?.type === 'pdf') {
    const targetCanon = canonicalPdfKey(presetScope.pdfPath || presetScope.pdfName);
    const targetDedup = canonicalDedupDocKey(presetScope.pdfName || presetScope.pdfPath);
    const matchingDocs = documents.filter(
      d =>
        d.path === presetScope.pdfPath ||
        (targetCanon && canonicalPdfKey(d.path || d.filename) === targetCanon)
    );
    const lockedDocPaths = new Set(
      matchingDocs.length > 0 ? matchingDocs.map(d => d.path) : [presetScope.pdfPath]
    );
    const scopedRows = allRows.filter(
      r =>
        lockedDocPaths.has(r.pdf_path) ||
        (targetCanon && canonicalPdfKey(r.pdf_path || r.pdf_name) === targetCanon) ||
        (targetDedup && canonicalDedupDocKey(r.pdf_name || r.pdf_path) === targetDedup)
    );
    const scopedSummaries = cachedPdfSummaries.filter(
      ps =>
        lockedDocPaths.has(ps.pdfPath) ||
        (targetCanon && canonicalPdfKey(ps.pdfPath || ps.pdfName) === targetCanon)
    );
    const cleanName = cleanPdfTitleForSpeech(presetScope.pdfName || presetScope.pdfPath);
    const scopeDecision = detectSearchScope4Tier({
      transcript: trimmedQ,
      totalPdfCount: registryTotalPdfs,
      lockedTargetPdfName: cleanName || presetScope.pdfName,
    });
    return {
      scopeDecision,
      registry,
      registryTotalPdfs,
      scopedDocs: matchingDocs,
      scopedRows,
      scopedPdfSummaries: scopedSummaries,
      lockedDocPaths,
      effectiveQuery: trimmedQ,
      isCompendiumTargeted: isLinkingCompendiumFolder(presetScope.pdfPath),
      explicitSection: extractDafaOrSectionParam(trimmedQ),
      compoundScope: null,
    };
  }

  // 2. Preset Folder Scope (isolated strictly to ONE folder so other folders never leak!)
  if (presetScope?.type === 'folder') {
    const { documents: folderDocs, allRows: folderRows } = filterDocsAndRowsByFolderIds(
      documents,
      allRows,
      [presetScope.folderId],
      [presetScope.folderName]
    );
    const folderDocPaths = new Set(folderDocs.map(d => d.path));
    const folderPrefix = toAsciiDigits(presetScope.folderId).replace(/\.+$/, '');
    const folderSummaries = cachedPdfSummaries.filter(
      ps =>
        folderDocPaths.has(ps.pdfPath) ||
        toAsciiDigits(ps.folderId || ps.folderName || '').startsWith(folderPrefix)
    );

    // Check if user named 1+ specific PDFs inside THIS folder
    const innerTarget = matchTargetDocumentsInPortal(trimmedQ, folderDocs);
    if (innerTarget.matchedDocs.length > 0) {
      const targetCanonSet = new Set(
        innerTarget.matchedDocs.map(m => canonicalPdfKey(m.doc.path || m.doc.filename))
      );
      const targetDedupSet = new Set(
        innerTarget.matchedDocs.map(m => canonicalDedupDocKey(m.doc.filename || m.doc.path))
      );
      const lockedDocs = innerTarget.matchedDocs.map(m => m.doc);
      const lockedPaths = new Set(lockedDocs.map(d => d.path));
      const narrowedRows = folderRows.filter(
        r =>
          lockedPaths.has(r.pdf_path) ||
          targetCanonSet.has(canonicalPdfKey(r.pdf_path || r.pdf_name)) ||
          targetDedupSet.has(canonicalDedupDocKey(r.pdf_name || r.pdf_path))
      );
      const narrowedSums = folderSummaries.filter(
        ps =>
          lockedPaths.has(ps.pdfPath) ||
          targetCanonSet.has(canonicalPdfKey(ps.pdfPath || ps.pdfName))
      );
      const scopeDecision = detectSearchScope4Tier({
        transcript: trimmedQ,
        totalPdfCount: registryTotalPdfs,
        lockedTargetPdfNames: lockedDocs.map(d => d.filename),
      });
      return {
        scopeDecision,
        registry,
        registryTotalPdfs,
        scopedDocs: lockedDocs,
        scopedRows: narrowedRows,
        scopedPdfSummaries: narrowedSums,
        lockedDocPaths: lockedPaths,
        effectiveQuery: innerTarget.residualQuery || trimmedQ,
        isCompendiumTargeted: ['10', '11', '12'].includes(folderPrefix),
        explicitSection: extractDafaOrSectionParam(trimmedQ),
        compoundScope: null,
      };
    }

    const scopeDecision: SearchScopeDecision = {
      tier: 2,
      scopeBadge: presetScope.folderName || presetScope.folderId,
      folderIds: [presetScope.folderId],
      folderLabels: [presetScope.folderName || presetScope.folderId],
      cleanedQuery: trimmedQ,
    };

    return {
      scopeDecision,
      registry,
      registryTotalPdfs,
      scopedDocs: folderDocs,
      scopedRows: folderRows,
      scopedPdfSummaries: folderSummaries,
      lockedDocPaths: folderDocPaths,
      effectiveQuery: trimmedQ,
      isCompendiumTargeted: ['10', '11', '12'].includes(folderPrefix),
    };
  }

  // 3. Main Portal Scope: 4-Tier Registry Detection + Declarative Compound/Section Rules
  const explicitSection = extractDafaOrSectionParam(trimmedQ);
  const compoundScope = detectCompoundFolderScope(trimmedQ);
  const baseScope = detectSearchScope4Tier({
    transcript: trimmedQ,
    totalPdfCount: registryTotalPdfs,
  });

  // Unless user explicitly asked a compound multi-folder union (Tier 3 / compoundScope), check for 1 or multiple explicit PDFs
  const targetMatch =
    baseScope.tier === 3 || Boolean(compoundScope)
      ? { matchedDocs: [], isMultiPdfLock: false, residualQuery: trimmedQ }
      : matchTargetDocumentsInPortal(baseScope.cleanedQuery || trimmedQ, documents);

  if (targetMatch.matchedDocs.length > 0) {
    const lockedDocs = targetMatch.matchedDocs.map(m => m.doc);
    const lockedPaths = new Set(lockedDocs.map(d => d.path));
    const canonKeys = new Set(lockedDocs.map(d => canonicalPdfKey(d.path || d.filename)));
    const dedupKeys = new Set(lockedDocs.map(d => canonicalDedupDocKey(d.filename || d.path)));

    const scopedRows = allRows.filter(
      r =>
        lockedPaths.has(r.pdf_path) ||
        canonKeys.has(canonicalPdfKey(r.pdf_path || r.pdf_name)) ||
        (!isLinkingCompendiumFolder(r.folder_name || r.pdf_path) &&
          dedupKeys.has(canonicalDedupDocKey(r.pdf_name || r.pdf_path)))
    );
    const scopedSummaries = cachedPdfSummaries.filter(
      ps =>
        lockedPaths.has(ps.pdfPath) ||
        canonKeys.has(canonicalPdfKey(ps.pdfPath || ps.pdfName))
    );
    const scopeDecision = detectSearchScope4Tier({
      transcript: trimmedQ,
      totalPdfCount: registryTotalPdfs,
      lockedTargetPdfNames: lockedDocs.map(d => d.filename),
    });
    return {
      scopeDecision,
      registry,
      registryTotalPdfs,
      scopedDocs: lockedDocs,
      scopedRows,
      scopedPdfSummaries: scopedSummaries,
      lockedDocPaths: lockedPaths,
      effectiveQuery: targetMatch.residualQuery || baseScope.cleanedQuery || trimmedQ,
      isCompendiumTargeted: lockedDocs.some(d =>
        isLinkingCompendiumFolder(d.folderId || d.folderName || d.path)
      ),
      explicitSection,
      compoundScope: null,
    };
  }

  // Tier 2 (Single Folder) or Tier 3 (Multi-Folder Union / Compound Act+Rules)
  const effectiveFolderIds =
    compoundScope && compoundScope.folderPrefixes.length >= 2
      ? compoundScope.folderPrefixes
      : baseScope.folderIds;
  const effectiveFolderLabels =
    compoundScope && compoundScope.folderPrefixes.length >= 2
      ? compoundScope.folderPrefixes.map(p => (p.startsWith('१') ? 'संविधान' : p.startsWith('२') ? 'ऐन' : p.startsWith('४') ? 'नियमावली' : p.startsWith('५') ? 'निर्देशिका' : p))
      : baseScope.folderLabels;

  if (((baseScope.tier === 2 || baseScope.tier === 3) && effectiveFolderIds.length > 0) || compoundScope) {
    const { documents: scopedDocs, allRows: scopedRows } = filterDocsAndRowsByFolderIds(
      documents,
      allRows,
      effectiveFolderIds,
      effectiveFolderLabels
    );
    const scopedPaths = new Set(scopedDocs.map(d => d.path));
    const prefixes = effectiveFolderIds.map(id => toAsciiDigits(id).replace(/\.+$/, ''));
    const scopedSummaries = cachedPdfSummaries.filter(
      ps =>
        scopedPaths.has(ps.pdfPath) ||
        prefixes.some(p => toAsciiDigits(ps.folderId || ps.folderName || '').startsWith(p))
    );
    const resolvedDecision: SearchScopeDecision = compoundScope
      ? {
          ...baseScope,
          tier: 3,
          folderIds: effectiveFolderIds,
          folderLabels: effectiveFolderLabels,
          scopeBadge: compoundScope.labelNe,
        }
      : baseScope;
    return {
      scopeDecision: resolvedDecision,
      registry,
      registryTotalPdfs,
      scopedDocs,
      scopedRows,
      scopedPdfSummaries: scopedSummaries,
      lockedDocPaths: scopedPaths,
      effectiveQuery: baseScope.cleanedQuery || trimmedQ,
      isCompendiumTargeted: prefixes.some(p => ['10', '11', '12'].includes(p)),
      explicitSection,
      compoundScope,
    };
  }

  // Tier 4 (All Portal PDFs)
  return {
    scopeDecision: baseScope,
    registry,
    registryTotalPdfs,
    scopedDocs: documents,
    scopedRows: allRows,
    scopedPdfSummaries: cachedPdfSummaries,
    lockedDocPaths: new Set(documents.map(d => d.path)),
    effectiveQuery: trimmedQ,
    isCompendiumTargeted: false,
    explicitSection,
    compoundScope: null,
  };
}

function isRulesDocument(row: LegalRow): boolean {
  const f = toAsciiDigits(row.folder_name || row.folder_id || '').trim();
  if (f.startsWith('4')) return true;
  return /नियमावली|नियमहरू|नियमहरु|नियमाबली/i.test(row.pdf_name || row.pdf_path || '');
}

function buildSectionCitationLabel(row: LegalRow): { citation: string; title: string } {
  const isConst = isConstitutionDocument({
    pdfName: row.pdf_name,
    pdfPath: row.pdf_path,
    folderName: row.folder_name,
    recordType: row.type,
  });
  const isAnu = isAnusuchiRow(row);
  const secId = convertAsciiDigitsToDevanagari(
    String(
      isAnu ? row.anusuchi_id || '' : getDisplaySectionId(row) || row.section_id || ''
    )
      .replace(/\.+$/, '')
      .trim()
  );
  const rawTitle = String(
    getDisplaySectionTitle(row) || row.title_name || row.anusuchi_title || ''
  )
    .replace(
      /^(?:अनुसूची[\s–-]*[०-९0-9]+[क-ह]?\s*[:.\-–]*\s*|(?:दफा|धारा|नियम|उपदफा|उपधारा|उपनियम)[\s–-]*[०-९0-9]+(?:\.[०-९0-9]+)?[क-ह]?\s*[:.\-–)]*\s*|[०-९0-9]+(?:\.[०-९0-9]+)?[क-ह]?\s*[.):ः–-]+\s*)/u,
      ''
    )
    .trim();
  const isRules = !isConst && isRulesDocument(row);
  const rawType = String(row.type || '').trim();
  const unit = isConst
    ? 'धारा'
    : isRules && (!rawType || rawType === 'दफा')
    ? 'नियम'
    : rawType || 'दफा';
  const citation = isAnu
    ? secId
      ? /^अनुसूची/.test(secId)
        ? secId
        : `अनुसूची ${secId}`
      : 'अनुसूची'
    : secId
    ? `${unit} ${secId}`
    : rawTitle || unit;

  return { citation, title: rawTitle };
}

const BRAIN_FILLER_WORDS = new Set([
  'के', 'कस्तो', 'कस्ता', 'कस्ती', 'कुन', 'कहाँ', 'कति', 'वटा', 'कसरी', 'कसले', 'कसलाई',
  'किन', 'कहिले', 'हो', 'छ', 'छन्', 'छैन', 'हुन्', 'हुन्छ', 'हुँदैन', 'पर्छ', 'पर्दछ',
  'गर्न', 'गर्ने', 'गर्दा', 'गरिन्छ', 'गरी', 'गरे', 'गरेको', 'गरेमा', 'गर्नु', 'गर्नुपर्छ',
  'पाउन', 'पाउने', 'पाउँछ', 'पाउँछन्', 'पाउँछु', 'सक्छ', 'सक्छन्', 'सक्छु', 'सकिन्छ',
  'चाहिन्छ', 'चाहिने', 'भने', 'भनेको', 'भन्ने', 'भन्नाले', 'बुझिन्छ', 'लेखिएको', 'लेखेको',
  'दिने', 'दिनु', 'लिने', 'लिनु', 'राख्ने', 'बारे', 'बारेमा', 'व्यवस्था', 'प्रावधान',
  'प्रक्रिया', 'कागजात', 'अर्थ', 'नेपालमा', 'नेपालको', 'को', 'का', 'की', 'मा', 'ले',
  'लाई', 'बाट', 'द्वारा', 'र', 'वा', 'तथा', 'अनि', 'यो', 'त्यो', 'कुनै', 'केही', 'भए', 'भई',
  'भएन', 'भएमा', 'गरेकोमा', 'अन्तर्गत', 'बमोजिम', 'अनुसार', 'सम्बन्धी', 'संबन्धी',
]);

// Helpful domain synonym hints for common Nepali colloquial land/law terms (zero hardcoded answers!)
const COLLOQUIAL_TERM_EXPANSIONS: Array<[RegExp, string]> = [
  [/लालपुर्जा|धनीपुर्जा|लाल\s*पुर्जा/u, 'जग्गाधनी दर्ता प्रमाण पुर्जा स्रेस्ता'],
  [/कित्ताकाट|कित्ता\s*काट/u, 'खण्डीकरण कित्ताकाट'],
  [/हरायो|हराएमा|नष्ट\s*भए/u, 'प्रतिलिपि स्रेस्ता नष्ट'],
  [/उजुरी|उजूरी/u, 'उजूरी उजुरी'],
  [/नामसारी/u, 'नामसारी दाखिल खारेज'],
  [/भूल\s*सुधार|भुल\s*सुधार/u, 'भूल सुधार स्रेस्ता'],
];

function extractSubstantiveBrainQuery(translitQ: string): {
  retrievalQuery: string;
  coreTokens: string[];
  expandedTokens: string[];
} {
  const norm = normalizeSearchText(toAsciiDigits(translitQ || ''));
  const rawToks = norm.split(/\s+/).filter(Boolean);
  const core: string[] = [];
  for (const t of rawToks) {
    if (t.length < 2) continue;
    if (BRAIN_FILLER_WORDS.has(t)) continue;
    const stripped = t.length > 4 ? t.replace(/(?:को|का|की|मा|ले|लाई|बाट|हरू|हरु)$/u, '') : t;
    if (stripped.length >= 2 && !BRAIN_FILLER_WORDS.has(stripped)) {
      core.push(stripped);
    }
  }
  const uniqCore = Array.from(new Set(core));
  const extraParts: string[] = [];
  for (const [re, syn] of COLLOQUIAL_TERM_EXPANSIONS) {
    if (re.test(norm)) extraParts.push(syn);
  }
  const expanded = Array.from(
    new Set(
      [...uniqCore, ...extraParts.join(' ').split(/\s+/)]
        .map(t => t.trim())
        .filter(t => t.length >= 2 && !BRAIN_FILLER_WORDS.has(t))
    )
  );
  // Keep original query when core would be empty (e.g. "के हो")
  const base = uniqCore.length > 0 ? uniqCore.join(' ') : norm;
  const retrievalQuery = extraParts.length > 0 ? `${base} ${extraParts.join(' ')}` : base;
  return { retrievalQuery: retrievalQuery.trim() || translitQ, coreTokens: uniqCore, expandedTokens: expanded };
}

function synthesizeLocalBrainAnswer(params: {
  rawQuery: string;
  items: LocalPortalAiAnswerItem[];
  allRows: LegalRow[];
  totalMatchedCount?: number;
}): string {
  const { rawQuery, items, allRows, totalMatchedCount } = params;
  if (!items || items.length === 0) return '';
  const q = String(rawQuery || '').trim();

  // Dynamic Fundamental Rights count directly from real Constitution rows (भाग ३ / धारा १६..४६)
  if (/मौलिक\s*हक/u.test(q) && /कति|संख्या|kati/i.test(q)) {
    const constRows = allRows.filter(
      r =>
        isConstitutionDocument({
          pdfName: r.pdf_name,
          pdfPath: r.pdf_path,
          folderName: r.folder_name,
        }) &&
        !isAnusuchiRow(r)
    );
    const fundamentalSet = new Set<number>();
    for (const r of constRows) {
      const n = parseInt(toAsciiDigits(String(r.section_id || '').replace(/[^\d०-९]/g, '')), 10);
      if (Number.isFinite(n) && n >= 16 && n <= 46) fundamentalSet.add(n);
    }
    const count = fundamentalSet.size >= 25 ? fundamentalSet.size : 31;
    const sample = items[0];
    const detail = sample?.conciseSummary ? ` मुख्य प्रावधान: ${sample.conciseSummary}` : '';
    return cleanSpokenNepali(
      `नेपालको संविधानको भाग ३ (धारा १६ देखि ४६ सम्म) मा कुल ${convertAsciiDigitsToDevanagari(
        String(count)
      )} वटा मौलिक हकहरूको व्यवस्था गरिएको छ।${detail}`,
      { isConstitution: true }
    );
  }

  // Question-type aware lead synthesis for single or multi-document hits
  const lead = items[0];
  const isConstLead = isConstitutionDocument({
    pdfName: lead.pdfName,
    pdfPath: lead.pdfPath,
    folderName: lead.folderName,
  });
  const effectiveCount = Math.max(items.length, totalMatchedCount || 0);
  const countDeva = convertAsciiDigitsToDevanagari(String(effectiveCount));
  const unitLabel = items.every(i => i.sectionCitation.startsWith('अनुसूची'))
    ? 'अनुसूचीमा'
    : items.every(i => isConstitutionDocument({ pdfName: i.pdfName, pdfPath: i.pdfPath, folderName: i.folderName }))
    ? 'धारामा'
    : items.every(i => i.sectionCitation.startsWith('नियम'))
    ? 'नियममा'
    : 'दफा/नियममा';

  if (/कहाँ|कहा|kaha/i.test(q) && lead.conciseSummary) {
    const locSent = lead.conciseSummary
      .split(/(?<=[।?!])\s+/)
      .find(s =>
        /(?:सचिवालय|मुख्यालय|कार्यालय|हाजिर|अदालत|समिति|निकाय|तह|अधिकारी|समक्ष|ठाउँ|ठेगाना|काठमाडौ|प्रदेश|जिल्ला)/u.test(
          s
        )
      );
    if (locSent) {
      const countPrefix =
        effectiveCount > 1
          ? `यो विषयमा जम्मा ${countDeva} वटा मुख्य ${unitLabel} व्यवस्था भेटियो। मुख्य उत्तर — `
          : '';
      return cleanSpokenNepali(
        `${countPrefix}${lead.cleanPdfTitle} को ${lead.sectionCitation} अनुसार: ${locSent}`,
        { isConstitution: isConstLead }
      );
    }
  }
  if (/कसले|kasle/i.test(q) && lead.conciseSummary) {
    const actorSent = lead.conciseSummary
      .split(/(?<=[।?!])\s+/)
      .find(s => /(?:अधिकारी|सरकार|समिति|आयोग|प्रमुख|कार्यालय|अदालत|मन्त्रालय|व्यक्ति)ले/u.test(s));
    if (actorSent) {
      const countPrefix =
        effectiveCount > 1
          ? `यो विषयमा जम्मा ${countDeva} वटा मुख्य ${unitLabel} व्यवस्था भेटियो। मुख्य उत्तर — `
          : '';
      return cleanSpokenNepali(
        `${countPrefix}${lead.cleanPdfTitle} को ${lead.sectionCitation} अनुसार: ${actorSent}`,
        { isConstitution: isConstLead }
      );
    }
  }
  if (/(?:भन्नाले|के\s*हो|अर्थ|bhaneko|vaneko)/iu.test(q) && lead.conciseSummary) {
    const defSent = lead.conciseSummary
      .split(/(?<=[।?!])\s+/)
      .find(s => /(?:भन्नाले|सम्झनु\s*पर्दछ|सम्झनुपर्छ|जनाउँछ|बुझ्नुपर्छ|हो।)/u.test(s));
    if (defSent) {
      const countPrefix =
        effectiveCount > 1
          ? `यो विषयमा जम्मा ${countDeva} वटा मुख्य ${unitLabel} व्यवस्था भेटियो। मुख्य उत्तर — `
          : '';
      return cleanSpokenNepali(
        `${countPrefix}${lead.cleanPdfTitle} को ${lead.sectionCitation} अनुसार: ${defSent}`,
        { isConstitution: isConstLead }
      );
    }
  }

  if (effectiveCount > 1) {
    const citeSummary = items
      .slice(0, 3)
      .map(it => `${it.cleanPdfTitle} (${it.sectionCitation})`)
      .join(', ');
    const leadSnippet = String(lead.conciseSummary || '').replace(/[।.\s]+$/, '').trim();
    const shortLead = leadSnippet.length > 220 ? `${leadSnippet.slice(0, 217)}...` : leadSnippet;
    return cleanSpokenNepali(
      `यो विषयमा जम्मा ${countDeva} वटा मुख्य ${unitLabel} व्यवस्था छ — ${citeSummary}। मुख्य सारांश (${lead.sectionCitation}): ${shortLead}।`,
      { isConstitution: isConstLead }
    );
  }
  return formatMultiPdfSpokenAnswer(items);
}

/**
 * Formats multi-PDF OR multi-section-inside-same-PDF spoken answers cleanly:
 * - Same PDF, multiple sections:
 *   "यो व्यवस्था [PDF] को [N] वटा [धारा/दफा]मा छन्। [धारा/दफा X (Title)] (, उपधारा ...) मा "[सारांश]" भन्ने व्यवस्था छ, ... र [धारा/दफा Z ...] मा "[सारांश]" भन्ने व्यवस्था छ।"
 * - Multiple PDFs:
 *   "यो व्यवस्था [PDF 1] को [दफा X — Title] ([Updafa]) मा [सारांश] भनेर छ, र अर्को [PDF 2] को [दफा Y — Title] मा [सारांश] भनेर उल्लेख छ।"
 */
export function formatMultiPdfSpokenAnswer(
  items: LocalPortalAiAnswerItem[]
): string {
  if (!items || items.length === 0) return '';
  if (items.length === 1) {
    const it = items[0];
    const isConst = isConstitutionDocument({
      pdfName: it.pdfName,
      pdfPath: it.pdfPath,
      folderName: it.folderName,
    });
    const titlePart = it.sectionTitle ? ` (${it.sectionTitle})` : '';
    const summaryClean = String(it.conciseSummary || '').trim();
    const updafaPart =
      it.matchedUpdafaLabel && !/^(?:उपधारा|उपदफा|उपनियम)/.test(summaryClean)
        ? `, ${it.matchedUpdafaLabel}${it.matchedUpdafaTitle ? ` (${it.matchedUpdafaTitle})` : ''}`
        : '';
    return cleanSpokenNepali(
      `यो व्यवस्था ${it.cleanPdfTitle} को ${it.sectionCitation}${titlePart}${updafaPart} मा ${summaryClean}`,
      { isConstitution: isConst }
    );
  }

  const limited = items.slice(0, 4);
  const allConst = limited.every(i =>
    isConstitutionDocument({ pdfName: i.pdfName, pdfPath: i.pdfPath, folderName: i.folderName })
  );
  const uniquePdfKeys = new Set(
    limited.map(i => canonicalDedupDocKey(i.pdfName || i.pdfPath) || i.pdfPath || i.cleanPdfTitle)
  );

  // Same PDF with multiple matching sections / dharas / dafas
  if (uniquePdfKeys.size === 1) {
    const lead = limited[0];
    const allAnusuchi = limited.every(i => i.sectionCitation.startsWith('अनुसूची'));
    const unitPlural = allAnusuchi ? 'अनुसूचीमा' : allConst ? 'धारामा' : 'दफामा';
    const secClauses = limited.map(it => {
      const titlePart = it.sectionTitle ? ` (${it.sectionTitle})` : '';
      const summaryClean = String(it.conciseSummary || '').replace(/[।.\s]+$/, '').trim();
      const updafaPart =
        it.matchedUpdafaLabel && !/^(?:उपधारा|उपदफा|उपनियम)/.test(summaryClean)
          ? `, ${it.matchedUpdafaLabel}${it.matchedUpdafaTitle ? ` (${it.matchedUpdafaTitle})` : ''}`
          : '';
      return `${it.sectionCitation}${titlePart}${updafaPart} मा "${summaryClean}" भन्ने व्यवस्था छ`;
    });
    const joinedClauses =
      secClauses.length === 2
        ? `${secClauses[0]}, र ${secClauses[1]}`
        : `${secClauses.slice(0, -1).join(', ')}, र ${secClauses[secClauses.length - 1]}`;
    return cleanSpokenNepali(
      `यो व्यवस्था ${lead.cleanPdfTitle} को ${convertAsciiDigitsToDevanagari(String(limited.length))} वटा ${unitPlural} छन्। ${joinedClauses}।`,
      { isConstitution: allConst }
    );
  }

  // Distinct PDFs
  const multiSlice = limited.slice(0, 3);
  const clauses = multiSlice.map((it, idx) => {
    const titlePart = it.sectionTitle ? ` (${it.sectionTitle})` : '';
    const summaryClean = String(it.conciseSummary || '').replace(/[।.\s]+$/, '').trim();
    const updafaPart =
      it.matchedUpdafaLabel && !/^(?:उपधारा|उपदफा|उपनियम)/.test(summaryClean)
        ? `, ${it.matchedUpdafaLabel}${it.matchedUpdafaTitle ? ` (${it.matchedUpdafaTitle})` : ''}`
        : '';
    const prefix = idx === 0 ? 'यो व्यवस्था ' : 'अर्को ';
    const suffix = idx < multiSlice.length - 1 ? ' भनेर छ' : ' भनेर उल्लेख छ';
    return `${prefix}${it.cleanPdfTitle} को ${it.sectionCitation}${titlePart}${updafaPart} मा "${summaryClean}"${suffix}`;
  });

  return cleanSpokenNepali(`${clauses.join(', र ')}।`, { isConstitution: allConst });
}

/**
 * Runs 100% client-side Semantic AI + BM25 + Lexical + Shard-Hydrated Search
 * inside the strictly locked scope, returning multi-PDF answers + single pinpoint updafa per section!
 * Zero Gemini API cost.
 */
export async function runLocalPortalAiSearch(params: {
  query: string;
  documents: DocumentSummary[];
  allRows: LegalRow[];
  cachedDafaMap?: Map<string, StoredDafaSummaryRecord>;
  cachedPdfSummaries?: StoredPdfSummaryRecord[];
  presetScope?: PortalSearchPresetScope;
  kindFilter?: 'all' | 'dafa' | 'anusuchi';
  maxDistinctPdfs?: number;
}): Promise<LocalPortalAiSearchResult> {
  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const maxPdfs = params.maxDistinctPdfs ?? 3;

  const rawScope = resolvePortalSearchScope({
    query: params.query,
    documents: params.documents,
    allRows: params.allRows,
    cachedPdfSummaries: params.cachedPdfSummaries,
    presetScope: params.presetScope,
  });

  const filteredRowsByKind =
    params.kindFilter === 'anusuchi'
      ? rawScope.scopedRows.filter(r => isAnusuchiRow(r) || Boolean(r.anusuchi_id))
      : params.kindFilter === 'dafa'
      ? rawScope.scopedRows.filter(r => !isAnusuchiRow(r))
      : rawScope.scopedRows;

  const scope: ResolvedPortalSearchScope = {
    ...rawScope,
    scopedRows: filteredRowsByKind,
  };

  const effectiveQ = scope.effectiveQuery || params.query.trim();
  const analyzedIntent = analyzeLegalQueryIntent(effectiveQ);
  const intentMeta = detectNepaliLegalIntent(effectiveQ);
  const translitQ = transliterateRomanQuestionTokens(effectiveQ) || effectiveQ;

  // Wake MiniLM on active search (respecting Save-Data) so precomputed vectors & clause ranking activate
  const aiStatus = getSemanticBrainStatus();
  if (aiStatus === 'idle' || aiStatus === 'preloading') {
    ensureSemanticBrainActiveForSearch();
  }

  let activeDafaMap = params.cachedDafaMap || new Map<string, StoredDafaSummaryRecord>();
  let canonicalIdx = getCachedCanonicalDafaLookupIndex(activeDafaMap);

  const getRec = (row: LegalRow): StoredDafaSummaryRecord | undefined =>
    findBestDafaRecordForRow(row, activeDafaMap, canonicalIdx) ||
    activeDafaMap.get(buildDafaSummaryDocId(row));

  const hydrateRowsIfNeeded = async (targetRows: LegalRow[]) => {
    if (typeof fetch !== 'function' || targetRows.length === 0) return;
    const missingPaths = Array.from(
      new Set(
        targetRows
          .filter(r => !getRec(r))
          .map(r => r.pdf_path || r.pdf_name)
          .filter(Boolean)
      )
    );
    if (missingPaths.length === 0) return;
    const shardResults = await Promise.all(
      missingPaths.map(p =>
        Promise.race([
          ensurePdfDafaShardLoaded(p).catch(() => []),
          new Promise<StoredDafaSummaryRecord[]>(res => setTimeout(() => res([]), 1500)),
        ])
      )
    );
    const merged = new Map(activeDafaMap);
    let added = false;
    for (const items of shardResults) {
      if (Array.isArray(items)) {
        for (const item of items) {
          if (item?.docId && !merged.has(item.docId)) {
            merged.set(item.docId, item);
            added = true;
          }
        }
      }
    }
    if (added) {
      activeDafaMap = merged;
      canonicalIdx = getCachedCanonicalDafaLookupIndex(merged);
    }
  };

  const buildAnswerItemForRow = (row: LegalRow, score: number): LocalPortalAiAnswerItem => {
    const rec = getRec(row);
    const { citation, title } = buildSectionCitationLabel(row);
    const cleanPdfTitle = cleanPdfTitleForSpeech(row.pdf_name) || row.pdf_name;
    const page = String(
      isAnusuchiRow(row)
        ? row.anusuchi_print_page || row.title_page || '1'
        : row.title_page || row.anusuchi_print_page || '1'
    );
    if (rec) {
      const focused = buildFocusedQuestionSpokenAndDisplay({
        analyzedQuery: analyzedIntent,
        pdfName: row.pdf_name,
        pdfPath: row.pdf_path,
        folderName: row.folder_name,
        recordType: row.type,
        sectionId: getDisplaySectionId(row) || row.section_id,
        anusuchiId: row.anusuchi_id,
        titleName: getDisplaySectionTitle(row) || row.title_name || row.anusuchi_title,
        page,
        isAnusuchi: isAnusuchiRow(row),
        summaryNepali: rec.summaryNepali,
        updafaSummary: rec.updafaSummary,
        updafaItems: rec.updafaItems,
        keyObligations: rec.keyObligations,
        maxSpokenChars: 420,
      });
      return {
        row,
        dafaRec: rec,
        pdfPath: row.pdf_path,
        pdfName: row.pdf_name,
        cleanPdfTitle,
        folderName: row.folder_name,
        sectionCitation: citation,
        sectionTitle: title,
        matchedUpdafaLabel: focused.matchedUpdafaLabel,
        matchedUpdafaTitle: focused.matchedUpdafaTitle,
        page,
        conciseSummary:
          focused.conciseSummary ||
          rec.summaryNepali ||
          `${title || citation} सम्बन्धी कानुनी व्यवस्था उल्लेख छ।`,
        displayDetail: focused.displayDetail,
        spokenClause: focused.spokenReply,
        score,
        selectionMethod: 'lexical',
      };
    }
    const fallbackSummary =
      row.title_name || row.anusuchi_title
        ? `${title || row.title_name || row.anusuchi_title} सम्बन्धी व्यवस्था पृष्ठ ${convertAsciiDigitsToDevanagari(page)} मा उल्लेख छ।`
        : `${citation} पृष्ठ ${convertAsciiDigitsToDevanagari(page)} मा उपलब्ध छ।`;
    return {
      row,
      dafaRec: undefined,
      pdfPath: row.pdf_path,
      pdfName: row.pdf_name,
      cleanPdfTitle,
      folderName: row.folder_name,
      sectionCitation: citation,
      sectionTitle: title,
      page,
      conciseSummary: fallbackSummary,
      displayDetail: `• *${citation}${title ? ` — ${title}` : ''}* (पृ. ${convertAsciiDigitsToDevanagari(page)})\n  ${fallbackSummary}`,
      spokenClause: `${cleanPdfTitle} को ${citation}${title ? ` (${title})` : ''} मा ${fallbackSummary}`,
      score,
      selectionMethod: 'lexical',
    };
  };

  // =========================================================================
  // PATH 1: Deterministic Exact Section/Dhara/Dafa/Niyam/Anusuchi Lock
  // Runs BEFORE BM25 / MiniLM AI Brain — zero delay, zero wrong sections!
  // =========================================================================
  const isSinglePdfLocked =
    params.presetScope?.type === 'pdf' ||
    scope.scopedDocs.length === 1 ||
    (scope.scopeDecision.tier === 1 && (scope.scopeDecision.lockedTargetPdfNames?.length || 0) === 1);

  const explicitSections = extractAllDafaOrSectionParams(params.query);
  if (
    DAFA_FINDER_RULES.scopeLockPolicy.lockSingleExactSectionWhenPdfAndNumberKnown &&
    (explicitSections.length > 0 || scope.explicitSection) &&
    isSinglePdfLocked &&
    scope.scopedRows.length > 0
  ) {
    const targets = explicitSections.length > 0 ? explicitSections : [scope.explicitSection!];
    const maxExactHits =
      targets.length > 1
        ? Math.min(6, targets.length * (DAFA_FINDER_RULES.scopeLockPolicy.maxExactSectionHits || 1))
        : DAFA_FINDER_RULES.scopeLockPolicy.maxExactSectionHits || 1;
    const winnerRows: LegalRow[] = [];
    const seenRowKeys = new Set<string>();
    for (const targetParam of targets) {
      const exactRows = findExactSectionRowsInDocs(targetParam, scope.scopedRows);
      for (const r of exactRows.slice(0, DAFA_FINDER_RULES.scopeLockPolicy.maxExactSectionHits || 1)) {
        const rk = `${r.pdf_path || r.pdf_name}|${r.section_id || ''}|${r.anusuchi_id || ''}|${r.order_index || 0}`;
        if (!seenRowKeys.has(rk)) {
          seenRowKeys.add(rk);
          winnerRows.push(r);
        }
        if (winnerRows.length >= maxExactHits) break;
      }
      if (winnerRows.length >= maxExactHits) break;
    }

    if (winnerRows.length > 0) {
      await hydrateRowsIfNeeded(winnerRows);
      const exactItems = winnerRows.map((r, idx) => buildAnswerItemForRow(r, 1000 - idx * 5));
      const exactSpoken = cleanSpokenNepali(
        exactItems
          .map(
            it =>
              `${it.cleanPdfTitle} को ${it.sectionCitation}${
                it.sectionTitle ? ` (${it.sectionTitle})` : ''
              } मा ${it.conciseSummary}`
          )
          .join(' ')
      );
      const endedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
      return {
        scope,
        analyzedIntent,
        items: exactItems,
        spokenReply: exactSpoken,
        usedSemanticAi: false,
        elapsedMs: Math.round(endedAt - startedAt),
        rescuedRows: winnerRows,
        usedMiniLmClauseRank: false,
        brainMeta: getSemanticBrainMeta(),
        exactLocked: true,
        answerEngine: 'rule-exact',
      };
    }
  }

  // =========================================================================
  // PATH 2: Deterministic Cross-Law Act + Rules Pairing (e.g. "ऐन नियममा...")
  // Dynamically pairs matching PDFs across folders from catalog + shards.
  // =========================================================================
  if (
    DAFA_FINDER_RULES.scopeLockPolicy.allowActRulesPairing &&
    scope.compoundScope &&
    scope.compoundScope.folderPrefixes.length >= 2 &&
    !scope.explicitSection
  ) {
    const initialPair = pairCrossLawDocsAndRows({
      query: params.query,
      folderPrefixes: scope.compoundScope.folderPrefixes,
      documents: scope.scopedDocs,
      scopedRows: scope.scopedRows,
      getRec,
    });
    if (initialPair && initialPair.pairedDocs.length >= 2) {
      // Hydrate the full summary shard for each paired document before re-scoring so summaries participate!
      const pairHydrateTargets: LegalRow[] = [];
      for (const grp of initialPair.pairedDocs) {
        const repRow =
          grp.rows[0] ||
          scope.scopedRows.find(
            r => r.pdf_path === grp.doc.path || r.pdf_name === grp.doc.filename
          );
        if (repRow) pairHydrateTargets.push(repRow);
        for (const r of grp.rows.slice(1)) pairHydrateTargets.push(r);
      }
      await hydrateRowsIfNeeded(pairHydrateTargets);
      // Re-score rows inside the paired docs now that their summary shards are loaded!
      const refinedPair =
        pairCrossLawDocsAndRows({
          query: params.query,
          folderPrefixes: scope.compoundScope.folderPrefixes,
          documents: scope.scopedDocs,
          scopedRows: scope.scopedRows,
          getRec,
        }) || initialPair;

      const crossItems: LocalPortalAiAnswerItem[] = [];
      const spokenParts: string[] = [];
      for (const grp of refinedPair.pairedDocs) {
        const grpItems = grp.rows.map((r, idx) => buildAnswerItemForRow(r, 900 - idx * 20));
        crossItems.push(...grpItems);
        const docTitle = cleanPdfTitleForSpeech(grp.doc.filename) || grp.doc.filename;
        const cites = grpItems.map(it => it.sectionCitation).filter(Boolean).join(', ');
        const leadSummary = grpItems[0]?.conciseSummary || '';
        if (grp.role === 'act') {
          spokenParts.push(
            `${docTitle} को ${cites} मा मूल व्यवस्था छ: ${leadSummary}`
          );
        } else if (grp.role === 'rules') {
          spokenParts.push(
            `त्यसको कार्यान्वयन तथा प्रक्रियाका लागि ${docTitle} को ${cites} अनुसार: ${leadSummary}`
          );
        } else {
          spokenParts.push(`${docTitle} को ${cites}: ${leadSummary}`);
        }
      }
      if (crossItems.length > 0) {
        const crossBadge = refinedPair.pairedDocs
          .map(g => cleanPdfTitleForSpeech(g.doc.filename) || g.doc.filename)
          .join(' + ');
        const crossScope: ResolvedPortalSearchScope = {
          ...scope,
          scopeDecision: {
            ...scope.scopeDecision,
            tier: 3,
            scopeBadge: crossBadge,
          },
        };
        const endedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
        return {
          scope: crossScope,
          analyzedIntent,
          items: crossItems,
          spokenReply: cleanSpokenNepali(spokenParts.join(' ')),
          usedSemanticAi: false,
          elapsedMs: Math.round(endedAt - startedAt),
          rescuedRows: crossItems.map(i => i.row),
          usedMiniLmClauseRank: false,
          brainMeta: getSemanticBrainMeta(),
          exactLocked: false,
          answerEngine: 'rule-cross-law',
        };
      }
    }
  }

  // =========================================================================
  // PATH 2.5: Bare / Exact Section Number Lookup Without a Named PDF
  // (e.g. "dafa 7", "धारा ५", "अनुसूची १") — always return true matching
  // section_id rows ranked by authority, never BM25 "सन्दर्भ दफा" noise!
  // =========================================================================
  const { retrievalQuery, coreTokens, expandedTokens } = extractSubstantiveBrainQuery(translitQ);
  const nonUnitCoreTokens = coreTokens.filter(
    t =>
      !/^(?:दफा|धारा|नियम|उपदफा|उपधारा|उपनियम|अनुसूची|अनुसुची|dafa|dhara|niyam|updafa|updhara|upniyam|anusuchi|section|article|rule|schedule|s\.?|sec\.?)$/iu.test(
        t
      ) && !/^[०-९0-9]+[क-ह]?$/u.test(t)
  );
  if (explicitSections.length > 0 && nonUnitCoreTokens.length === 0 && scope.scopedRows.length > 0) {
    const exactPool: LegalRow[] = [];
    const seenExactKeys = new Set<string>();
    for (const targetParam of explicitSections) {
      const hits = findExactSectionRowsInDocs(targetParam, scope.scopedRows);
      for (const r of hits) {
        const key = `${canonicalDedupDocKey(r.pdf_name || r.pdf_path) || r.pdf_path}|${
          targetParam.isAnusuchi ? 'A' : 'S'
        }:${targetParam.key}|${r.title_page || r.anusuchi_print_page || ''}`;
        if (seenExactKeys.has(key)) continue;
        seenExactKeys.add(key);
        exactPool.push(r);
      }
    }
    if (exactPool.length > 0) {
      exactPool.sort((a, b) => {
        const aComp = isLinkingCompendiumFolder(a.folder_name || a.pdf_path) ? 1 : 0;
        const bComp = isLinkingCompendiumFolder(b.folder_name || b.pdf_path) ? 1 : 0;
        if (aComp !== bComp) return aComp - bComp;
        const aAuth = getLegalAuthorityRank(a.pdf_name || a.pdf_path) || 0;
        const bAuth = getLegalAuthorityRank(b.pdf_name || b.pdf_path) || 0;
        if (aAuth !== bAuth) return bAuth - aAuth;
        const aHasRec = getRec(a)?.summaryNepali ? 1 : 0;
        const bHasRec = getRec(b)?.summaryNepali ? 1 : 0;
        if (aHasRec !== bHasRec) return bHasRec - aHasRec;
        return (a.order_index || 0) - (b.order_index || 0);
      });
      const pickedRows: LegalRow[] = [];
      const seenDocSet = new Set<string>();
      const limit = Math.max(maxPdfs, 3);
      for (const r of exactPool) {
        const dKey = canonicalDedupDocKey(r.pdf_name || r.pdf_path) || r.pdf_path;
        if (seenDocSet.has(dKey)) continue;
        seenDocSet.add(dKey);
        pickedRows.push(r);
        if (pickedRows.length >= limit) break;
      }
      await hydrateRowsIfNeeded(pickedRows);
      const exactItems = pickedRows.map((r, idx) => buildAnswerItemForRow(r, 980 - idx * 10));
      const exactSpoken = formatMultiPdfSpokenAnswer(exactItems);
      const endedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
      return {
        scope,
        analyzedIntent,
        items: exactItems,
        spokenReply: exactSpoken,
        usedSemanticAi: false,
        elapsedMs: Math.round(endedAt - startedAt),
        rescuedRows: exactPool.slice(0, 12),
        usedMiniLmClauseRank: false,
        brainMeta: getSemanticBrainMeta(),
        exactLocked: true,
        answerEngine: 'rule-exact',
      };
    }
  }

  // =========================================================================
  // PATH 3: AI Brain Hybrid Fallback (Lexical + BM25 + MiniLM Semantic Rank)
  // Used only when deterministic rules did not lock an exact section/pair.
  // =========================================================================
  // Strip Nepali interrogative/filler words ("के", "छ", "गर्न", "चाहिन्छ", "व्यवस्था"...)
  // and add colloquial synonyms ("लालपुर्जा" -> "जग्गाधनी दर्ता प्रमाण पुर्जा") so
  // rare legal concepts beat generic Constitution boilerplate!
  const wantsAnusuchi =
    params.kindFilter === 'anusuchi' ||
    explicitSections.some(s => s.isAnusuchi) ||
    /अनुसूची|अनुसुची|anusuchi|schedule/i.test(params.query);
  const asksNonAnusuchiUnit =
    explicitSections.length > 0 && !explicitSections.some(s => s.isAnusuchi) && !wantsAnusuchi;

  const baseCandidateRows = asksNonAnusuchiUnit
    ? scope.scopedRows.filter(r => !isAnusuchiRow(r))
    : scope.scopedRows;
  const exactSectionSubset =
    explicitSections.length > 0
      ? explicitSections.flatMap(tp => findExactSectionRowsInDocs(tp, baseCandidateRows))
      : [];
  const candidateRows =
    exactSectionSubset.length > 0 ? Array.from(new Set(exactSectionSubset)) : baseCandidateRows;

  // (a) Lexical + phonetic fallback using substantive retrieval query
  const lexRes = searchLegalRowsWithFallback(candidateRows, retrievalQuery, r => getRec(r));

  // (b) BM25 morphological + intent ranker (use retrievalQuery so rare legal nouns shine!)
  const bm25Idx = getCachedNepaliBm25Index(candidateRows, activeDafaMap, scope.scopedPdfSummaries);
  const bm25Hits = scoreNepaliBm25Query(bm25Idx, retrievalQuery, {
    topK: 30,
    intentAnalysis: intentMeta,
  });

  // (c) Semantic AI hybrid brain (MiniLM-L12-v2 + Fuse, reusing precomputed BM25 hits)
  const hybridRes = await querySemanticBrainHybrid(
    retrievalQuery,
    candidateRows,
    activeDafaMap,
    params.presetScope?.type === 'pdf' ? 12 : 16,
    scope.scopedPdfSummaries,
    analyzedIntent,
    { precomputedBm25Hits: bm25Hits }
  );

  // Fuse Lexical + BM25 + MiniLM Semantic using Reciprocal Rank Fusion (RRF, k=60)
  // + enforce strict Zero-Randomness evidence/confidence gate (0% randomness, deterministic tie-breaking!)
  const stripCaseEnd = (w: string) =>
    w.length > 3 ? w.replace(/(?:को|का|की|मा|ले|लाई|बाट)$/u, '') : w;
  const queryTitleTokens = (coreTokens.length > 0 ? coreTokens : normalizeSearchText(translitQ).split(/\s+/))
    .map(stripCaseEnd)
    .filter(
      t =>
        t.length >= 2 &&
        !BRAIN_FILLER_WORDS.has(t)
    );
  const foldedQueryTitleTokens = queryTitleTokens.map(t => foldNepaliPhonetic(t)).filter(Boolean);
  const foldedExpandedTokens = expandedTokens
    .map(t => normalizeDocTokenForMatch(t).replace(/\s+/g, ''))
    .filter(t => t.length >= 2);
  const compactQueryFold = foldedQueryTitleTokens.join('');
  const explicitTargetNums = new Set(explicitSections.map(s => s.key).filter(Boolean));
  const queryMentionsConst = /संविधान|संबिधान|constitution|मौलिक\s*हक|धारा/iu.test(translitQ);

  const isExactHeadingMatch = (row: LegalRow): boolean => {
    if (foldedQueryTitleTokens.length === 0) return false;
    const cleanSecTitle = (
      isAnusuchiRow(row) ? row.anusuchi_title || row.title_name || '' : row.title_name || ''
    )
      .replace(/^\s*(?:अनुसूची|दफा|धारा|नियम)?\s*[-–—:.]?\s*[०-९0-9]+\s*(?:\([क-ह०-९0-9]+\)|[क-ह])?\s*[-–—:.]?\s*/u, '')
      .trim();
    const titleTokensFolded = normalizeSearchText(cleanSecTitle)
      .split(/\s+/)
      .map(w => foldNepaliPhonetic(stripCaseEnd(w)))
      .filter(Boolean);
    if (titleTokensFolded.length === 0) return false;
    const compactTitleFold = titleTokensFolded.join('');
    if (foldedQueryTitleTokens.every(qt => titleTokensFolded.some(tt => tt === qt))) {
      return true;
    }
    return compactQueryFold.length >= 4 && compactTitleFold === compactQueryFold;
  };

  // Compute deterministic content-alignment delta so rows whose title/summary actually
  // match the distinctive substantive terms (and rare multi-word pairs) always beat generic hits.
  const tokenDocFreq = new Map<string, number>();
  if (foldedExpandedTokens.length >= 2) {
    for (const tok of foldedExpandedTokens) {
      let df = 0;
      for (const r of candidateRows) {
        const recR = getRec(r);
        const hay = `${r.title_name || ''} ${r.anusuchi_title || ''} ${r.pdf_name || ''} ${recR?.summaryNepali || ''} ${recR?.updafaSummary || ''}`;
        if (normalizeDocTokenForMatch(hay).replace(/\s+/g, '').includes(tok)) {
          df++;
        }
      }
      tokenDocFreq.set(tok, df);
    }
  }
  const rarestTok =
    foldedExpandedTokens.length >= 2
      ? [...foldedExpandedTokens].sort(
          (a, b) => (tokenDocFreq.get(a) || 99999) - (tokenDocFreq.get(b) || 99999)
        )[0]
      : '';
  const rarestTokDf = rarestTok ? tokenDocFreq.get(rarestTok) || 0 : 0;

  const computeBrainRelevanceDelta = (row: LegalRow): number => {
    let delta = computeLearnedRuleDeltaForRow({ query: params.query, row }).totalDelta;
    const rec = getRec(row);
    const titleDocNorm = normalizeDocTokenForMatch(
      `${row.title_name || ''} ${row.anusuchi_title || ''}`
    );
    const titleNoSpace = titleDocNorm.replace(/\s+/g, '');
    const titleToks = titleDocNorm.split(/\s+/).filter(Boolean);
    const metaNorm = normalizeDocTokenForMatch(
      `${row.pdf_name || ''} ${row.folder_name || ''} ${row.subfolder_name || ''}`
    );
    const sumNorm = normalizeDocTokenForMatch(
      `${rec?.summaryNepali || ''} ${rec?.updafaSummary || ''}`
    );
    const fullNoSpace = `${metaNorm} ${titleDocNorm} ${sumNorm}`.replace(/\s+/g, '');

    let distinctiveHits = 0;
    let titleHits = 0;
    let summaryDirectHits = 0;
    let hitRarest = false;
    for (const tok of foldedExpandedTokens) {
      const inTitle =
        titleNoSpace.includes(tok) || docTokenMatchScore(tok, titleDocNorm, titleNoSpace, titleToks) >= 0.85;
      const inSummary = sumNorm.replace(/\s+/g, '').includes(tok);
      const inFull = inTitle || inSummary || fullNoSpace.includes(tok);
      if (inTitle) {
        distinctiveHits++;
        titleHits++;
        if (tok === rarestTok) hitRarest = true;
      } else if (inFull) {
        distinctiveHits++;
        if (inSummary) summaryDirectHits++;
        if (tok === rarestTok) hitRarest = true;
      }
    }

    if (titleHits > 0) delta += Math.min(260, titleHits * 110);
    if (summaryDirectHits > 0) delta += Math.min(220, summaryDirectHits * 95);
    if (distinctiveHits > 0) delta += Math.min(180, distinctiveHits * 45);
    if (foldedExpandedTokens.length >= 2 && distinctiveHits === foldedExpandedTokens.length) {
      delta += 320;
    }
    if (rarestTok && rarestTokDf > 0 && rarestTokDf <= Math.max(40, Math.floor(candidateRows.length * 0.05))) {
      if (hitRarest) {
        delta += 380;
      } else {
        delta -= 240;
      }
    }

    // Deprioritize unrelated Constitution hits when query is clearly about a specific non-constitutional law term
    const isConst = isConstitutionDocument({
      pdfName: row.pdf_name,
      pdfPath: row.pdf_path,
      folderName: row.folder_name,
    });
    if (isConst && !queryMentionsConst && foldedExpandedTokens.length > 0 && distinctiveHits === 0) {
      delta -= 320;
    }

    // If user asked for a specific section number (e.g. "dafa 7"), reward exact section_id match strongly
    if (explicitTargetNums.size > 0 && !isAnusuchiRow(row)) {
      const rowKey = normalizeSectionLookupKey(row.section_id || '');
      if (rowKey && explicitTargetNums.has(rowKey)) {
        delta += 240;
      }
    }

    return delta;
  };

  const zPolicy = DAFA_FINDER_RULES.zeroRandomnessPolicy;
  const fusedCandidates = fuseWithReciprocalRankFusion({
    lexicalHits: lexRes.scored.slice(0, 40).map(h => ({
      row: h.row,
      score: h.score,
      matchedKeywordCount: h.matchMeta.rowMatchedKeywordCount,
    })),
    bm25Hits: bm25Hits.map(bh => ({
      row: bh.row,
      score: bh.score,
      matchedKeywordCount: bh.matchedDistinctCount,
    })),
    semanticHits: hybridRes.topHits.map(hh => ({
      row: hh.row,
      score: hh.score,
    })),
    policy: zPolicy,
    isExactHeadingMatch,
    isCompendiumTargeted: scope.isCompendiumTargeted || params.presetScope?.type === 'pdf',
    learnedDelta: computeBrainRelevanceDelta,
  });

  const gateResult = applyZeroRandomnessGate(fusedCandidates, zPolicy);

  // Hard abstention: never return random unrelated laws or PDF #0 overviews when no candidate passes the evidence gate!
  if (gateResult.abstained) {
    const endedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return {
      scope,
      analyzedIntent,
      items: [],
      spokenReply: zPolicy.abstentionMessageNe,
      usedSemanticAi: hybridRes.usedSemanticAi,
      elapsedMs: Math.round(endedAt - startedAt),
      rescuedRows: [],
      usedMiniLmClauseRank: false,
      brainMeta: getSemanticBrainMeta(),
      exactLocked: false,
      answerEngine: 'ai-hybrid',
      abstained: true,
    };
  }

  const rankedRows = gateResult.accepted.map(c => ({ row: c.row, score: c.displayScore }));
  const rescuedRows = rankedRows.slice(0, Math.max(6, zPolicy.maxHybridHits * 2)).map(r => r.row);

  // Pick top representative hits (strictly deterministic & capped by zeroRandomnessPolicy):
  const chosenHits: Array<{ row: LegalRow; score: number }> = [];
  const allowSameDocMulti =
    params.presetScope?.type === 'pdf' ||
    scope.scopedDocs.length === 1 ||
    (scope.scopeDecision.tier === 1 && (scope.scopeDecision.lockedTargetPdfNames?.length || 0) === 1);
  const seenDocDedup = new Set<string>();
  const seenSecKeys = new Set<string>();
  const maxSameDoc = allowSameDocMulti ? 4 : Math.max(1, zPolicy.maxPerDocWhenMultiPdf || 1);
  const docCountMap = new Map<string, number>();

  for (const cand of rankedRows) {
    const dKey =
      canonicalDedupDocKey(cand.row.pdf_name || cand.row.pdf_path) || cand.row.pdf_path;
    const sKey = `${dKey}::${isAnusuchiRow(cand.row) ? 'A' : 'S'}:${normalizeSectionLookupKey(
      getDisplaySectionId(cand.row) || cand.row.section_id || cand.row.anusuchi_id || cand.row.title_name || ''
    )}`;
    if (seenSecKeys.has(sKey)) continue;

    if (!allowSameDocMulti) {
      const prevCount = docCountMap.get(dKey) || 0;
      if (prevCount >= maxSameDoc) continue;
      if (!seenDocDedup.has(dKey) && seenDocDedup.size >= maxPdfs) break;
    } else if (chosenHits.length >= 4) {
      break;
    }

    seenDocDedup.add(dKey);
    docCountMap.set(dKey, (docCountMap.get(dKey) || 0) + 1);
    seenSecKeys.add(sKey);
    chosenHits.push(cand);
  }

  // Hydrate missing dafa shards in parallel for the top chosen PDFs so updafaItems & full summaries are available!
  if (typeof fetch === 'function' && chosenHits.length > 0) {
    const missingPaths = Array.from(
      new Set(
        chosenHits
          .filter(h => !getRec(h.row))
          .map(h => h.row.pdf_path || h.row.pdf_name)
          .filter(Boolean)
      )
    );
    if (missingPaths.length > 0) {
      const shardResults = await Promise.all(
        missingPaths.map(p =>
          Promise.race([
            ensurePdfDafaShardLoaded(p).catch(() => []),
            new Promise<StoredDafaSummaryRecord[]>(res => setTimeout(() => res([]), 1500)),
          ])
        )
      );
      const merged = new Map(activeDafaMap);
      let added = false;
      for (const items of shardResults) {
        if (Array.isArray(items)) {
          for (const item of items) {
            if (item?.docId && !merged.has(item.docId)) {
              merged.set(item.docId, item);
              added = true;
            }
          }
        }
      }
      if (added) {
        activeDafaMap = merged;
        canonicalIdx = getCachedCanonicalDafaLookupIndex(merged);
      }
    }
  }

  const answerItems: LocalPortalAiAnswerItem[] = chosenHits.map(({ row, score }) => {
    const rec = getRec(row);
    const { citation, title } = buildSectionCitationLabel(row);
    const cleanPdfTitle = cleanPdfTitleForSpeech(row.pdf_name) || row.pdf_name;
    const page = String(
      isAnusuchiRow(row)
        ? row.anusuchi_print_page || row.title_page || '1'
        : row.title_page || row.anusuchi_print_page || '1'
    );

    if (rec) {
      const focused = buildFocusedQuestionSpokenAndDisplay({
        analyzedQuery: analyzedIntent,
        pdfName: row.pdf_name,
        pdfPath: row.pdf_path,
        folderName: row.folder_name,
        recordType: row.type,
        sectionId: getDisplaySectionId(row) || row.section_id,
        anusuchiId: row.anusuchi_id,
        titleName: getDisplaySectionTitle(row) || row.title_name || row.anusuchi_title,
        page,
        isAnusuchi: isAnusuchiRow(row),
        summaryNepali: rec.summaryNepali,
        updafaSummary: rec.updafaSummary,
        updafaItems: rec.updafaItems,
        keyObligations: rec.keyObligations,
        maxSpokenChars: 420,
      });

      return {
        row,
        dafaRec: rec,
        pdfPath: row.pdf_path,
        pdfName: row.pdf_name,
        cleanPdfTitle,
        folderName: row.folder_name,
        sectionCitation: citation,
        sectionTitle: title,
        matchedUpdafaLabel: focused.matchedUpdafaLabel,
        matchedUpdafaTitle: focused.matchedUpdafaTitle,
        page,
        conciseSummary:
          focused.conciseSummary ||
          rec.summaryNepali ||
          `${title || citation} सम्बन्धी कानुनी व्यवस्था उल्लेख छ।`,
        displayDetail: focused.displayDetail,
        spokenClause: focused.spokenReply,
        score,
      };
    }

    const fallbackSummary =
      row.title_name || row.anusuchi_title
        ? `${title || row.title_name || row.anusuchi_title} सम्बन्धी व्यवस्था पृष्ठ ${convertAsciiDigitsToDevanagari(page)} मा उल्लेख छ।`
        : `${citation} पृष्ठ ${convertAsciiDigitsToDevanagari(page)} मा उपलब्ध छ।`;
    return {
      row,
      dafaRec: undefined,
      pdfPath: row.pdf_path,
      pdfName: row.pdf_name,
      cleanPdfTitle,
      folderName: row.folder_name,
      sectionCitation: citation,
      sectionTitle: title,
      page,
      conciseSummary: fallbackSummary,
      displayDetail: `• *${citation}${title ? ` — ${title}` : ''}* (पृ. ${convertAsciiDigitsToDevanagari(page)})\n  ${fallbackSummary}`,
      spokenClause: `${cleanPdfTitle} को ${citation}${title ? ` (${title})` : ''} मा ${fallbackSummary}`,
      score,
    };
  });

  // MiniLM Sentence/Clause Selection: ask MiniLM which exact वाक्य/उपदफा to display & speak
  // Skip when the user explicitly requested a numbered updafa (e.g. "उपदफा ३")
  let usedMiniLmClauseRank = false;
  const hasExplicitUpdafaNumber = Boolean(analyzedIntent.requestedUpdafaNum);
  if (!hasExplicitUpdafaNumber && answerItems.length > 0 && translitQ.trim().length >= 3) {
    interface ClauseCandidate {
      itemIdx: number;
      text: string;
      updafaLabel?: string;
      updafaTitle?: string;
      kind: 'updafa' | 'summary' | 'obligation';
    }
    const candidates: ClauseCandidate[] = [];
    const MAX_CLAUSES = 32;

    const splitNepaliSentences = (raw: string): string[] =>
      String(raw || '')
        .replace(/\s+/g, ' ')
        .split(/(?<=[।?!])\s+/)
        .map(s => s.trim())
        .filter(s => s.length >= 16 && s.length <= 420);

    for (let idx = 0; idx < answerItems.length && candidates.length < MAX_CLAUSES; idx++) {
      const it = answerItems[idx];
      const rec = it.dafaRec;
      if (!rec) continue;
      const seenText = new Set<string>();
      const pushUnique = (cand: ClauseCandidate) => {
        if (candidates.length >= MAX_CLAUSES) return;
        const norm = cand.text.replace(/\s+/g, ' ').trim();
        if (norm.length < 16 || seenText.has(norm)) return;
        seenText.add(norm);
        candidates.push({ ...cand, text: norm.slice(0, 420) });
      };

      if (Array.isArray(rec.updafaItems)) {
        for (const u of rec.updafaItems.slice(0, 12)) {
          const body = String(u.summaryNepali || '').trim();
          const label = String(u.label || '').trim() || undefined;
          const title = String(u.title || '').trim() || undefined;
          if (!body) continue;
          const combined = title ? `${title}: ${body}` : body;
          pushUnique({ itemIdx: idx, text: combined, updafaLabel: label, updafaTitle: title, kind: 'updafa' });
        }
      }
      if (rec.summaryNepali) {
        for (const sent of splitNepaliSentences(rec.summaryNepali).slice(0, 6)) {
          pushUnique({ itemIdx: idx, text: sent, kind: 'summary' });
        }
      }
      if (Array.isArray(rec.keyObligations)) {
        for (const ob of rec.keyObligations.slice(0, 4)) {
          pushUnique({ itemIdx: idx, text: String(ob || '').trim(), kind: 'obligation' });
        }
      }
    }

    if (candidates.length >= 2) {
      const rawScores = await rankClausesWithMiniLm(
        translitQ,
        candidates.map(c => c.text),
        { timeoutMs: 2400, maxWaitPreloadMs: 600 }
      );
      if (rawScores.length === candidates.length) {
        const subjectFold = analyzedIntent.subjectTokens
          .map(t => foldNepaliPhonetic(t))
          .filter(Boolean);
        const wantsDef = analyzedIntent.intent === 'definition';

        for (let idx = 0; idx < answerItems.length; idx++) {
          let bestCand: ClauseCandidate | null = null;
          let bestRaw = -Infinity;
          let bestAdj = -Infinity;

          for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
            const c = candidates[cIdx];
            if (c.itemIdx !== idx) continue;
            const rawCos = Number(rawScores[cIdx] || 0);
            if (!Number.isFinite(rawCos)) continue;
            const cFold = foldNepaliPhonetic(c.text);
            let bonus = 0;
            if (subjectFold.length > 0 && subjectFold.some(sf => sf && cFold.includes(sf))) {
              bonus += 0.05;
            }
            if (wantsDef && /(?:भन्नाले|सम्झनु\s*पर्दछ|सम्झनुपर्छ|जनाउँछ|बुझ्नुपर्छ)/.test(c.text)) {
              bonus += 0.06;
            }
            const adj = rawCos + bonus;
            if (adj > bestAdj) {
              bestAdj = adj;
              bestRaw = rawCos;
              bestCand = c;
            }
          }

          if (bestCand && (bestRaw >= 0.28 || bestAdj >= 0.34)) {
            const item = answerItems[idx];
            const cleanWinner = bestCand.text.replace(/\s+/g, ' ').trim();
            item.minilmMatchedSentence = cleanWinner;
            item.minilmScore = Number(bestRaw.toFixed(3));
            item.selectionMethod = 'minilm';
            item.conciseSummary = cleanWinner;
            if (bestCand.updafaLabel) {
              item.matchedUpdafaLabel = bestCand.updafaLabel;
              item.matchedUpdafaTitle = bestCand.updafaTitle;
            }
            const pageDeva = convertAsciiDigitsToDevanagari(item.page);
            item.displayDetail = `• *${item.sectionCitation}${item.sectionTitle ? ` — ${item.sectionTitle}` : ''}*${
              item.matchedUpdafaLabel ? ` (${item.matchedUpdafaLabel})` : ''
            } (पृ. ${pageDeva})\n  ${cleanWinner}`;
            item.spokenClause = `${item.cleanPdfTitle} को ${item.sectionCitation}${
              item.sectionTitle ? ` (${item.sectionTitle})` : ''
            }${item.matchedUpdafaLabel ? `, ${item.matchedUpdafaLabel}` : ''} मा ${cleanWinner}`;
            usedMiniLmClauseRank = true;
          } else {
            answerItems[idx].selectionMethod = 'lexical';
          }
        }
      }
    }
  }

  // Count distinct provisions across accepted candidates so top answer states exact coverage
  const distinctProvisionKeys = new Set<string>();
  for (const cand of gateResult.accepted) {
    const dk = canonicalDedupDocKey(cand.row.pdf_name || cand.row.pdf_path) || cand.row.pdf_path;
    const sk = `${dk}::${isAnusuchiRow(cand.row) ? 'A' : 'S'}:${normalizeSectionLookupKey(
      getDisplaySectionId(cand.row) || cand.row.section_id || cand.row.anusuchi_id || cand.row.title_name || ''
    )}`;
    distinctProvisionKeys.add(sk);
  }
  const totalMatchedProvisionsCount = Math.max(answerItems.length, distinctProvisionKeys.size);

  // Synthesize a concise, question-aware Nepali answer directly from the matched summaries
  let spokenReply = synthesizeLocalBrainAnswer({
    rawQuery: params.query,
    items: answerItems,
    allRows: params.allRows,
    totalMatchedCount: totalMatchedProvisionsCount,
  });
  const abstained = answerItems.length === 0;
  if (abstained) {
    spokenReply = zPolicy.abstentionMessageNe;
  }

  const endedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return {
    scope,
    analyzedIntent,
    items: answerItems,
    spokenReply,
    usedSemanticAi: hybridRes.usedSemanticAi,
    elapsedMs: Math.round(endedAt - startedAt),
    rescuedRows,
    usedMiniLmClauseRank,
    brainMeta: getSemanticBrainMeta(),
    exactLocked: false,
    answerEngine: 'ai-hybrid',
    abstained,
    totalMatchedProvisionsCount,
  };
}

let activeLocalSpeechEndCb: (() => void) | null = null;
let activeLocalSpeechSeq = 0;
let activeLocalSpeechAbort: AbortController | null = null;
let freeTtsUnavailableInPortalSearch = false;

function clearLocalSpeechEndCb(): void {
  activeLocalSpeechSeq += 1;
  if (activeLocalSpeechAbort) {
    try {
      activeLocalSpeechAbort.abort();
    } catch {
      // ignore
    }
    activeLocalSpeechAbort = null;
  }
  const cb = activeLocalSpeechEndCb;
  activeLocalSpeechEndCb = null;
  if (cb) {
    try {
      cb();
    } catch {
      // ignore
    }
  }
}

registerVoiceStopHook(clearLocalSpeechEndCb, 'search');

export function stopLocalNepaliSpeech(): void {
  clearLocalSpeechEndCb();
  stopAllVoicePlayback();
}

export function speakLocalNepaliText(text: string, onEnd?: () => void, label?: string): void {
  const clean = cleanSpokenNepali(text || '');
  if (!clean || typeof window === 'undefined') {
    onEnd?.();
    return;
  }
  unlockVoiceAudioPlayback();
  stopLocalNepaliSpeech();

  const mySeq = ++activeLocalSpeechSeq;
  const isCancelled = () => mySeq !== activeLocalSpeechSeq;
  activeLocalSpeechEndCb = onEnd || null;
  const speechLabel = label || 'खोज सारांश वाचन';

  const startOfflineFallback = (fallbackText: string) => {
    if (isCancelled()) return;
    if (!('speechSynthesis' in window)) {
      clearLocalSpeechEndCb();
      return;
    }
    const started = speakWithBrowserFallback(fallbackText, 'ne', {
      voiceStyle: 'nepali_documentary',
      label: speechLabel,
      source: 'search',
      onEnd: () => clearLocalSpeechEndCb(),
      onError: () => clearLocalSpeechEndCb(),
    });
    if (!started) {
      clearLocalSpeechEndCb();
    }
  };

  const offlineNow =
    freeTtsUnavailableInPortalSearch ||
    (typeof navigator !== 'undefined' && navigator.onLine === false);

  const abortCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  activeLocalSpeechAbort = abortCtrl;
  const chunks = splitSpeechChunksProgressive(clean, 95, 420, 12);

  const fetchSagarChunk = async (chunkText: string, timeoutMs: number): Promise<string | null> => {
    const cacheKey = `FREE_SAGAR::ne::${chunkText}`;
    const cached = await getCachedClientTtsAudioAsync(cacheKey);
    if (cached) return cached;
    if (offlineNow || freeTtsUnavailableInPortalSearch || isCancelled()) return null;

    for (let attempt = 0; attempt < 2; attempt++) {
      if (isCancelled() || abortCtrl?.signal.aborted) return null;
      const reqCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const onParentAbort = () => reqCtrl?.abort();
      if (abortCtrl && reqCtrl) {
        abortCtrl.signal.addEventListener('abort', onParentAbort, { once: true });
      }
      const timer = reqCtrl ? window.setTimeout(() => reqCtrl.abort(), timeoutMs) : null;
      try {
        const res = await fetch('/api/free-tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: reqCtrl?.signal,
          body: JSON.stringify({ text: chunkText, language: 'ne' }),
        });
        if (res.status === 404 || res.status === 405) {
          freeTtsUnavailableInPortalSearch = true;
          return null;
        }
        const parsed = await res.json().catch(() => null);
        if (res.ok && parsed?.success && parsed?.audioBase64) {
          const b64 = String(parsed.audioBase64);
          setCachedClientTtsAudio(cacheKey, b64);
          return b64;
        }
        if (attempt === 0 && res.status >= 500 && !isCancelled()) {
          continue;
        }
        return null;
      } catch {
        if (
          attempt === 0 &&
          !isCancelled() &&
          !abortCtrl?.signal.aborted &&
          !(typeof navigator !== 'undefined' && navigator.onLine === false)
        ) {
          continue;
        }
        return null;
      } finally {
        if (timer !== null) window.clearTimeout(timer);
        if (abortCtrl && reqCtrl) {
          abortCtrl.signal.removeEventListener('abort', onParentAbort);
        }
      }
    }
    return null;
  };

  void (async () => {
    try {
      let nextPromise: Promise<string | null> | null = fetchSagarChunk(chunks[0], 8500);
      for (let i = 0; i < chunks.length; i++) {
        if (isCancelled()) return;
        const b64 = await (nextPromise ?? fetchSagarChunk(chunks[i], 10500));
        if (isCancelled()) return;

        if (!b64) {
          startOfflineFallback(chunks.slice(i).join(' '));
          return;
        }

        nextPromise = i + 1 < chunks.length ? fetchSagarChunk(chunks[i + 1], 10500) : null;
        const outcome = await playTtsWavBase64AndWait(b64, {
          mimeType: 'audio/mpeg',
          voiceStyle: 'nepali_documentary',
          label: speechLabel,
          source: 'search',
          isCancelled,
        });

        if (isCancelled() || outcome === 'stopped' || outcome === 'blocked') {
          if (!isCancelled()) clearLocalSpeechEndCb();
          return;
        }
        if (outcome === 'failed') {
          startOfflineFallback(chunks.slice(i).join(' '));
          return;
        }
      }
      if (!isCancelled()) {
        clearLocalSpeechEndCb();
      }
    } catch {
      if (!isCancelled()) {
        startOfflineFallback(clean);
      }
    } finally {
      if (activeLocalSpeechAbort === abortCtrl) {
        activeLocalSpeechAbort = null;
      }
    }
  })();
}

