import {
  describe, it, expect, vi, beforeEach,
} from 'vitest';
import axiosist from './axiosist';
import { jwtSign } from './jwt';
import { testingLikeWallet1, testingWallet3 } from './data';
import { likeNFTBookUserCollection } from '../../src/util/firebase';
import { ToolFailureError } from '../../src/util/api/tools/quota';

const { suggestDocxStructure } = vi.hoisted(() => ({ suggestDocxStructure: vi.fn() }));

vi.mock('../../src/util/api/likernft/book/docxStructure', () => ({
  suggestDocxStructure,
  getDocxStructureModel: () => 'docx-model',
}));

const WALLET = testingWallet3;
const URL = '/api/likernft/book/docx/structure';
const LABELS = { labels: [{ index: 0, role: 'h1', reason: '第一章' }] };

const today = () => new Date().toISOString().slice(0, 10);
const yesterday = () => new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

const paragraphs = (count: number, text = '內文') => Array.from({ length: count }, (_, index) => ({
  index,
  text,
  styleName: 'Normal',
  headingLevel: 0,
  fontSizePt: 12,
  bold: false,
  centered: false,
  pageBreakBefore: false,
  inTable: false,
  hasImage: false,
}));

const tokenFor = (permissions = ['write:tools']) => jwtSign({ wallet: WALLET, permissions });

const post = (body: unknown, token: string | null = tokenFor()) => axiosist
  .post(URL, body, token ? { headers: { Authorization: `Bearer ${token}` } } : {})
  .catch((err) => (err as any).response);

const seedUser = (data: Record<string, unknown>) => likeNFTBookUserCollection
  .doc(WALLET).set(data as any);

const getUser = async () => (await likeNFTBookUserCollection.doc(WALLET).get()).data() as any;

