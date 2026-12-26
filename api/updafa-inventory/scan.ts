import { verifyBearerFirebaseUser } from '../../src/services/pdfSubmissionServer.js';
import { scanAllPdfsUpdafaInventory } from '../../src/services/updafaInventoryService.js';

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

export default async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'no-store');
  const method = String(req?.method || 'POST').toUpperCase();
  if (method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }

  try {
    const authHeader = req?.headers?.authorization || req?.headers?.Authorization;
    const caller = await verifyBearerFirebaseUser(
      typeof authHeader === 'string' ? authHeader : undefined
    );
    if (!caller.isAdminOrOwner) {
      return res.status(403).json({
        success: false,
        error: 'उपदफा संख्या स्क्यान गर्ने अनुमति Owner वा Admin लाई मात्र छ।',
      });
    }

    const body = await readJsonBodySafe(req);
    const result = await scanAllPdfsUpdafaInventory({
      targetPdfPath: body?.targetPdfPath ? String(body.targetPdfPath) : undefined,
      targetPdfPaths: Array.isArray(body?.targetPdfPaths)
        ? body.targetPdfPaths.map((x: any) => String(x)).filter(Boolean).slice(0, 300)
        : undefined,
      skipGitHubSync: Boolean(body?.skipGitHubSync),
    });

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (err: any) {
    const msg = err?.message || 'उपदफा संख्या स्क्यान गर्न सकिएन।';
    const isAuth =
      msg.includes('Sign-In') || msg.includes('टोकन') || msg.includes('प्रमाणीकरण') || msg.includes('प्रमाणित');
    return res.status(isAuth ? 401 : 500).json({
      success: false,
      error: msg,
    });
  }
}
