import { randomBytes } from 'crypto';
import { Router } from 'express';
import type { RequestHandler } from 'express';
import RateLimit, { ipKeyGenerator } from 'express-rate-limit';

import { TEST_MODE } from '../../../constant';
import { jwtAuth } from '../../../middleware/jwt';
import { requireToolWallet } from '../../../middleware/toolWallet';
import { validateBody } from '../../../middleware/validate';
import {
  completeDocxReview,
  createDocxReview,
  openDocxReviewFile,
} from '../../../util/api/likernft/book/docxReview';
import { DocxReviewBodySchema, DocxReviewLinkBodySchema } from '../../../util/api/likernft/book/schemas';
import type { DocxReviewBody } from '../../../util/api/likernft/book/schemas';
import { withReservedToolQuota } from '../../../util/api/tools/quota';
import { isDocxReviewEnabled } from '../../../util/gcloudStorage';
import { ValidationError } from '../../../util/ValidationError';

const router = Router();

const limiterOf = (max: number) => RateLimit({
  windowMs: 60 * 1000,
  max: TEST_MODE ? Number.MAX_SAFE_INTEGER : max,
  keyGenerator: (req) => req.user?.wallet || ipKeyGenerator(req.ip || ''),
});

// Lets the page offer the check only where there is a bucket to take the files.
router.get('/', (_req, res) => {
  res.set('Cache-Control', 'no-store').json({ isEnabled: isDocxReviewEnabled() });
});

// Every answer here is about an unpublished manuscript, or holds a link to one.
router.use((_req, res, next) => {
  res.set({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow',
  });
  next(isDocxReviewEnabled() ? undefined : new ValidationError('DOCX_REVIEW_NOT_CONFIGURED', 501));
});

// Never the title, the names of the files, the request, the email address or a URL.
function logEvent(event: string, data: Record<string, unknown>) {
  // eslint-disable-next-line no-console
  console.log(JSON.stringify({ event, ...data }));
}

router.post(
  '/',
  jwtAuth('write:tools'),
  requireToolWallet,
  limiterOf(5),
  validateBody(DocxReviewBodySchema),
  async (req, res, next) => {
    try {
      const { wallet } = req.user;
      const body = req.body as DocxReviewBody;
      const result = await withReservedToolQuota(
        wallet,
        'docxReviews',
        1,
        () => createDocxReview(wallet, body, req.get('origin')),
      );
      logEvent('docx_review_create', { id: result.id, wallet, files: body.files.length });
      res.json(result);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  '/:id/complete',
  jwtAuth('write:tools'),
  requireToolWallet,
  limiterOf(10),
  async (req, res, next) => {
    try {
      const { wallet } = req.user;
      const result = await completeDocxReview(wallet, req.params.id as string);
      logEvent('docx_review_complete', { id: result.id, wallet });
      res.json(result);
    } catch (err) {
      next(err);
    }
  },
);

const isFileIndex: RequestHandler<any> = (req, _res, next) => {
  next(/^\d{1,3}$/.test(req.params.index) ? undefined : new ValidationError('DOCX_REVIEW_LINK_INVALID', 404));
};

// The token stands after the hash of the emailed link, which browsers never send:
// this page takes it from there and asks for the file in a request body, which is not logged.
const PAGE_SCRIPT = `
const say = (text) => { document.getElementById('state').textContent = text; };
fetch(location.pathname.replace(/\\/$/, '') + '/link', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ token: location.hash.slice(1) }),
}).then(async (res) => {
  if (res.status === 410) return say('檔案已過保存期，並已刪除。');
  if (res.status === 429) return say('開啟次數太多，請稍後再試。');
  if (res.status === 400 || res.status === 404) return say('連結無效或已撤銷。');
  if (!res.ok) throw new Error();
  const { url } = await res.json();
  say('下載已開始。如要再次下載，請重新整理本頁。');
  location.href = url;
}).catch(() => say('暫時未能下載，請重新整理本頁再試。'));
`;

router.get('/:id/files/:index', isFileIndex, (_req, res) => {
  const nonce = randomBytes(16).toString('base64');
  res.set({
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    'X-Content-Type-Options': 'nosniff',
  });
  res.type('html').send(`<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>下載檔案</title></head><body><p id="state" role="status">正在準備檔案……</p><script nonce="${nonce}">${PAGE_SCRIPT}</script></body></html>`);
});

router.post(
  '/:id/files/:index/link',
  isFileIndex,
  limiterOf(60),
  validateBody(DocxReviewLinkBodySchema),
  async (req, res, next) => {
    try {
      const id = req.params.id as string;
      const index = Number(req.params.index);
      const result = await openDocxReviewFile(id, index, req.body.token);
      logEvent('docx_review_download', { id, index });
      res.json(result);
    } catch (err) {
      next(err);
    }
  },
);

export default router;