describe('POST /likernft/book/docx/structure', () => {
  beforeEach(async () => {
    suggestDocxStructure.mockReset();
    suggestDocxStructure.mockResolvedValue(LABELS);
    const doc = await likeNFTBookUserCollection.doc(WALLET).get();
    if (doc.exists) await doc.ref.delete();
  });

  it('requires a token', async () => {
    const res = await post({ paragraphs: paragraphs(1) }, null);

    expect(res.status).toBe(401);
  });

  it('requires the write:tools scope', async () => {
    const res = await post({ paragraphs: paragraphs(1) }, tokenFor(['write:iscn', 'write:nftbook']));

    expect(res.status).toBe(403);
    expect(suggestDocxStructure).not.toHaveBeenCalled();
  });

  it.each([
    ['more than 450 paragraphs', { paragraphs: paragraphs(451) }],
    ['no paragraphs', { paragraphs: [] }],
    ['text over 80 characters', { paragraphs: paragraphs(1, '字'.repeat(81)) }],
    ['a negative index', { paragraphs: [{ ...paragraphs(1)[0], index: -1 }] }],
    ['a fractional index', { paragraphs: [{ ...paragraphs(1)[0], index: 1.5 }] }],
  ])('rejects %s with 400', async (_label, body) => {
    const res = await post(body);

    expect(res.status).toBe(400);
    expect(suggestDocxStructure).not.toHaveBeenCalled();
  });

  it('returns the util result and counts the paragraphs', async () => {
    const headings = Array.from({ length: 200 }, (_, index) => ({ index, level: 1, text: '章'.repeat(80) }));
    const res = await post({ paragraphs: paragraphs(450, '字'.repeat(80)), headings });

    expect(res.status).toBe(200);
    expect(res.data).toEqual(LABELS);
    expect(suggestDocxStructure).toHaveBeenCalledWith(paragraphs(450, '字'.repeat(80)), headings);
    expect(await getUser()).toMatchObject({
      toolUsage: { docxParagraphs: 450 },
      toolUsageDate: today(),
    });
  });

  it('still takes a request without headings, as an open page may send', async () => {
    const res = await post({ paragraphs: paragraphs(1) });

    expect(res.status).toBe(200);
    expect(suggestDocxStructure).toHaveBeenCalledWith(paragraphs(1), undefined);
  });

  it('accepts 80 characters outside the BMP and rejects 81', async () => {
    const accepted = await post({ paragraphs: paragraphs(1, '𡃁'.repeat(80)) });
    const rejected = await post({ paragraphs: paragraphs(1, '𡃁'.repeat(81)) });

    expect(accepted.status).toBe(200);
    expect(rejected.status).toBe(400);
    expect(suggestDocxStructure).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['keeps the charge when a reply arrived', true, 300],
    ['refunds the reservation when no reply arrived', false, 100],
  ])('returns 502 and %s', async (_, keepQuotaCharged, expectedUsage) => {
    await seedUser({ toolUsage: { docxParagraphs: 100 }, toolUsageDate: today() });
    suggestDocxStructure.mockRejectedValueOnce(
      new ToolFailureError('DOCX_STRUCTURE_FAILED', 502, new Error('model'), keepQuotaCharged),
    );

    const res = await post({ paragraphs: paragraphs(200) });

    expect(res.status).toBe(502);
    expect(res.data).toBe('DOCX_STRUCTURE_FAILED');
    expect((await getUser()).toolUsage).toEqual({ docxParagraphs: expectedUsage });
  });

  it('leaves the next UTC day alone when a failure rolls back after midnight', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-23T23:59:59Z'));
      suggestDocxStructure.mockImplementationOnce(async () => {
        vi.setSystemTime(new Date('2026-12-24T00:00:01Z'));
        // Another request after midnight has reset the day's usage.
        await likeNFTBookUserCollection.doc(WALLET).update({
          toolUsage: { docxParagraphs: 50 },
          toolUsageDate: '2026-12-24',
        } as any);
        throw new ToolFailureError('DOCX_STRUCTURE_FAILED', 502, new Error('model'), false);
      });

      const res = await post({ paragraphs: paragraphs(200) });

      expect(res.status).toBe(502);
      expect(await getUser()).toMatchObject({
        toolUsage: { docxParagraphs: 50 },
        toolUsageDate: '2026-12-24',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a token without a wallet before any work', async () => {
    const token = jwtSign({ user: 'docx-user-only', permissions: ['write'] });

    const res = await post({ paragraphs: paragraphs(1) }, token);

    expect(res.status).toBe(403);
    expect(res.data).toBe('WALLET_NOT_SET');
    expect(suggestDocxStructure).not.toHaveBeenCalled();
    expect((await likeNFTBookUserCollection.doc('docx-user-only').get()).exists).toBe(false);
  });

  it('rejects a Like wallet token before any work', async () => {
    const token = jwtSign({ wallet: testingLikeWallet1, permissions: ['write:tools'] });

    const res = await post({ paragraphs: paragraphs(1) }, token);

    expect(res.status).toBe(403);
    expect(res.data).toBe('LIKE_WALLET_NOT_SUPPORTED');
    expect(suggestDocxStructure).not.toHaveBeenCalled();
    expect((await likeNFTBookUserCollection.doc(testingLikeWallet1).get()).exists).toBe(false);
  });

  it('allows a request that reaches the daily limit exactly', async () => {
    await seedUser({ toolUsage: { docxParagraphs: 29800 }, toolUsageDate: today() });

    const res = await post({ paragraphs: paragraphs(200) });

    expect(res.status).toBe(200);
    expect((await getUser()).toolUsage).toEqual({ docxParagraphs: 30000 });
  });

  it('rejects a request over the daily limit without calling the util', async () => {
    await seedUser({ toolUsage: { docxParagraphs: 29900 }, toolUsageDate: today() });

    const res = await post({ paragraphs: paragraphs(200) });

    expect(res.status).toBe(403);
    expect(res.data).toBe('DAILY_QUOTA_EXCEEDED');
    expect(suggestDocxStructure).not.toHaveBeenCalled();
    expect((await getUser()).toolUsage).toEqual({ docxParagraphs: 29900 });
  });

  it('ignores the usage of a previous UTC day', async () => {
    await seedUser({
      toolUsage: { docxParagraphs: 29900, otherTool: 5 },
      toolUsageDate: yesterday(),
    });

    const res = await post({ paragraphs: paragraphs(200) });

    expect(res.status).toBe(200);
    const user = await getUser();
    expect(user.toolUsage).toEqual({ docxParagraphs: 200 });
    expect(user.toolUsageDate).toBe(today());
  });

  it('lets an isUnlimitedToolUsage wallet go over the limit', async () => {
    await seedUser({
      isUnlimitedToolUsage: true,
      toolUsage: { docxParagraphs: 29900 },
      toolUsageDate: today(),
    });

    const res = await post({ paragraphs: paragraphs(200) });

    expect(res.status).toBe(200);
    expect(res.data).toEqual(LABELS);
  });

  it('still limits a wallet with only isUnlimitedSponsoredUpload', async () => {
    await seedUser({
      isUnlimitedSponsoredUpload: true,
      toolUsage: { docxParagraphs: 29900 },
      toolUsageDate: today(),
    });

    const res = await post({ paragraphs: paragraphs(200) });

    expect(res.status).toBe(403);
    expect(res.data).toBe('DAILY_QUOTA_EXCEEDED');
    expect(suggestDocxStructure).not.toHaveBeenCalled();
  });

  it('logs the outcome without paragraph text or error messages', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const failure = new ToolFailureError('DOCX_STRUCTURE_FAILED', 502, new SyntaxError('Unexpected token in 模型回覆'), true);
    suggestDocxStructure.mockRejectedValueOnce(failure);

    await post({ paragraphs: paragraphs(3, '秘密段落') });
    await post({ paragraphs: paragraphs(2, '秘密段落') });

    const lines = log.mock.calls.map(([line]) => JSON.parse(line));
    log.mockRestore();
    expect(lines).toEqual([
      expect.objectContaining({
        wallet: WALLET, model: 'docx-model', paragraphs: 3, durationMs: expect.any(Number), status: 502, cause: 'SyntaxError',
      }),
      expect.objectContaining({
        wallet: WALLET, model: 'docx-model', paragraphs: 2, durationMs: expect.any(Number), status: 200, labels: 1,
      }),
    ]);
    const logged = JSON.stringify(lines);
    expect(logged).not.toContain('秘密段落');
    expect(logged).not.toContain('模型回覆');
  });

  it('leaves the sponsored upload quota untouched', async () => {
    const uploadQuota = {
      sponsoredUploadCount: 3,
      sponsoredUploadBytes: 1000,
      sponsoredUploadETH: '0',
      lastSponsoredUploadDate: today(),
    };
    await seedUser(uploadQuota);

    const res = await post({ paragraphs: paragraphs(10) });

    expect(res.status).toBe(200);
    expect(await getUser()).toMatchObject(uploadQuota);
  });
});
