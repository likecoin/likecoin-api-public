import { Router } from 'express';
import RateLimit, { ipKeyGenerator } from 'express-rate-limit';

import { TEST_MODE } from '../../../constant';
import { jwtAuth } from '../../../middleware/jwt';
import { requireToolWallet } from '../../../middleware/toolWallet';
import { validateBody } from '../../../middleware/validate';
import { getInddPicturesModel, judgeInddPictures } from '../../../util/api/likernft/book/inddPictures';
import { InddPicturesBodySchema } from '../../../util/api/likernft/book/schemas';
import type { InddPicturesBody } from '../../../util/api/likernft/book/schemas';
import { withToolOutcomeLog } from '../../../util/api/tools/outcome';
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
    try {
      res.json(await withToolOutcomeLog(
        {
          event: 'indd_pictures', wallet, model: getInddPicturesModel(), items: items.length,
        },
        () => withReservedToolQuota(wallet, 'inddPages', 1, () => judgeInddPictures(image, items)),
        ({ pictures }) => ({ pictures: pictures.length }),
      ));
    } catch (err) {
      next(err);
    }
  },
);

export default router;
