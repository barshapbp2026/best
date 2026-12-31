import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  type Timestamp,
} from 'firebase/firestore';
import { auth } from '../firebase';
import { db } from '../firebaseDb';
import type { SabdakoshDataset, SabdakoshEntry } from '../types';
import {
  BRIHAT_SABDAKOSH_CATEGORY,
  BRIHAT_SABDAKOSH_PDF_NAME,
  BRIHAT_SABDAKOSH_PDF_PATH,
  BRIHAT_SABDAKOSH_REFERENCE,
  dehydrateSabdakoshEntryForStorage,
  hydrateSabdakoshEntries,
} from '../utils/sabdakoshStorage';
import { handleFirestoreError, OperationType } from './firestoreSummaryStore';

export const SABDAKOSH_BATCHES_COLLECTION = 'sabdakosh_batches';
const MAX_ENTRIES_PER_BATCH = 150;
const MAX_BATCH_BYTES = 600_000;

export type SabdakoshSourceKey = 'bhumi' | 'brihat' | 'other';

export interface StoredSabdakoshBatch {
  batchId: string;
  sourceKey: SabdakoshSourceKey;
  sourcePdfName: string;
  sourcePdfPath: string;
  entryCount: number;
  entries: SabdakoshEntry[];
  updatedByUid: string;
  createdAt?: Timestamp | string;
  updatedAt?: Timestamp | string;
}

function clampStr(val: unknown, maxLen: number): string {
  return String(val ?? '').trim().slice(0, maxLen);
}

