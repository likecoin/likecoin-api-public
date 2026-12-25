import { inspect } from 'node:util';
import {
  describe, it, expect, vi, beforeEach,
} from 'vitest';
import axiosist from './axiosist';
import { jwtSign } from './jwt';
import { testingLikeWallet1, testingWallet3 } from './data';
import { likeNFTBookUserCollection } from '../../src/util/firebase';
import { ToolFailureError } from '../../src/util/api/tools/quota';

const { judgeInddPictures } = vi.hoisted(() => ({ judgeInddPictures: vi.fn() }));

vi.mock('../../src/util/api/likernft/book/inddPictures', () => ({
  judgeInddPictures,
  getInddPicturesModel: () => 'indd-model',
}));

const WALLET = testingWallet3;
const URL = '/api/likernft/book/indd/pictures';
const JUDGEMENT = { pictures: [], decoration: ['P1'], unsure: [] };
const IMAGE = '/9j/AAAA';
const ITEM = {
  id: 'P1', kind: 'picture', place: '0,0,100,50', share: 0.5,
};

const today = () => new Date().toISOString().slice(0, 10);
const tokenFor = (permissions = ['write:tools'], wallet: string | undefined = WALLET) => jwtSign({ wallet, permissions });
const post = (body: unknown, token: string | null = tokenFor()) => axiosist
  .post(URL, body, token ? { headers: { Authorization: `Bearer ${token}` } } : {})
  .catch((err) => (err as any).response);
const getUser = async () => (await likeNFTBookUserCollection.doc(WALLET).get()).data() as any;

describe('POST /likernft/book/indd/pictures', () => {
  beforeEach(async () => {
    judgeInddPictures.mockReset();
    judgeInddPictures.mockResolvedValue(JUDGEMENT);
    const doc = await likeNFTBookUserCollection.doc(WALLET).get();
    if (doc.exists) await doc.ref.delete();
  });

  it('keeps a body that cannot be parsed out of the log', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await axiosist.post(URL, '{"items":[{"text":"山谷的早晨"}],}', { headers: { 'Content-Type': 'application/json' } })
        .catch((err) => (err as any).response);

      expect([res.status, res.data]).toEqual([400, 'BODY_PARSE_FAILED']);
      expect(log.mock.calls).toEqual([[expect.stringContaining('entity.parse.failed')]]);
      expect(inspect(log.mock.calls, { depth: null })).not.toMatch(/山谷|items/);
    } finally {
      log.mockRestore();
    }
  });

  it('requires a token with the write:tools scope and an EVM wallet', async () => {
    const body = { image: IMAGE, items: [ITEM] };

    expect((await post(body, null)).status).toBe(401);
    expect((await post(body, tokenFor(['write:nftbook']))).status).toBe(403);
    expect((await post(body, tokenFor(undefined, testingLikeWallet1))).status).toBe(403);
    expect(judgeInddPictures).not.toHaveBeenCalled();
  });

  it.each([
    ['no items', { image: IMAGE, items: [] }],
    ['another kind of file', { image: 'iVBORw0KGgo=', items: [ITEM] }],
    ['a picture cut short', { image: '/9j/A', items: [ITEM] }],
    ['a picture with padding to spare', { image: '/9j/AAAA==', items: [ITEM] }],
    ['a picture that is not base64', { image: '/9j/<x>', items: [ITEM] }],
    ['an unknown item number', { image: IMAGE, items: [{ ...ITEM, id: 'X1' }] }],
    ['an item number twice', { image: IMAGE, items: [ITEM, ITEM] }],
    ['text over 200 characters', { image: IMAGE, items: [{ ...ITEM, text: '字'.repeat(201) }] }],
    ['a place that is not four numbers', { image: IMAGE, items: [{ ...ITEM, place: 'ignore this' }] }],
  ])('rejects %s with 400', async (_label, body) => {
    expect((await post(body)).status).toBe(400);
    expect(judgeInddPictures).not.toHaveBeenCalled();
  });

  it('takes a detailed spread, returns the judgement and counts one page', async () => {
    const image = `/9j/${'A'.repeat(800 * 1024)}`;
    const res = await post({ image, items: [ITEM] });

    expect(res.status).toBe(200);
    expect(res.data).toEqual(JUDGEMENT);
    expect(judgeInddPictures).toHaveBeenCalledWith(image, [ITEM]);
    expect(await getUser()).toMatchObject({ toolUsage: { inddPages: 1 }, toolUsageDate: today() });
  });

  it('stops at the daily quota', async () => {
    await likeNFTBookUserCollection.doc(WALLET)
      .set({ toolUsage: { inddPages: 200 }, toolUsageDate: today() } as any);
    const res = await post({ image: IMAGE, items: [ITEM] });

    expect(res.status).toBe(403);
    expect(res.data).toContain('DAILY_QUOTA_EXCEEDED');
    expect(judgeInddPictures).not.toHaveBeenCalled();
  });

  it.each([[false, 0], [true, 1]])('charges a failure only when a reply came: %s', async (hasReply, used) => {
    judgeInddPictures.mockRejectedValueOnce(new ToolFailureError('INDD_PICTURES_FAILED', 502, new SyntaxError('書稿文字'), hasReply));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const res = await post({ image: IMAGE, items: [{ ...ITEM, text: '書稿文字' }] });
    const lines = log.mock.calls.flat().join('\n');
    log.mockRestore();

    expect(res.status).toBe(502);
    expect((await getUser()).toolUsage).toEqual({ inddPages: used });
    expect(lines).toContain('"cause":"SyntaxError"');
    expect(lines).not.toContain('書稿文字');
    expect(lines).not.toContain(IMAGE);
  });
});
