import {
  describe, it, expect, vi, afterEach,
} from 'vitest';
import { z } from 'zod';
import type { Response } from 'express';
import {
  filterNFTBookListingInfo, isBookInLibrary, sanitizeFrom, sendValidatedJSON,
} from '../../src/util/ValidationHelper';
import { ARWEAVE_GATEWAY, BOOK3_HOSTNAME } from '../../src/constant';

function mockRes() {
  const res: any = {};
  res.json = vi.fn(() => res);
  return res as Response & { json: ReturnType<typeof vi.fn> };
}

const schema = z.object({ id: z.string(), count: z.number() });

describe('sendValidatedJSON', () => {
  it('sends data that matches the schema', () => {
    const res = mockRes();
    const data = { id: 'abc', count: 3 };
    sendValidatedJSON(res, schema, data);
    expect(res.json).toHaveBeenCalledWith(data);
  });

  it('strips undeclared keys from the response', () => {
    const res = mockRes();
    sendValidatedJSON(res, schema, { id: 'abc', count: 3, secret: 'leak' } as any);
    expect(res.json).toHaveBeenCalledWith({ id: 'abc', count: 3 });
  });

  it('keeps undeclared keys on .passthrough() schemas', () => {
    const res = mockRes();
    const passthrough = schema.passthrough();
    const data = { id: 'abc', count: 3, extra: 'kept' };
    sendValidatedJSON(res, passthrough, data);
    expect(res.json).toHaveBeenCalledWith(data);
  });

  it('throws RESPONSE_SCHEMA_MISMATCH and does not send when data violates the schema', () => {
    const res = mockRes();
    expect(() => sendValidatedJSON(res, schema, { id: 'abc', count: 'nope' } as any))
      .toThrow(/RESPONSE_SCHEMA_MISMATCH/);
    expect(res.json).not.toHaveBeenCalled();
  });
});

describe('sendValidatedJSON in production', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('enforces the schema in prod too (parses unconditionally, throws on mismatch)', async () => {
    // Re-import with a production-like env to confirm enforcement no longer hinges
    // on TEST_MODE: a response-schema mismatch throws RESPONSE_SCHEMA_MISMATCH in
    // prod, surfacing drift instead of shipping malformed data silently.
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('CI', '');
    const { sendValidatedJSON: prodSend } = await import('../../src/util/ValidationHelper');
    const res = mockRes();
    expect(() => prodSend(res, schema, { id: 'abc', count: 'nope' } as any))
      .toThrow(/RESPONSE_SCHEMA_MISMATCH/);
    expect(res.json).not.toHaveBeenCalled();
  });
});

function bookInfo(prices: any[]) {
  return {
    classId: '0xabc',
    ownerWallet: '0xowner',
    prices,
    isPlusReadingEnabled: true,
    isPreviewEnabled: true,
  } as any;
}

const LISTED = { priceInDecimal: 100, stock: 1, isUnlisted: false };
const UNLISTED = { priceInDecimal: 100, stock: 1, isUnlisted: true };

describe('filterNFTBookListingInfo library and preview masking', () => {
  it('reports borrowing and preview off when no edition is listed', () => {
    const payload = filterNFTBookListingInfo(bookInfo([UNLISTED, UNLISTED]));
    expect(payload.isPlusReadingEnabled).toBe(false);
    expect(payload.isPreviewEnabled).toBe(false);
  });

  it('leaves both on when at least one edition is listed', () => {
    const payload = filterNFTBookListingInfo(bookInfo([UNLISTED, LISTED]));
    expect(payload.isPlusReadingEnabled).toBe(true);
    expect(payload.isPreviewEnabled).toBe(true);
  });

  // Only an author's own unlisting counts. A listing always carries at least one
  // edition (NFTBookPricesSchema.min(1)), so an empty set is a broken doc rather
  // than a book taken off the shelf, and is left as it is.
  it('leaves a book with no editions at all alone', () => {
    const payload = filterNFTBookListingInfo(bookInfo([]));
    expect(payload.isPlusReadingEnabled).toBe(true);
    expect(payload.isPreviewEnabled).toBe(true);
  });

  // The owner reads the stored values: publish.3ook.com seeds its settings form
  // from this payload, so a masked false would be saved back over their opt-in.
  it.each([
    ['every edition is unlisted', bookInfo([UNLISTED])],
    ['the book is not approved for sale', { ...bookInfo([LISTED]), isApprovedForSale: false }],
  ])('keeps the stored values for the owner when %s', (_label, info) => {
    const payload = filterNFTBookListingInfo(info, true);
    expect(payload.isPlusReadingEnabled).toBe(true);
    expect(payload.isPreviewEnabled).toBe(true);
  });

  it('does not turn a stored false into true', () => {
    const info = { ...bookInfo([LISTED]), isPlusReadingEnabled: false, isPreviewEnabled: false };
    const payload = filterNFTBookListingInfo(info);
    expect(payload.isPlusReadingEnabled).toBe(false);
    expect(payload.isPreviewEnabled).toBe(false);
  });

  // `/book approve … reject` and `pending_review` set this; borrowing must stop
  // with purchase, or a rejected book stays readable and earns Plus rev-share.
  it('reports borrowing and preview off when the book is not approved for sale', () => {
    const payload = filterNFTBookListingInfo({ ...bookInfo([LISTED]), isApprovedForSale: false });
    expect(payload.isPlusReadingEnabled).toBe(false);
    expect(payload.isPreviewEnabled).toBe(false);
  });
});

