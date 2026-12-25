import { Router } from 'express';
import RateLimit, { ipKeyGenerator } from 'express-rate-limit';

import { TEST_MODE } from '../../../constant';
import { jwtAuth } from '../../../middleware/jwt';
import { requireToolWallet } from '../../../middleware/toolWallet';
import { validateBody } from '../../../middleware/validate';
import { getInddPicturesModel, judgeInddPictures } from '../../../util/api/likernft/book/inddPictures';
import { InddPicturesBodySchema } from '../../../util/api/likernft/book/schemas';
import type { InddPicturesBody } from '../../../util/api/likernft/book/schemas';
import { withReservedToolQuota } from '../../../util/api/tools/quota';

const router = Router();

// A request is one page, and a book has up to 40 of them, sent a few at a time.
const inddPicturesLimiter = RateLimit({
  windowMs: 60 * 1000,
  max: TEST_MODE ? Number.MAX_SAFE_INTEGER : 60,
  keyGenerator: (req) => req.user?.wallet || ipKeyGenerator(req.ip || ''),
});

router.post(
  '/pictures',
  jwtAuth('write:tools'),
  requireToolWallet,
  inddPicturesLimiter,
  validateBody(InddPicturesBodySchema),
  async (req, res, next) => {
    const { wallet } = req.user;
    const { image, items } = req.body as InddPicturesBody;
    const startTime = Date.now();
    // Never log the page, its text or error messages: a JSON SyntaxError quotes the model reply.
    const logOutcome = (outcome: Record<string, unknown>) => {
      // eslint-disable-next-line no-console
      console.log(JSON.stringify({
        event: 'indd_pictures',
        wallet,
        model: getInddPicturesModel(),
        items: items.length,
        durationMs: Date.now() - startTime,
        ...outcome,
      }));
    };
    try {
      const result = await withReservedToolQuota(
        wallet,
        'inddPages',
        1,
        () => judgeInddPictures(image, items),
      );
      logOutcome({ status: 200, pictures: result.pictures.length });
      res.json(result);
    } catch (err) {
      const { status = 500, name, cause } = err as {
        status?: number; name?: string; cause?: Error;
      };
      logOutcome({ status, error: name, cause: cause?.name });
      next(err);
    }
  },
);

export default router;
