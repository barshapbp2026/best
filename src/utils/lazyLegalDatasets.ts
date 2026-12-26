import type {
  LegalRow,
  StoredDafaSummaryRecord,
  StoredPdfSummaryRecord,
} from '../types';
import { idbGet, idbSet, type CachedCollectionPayload } from './indexedDbCache';

export interface VerifiedSummaryRepairsBundle {
  pdfSummaries: StoredPdfSummaryRecord[];
  dafaSummaries: StoredDafaSummaryRecord[];
}

export interface FolderRowsShardMeta {
  folderId: string;
  folderName: string;
  file: string;
  count: number;
}

export interface RowsShardIndex {
  versionHash: string;
  totalRows: number;
  folders: FolderRowsShardMeta[];
}

type VersionedRowsCachePayload = CachedCollectionPayload<LegalRow> & {
  snapshotHash?: string;
};

const ALL_ROWS_IDB_KEY = 'legal_all_rows_v6';
const FOLDER_ROW_IDB_PREFIX = 'legal_folder_rows_v1_';

let allRowsPromise: Promise<LegalRow[]> | null = null;
let rowsIndexPromise: Promise<RowsShardIndex | null> | null = null;
const folderCache = new Map<string, Promise<LegalRow[]>>();
let verifiedRepairsPromise: Promise<VerifiedSummaryRepairsBundle> | null = null;

async function fetchJsonStrict<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('application/json') && !ct.includes('text/plain')) {
    throw new Error(`${url}: unexpected content-type ${ct}`);
  }
  return res.json() as Promise<T>;
}

export function loadRowsIndex(): Promise<RowsShardIndex | null> {
  if (typeof window === 'undefined' || typeof fetch !== 'function') {
    return Promise.resolve(null);
  }
  if (!rowsIndexPromise) {
    rowsIndexPromise = fetchJsonStrict<RowsShardIndex>('/data/rows/index.json')
      .then(data => {
        if (data && Array.isArray(data.folders) && typeof data.versionHash === 'string') {
          return data;
        }
        return null;
      })
      .catch(() => {
        rowsIndexPromise = null;
        return null;
      });
  }
  return rowsIndexPromise;
}

/**
 * Loads rows for a single folder (~80–450 KB raw, ~15–150 KB gzipped) instead of 11.2 MB all_rows.json.
 * Uses versionHash from /data/rows/index.json so stale IndexedDB/CDN entries auto-invalidate on update.
 */
export function loadFolderRows(folderNameOrId: string): Promise<LegalRow[]> {
  const cleanKey = (folderNameOrId || '').trim();
  if (!cleanKey) return Promise.resolve([]);

  const existing = folderCache.get(cleanKey);
  if (existing) return existing;

  const request = (async () => {
    const index = await loadRowsIndex();
    if (index && index.folders.length > 0) {
      const hit = index.folders.find(
        x => x.folderName === cleanKey || x.folderId === cleanKey
      );
      if (!hit) return [];

      const idbKey = `${FOLDER_ROW_IDB_PREFIX}${hit.file}`;
      try {
        const cached = await idbGet<VersionedRowsCachePayload>(idbKey);
        if (
          cached &&
          Array.isArray(cached.records) &&
          cached.records.length > 0 &&
          cached.snapshotHash === index.versionHash &&
          !cached.records.some(r => String(r?.pdf_name || '').includes('संगालो-६'))
        ) {
          return cached.records;
        }
      } catch {
        // fallback to network fetch
      }

      const rows = await fetchJsonStrict<LegalRow[]>(
        `/data/rows/${encodeURIComponent(hit.file)}?v=${encodeURIComponent(index.versionHash)}`
      );
      if (Array.isArray(rows) && rows.length > 0) {
        void idbSet<VersionedRowsCachePayload>(idbKey, {
          records: rows,
          fetchedAt: Date.now(),
          snapshotHash: index.versionHash,
        }).catch(() => {});
      }
      return Array.isArray(rows) ? rows : [];
    }

    // Fallback if shard index is unavailable: load full dataset and filter cleanly
    const all = await loadAllRowsData();
    return all.filter(r => r.folder_name === cleanKey || r.folder_id === cleanKey);
  })().catch(err => {
    folderCache.delete(cleanKey);
    throw err;
  });

  folderCache.set(cleanKey, request);
  return request;
}