describe('isBookInLibrary', () => {
  it('is false when borrowing is on but every edition is unlisted', () => {
    expect(isBookInLibrary(bookInfo([UNLISTED, UNLISTED]))).toBe(false);
  });

  it('is true when borrowing is on and at least one edition is listed', () => {
    expect(isBookInLibrary(bookInfo([UNLISTED, LISTED]))).toBe(true);
  });

  it('is false when the book is not approved for sale', () => {
    expect(isBookInLibrary({ ...bookInfo([LISTED]), isApprovedForSale: false })).toBe(false);
  });

  it('is false when borrowing is off', () => {
    expect(isBookInLibrary({ ...bookInfo([LISTED]), isPlusReadingEnabled: false })).toBe(false);
  });
});

describe('sanitizeFrom', () => {
  it('keeps a valid Liker ID handle', () => {
    expect(sanitizeFrom('@poonworks')).toBe('@poonworks');
  });

  it('truncates a query string glued on by a link rewriter', () => {
    expect(sanitizeFrom('@poonworks?fbclid=IwVERDUAU')).toBe('@poonworks');
    expect(sanitizeFrom('@poonworks&utm_source=fb')).toBe('@poonworks');
    expect(sanitizeFrom('@poonworks#top')).toBe('@poonworks');
  });

  it('lowercases the handle', () => {
    expect(sanitizeFrom('@PoonWorks')).toBe('@poonworks');
  });

  it('drops an invalid handle', () => {
    expect(sanitizeFrom('@ab')).toBeUndefined();
    expect(sanitizeFrom('@poon works')).toBeUndefined();
    expect(sanitizeFrom('@')).toBeUndefined();
  });

  it('keeps a legacy channel string, truncated', () => {
    expect(sanitizeFrom('liker_land')).toBe('liker_land');
    expect(sanitizeFrom('liker_land?fbclid=abc')).toBe('liker_land');
  });

  it('returns undefined for empty or non-string input', () => {
    expect(sanitizeFrom(undefined)).toBeUndefined();
    expect(sanitizeFrom('')).toBeUndefined();
    expect(sanitizeFrom('?fbclid=abc')).toBeUndefined();
    expect(sanitizeFrom(['@poonworks'])).toBeUndefined();
  });
});

describe('filterNFTBookListingInfo productImageUrl', () => {
  const withThumbnail = (thumbnailURL?: string) => filterNFTBookListingInfo(
    { ...bookInfo([LISTED]), thumbnailUrl: thumbnailURL },
  );

  it('resolves an ar:// thumbnail through the Arweave gateway', () => {
    const payload = withThumbnail('ar://abc');
    expect(payload.productImageUrl).toBe(`${ARWEAVE_GATEWAY}/abc`);
    expect(payload.thumbnailUrl).toBe('ar://abc');
  });

  it('leaves productImageUrl unset without a thumbnail', () => {
    expect(withThumbnail(undefined).productImageUrl).toBeUndefined();
  });

  it('resizes productImageUrl to 300 and 600 px thumbnails', () => {
    const { thumbnails } = withThumbnail('ar://abc');
    const encoded = encodeURIComponent(`${ARWEAVE_GATEWAY}/abc`);
    expect(thumbnails).toEqual({
      small: { url: `https://static.like.co/thumbnail/?url=${encoded}&width=300`, width: 300 },
      medium: { url: `https://static.like.co/thumbnail/?url=${encoded}&width=600`, width: 600 },
    });
  });

  it('leaves thumbnails unset without a thumbnail', () => {
    expect(withThumbnail(undefined).thumbnails).toBeUndefined();
  });
});

describe('filterNFTBookListingInfo datePublished', () => {
  it('passes datePublished through', () => {
    const payload = filterNFTBookListingInfo({ ...bookInfo([LISTED]), datePublished: '2023-07-01' });
    expect(payload.datePublished).toBe('2023-07-01');
  });
});

describe('filterNFTBookListingInfo alternativeHeadline', () => {
  it('passes alternativeHeadline through', () => {
    const payload = filterNFTBookListingInfo({ ...bookInfo([LISTED]), alternativeHeadline: 'A Subtitle' });
    expect(payload.alternativeHeadline).toBe('A Subtitle');
  });
});

describe('filterNFTBookListingInfo canonicalUrl', () => {
  it('links the store page', () => {
    const payload = filterNFTBookListingInfo(bookInfo([LISTED]));
    expect(payload.canonicalUrl).toBe(`https://${BOOK3_HOSTNAME}/store/0xabc`);
  });
});
