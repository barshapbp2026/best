import fs from 'fs';
import {
  listServerStagingQueue,
  readApprovedUploadsManifest,
  resolveStagedPdfBuffer,
  resolveStagedScreenshotBuffer,
  reviewPdfSubmissionOnServer,
  stageUserUploadedPdf,
  verifyBearerFirebaseUser,
} from '../../src/services/pdfSubmissionServer.js';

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
      throw new Error('अपलोड साइज सीमा नाघ्यो। कृपया सानो फाइल (<= 4 MB) वा सिधै GitHub सिंक प्रयोग गर्नुहोस्।');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function resolveSlugSegments(req: any): string[] {
  const qSlug = req?.query?.slug;
  if (Array.isArray(qSlug) && qSlug.length > 0) {
    return qSlug.map((s: any) => String(s || '').trim()).filter(Boolean);
  }
  if (typeof qSlug === 'string' && qSlug.trim()) {
    return qSlug.split('/').map(s => s.trim()).filter(Boolean);
  }
  try {
    const pathname = new URL(String(req?.url || ''), 'http://localhost').pathname;
    return pathname
      .replace(/^\/api\/pdf-submissions\/?/, '')
      .split('/')
      .map(s => decodeURIComponent(s.trim()))
      .filter(Boolean);
  } catch {
    return [];
  }
}

export default async function handler(req: any, res: any) {
  const method = String(req?.method || 'GET').toUpperCase();
  const segments = resolveSlugSegments(req);
  const action = (segments[0] || '').toLowerCase();
  const targetId = segments[1] || '';

  try {
    if (action === 'approved' && method === 'GET') {
      res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=600');
      try {
        const items = await readApprovedUploadsManifest();
        return res.status(200).json({ success: true, items });
      } catch {
        return res.status(200).json({ success: true, items: [] });
      }
    }

    res.setHeader('Cache-Control', 'no-store');
    const authHeader = req?.headers?.authorization || req?.headers?.Authorization;
    const user = await verifyBearerFirebaseUser(
      typeof authHeader === 'string' ? authHeader : undefined
    );

    if (action === 'pending-queue' && method === 'GET') {
      const all = await listServerStagingQueue();
      const visible = user.isAdminOrOwner
        ? all
        : all.filter(item => item.submittedByUid === user.uid || item.status === 'approved');
      return res.status(200).json({ success: true, items: visible });
    }

    if (action === 'staging-file' && targetId && method === 'GET') {
      const all = await listServerStagingQueue();
      const queueItem = all.find(r => r.stagingId === targetId);
      if (!user.isAdminOrOwner && queueItem?.submittedByUid !== user.uid) {
        return res.status(403).json({ success: false, error: 'यो फाइल हेर्ने अनुमति छैन।' });
      }
      const staged = await resolveStagedPdfBuffer(targetId);
      const pdfBuf = staged.buffer || (staged.filePath ? fs.readFileSync(staged.filePath) : null);
      if (!pdfBuf || pdfBuf.length === 0) {
        return res.status(404).json({ success: false, error: 'प्रतीक्षारत PDF फाइल फेला परेन।' });
      }
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.setHeader('Content-Length', String(pdfBuf.byteLength));
      return res.status(200).send(pdfBuf);
    }

    if (action === 'screenshot' && targetId && method === 'GET') {
      const all = await listServerStagingQueue();
      const queueItem = all.find(r => r.stagingId === targetId);
      if (!user.isAdminOrOwner && queueItem?.submittedByUid !== user.uid) {
        return res.status(403).json({ success: false, error: 'यो स्क्रिनशट हेर्ने अनुमति छैन।' });
      }
      const shot = await resolveStagedScreenshotBuffer(targetId);
      const shotBuf = shot.buffer || (shot.filePath ? fs.readFileSync(shot.filePath) : null);
      if (!shotBuf || shotBuf.length === 0) {
        return res.status(404).json({ success: false, error: 'हेडिङ स्क्रिनशट फेला परेन।' });
      }
      res.setHeader('Content-Type', shot.mime);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.setHeader('Content-Length', String(shotBuf.byteLength));
      return res.status(200).send(shotBuf);
    }

    if (action === 'upload' && method === 'POST') {
      const body = await readJsonBodySafe(req, 6 * 1024 * 1024);
      const { record } = await stageUserUploadedPdf({
        user,
        folderId: String(body?.folderId || ''),
        folderName: String(body?.folderName || ''),
        subfolderName: body?.subfolderName ? String(body.subfolderName) : '',
        pdfName: String(body?.pdfName || ''),
        submissionType: body?.submissionType === 'new_version' ? 'new_version' : 'new_pdf',
        base64Pdf: String(body?.base64Pdf || ''),
        headingScreenshotBase64: String(body?.headingScreenshotBase64 || ''),
      });
      return res.status(200).json({ success: true, record });
    }

    if (action === 'review' && method === 'POST') {
      if (!user.isAdminOrOwner) {
        return res.status(403).json({
          success: false,
          error: 'स्वीकृत वा अस्वीकृत गर्ने अधिकार Owner वा Admin लाई मात्र छ।',
        });
      }
      const body = await readJsonBodySafe(req, 1024 * 1024);
      const result = await reviewPdfSubmissionOnServer({
        reviewer: user,
        submissionId: String(body?.submissionId || ''),
        stagingId: String(body?.stagingId || ''),
        action: body?.action === 'reject' ? 'reject' : 'approve',
        submissionType: body?.submissionType === 'new_version' ? 'new_version' : 'new_pdf',
        folderId: String(body?.folderId || ''),
        folderName: String(body?.folderName || ''),
        subfolderName: body?.subfolderName ? String(body.subfolderName) : '',
        pdfName: String(body?.pdfName || ''),
        reviewNote: body?.reviewNote ? String(body.reviewNote) : '',
        fallbackRecord: body?.fallbackRecord,
      });
      return res.status(200).json({ success: true, ...result });
    }

    return res.status(404).json({ success: false, error: 'PDF submission endpoint फेला परेन।' });
  } catch (err: any) {
    const msg = err?.message || 'PDF submission अनुरोध असफल भयो।';
    const isAuth =
      msg.includes('Sign-In') || msg.includes('टोकन') || msg.includes('प्रमाणीकरण') || msg.includes('प्रमाणित');
    const status = isAuth ? 401 : action === 'staging-file' || action === 'screenshot' ? 404 : 400;
    return res.status(status).json({
      success: false,
      error: msg,
    });
  }
}