/**
 * Loads the complete legal rows catalog with minimal main-thread blocking:
 * 1. Version-hash checked IndexedDB cache (< 15ms on repeat visits; auto-invalidates on data updates)
 * 2. Static gzipped CDN JSON (/data/all_rows.json) via native Response.json()
 * 3. Fallback dynamic module import if static JSON is absent
 */
export function loadAllRowsData(): Promise<LegalRow[]> {
  if (!allRowsPromise) {
    allRowsPromise = (async () => {
      const index = await loadRowsIndex().catch(() => null);
      const expectedHash = index?.versionHash || '';

      try {
        const cached = await idbGet<VersionedRowsCachePayload>(ALL_ROWS_IDB_KEY);
        const hashMatches = !expectedHash || cached?.snapshotHash === expectedHash;
        if (
          cached &&
          hashMatches &&
          Array.isArray(cached.records) &&
          cached.records.length > 4000 &&
          !cached.records.some(r => String(r?.pdf_name || '').includes('संगालो-६'))
        ) {
          return cached.records;
        }
      } catch {
        // fallback to static CDN JSON
      }

      if (typeof window !== 'undefined' && typeof fetch === 'function') {
        try {
          const allUrl = expectedHash
            ? `/data/all_rows.json?v=${encodeURIComponent(expectedHash)}`
            : '/data/all_rows.json';
          const res = await fetch(allUrl, {
            headers: { Accept: 'application/json' },
          });
          if (res.ok) {
            const ct = res.headers.get('content-type') || '';
            if (ct.includes('application/json') || ct.includes('text/plain')) {
              const rows = (await res.json()) as LegalRow[];
              if (Array.isArray(rows) && rows.length > 0) {
                void idbSet<VersionedRowsCachePayload>(ALL_ROWS_IDB_KEY, {
                  records: rows,
                  fetchedAt: Date.now(),
                  snapshotHash: expectedHash || undefined,
                }).catch(() => {});
                return rows;
              }
            }
          }
        } catch {
          // fallback to dynamic chunk import
        }
      }

      const mod = await import('../data/all_rows.json');
      const rows = Array.isArray(mod.default) ? (mod.default as LegalRow[]) : [];
      if (rows.length > 0) {
        void idbSet<VersionedRowsCachePayload>(ALL_ROWS_IDB_KEY, {
          records: rows,
          fetchedAt: Date.now(),
          snapshotHash: expectedHash || undefined,
        }).catch(() => {});
      }
      return rows;
    })().catch(err => {
      allRowsPromise = null;
      throw err;
    });
  }
  return allRowsPromise;
}

export function loadVerifiedRepairsData(): Promise<VerifiedSummaryRepairsBundle> {
  if (!verifiedRepairsPromise) {
    verifiedRepairsPromise = import('../data/verified_summary_repairs.json')
      .then(mod => {
        const raw = (mod.default || {}) as Partial<VerifiedSummaryRepairsBundle>;
        return {
          pdfSummaries: Array.isArray(raw.pdfSummaries)
            ? (raw.pdfSummaries as StoredPdfSummaryRecord[])
            : [],
          dafaSummaries: Array.isArray(raw.dafaSummaries)
            ? (raw.dafaSummaries as StoredDafaSummaryRecord[])
            : [],
        };
      })
      .catch(err => {
        verifiedRepairsPromise = null;
        throw err;
      });
  }
  return verifiedRepairsPromise;
}
