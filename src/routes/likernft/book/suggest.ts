import { Router, type Request } from 'express';
import type { ParamsDictionary } from 'express-serve-static-core';
import RateLimit, { ipKeyGenerator } from 'express-rate-limit';

import { TEST_MODE } from '../../../constant';
import { jwtAuth } from '../../../middleware/jwt';
import { validateBody, validateQuery } from '../../../middleware/validate';
import { searchBookPeople } from '../../../util/api/likernft/book/people';
import {
  BookMetadataSuggestBodySchema,
  BookPeopleSuggestQuerySchema,
  type BookPeopleSuggestQuery,
} from '../../../util/api/likernft/book/schemas';
import { suggestBookMetadata } from '../../../util/api/likernft/book/suggest';

const router = Router();

// Per-user limit: suggestions call a paid LLM API, so cap farming attempts.
const suggestLimiter = RateLimit({
  windowMs: 60 * 1000,
  max: TEST_MODE ? Number.MAX_SAFE_INTEGER : 10,
  keyGenerator: (req) => req.user?.wallet || req.user?.user || ipKeyGenerator(req.ip || ''),
});

router.post(
  '/suggest',
  jwtAuth('write:nftbook'),
  suggestLimiter,
  validateBody(BookMetadataSuggestBodySchema),
  async (req, res, next) => {
    try {
      const result = await suggestBookMetadata(req.body);
      res.json(result);
    } catch (err) {
      next(err);
    }
  },
);

// Authors and publishers of existing listings, for the publish form to offer
// while a name is typed. Authenticated only to keep it off the open web.
router.get(
  '/people',
  jwtAuth('write:nftbook'),
  validateQuery(BookPeopleSuggestQuerySchema),
  async (
    req: Request<ParamsDictionary, unknown, unknown, BookPeopleSuggestQuery>,
    res,
    next,
  ) => {
    try {
      const list = await searchBookPeople(req.query);
      res.json({ list });
    } catch (err) {
      next(err);
    }
  },
);

export default router;
