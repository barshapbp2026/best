/**
 * Pure, side-effect-free Zero-Randomness Retrieval Gate & Subfolder Filter Module.
 *
 * Design guarantees:
 * 1. Isolated pure functions — editing this module cannot break UI, storage, or auth.
 * 2. Reciprocal Rank Fusion (RRF, k=60) — eliminates raw score scale mismatch across
 *    Lexical, BM25, and MiniLM dense vector signals.
 * 3. Hard Evidence & Confidence Gates — drops unsupported/random noise and abstains
 *    cleanly rather than returning unrelated laws.
 * 4. Total Deterministic Tie-Breaking — identical query always returns the exact same
 *    items in the exact same order (0% randomness).
 */
import type { DocumentSummary, LegalRow } from '../types';
import { getLegalAuthorityRank, isLinkingCompendiumFolder } from './urlUtils';

export interface ZeroRandomnessPolicy {
  enabled: boolean;
  rrfK: number;
  weights: {
    lexical: number;
    bm25: number;
    semantic: number;
    exactHeadingBonus: number;
    nonCompendiumBonus: number;
    authorityBonusMax: number;
  };
  minLexicalScore: number;
  minBm25Score: number;
  minSemanticOnlyScore: number;
  minRelativeScoreRatio: number;
  minAbsoluteRrfScore: number;
  maxHybridHits: number;
  maxPerDocWhenMultiPdf: number;
  requireEvidenceForFallback: boolean;
  abstentionMessageNe: string;
}

export interface RankedSignalItem {
  row: LegalRow;
  score: number;
  matchedKeywordCount?: number;
}

export interface FusedCandidate {
  row: LegalRow;
  rrfScore: number;
  displayScore: number;
  lexicalRank: number | null;
  lexicalScore: number;
  lexicalKeywordHits: number;
  bm25Rank: number | null;
  bm25Score: number;
  semanticRank: number | null;
  semanticScore: number;
  hasDirectTitleHit: boolean;
  hasStrongEvidence: boolean;
}

export interface ZeroRandomnessGateResult {
  accepted: FusedCandidate[];
  droppedCount: number;
  abstained: boolean;
  abstentionReason?: string;
}

function compareRowsDeterministically(a: FusedCandidate, b: FusedCandidate): number {
  // 1. Highest fused RRF score
  if (Math.abs(b.rrfScore - a.rrfScore) > 1e-9) {
    return b.rrfScore - a.rrfScore;
  }
  // 2. Direct heading match beats body-only match
  if (a.hasDirectTitleHit !== b.hasDirectTitleHit) {
    return a.hasDirectTitleHit ? -1 : 1;
  }
  // 3. Canonical (non-compendium) folder beats linking compendium
  const aComp = isLinkingCompendiumFolder(a.row.folder_name || a.row.pdf_path) ? 1 : 0;
  const bComp = isLinkingCompendiumFolder(b.row.folder_name || b.row.pdf_path) ? 1 : 0;
  if (aComp !== bComp) return aComp - bComp;

  // 4. Legal authority rank (Constitution > Act > Ordinance > Rules > Directive)
  const aAuth = getLegalAuthorityRank(a.row.pdf_name || a.row.pdf_path) || 0;
  const bAuth = getLegalAuthorityRank(b.row.pdf_name || b.row.pdf_path) || 0;
  if (aAuth !== bAuth) return bAuth - aAuth;

  // 5. Total deterministic string/index tie-breakers (zero randomness ever)
  const pathCmp = String(a.row.pdf_path || '').localeCompare(String(b.row.pdf_path || ''), 'ne');
  if (pathCmp !== 0) return pathCmp;
  const orderCmp = (a.row.order_index || 0) - (b.row.order_index || 0);
  if (orderCmp !== 0) return orderCmp;
  return String(a.row.section_id || '').localeCompare(String(b.row.section_id || ''), 'ne');
}

/**
 * Combines Lexical, BM25, and Semantic (MiniLM) ranked lists using Reciprocal Rank Fusion (RRF).
 * Scale-independent: raw BM25 unbounded scores never drown out exact lexical or dense semantic hits.
 */
