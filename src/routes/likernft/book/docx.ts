import { Router } from 'express';
import RateLimit, { ipKeyGenerator } from 'express-rate-limit';

import { TEST_MODE } from '../../../constant';
import { jwtAuth } from '../../../middleware/jwt';
import { requireToolWallet } from '../../../middleware/toolWallet';
import { validateBody } from '../../../middleware/validate';
import { DocxStructureBodySchema } from '../../../util/api/likernft/book/schemas';
import type { DocxStructureBody } from '../../../util/api/likernft/book/schemas';
import {
  getDocxStructureModel,
  suggestDocxStructure,
} from '../../../util/api/likernft/book/docxStructure';
import { withToolOutcomeLog } from '../../../util/api/tools/outcome';
import { withReservedToolQuota } from '../../../util/api/tools/quota';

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
  requireToolWallet,
  docxStructureLimiter,
  validateBody(DocxStructureBodySchema),
  async (req, res, next) => {
    const { wallet } = req.user;
    const { paragraphs, headings } = req.body as DocxStructureBody;
    try {
      res.json(await withToolOutcomeLog(
        {
          event: 'docx_structure', wallet, model: getDocxStructureModel(), paragraphs: paragraphs.length,
        },
        () => withReservedToolQuota(wallet, 'docxParagraphs', paragraphs.length, () => suggestDocxStructure(paragraphs, headings)),
        ({ labels }) => ({ labels: labels.length }),
      ));
    } catch (err) {
      next(err);
    }
  },
);

export default router;
