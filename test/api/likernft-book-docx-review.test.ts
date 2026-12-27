import {
  describe, it, expect, vi, beforeEach,
} from 'vitest';
import axiosist from './axiosist';
import { jwtSign } from './jwt';
import { testingLikeWallet1, testingWallet2, testingWallet3 } from './data';
import { db, docxReviewCollection, Timestamp } from '../../src/util/firebase';
import { ses } from '../../src/util/ses';

const store = vi.hoisted(() => ({
  isEnabled: true,
  objects: new Map<string, { size: number; generation: string }>(),
  start: vi.fn(),
  remove: vi.fn(),
  sign: vi.fn(),
}));

vi.mock('../../src/util/gcloudStorage', async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  hasDocxReviewBucket: () => store.isEnabled,
  startDocxReviewUpload: store.start,
  getDocxReviewObject: async (path: string) => store.objects.get(path) ?? null,
  deleteDocxReviewObject: store.remove,
  getDocxReviewDownloadUrl: store.sign,
}));

const BASE = '/api/likernft/book/docx/review';
const DAY_MS = 24 * 60 * 60 * 1000;
const BODY = {
  title: '春天的<園地>',
  author: '作者甲',
  email: 'writer@example.com',
  message: '第二章的表格不對。\n請看看。',
  files: [
    { kind: 'docx', name: '園地.docx', size: 1000 },
    { kind: 'cover', name: '封面.jpg', size: 200 },
    { kind: 'epub', name: '園地.epub', size: 3000 },
    { kind: 'details', name: 'details.json', size: 50 },
  ],
};

const tokenFor = (wallet: string) => jwtSign({ wallet, permissions: ['write:tools'] });

const call = (
  path: string,
  body: unknown,
  wallet: string | null = testingWallet3,
  headers = {},
) => axiosist
  .post(`${BASE}${path}`, body, {
    headers: {
      ...headers,
      ...(wallet && { Authorization: `Bearer ${tokenFor(wallet)}` }),
    },
  })
  .catch((err) => (err as any).response);

const arrive = (id: string, sizes = BODY.files.map(({ size }) => size)) => BODY.files
  .forEach(({ kind }, i) => {
    store.objects.set(`reviews/${id}/${i}-${kind}`, { size: sizes[i], generation: `${i + 7}` });
  });

const recordOf = async (id: string) => (await docxReviewCollection!.doc(id).get()).data() as any;

const withFiles = (count: number, file: object) => ({
  ...BODY, files: [...BODY.files, ...Array.from({ length: count }, () => file)],
});

