import RateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { TEST_MODE } from '../constant';

const WINDOW_MS = 60 * 60 * 1000;
// The IP cap is looser than the account cap, since carrier NAT puts many buyers behind one IP.
const ACCOUNT_LIMIT = 20;
const IP_LIMIT = 60;

const createCheckoutLimiter = (
  limit: number,
  options: Partial<Parameters<typeof RateLimit>[0]>,
) => RateLimit({
  windowMs: WINDOW_MS,
  max: TEST_MODE ? Number.MAX_SAFE_INTEGER : limit,
  message: { message: 'TOO_MANY_CHECKOUTS' },
  ...options,
});

// A wallet token issued before registration has no user claim, so fall back to the wallet.
const getAccountKey = (req): string | undefined => req.user?.user || req.user?.wallet;

const accountLimiter = createCheckoutLimiter(ACCOUNT_LIMIT, {
  skip: (req) => !getAccountKey(req),
  keyGenerator: (req) => getAccountKey(req) as string,
});

const ipLimiter = createCheckoutLimiter(IP_LIMIT, {
  keyGenerator: (req) => ipKeyGenerator(req.headers['x-real-ip'] as string || req.ip || ''),
});

// Mount after the JWT middleware, so a logged-in caller is also limited per account.
const checkoutRateLimit = [accountLimiter, ipLimiter];

export default checkoutRateLimit;
