import type { RequestHandler } from 'express';
import { ValidationError } from '../util/ValidationError';
import { isValidEVMAddress } from '../util/evm';

// Quota docs are keyed by EVM wallet; a token with only a Liker ID would get a second quota.
// A Like wallet must migrate first: a quota doc would make the EVM doc already exist,
// and migration skips copying commissions to an existing EVM doc.
export const requireEVMWallet: RequestHandler<any, any, any, any> = (req, _res, next) => {
  const { wallet } = req.user;
  if (!wallet) {
    next(new ValidationError('WALLET_NOT_SET', 403));
  } else if (!isValidEVMAddress(wallet)) {
    next(new ValidationError('LIKE_WALLET_NOT_SUPPORTED', 403));
  } else {
    next();
  }
};

export default requireEVMWallet;
