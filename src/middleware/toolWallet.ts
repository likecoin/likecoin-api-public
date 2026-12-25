import type { RequestHandler } from 'express';
import { ValidationError } from '../util/ValidationError';
import { isValidLikeAddress } from '../util/cosmos';

// Quota lives on the wallet; a login token with only a Liker ID would get a second one.
// A Like wallet must migrate first: a quota doc would make the EVM doc already exist,
// and migration skips copying commissions to an existing EVM doc.
export const requireToolWallet: RequestHandler<any, any, any, any> = (req, _res, next) => {
  const { wallet } = req.user;
  if (!wallet) {
    next(new ValidationError('WALLET_NOT_SET', 403));
  } else if (isValidLikeAddress(wallet)) {
    next(new ValidationError('LIKE_WALLET_NOT_SUPPORTED', 403));
  } else {
    next();
  }
};

export default requireToolWallet;