function fnv1aHex(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function detectSabdakoshSourceKey(pdfPathOrName?: string): SabdakoshSourceKey {
  const s = String(pdfPathOrName || '').toLowerCase();
  if (s.includes('बृहत्') || s.includes('brihat') || s.includes('प्रज्ञा') || s.includes('१०.४')) {
    return 'brihat';
  }
  if (s.includes('भूमि') || s.includes('bhumi') || s.includes('१०.३')) {
    return 'bhumi';
  }
  return 'other';
}

function cleanEntryForFirestore(
  raw: Partial<SabdakoshEntry>,
  sourceKey: SabdakoshSourceKey,
  options: {
    sourcePdfName?: string;
    sourcePdfPath?: string;
    updatedByUid: string;
    nowIso: string;
  }
): SabdakoshEntry | null {
  const word = clampStr(raw.word, 200).normalize('NFC');
  const meaningNepali = clampStr(raw.meaningNepali, 4000).normalize('NFC');
  if (!word || !meaningNepali) return null;

  const page = clampStr(raw.page, 40);
  const wordHash = fnv1aHex(`${word}|${page}`);
  let id = clampStr(raw.id, 120).replace(/[^a-zA-Z0-9_\-]/g, '_');

  if (sourceKey === 'brihat') {
    if (!id.startsWith('bhs_')) {
      id = `bhs_${wordHash}`;
    }
  } else if (sourceKey === 'bhumi') {
    if (!id || id.startsWith('sk_')) {
      id = `bhumi_${wordHash}`;
    }
  } else if (!id) {
    id = `sab_${wordHash}`;
  }

  const out: SabdakoshEntry = {
    id,
    word,
    meaningNepali,
  };

  const romanized = clampStr(raw.romanized, 200);
  const englishTerm = clampStr(raw.englishTerm, 240);
  const category = clampStr(
    raw.category ||
      (sourceKey === 'brihat'
        ? BRIHAT_SABDAKOSH_CATEGORY
        : sourceKey === 'bhumi'
        ? 'भूमि शब्दकोश'
        : ''),
    140
  );
  const referenceLaw = clampStr(
    raw.referenceLaw ||
      (sourceKey === 'brihat'
        ? BRIHAT_SABDAKOSH_REFERENCE
        : sourceKey === 'bhumi'
        ? 'भूमि शब्दकोश(तेस्रो संसोधन २०७७)'
        : ''),
    300
  );
  const pdfName = clampStr(
    raw.pdfName ||
      options.sourcePdfName ||
      (sourceKey === 'brihat' ? BRIHAT_SABDAKOSH_PDF_NAME : ''),
    300
  );
  const pdfPath = clampStr(
    raw.pdfPath ||
      options.sourcePdfPath ||
      (sourceKey === 'brihat' ? BRIHAT_SABDAKOSH_PDF_PATH : ''),
    500
  );

  if (romanized) out.romanized = romanized;
  if (englishTerm) out.englishTerm = englishTerm;
  if (page) out.page = page;
  if (category) out.category = category;
  if (referenceLaw) out.referenceLaw = referenceLaw;
  if (pdfName) out.pdfName = pdfName;
  if (pdfPath) out.pdfPath = pdfPath;

  if (Array.isArray(raw.examples)) {
    const ex = raw.examples.map(s => clampStr(s, 300)).filter(Boolean).slice(0, 12);
    if (ex.length > 0) out.examples = ex;
  }

  out.updatedByUid = options.updatedByUid;
  out.createdAt = clampStr(raw.createdAt || options.nowIso, 40);
  out.updatedAt = options.nowIso;

  // Strip default Brihat metadata for compact storage (re-hydrated on read)
  return dehydrateSabdakoshEntryForStorage(out);
}

function chunkEntriesForFirestore(entries: SabdakoshEntry[]): SabdakoshEntry[][] {
  const chunks: SabdakoshEntry[][] = [];
  let current: SabdakoshEntry[] = [];
  let currentBytes = 0;

  for (const entry of entries) {
    const approxBytes = new TextEncoder().encode(JSON.stringify(entry)).length + 16;
    if (
      current.length > 0 &&
      (current.length >= MAX_ENTRIES_PER_BATCH || currentBytes + approxBytes > MAX_BATCH_BYTES)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(entry);
    currentBytes += approxBytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export async function saveSabdakoshEntriesToFirestore(
  rawEntries: Partial<SabdakoshEntry>[],
  options?: {
    sourcePdfPath?: string;
    sourcePdfName?: string;
    sourceKey?: SabdakoshSourceKey;
  }
): Promise<{
  savedCount: number;
  batchIds: string[];
  entries: SabdakoshEntry[];
  sourceKey: SabdakoshSourceKey;
}> {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('Firestore मा सेभ गर्न पहिले Owner/Admin Google Sign-In गर्नुहोस्।');
  }

  const sourcePdfPath = clampStr(options?.sourcePdfPath, 500);
  const sourcePdfName = clampStr(
    options?.sourcePdfName || (sourcePdfPath ? sourcePdfPath.split('/').pop() : ''),
    300
  );
  const sourceKey: SabdakoshSourceKey =
    options?.sourceKey || detectSabdakoshSourceKey(sourcePdfPath || sourcePdfName);

  const nowIso = new Date().toISOString();
  const dedupedById = new Map<string, SabdakoshEntry>();
  for (const raw of rawEntries) {
    const cleaned = cleanEntryForFirestore(raw, sourceKey, {
      sourcePdfName,
      sourcePdfPath,
      updatedByUid: uid,
      nowIso,
    });
    if (cleaned) {
      dedupedById.set(cleaned.id, cleaned);
    }
  }

  const normalized = Array.from(dedupedById.values());
  if (normalized.length === 0) {
    return { savedCount: 0, batchIds: [], entries: [], sourceKey };
  }

  const chunks = chunkEntriesForFirestore(normalized);
  const stamp = Date.now().toString(36);
  const batchIds: string[] = [];

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const batchId = `skb_${sourceKey}_${stamp}_${i}`;
    const docPath = `${SABDAKOSH_BATCHES_COLLECTION}/${batchId}`;
    try {
      await setDoc(doc(db, SABDAKOSH_BATCHES_COLLECTION, batchId), {
        batchId,
        sourceKey,
        sourcePdfName,
        sourcePdfPath,
        entryCount: chunk.length,
        entries: chunk,
        updatedByUid: uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      batchIds.push(batchId);
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, docPath);
    }
  }

  return {
    savedCount: normalized.length,
    batchIds,
    entries: hydrateSabdakoshEntries(normalized),
    sourceKey,
  };
}

export async function loadAllSabdakoshBatchesFromFirestore(): Promise<{
  batches: StoredSabdakoshBatch[];
  entries: SabdakoshEntry[];
  totalEntries: number;
}> {
  if (!auth.currentUser?.uid) {
    return { batches: [], entries: [], totalEntries: 0 };
  }

  try {
    const q = query(collection(db, SABDAKOSH_BATCHES_COLLECTION), limit(500));
    const snap = await getDocs(q);
    const batches: StoredSabdakoshBatch[] = [];

    snap.forEach(docSnap => {
      const data = docSnap.data() as Record<string, any>;
      const rawEntries = Array.isArray(data?.entries) ? data.entries : [];
      batches.push({
        batchId: String(data?.batchId || docSnap.id),
        sourceKey: (data?.sourceKey === 'brihat' || data?.sourceKey === 'bhumi'
          ? data.sourceKey
          : 'other') as SabdakoshSourceKey,
        sourcePdfName: String(data?.sourcePdfName || ''),
        sourcePdfPath: String(data?.sourcePdfPath || ''),
        entryCount: Number(data?.entryCount || rawEntries.length),
        entries: hydrateSabdakoshEntries(rawEntries as SabdakoshEntry[]),
        updatedByUid: String(data?.updatedByUid || ''),
        createdAt: data?.createdAt,
        updatedAt: data?.updatedAt,
      });
    });

    // Sort oldest -> newest so newer batches win on duplicate IDs during merge
    batches.sort((a, b) => {
      const ta =
        typeof a.updatedAt === 'string'
          ? Date.parse(a.updatedAt)
          : (a.updatedAt as any)?.toMillis?.() || 0;
      const tb =
        typeof b.updatedAt === 'string'
          ? Date.parse(b.updatedAt)
          : (b.updatedAt as any)?.toMillis?.() || 0;
      return ta - tb;
    });

    const merged = mergeSabdakoshDatasets([], batches.flatMap(b => b.entries));
    return {
      batches,
      entries: merged,
      totalEntries: merged.length,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, SABDAKOSH_BATCHES_COLLECTION);
  }
}

export async function deleteSabdakoshEntryFromFirestore(entryId: string): Promise<{
  deletedFromBatches: number;
  removedCount: number;
}> {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('Firestore बाट मेटाउन पहिले Owner/Admin Google Sign-In गर्नुहोस्।');
  }
  const cleanId = String(entryId || '').trim();
  if (!cleanId) return { deletedFromBatches: 0, removedCount: 0 };

  const { batches } = await loadAllSabdakoshBatchesFromFirestore();
  let deletedFromBatches = 0;
  let removedCount = 0;

  for (const batch of batches) {
    const remaining = batch.entries
      .filter(e => e.id !== cleanId)
      .map(dehydrateSabdakoshEntryForStorage);
    if (remaining.length === batch.entries.length) continue;

    removedCount += batch.entries.length - remaining.length;
    const docPath = `${SABDAKOSH_BATCHES_COLLECTION}/${batch.batchId}`;
    try {
      if (remaining.length === 0) {
        await deleteDoc(doc(db, SABDAKOSH_BATCHES_COLLECTION, batch.batchId));
      } else {
        await updateDoc(doc(db, SABDAKOSH_BATCHES_COLLECTION, batch.batchId), {
          sourceKey: batch.sourceKey,
          sourcePdfName: batch.sourcePdfName,
          sourcePdfPath: batch.sourcePdfPath,
          entryCount: remaining.length,
          entries: remaining,
          updatedByUid: uid,
          updatedAt: serverTimestamp(),
        });
      }
      deletedFromBatches += 1;
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, docPath);
    }
  }

  return { deletedFromBatches, removedCount };
}

export function mergeSabdakoshDatasets(
  baseEntries: SabdakoshEntry[],
  stagedEntries: SabdakoshEntry[]
): SabdakoshEntry[] {
  const byId = new Map<string, SabdakoshEntry>();
  const keyToId = new Map<string, string>();

  const upsert = (entry: SabdakoshEntry) => {
    if (!entry || !entry.id || !entry.word || !entry.meaningNepali) return;
    const group = String(entry.id).startsWith('bhs_') ? 'brihat' : 'bhumi';
    const wordKey = `${group}:${entry.word.normalize('NFC').trim()}`;
    const existingIdForWord = keyToId.get(wordKey);
    if (existingIdForWord && existingIdForWord !== entry.id) {
      // Same word inside the same dictionary group — keep newest
      const prev = byId.get(existingIdForWord);
      const prevTs = Date.parse(prev?.updatedAt || prev?.createdAt || '') || 0;
      const nextTs = Date.parse(entry.updatedAt || entry.createdAt || '') || 0;
      if (nextTs >= prevTs) {
        byId.delete(existingIdForWord);
        byId.set(entry.id, entry);
        keyToId.set(wordKey, entry.id);
      }
      return;
    }
    byId.set(entry.id, entry);
    keyToId.set(wordKey, entry.id);
  };

  for (const e of baseEntries) upsert(e);
  for (const e of stagedEntries) upsert(e);

  return hydrateSabdakoshEntries(Array.from(byId.values())).sort((a, b) => {
    const aBrihat = a.id.startsWith('bhs_') ? 1 : 0;
    const bBrihat = b.id.startsWith('bhs_') ? 1 : 0;
    if (aBrihat !== bBrihat) return aBrihat - bBrihat;
    return a.id.localeCompare(b.id, 'en', { numeric: true });
  });
}

export function buildSabdakoshJsonDataset(
  entries: SabdakoshEntry[],
  meta?: { source?: string; sourcePdfName?: string; sourcePdfPath?: string }
): SabdakoshDataset {
  const storageEntries = entries.map(dehydrateSabdakoshEntryForStorage);
  return {
    updatedAt: new Date().toISOString(),
    source: meta?.source || 'Nepal Legal Portal Sabdakosh (Static JSON via Firestore Staging)',
    totalEntries: storageEntries.length,
    ...(meta?.sourcePdfName ? { sourcePdfName: meta.sourcePdfName } : {}),
    ...(meta?.sourcePdfPath ? { sourcePdfPath: meta.sourcePdfPath } : {}),
    entries: storageEntries,
  };
}

export function downloadSabdakoshJsonFile(
  dataset: SabdakoshDataset,
  filename = 'sabdakosh.json'
): void {
  const blob = new Blob([JSON.stringify(dataset)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}
