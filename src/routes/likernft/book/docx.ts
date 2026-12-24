import { Router } from 'express';
import RateLimit, { ipKeyGenerator } from 'express-rate-limit';

import { TEST_MODE } from '../../../constant';
import { jwtAuth } from '../../../middleware/jwt';
import { validateBody } from '../../../middleware/validate';
import { DocxStructureBodySchema } from '../../../util/api/likernft/book/schemas';
import type { DocxStructureBody } from '../../../util/api/likernft/book/schemas';
import {
  getDocxStructureModel,
  suggestDocxStructure,
} from '../../../util/api/likernft/book/docxStructure';
import { withReservedToolQuota } from '../../../util/api/tools/quota';
import { ValidationError } from '../../../util/ValidationError';
import { isValidLikeAddress } from '../../../util/cosmos';

const router = Router();

// The daily quota bounds total spend; this stops one wallet from bursting through it.
const docxStructureLimiter = RateLimit({
  windowMs: 60 * 1000,
  max: TEST_MODE ? Number.MAX_SAFE_INTEGER : 10,
  keyGenerator: (req) => req.user?.wallet || ipKeyGenerator(req.ip || ''),
});

router.post(
  '/structure',
  jwtAuth('write:tools'),
  // Quota lives on the wallet; a login token with only a Liker ID would get a second one.
  // A Like wallet must migrate first: a quota doc would make the EVM doc already exist,
  // and migration skips copying commissions to an existing EVM doc.
  (req, _res, next) => {
    const { wallet } = req.user;
    if (!wallet) {
      next(new ValidationError('WALLET_NOT_SET', 403));
    } else if (isValidLikeAddress(wallet)) {
      next(new ValidationError('LIKE_WALLET_NOT_SUPPORTED', 403));
    } else {
      next();
    }
  },
  docxStructureLimiter,
  validateBody(DocxStructureBodySchema),
  async (req, res, next) => {
    const { wallet } = req.user;
    const { paragraphs, headings } = req.body as DocxStructureBody;
    const startTime = Date.now();
    // Never log paragraph text or error messages: a JSON SyntaxError quotes the model reply.
    const logOutcome = (outcome: Record<string, unknown>) => {
      // eslint-disable-next-line no-console
      console.log(JSON.stringify({
        event: 'docx_structure',
        wallet,
        model: getDocxStructureModel(),
        paragraphs: paragraphs.length,
        durationMs: Date.now() - startTime,
        ...outcome,
      }));
    };
    try {
      const result = await withReservedToolQuota(
        wallet,
        'docxParagraphs',
        paragraphs.length,
        () => suggestDocxStructure(paragraphs, headings),
      );
      logOutcome({ status: 200, labels: result.labels.length });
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
