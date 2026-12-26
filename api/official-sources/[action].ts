import {
  checkOfficialNepalLegalSources,
  markOfficialSourcesSeen,
} from '../../src/services/officialSourcesMonitor.js';
import {
  importOfficialPdfToRepo,
  verifyBearerFirebaseUser,
} from '../../src/services/pdfSubmissionServer.js';

async function readJsonBodySafe(req: any, maxBytes = 1024 * 1024): Promise<Record<string, any>> {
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
    const stripped =
      pathname.replace(/^\/api\/official-sources\/?/, '').split('/').filter(Boolean)[0] || '';
    return stripped.toLowerCase();
  } catch {
    return '';
  }
}

export default async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'no-store');
  const method = String(req?.method || 'GET').toUpperCase();
  const action = resolveActionName(req);

  try {
    const authHeader = req?.headers?.authorization || req?.headers?.Authorization;
    const user = await verifyBearerFirebaseUser(
      typeof authHeader === 'string' ? authHeader : undefined
    );
    if (!user.isAdminOrOwner) {
      return res.status(403).json({
        success: false,
        error: 'आधिकारिक स्रोत व्यवस्थापन अनुमति Owner वा Admin लाई मात्र छ।',
      });
    }

    if (action === 'check-new-pdfs' && method === 'GET') {
      const result = await checkOfficialNepalLegalSources();
      return res.status(200).json({ success: true, ...result });
    }

    if (action === 'mark-seen' && method === 'POST') {
      const body = await readJsonBodySafe(req);
      const urls = Array.isArray(body?.urls)
        ? body.urls.map((u: unknown) => String(u || '')).filter(Boolean).slice(0, 500)
        : undefined;
      const out = await markOfficialSourcesSeen(urls);
      return res.status(200).json({ success: true, ...out });
    }

    if (action === 'import-to-repo' && method === 'POST') {
      const body = await readJsonBodySafe(req);
      const result = await importOfficialPdfToRepo({
        reviewer: user,
        sourceUrl: String(body?.sourceUrl || ''),
        folderId: String(body?.folderId || ''),
        folderName: String(body?.folderName || ''),
        subfolderName: body?.subfolderName ? String(body.subfolderName) : '',
        pdfName: String(body?.pdfName || ''),
        submissionType: body?.submissionType === 'new_version' ? 'new_version' : 'new_pdf',
      });
      return res.status(200).json({ success: true, ...result });
    }

    return res.status(404).json({ success: false, error: 'Official sources endpoint फेला परेन।' });
  } catch (err: any) {
    const msg = err?.message || 'आधिकारिक स्रोत API अनुरोध असफल भयो।';
    const isAuth =
      msg.includes('Sign-In') || msg.includes('टोकन') || msg.includes('प्रमाणीकरण') || msg.includes('प्रमाणित');
    return res.status(isAuth ? 401 : action === 'check-new-pdfs' ? 500 : 400).json({
      success: false,
      error: msg,
    });
  }
}
