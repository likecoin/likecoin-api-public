import {
  describe, it, expect, vi, beforeEach,
} from 'vitest';
import axios from 'axios';

vi.mock('../../config/config', async (importOriginal) => ({
  ...(await importOriginal() as object),
  PUBLISHING_SLACK_BOT_TOKEN: 'xoxb-test',
  PLUS_AFFILIATE_PAYOUT_NOTIFICATION_CHANNEL_ID: 'C_REPORT',
}));

vi.mock('axios', () => ({ default: { post: vi.fn() } }));

const { sendPlusAffiliatePayoutSlackReport } = await import('../../src/util/slack');

const postMock = vi.mocked(axios.post);
const callsTo = (url: string) => postMock.mock.calls.filter(([u]) => u.endsWith(url));

const row = (subscriptionId: string, outcome: string, note = '') => ({
  subscriptionId, outcome, note, channel: '@someone',
}) as any;

const REPORT = {
  dryRun: false,
  periodId: '2026-11',
  currency: 'usd',
  paidCents: 3000,
  pendingCents: 500,
  paidCount: 2,
  pendingCount: 1,
  settledCount: 0,
  blockedCount: 1,
  unresolvedCount: 0,
  transfers: [{} as any],
  rows: [
    row('sub_1', 'paid'),
    row('sub_2', 'paid'),
    row('sub_3', 'pending', 'no Connect'),
    row('sub_4', 'blocked', 'no paid invoice yet'),
  ],
  needsFix: [{ subscriptionId: 'sub_1', transferId: 'tr_1', reason: 'Airtable not written' }],
};

describe('sendPlusAffiliatePayoutSlackReport', () => {
  beforeEach(() => {
    postMock.mockReset().mockImplementation(async (url: string) => ({
      data: {
        ok: true, ts: '1.2', upload_url: 'https://files.slack.test/upload', file_id: 'F1',
      },
      url,
    }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('posts the total and threads the CSV and unpaid subscriptions', async () => {
    expect(await sendPlusAffiliatePayoutSlackReport(REPORT, 'a,b\n1,2')).toBe(true);

    const [main, ...replies] = callsTo('/chat.postMessage').map(([, body]) => body as any);
    expect(main.channel).toBe('C_REPORT');
    expect(main.text).toContain('3ook.com Subscriptions Affiliate Payout - 2026/11\nTotal: 30.00 USD');
    expect(replies.every((reply) => reply.thread_ts === '1.2')).toBe(true);
    const thread = replies.map((reply) => reply.text).join('\n');
    expect(thread).toContain('sub_1 (tr_1): Airtable not written');
    expect(thread).toContain('@someone — no Connect (1)\n    sub_3');
    expect(thread).toContain('@someone — no paid invoice yet (1)\n    sub_4');

    const [, content, options] = callsTo('/upload')[0];
    expect(String(content)).toBe('a,b\n1,2');
    expect(options?.headers).not.toHaveProperty('Authorization');
    expect(callsTo('/files.completeUploadExternal')[0][1]).toMatchObject({
      files: [{ id: 'F1' }], channel_id: 'C_REPORT', thread_ts: '1.2',
    });
  });

  it('still lists unpaid subscriptions when the CSV upload fails', async () => {
    postMock.mockImplementation(async (url: string) => ({
      data: url.includes('files.') ? { ok: false, error: 'missing_scope' } : { ok: true, ts: '1.2' },
    }));
    expect(await sendPlusAffiliatePayoutSlackReport(REPORT, 'csv')).toBe(false);
    expect(callsTo('/chat.postMessage')).toHaveLength(4);
  });

  it('does not throw when Slack is down', async () => {
    postMock.mockRejectedValue(new Error('down'));
    expect(await sendPlusAffiliatePayoutSlackReport(REPORT, 'csv')).toBe(false);
  });
});