describe('likernft/book/docx/review', () => {
  let sendEmail: ReturnType<typeof vi.spyOn>;
  const emailOf = (n = 0) => (sendEmail.mock.calls[n] as any)[0];
  const htmlOf = (n = 0): string => emailOf(n).Message.Body.Html.Data;
  const tokenOf = (n = 0) => /files\/0#([\w-]+)"/.exec(htmlOf(n))![1];

  beforeEach(() => {
    store.isEnabled = true;
    store.objects.clear();
    store.start.mockImplementation(async (path: string) => `https://storage.example/${path}?upload_id=secret`);
    store.sign.mockResolvedValue('https://storage.example/signed');
    store.remove.mockResolvedValue(undefined);
    sendEmail = vi.spyOn(ses, 'sendEmail').mockResolvedValue(undefined as never);
  });

  const create = async () => (await call('', BODY)).data.id as string;
  const send = async () => {
    const id = await create();
    arrive(id);
    expect((await call(`/${id}/complete`, {})).status).toBe(200);
    return id;
  };

  it('takes only a wallet that may use the tools', async () => {
    expect((await call('', BODY, null)).status).toBe(401);
    const like = await call('', BODY, testingLikeWallet1);
    expect([like.status, like.data]).toEqual([403, 'LIKE_WALLET_NOT_SUPPORTED']);
    const other = await call('', BODY, 'cosmos1/other');
    expect([other.status, other.data]).toEqual([403, 'LIKE_WALLET_NOT_SUPPORTED']);
    expect(store.start).not.toHaveBeenCalled();
  });

  it('is off without a bucket', async () => {
    store.isEnabled = false;
    expect((await call('', BODY)).status).toBe(501);
  });

  it.each([true, false])('tells the page whether it is on: %s', async (isEnabled) => {
    store.isEnabled = isEnabled;
    const res = await axiosist.get(BASE);
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ isEnabled });
  });

  it.each([
    ['no request', { ...BODY, message: ' ' }],
    ['a wrong email address', { ...BODY, email: 'writer' }],
    ['no docx', { ...BODY, files: BODY.files.slice(1) }],
    ['no details', { ...BODY, files: BODY.files.slice(0, 3) }],
    ['two covers', withFiles(1, BODY.files[1])],
    ['a file over 300 MB', withFiles(1, { kind: 'pdf', name: 'a.pdf', size: 300 * 1024 * 1024 + 1 })],
    ['over 600 MB in total', withFiles(2, { kind: 'pdf', name: 'a.pdf', size: 300 * 1024 * 1024 })],
    ['over 60 docx', withFiles(60, BODY.files[0])],
    ['an unknown kind', withFiles(1, { kind: '../other', name: 'a', size: 1 })],
  ])('refuses %s', async (_, body) => {
    expect((await call('', body)).status).toBe(400);
    expect(store.start).not.toHaveBeenCalled();
  });

  it('starts an upload of the declared size for each file, under paths of its own', async () => {
    const files = [{ kind: 'docx', name: '../../別處.docx', size: 1000 }, ...BODY.files.slice(1)];
    const res = await call('', { ...BODY, files }, testingWallet3, { Origin: 'https://elsewhere.example' });
    const { id, uploadUrls } = res.data;

    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.headers['x-robots-tag']).toContain('noindex');
    expect(id).toMatch(/^[A-Z2-9]{10}$/);
    expect(uploadUrls).toHaveLength(4);
    expect(store.start.mock.calls).toEqual(files.map(({ kind, size }, i) => (
      [`reviews/${id}/${i}-${kind}`, size, 'https://publish.sepolia.3ook.com']
    )));
    // The record holds no upload URL, as each is as good as a password.
    expect(JSON.stringify(await recordOf(id))).not.toContain('upload_id');
  });

  it('takes the largest request the schema allows', async () => {
    const named = (kind: string) => ({ kind, name: '園'.repeat(255), size: 1 });
    const body = {
      ...BODY,
      message: '請'.repeat(5000),
      files: [
        ...Array.from({ length: 60 }, () => named('docx')),
        ...Array.from({ length: 60 }, () => named('pdf')),
        ...['cover', 'epub', 'details'].map(named),
      ],
    };
    expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(100 * 1024);
    const res = await call('', body);
    expect(res.status).toBe(200);
    expect(res.data.uploadUrls).toHaveLength(123);
  });

  it('allows five a day, and does not count one that storage refused', async () => {
    store.start.mockRejectedValueOnce(new Error('https://storage.example/?upload_id=secret'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failed = await call('', BODY);
    expect([failed.status, failed.data]).toEqual([502, 'DOCX_REVIEW_STORAGE_FAILED']);
    expect(JSON.stringify(spy.mock.calls)).not.toContain('secret');
    spy.mockRestore();

    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect((await call('', BODY)).status).toBe(200);
    }
    const sixth = await call('', BODY);
    expect([sixth.status, sixth.data]).toEqual([403, 'DAILY_QUOTA_EXCEEDED']);
  });

  it('tells the team once all has arrived, and only once', async () => {
    const id = await create();
    const early = await call(`/${id}/complete`, {});
    expect([early.status, early.data]).toMatchObject([409, { missing: [0, 1, 2, 3] }]);
    expect(sendEmail).not.toHaveBeenCalled();

    arrive(id);
    expect((await call(`/${id}/complete`, {})).data).toEqual({ id });
    expect((await call(`/${id}/complete`, {})).status).toBe(200);
    expect(sendEmail).toHaveBeenCalledTimes(1);

    const { Destination, ReplyToAddresses, Message } = emailOf();
    expect(Destination).toEqual({ ToAddresses: ['"3ook.com Publishing" <publish@3ook.com>'] });
    expect(ReplyToAddresses).toEqual(['writer@example.com']);
    expect(Message.Subject.Data).toContain('[測試]');
    expect(Message.Subject.Data).toContain(id);
    expect(htmlOf()).toContain('春天的&lt;園地&gt;');
    expect(htmlOf()).not.toContain('<園地>');
    expect(htmlOf().match(/ses:no-track/g)).toHaveLength(4);

    // What the email holds is not kept twice; and the token only as a hash.
    const record = await recordOf(id);
    expect(record).toMatchObject({ status: 'sent', files: BODY.files });
    expect(record.request).toBeUndefined();
    const [created, sent, expires] = ['createdAt', 'sentAt', 'expireAt'].map((key) => record[key].toMillis());
    expect(sent).toBeGreaterThanOrEqual(created);
    expect(expires - created).toBe(90 * DAY_MS);
    expect(JSON.stringify(record)).not.toContain(tokenOf());
  });

  it('is only for the wallet that made it', async () => {
    const id = await create();
    arrive(id);
    expect((await call(`/${id}/complete`, {}, testingWallet2)).status).toBe(404);
  });

  it('deletes only its own file where the size is another', async () => {
    const id = await create();
    arrive(id, [1000, 201, 3000, 50]);
    const res = await call(`/${id}/complete`, { path: 'reviews/OTHER/0-docx' });
    expect([res.status, res.data]).toEqual([400, 'DOCX_REVIEW_SIZE_MISMATCH']);
    expect(store.remove.mock.calls).toEqual([[`reviews/${id}/1-cover`, '8']]);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('sends again after a failure, and the links of both emails work', async () => {
    const id = await create();
    arrive(id);
    // Sent, but with no answer that says so.
    sendEmail.mockRejectedValueOnce(new Error('timeout') as never);
    expect((await call(`/${id}/complete`, {})).status).toBe(502);
    expect((await call(`/${id}/complete`, {})).status).toBe(200);
    expect(sendEmail).toHaveBeenCalledTimes(2);
    expect(tokenOf(0)).not.toBe(tokenOf(1));
    for (const token of [tokenOf(0), tokenOf(1)]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await call(`/${id}/files/0/link`, { token }, null)).status).toBe(200);
    }
  });

  // The stub runs transactions side by side, where Firestore has one that meets another wait.
  const takeTransactionsInTurn = () => {
    const run = db.runTransaction.bind(db);
    let last: Promise<unknown> = Promise.resolve();
    vi.spyOn(db, 'runTransaction').mockImplementation((fn: any) => {
      const next = last.then(() => run(fn));
      last = next.catch(() => undefined);
      return next as any;
    });
  };

  it('sends one email for two requests at the same time', async () => {
    takeTransactionsInTurn();
    const id = await create();
    arrive(id);
    let finish = () => undefined as void;
    sendEmail.mockImplementation(() => new Promise<void>((resolve) => {
      finish = resolve;
    }) as never);
    const both = [call(`/${id}/complete`, {}), call(`/${id}/complete`, {})];
    const refused = await Promise.race(both);
    expect([refused.status, refused.data]).toEqual([409, 'DOCX_REVIEW_SENDING']);
    finish();
    expect((await Promise.all(both)).map(({ status }) => status).sort()).toEqual([200, 409]);

    expect((await call(`/${id}/complete`, {})).status).toBe(200);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const record = await recordOf(id);
    expect(record.status).toBe('sent');
    expect(record.tokenHashes).toHaveLength(1);
    expect(record.sendingUntil).toBeUndefined();
  });

  it('lets another request send where the first one died', async () => {
    const id = await create();
    arrive(id);
    const setLease = (ms: number) => docxReviewCollection!.doc(id)
      .update({ sendingUntil: Timestamp.fromMillis(Date.now() + ms) });
    await setLease(60000);
    expect((await call(`/${id}/complete`, {})).status).toBe(409);
    await setLease(-1);
    expect((await call(`/${id}/complete`, {})).status).toBe(200);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('goes on where Firestore runs its own transaction again', async () => {
    const id = await create();
    arrive(id);
    const run = db.runTransaction.bind(db);
    vi.spyOn(db, 'runTransaction').mockImplementationOnce((async (fn: any) => {
      await run(fn);
      return run(fn);
    }) as any);
    expect((await call(`/${id}/complete`, {})).status).toBe(200);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect((await recordOf(id)).tokenHashes).toHaveLength(1);
  });

  it('lets the author try again at once where the record could not be marked', async () => {
    const id = await create();
    arrive(id);
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const now = vi.spyOn(Timestamp, 'now').mockImplementationOnce(() => { throw new Error('UNAVAILABLE'); });
    expect((await call(`/${id}/complete`, {})).status).toBe(500);
    now.mockRestore();
    quiet.mockRestore();
    expect((await call(`/${id}/complete`, {})).status).toBe(200);
    expect((await recordOf(id)).status).toBe('sent');
  });

  it('gives a new link to whoever holds the token, and keeps a record of it', async () => {
    const id = await send();
    const res = await call(`/${id}/files/2/link`, { token: tokenOf() }, null);
    expect(res.data).toEqual({ url: 'https://storage.example/signed' });
    expect(res.headers['cache-control']).toContain('no-store');
    expect(store.sign).toHaveBeenCalledWith(`reviews/${id}/2-epub`, '園地.epub');
    expect((await recordOf(id)).downloads).toMatchObject([{ fileIndex: 2 }]);
  });

  it('gives none for a wrong token, another file, or after 90 days', async () => {
    const id = await send();
    const token = tokenOf();
    const statusOf = async (path: string, body: object = { token }) => (
      await call(path, body, null)
    ).status;
    expect(await statusOf(`/${id}/files/0/link`, { token: `${token}x` })).toBe(404);
    expect(await statusOf(`/${id}/files/4/link`)).toBe(404);
    expect(await statusOf(`/${id}/files/x/link`)).toBe(404);
    expect(await statusOf('/ABCDEFGHJK/files/0/link')).toBe(404);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 91 * DAY_MS);
      expect(await statusOf(`/${id}/files/0/link`)).toBe(410);
    } finally {
      vi.useRealTimers();
    }
    expect(store.sign).not.toHaveBeenCalled();
  });

  it('opens an emailed link as a page that keeps the token out of the address', async () => {
    const res = await axiosist.get(`${BASE}/ABCDEFGHJK/files/0`);
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.data).toContain('location.hash');
    // The bucket may keep the files a little longer than the links work.
    expect(res.data).toContain('連結已到期');
    expect(res.data).not.toContain('刪除');
  });

  it('never logs the author, the names or a link', async () => {
    const logged: string[] = [];
    const spies = (['log', 'error', 'warn'] as const).map((name) => vi.spyOn(console, name)
      .mockImplementation((...args) => { logged.push(JSON.stringify(args)); }));
    const id = await send();
    await call(`/${id}/files/0/link`, { token: tokenOf() }, null);
    await call(`/${id}/files/0/link`, { token: 'wrong' }, null);
    spies.forEach((spy) => spy.mockRestore());
    const all = logged.join('\n');
    expect(all).toContain('docx_review_download');
    for (const secret of [tokenOf(), 'upload_id', 'signed', '園地', 'writer@example.com', '第二章']) {
      expect(all).not.toContain(secret);
    }
  });
});
