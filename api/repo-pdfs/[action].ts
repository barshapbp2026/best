import {
  dismissGitHubDiffAlert,
  modifyRepoPdf,
  readRepoLiveState,
  removeRepoPdf,
  saveActiveGitHubRepoConfig,
  saveCustomLegalRowsForPdf,
  scanGitHubRepoPdfDiffs,
  syncGitHubPdfToPortal,
  verifyBearerFirebaseUser,
} from '../../src/services/pdfSubmissionServer.js';
import { resolveGitHubToken } from '../../src/services/githubAuthHelper.js';

async function readJsonBodySafe(req: any, maxBytes = 6 * 1024 * 1024): Promise<Record<string, any>> {
  if (req?.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body as Record<string, any>;
  }
  if (typeof req?.body === 'string' && req.body.trim()) {
    return JSON.parse(req.body);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error('Request payload too large');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function resolveActionName(req: any): string {
  const fromQuery = String(req?.query?.action || '').trim();
  if (fromQuery) return fromQuery.toLowerCase();
  try {
    const pathname = new URL(String(req?.url || ''), 'http://localhost').pathname;
    const stripped = pathname.replace(/^\/api\/repo-pdfs\/?/, '').split('/').filter(Boolean)[0] || '';
    return stripped.toLowerCase();
  } catch {
    return '';
  }
}

function resolveStatusCode(msg: string, fallbackStatus = 400): number {
  if (msg.includes('Sign-In') || msg.includes('टोकन') || msg.includes('प्रमाणीकरण') || msg.includes('प्रमाणित')) {
    return 401;
  }
  return fallbackStatus;
}

export default async function handler(req: any, res: any) {
  const method = String(req?.method || 'GET').toUpperCase();
  const action = resolveActionName(req);

  try {
    if (action === 'state' && method === 'GET') {
      res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=600');
      try {
        const state = await readRepoLiveState();
        const gh = resolveGitHubToken();
        return res.status(200).json({
          success: true,
          ...state,
          githubAuth: {
            hasToken: Boolean(gh.token),
            sourceVar: gh.sourceVar,
            tokenType: gh.tokenType,
          },
        });
      } catch (e: any) {
        return res.status(200).json({
          success: true,
          approvedUploads: [],
          removedPaths: [],
          customRows: [],
          err: e?.message,
        });
      }
    }

    res.setHeader('Cache-Control', 'no-store');
    const authHeader = req?.headers?.authorization || req?.headers?.Authorization;
    const reviewer = await verifyBearerFirebaseUser(
      typeof authHeader === 'string' ? authHeader : undefined
    );

    if (action === 'scan-github' && method === 'GET') {
      if (!reviewer.isAdminOrOwner) {
        return res.status(403).json({
          success: false,
          error: 'GitHub रिपो स्क्यान गर्ने अधिकार Owner वा Admin लाई मात्र छ।',
        });
      }
      const result = await scanGitHubRepoPdfDiffs();
      return res.status(200).json({ success: true, ...result });
    }

    if (action === 'github-config' && method === 'POST') {
      if (!reviewer.isAdminOrOwner) {
        return res.status(403).json({
          success: false,
          error: 'GitHub रिपो सेटिङ परिवर्तन गर्ने अधिकार Owner वा Admin लाई मात्र छ।',
        });
      }
      const body = await readJsonBodySafe(req, 512 * 1024);
      const saved = await saveActiveGitHubRepoConfig({
        reviewer,
        repo: String(body?.repo || ''),
        branch: body?.branch ? String(body.branch) : 'main',
      });
      const scanResult = await scanGitHubRepoPdfDiffs();
      return res.status(200).json({
        success: true,
        messageNe: saved.messageNe,
        ...scanResult,
      });
    }

    if (action === 'sync-github' && method === 'POST') {
      if (!reviewer.isAdminOrOwner) {
        return res.status(403).json({
          success: false,
          error: 'GitHub PDF सिंक गर्ने अधिकार Owner वा Admin लाई मात्र छ।',
        });
      }
      const body = await readJsonBodySafe(req, 2 * 1024 * 1024);
      const items = Array.isArray(body?.items) ? body.items.slice(0, 100) : null;
      if (items && items.length > 0) {
        const results = [];
        for (const it of items) {
          const r = await syncGitHubPdfToPortal({
            reviewer,
            githubPath: String(it?.path || it?.githubPath || ''),
            sha: String(it?.sha || ''),
            size: Number(it?.size || 0),
            folderId: it?.folderId ? String(it.folderId) : undefined,
            folderName: it?.folderName ? String(it.folderName) : undefined,
            subfolderName: it?.subfolderName !== undefined ? String(it.subfolderName) : undefined,
            pdfName: it?.filename || it?.pdfName ? String(it.filename || it.pdfName) : undefined,
          });
          results.push(r.approvedEntry);
        }
        return res.status(200).json({
          success: true,
          approvedEntries: results,
          messageNe: `${results.length} वटा GitHub PDF सफलतापूर्वक पोर्टलमा जोडिए!`,
        });
      }

      const result = await syncGitHubPdfToPortal({
        reviewer,
        githubPath: String(body?.githubPath || ''),
        sha: String(body?.sha || ''),
        size: Number(body?.size || 0),
        folderId: body?.folderId ? String(body.folderId) : undefined,
        folderName: body?.folderName ? String(body.folderName) : undefined,
        subfolderName: body?.subfolderName !== undefined ? String(body.subfolderName) : undefined,
        pdfName: body?.pdfName ? String(body.pdfName) : undefined,
      });
      return res.status(200).json({ success: true, ...result });
    }

    if (action === 'dismiss-github-diff' && method === 'POST') {
      if (!reviewer.isAdminOrOwner) {
        return res.status(403).json({
          success: false,
          error: 'GitHub अलर्ट बन्द गर्ने अधिकार Owner वा Admin लाई मात्र छ।',
        });
      }
      const body = await readJsonBodySafe(req, 512 * 1024);
      const result = await dismissGitHubDiffAlert({
        reviewer,
        githubPath: String(body?.githubPath || ''),
        sha: body?.sha ? String(body.sha) : undefined,
      });
      return res.status(200).json({ success: true, ...result });
    }

    if (action === 'modify' && method === 'POST') {
      if (!reviewer.isAdminOrOwner) {
        return res.status(403).json({
          success: false,
          error: 'PDF परिमार्जन गर्ने अधिकार Owner वा Admin लाई मात्र छ।',
        });
      }
      const body = await readJsonBodySafe(req, 512 * 1024);
      const result = await modifyRepoPdf({
        reviewer,
        currentPath: String(body?.currentPath || ''),
        folderId: String(body?.folderId || ''),
        folderName: String(body?.folderName || ''),
        subfolderName: body?.subfolderName ? String(body.subfolderName) : '',
        pdfName: String(body?.pdfName || ''),
        submissionType: body?.submissionType === 'new_version' ? 'new_version' : 'new_pdf',
        amendmentLabel: body?.amendmentLabel ? String(body.amendmentLabel) : undefined,
        issueDateBs: body?.issueDateBs ? String(body.issueDateBs) : undefined,
      });
      return res.status(200).json({ success: true, ...result });
    }

    if (action === 'remove' && method === 'POST') {
      if (!reviewer.isOwner) {
        return res.status(403).json({
          success: false,
          error: 'PDF हटाउने अधिकार स्थायी Owner लाई मात्र छ।',
        });
      }
      const body = await readJsonBodySafe(req, 512 * 1024);
      const result = await removeRepoPdf({
        reviewer,
        pdfPath: String(body?.pdfPath || ''),
        sha: body?.sha ? String(body.sha) : undefined,
      });
      return res.status(200).json({ success: true, ...result });
    }

    if (action === 'save-rows' && method === 'POST') {
      if (!reviewer.isAdminOrOwner) {
        return res.status(403).json({
          success: false,
          error: '१०-स्तम्भ डेटा सेभ गर्ने अधिकार Owner वा Admin लाई मात्र छ।',
        });
      }
      const body = await readJsonBodySafe(req, 6 * 1024 * 1024);
      const result = await saveCustomLegalRowsForPdf({
        reviewer,
        pdfPath: String(body?.pdfPath || ''),
        pdfName: String(body?.pdfName || ''),
        folderId: String(body?.folderId || ''),
        folderName: String(body?.folderName || ''),
        subfolderName: body?.subfolderName ? String(body.subfolderName) : '',
        mode: body?.mode === 'append' ? 'append' : 'replace',
        rawRows: Array.isArray(body?.rows) ? body.rows : [],
      });
      return res.status(200).json({ success: true, ...result });
    }

    return res.status(404).json({ success: false, error: 'Repo PDF API endpoint फेला परेन।' });
  } catch (err: any) {
    const msg = err?.message || 'Repo PDF API अनुरोध असफल भयो।';
    return res.status(resolveStatusCode(msg, action === 'scan-github' ? 500 : 400)).json({
      success: false,
      error: msg,
    });
  }
}