export function fuseWithReciprocalRankFusion(params: {
  lexicalHits: RankedSignalItem[];
  bm25Hits: RankedSignalItem[];
  semanticHits: RankedSignalItem[];
  policy: ZeroRandomnessPolicy;
  isExactHeadingMatch?: (row: LegalRow) => boolean;
  isCompendiumTargeted?: boolean;
  learnedDelta?: (row: LegalRow) => number;
}): FusedCandidate[] {
  const { policy } = params;
  const k = Math.max(10, policy.rrfK || 60);
  const wLex = policy.weights.lexical ?? 1.3;
  const wBm25 = policy.weights.bm25 ?? 1.15;
  const wSem = policy.weights.semantic ?? 1.0;

  const map = new Map<LegalRow, FusedCandidate>();
  const getOrCreate = (row: LegalRow): FusedCandidate => {
    let entry = map.get(row);
    if (!entry) {
      entry = {
        row,
        rrfScore: 0,
        displayScore: 0,
        lexicalRank: null,
        lexicalScore: 0,
        lexicalKeywordHits: 0,
        bm25Rank: null,
        bm25Score: 0,
        semanticRank: null,
        semanticScore: 0,
        hasDirectTitleHit: false,
        hasStrongEvidence: false,
      };
      map.set(row, entry);
    }
    return entry;
  };

  for (let i = 0; i < params.lexicalHits.length; i++) {
    const h = params.lexicalHits[i];
    if (!h?.row || h.score < policy.minLexicalScore) continue;
    const c = getOrCreate(h.row);
    if (c.lexicalRank === null) {
      c.lexicalRank = i + 1;
      c.lexicalScore = h.score;
      c.lexicalKeywordHits = h.matchedKeywordCount || 0;
      c.rrfScore += wLex / (k + c.lexicalRank);
    }
  }

  for (let i = 0; i < params.bm25Hits.length; i++) {
    const h = params.bm25Hits[i];
    if (!h?.row || h.score < policy.minBm25Score) continue;
    const c = getOrCreate(h.row);
    if (c.bm25Rank === null) {
      c.bm25Rank = i + 1;
      c.bm25Score = h.score;
      c.rrfScore += wBm25 / (k + c.bm25Rank);
    }
  }

  for (let i = 0; i < params.semanticHits.length; i++) {
    const h = params.semanticHits[i];
    if (!h?.row || h.score <= 0) continue;
    const c = getOrCreate(h.row);
    if (c.semanticRank === null) {
      c.semanticRank = i + 1;
      c.semanticScore = h.score;
      c.rrfScore += wSem / (k + c.semanticRank);
    }
  }

  const results: FusedCandidate[] = [];
  for (const c of map.values()) {
    const exactTitle = params.isExactHeadingMatch ? params.isExactHeadingMatch(c.row) : false;
    c.hasDirectTitleHit = exactTitle;

    // Hard evidence check: require either real lexical/BM25 evidence OR high semantic cosine
    const hasLex = c.lexicalRank !== null && c.lexicalScore >= policy.minLexicalScore;
    const hasBm25 = c.bm25Rank !== null && c.bm25Score >= policy.minBm25Score;
    const hasStrongSem = c.semanticRank !== null && c.semanticScore >= policy.minSemanticOnlyScore;
    c.hasStrongEvidence = exactTitle || hasLex || hasBm25 || hasStrongSem;

    if (exactTitle) {
      c.rrfScore += policy.weights.exactHeadingBonus;
    }
    if (!params.isCompendiumTargeted && !isLinkingCompendiumFolder(c.row.folder_name || c.row.pdf_path)) {
      c.rrfScore += policy.weights.nonCompendiumBonus;
    }
    const authRank = getLegalAuthorityRank(c.row.pdf_name || c.row.pdf_path) || 0;
    if (authRank > 0) {
      c.rrfScore += Math.min(policy.weights.authorityBonusMax, authRank * 0.0001);
    }
    if (params.learnedDelta) {
      const ld = params.learnedDelta(c.row);
      if (ld !== 0) {
        c.rrfScore += Math.max(-0.02, Math.min(0.02, ld * 0.00005));
      }
    }

    c.displayScore = Math.round(c.rrfScore * 10000);
    results.push(c);
  }

  results.sort(compareRowsDeterministically);
  return results;
}

/**
 * Hard Zero-Randomness Precision Gate:
 * - Drops candidates lacking evidence
 * - Drops candidates below absolute RRF threshold
 * - Drops weak tail candidates below topScore * minRelativeScoreRatio
 * - Abstains cleanly when nothing passes (zero random filler!)
 */
export function applyZeroRandomnessGate(
  candidates: FusedCandidate[],
  policy: ZeroRandomnessPolicy
): ZeroRandomnessGateResult {
  if (!candidates || candidates.length === 0) {
    return {
      accepted: [],
      droppedCount: 0,
      abstained: true,
      abstentionReason: policy.abstentionMessageNe,
    };
  }

  const evidenceFiltered = policy.requireEvidenceForFallback
    ? candidates.filter(c => c.hasStrongEvidence)
    : candidates;

  if (evidenceFiltered.length === 0) {
    return {
      accepted: [],
      droppedCount: candidates.length,
      abstained: true,
      abstentionReason: policy.abstentionMessageNe,
    };
  }

  const topScore = evidenceFiltered[0].rrfScore;
  if (topScore < policy.minAbsoluteRrfScore) {
    return {
      accepted: [],
      droppedCount: candidates.length,
      abstained: true,
      abstentionReason: policy.abstentionMessageNe,
    };
  }

  const relativeFloor = topScore * policy.minRelativeScoreRatio;
  const accepted = evidenceFiltered
    .filter(c => c.rrfScore >= Math.max(policy.minAbsoluteRrfScore, relativeFloor))
    .slice(0, Math.max(1, policy.maxHybridHits * 4));

  return {
    accepted,
    droppedCount: candidates.length - accepted.length,
    abstained: accepted.length === 0,
    abstentionReason: accepted.length === 0 ? policy.abstentionMessageNe : undefined,
  };
}

/**
 * Strict pure subfolder filter for DocumentSummary lists.
 * Matches normalized NFC subfolderName or subfolderId exactly so sibling/parent PDFs never leak.
 */
export function filterDocsBySubfolderStrict(
  docs: DocumentSummary[],
  selectedSubfolder: string
): DocumentSummary[] {
  const target = (selectedSubfolder || '').trim().normalize('NFC');
  if (!target || target === 'all') return docs;
  return docs.filter(d => {
    const sfName = (d.subfolderName || '').trim().normalize('NFC');
    const sfId = (d.subfolderId || '').trim().normalize('NFC');
    return sfName === target || sfId === target;
  });
}

/**
 * Strict pure subfolder filter for LegalRow lists.
 */
export function filterRowsBySubfolderStrict(
  rows: LegalRow[],
  selectedSubfolder: string,
  allowedDocPaths?: Set<string>
): LegalRow[] {
  const target = (selectedSubfolder || '').trim().normalize('NFC');
  if (!target || target === 'all') return rows;
  return rows.filter(r => {
    if (allowedDocPaths && allowedDocPaths.has(r.pdf_path)) return true;
    const sfName = (r.subfolder_name || '').trim().normalize('NFC');
    const sfId = (r.subfolder_id || '').trim().normalize('NFC');
    return sfName === target || sfId === target;
  });
}
