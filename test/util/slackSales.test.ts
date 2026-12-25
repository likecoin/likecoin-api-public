import {
  describe, it, expect, vi, beforeEach,
} from 'vitest';
import axios from 'axios';

const POST_MESSAGE_URL = 'https://slack.com/api/chat.postMessage';
const SALES_WEBHOOK_URL = 'https://hooks.slack.test/book-sales';

const salesConfig = vi.hoisted(() => ({ token: '', channel: '' }));

vi.mock('../../config/config', async (importOriginal) => ({
  ...(await importOriginal() as object),
  get LIKER_LAND_SLACK_BOT_TOKEN() { return salesConfig.token; },
  get NFT_BOOK_SALES_NOTIFICATION_CHANNEL_ID() { return salesConfig.channel; },
  NFT_BOOK_SALES_NOTIFICATION_WEBHOOK: SALES_WEBHOOK_URL,
  PUBLISHING_SLACK_BOT_TOKEN: 'xoxb-publishing',
}));

vi.mock('axios', () => ({
  default: { post: vi.fn() },
}));

const {
  sendMerchSalesSlackNotification,
  sendNFTBookSalesSlackNotification,
} = await import('../../src/util/slack');

const postMock = vi.mocked(axios.post);
const consoleError = vi.spyOn(console, 'error');

const bookSale = {
  classId: 'book-a',
  bookName: 'Book A',
  paymentId: 'cart_1',
  email: 'buyer@example.com',
  priceName: 'Standard',
  priceWithCurrency: '10 USD',
  method: 'Fiat',
  from: 'liker_land',
};

const merchItem = {
  classId: 'merch-a',
  productName: 'Merch A',
  priceName: 'List price',
  quantity: 2,
  unitPriceWithCurrency: '258 USD',
};

const merchOrder = {
  paymentId: 'cart_1',
  paymentIntentId: 'pi_1',
  email: 'buyer@example.com',
  items: [merchItem],
  totalWithCurrency: '526.00 USD',
  shippingCostWithCurrency: '10.00 USD',
  shippingCountry: 'HK',
  from: 'liker_land',
};

function getPostedUrls() {
  return postMock.mock.calls.map(([url]) => url);
}

function getBotMessage() {
  expect(getPostedUrls()).toEqual([POST_MESSAGE_URL]);
  const [, body, options] = postMock.mock.calls[0];
  expect((options as any).headers.Authorization).toBe('Bearer xoxb-liker-land');
  const message = body as Record<string, any>;
  expect(message.channel).toBe('CSALES');
  return message;
}

function getSectionTexts(message: Record<string, any>): string[] {
  return message.blocks
    .filter((block: any) => block.type === 'section' && block.text)
    .map((block: any) => block.text.text);
}

function getFieldTexts(message: Record<string, any>): string[] {
  return message.blocks
    .flatMap((block: any) => block.fields || [])
    .map((field: any) => field.text);
}

function getButton(message: Record<string, any>) {
  return message.blocks.find((block: any) => block.type === 'actions').elements[0];
}

beforeEach(() => {
  salesConfig.token = 'xoxb-liker-land';
  salesConfig.channel = 'CSALES';
  postMock.mockReset();
  postMock.mockResolvedValue({ data: { ok: true, ts: '111.222' } });
  consoleError.mockReset();
  consoleError.mockImplementation(() => {});
});

describe('book sales notifications', () => {
  it('posts the sale with liker-land-bot', async () => {
    await sendNFTBookSalesSlackNotification(bookSale);
    const message = getBotMessage();
    expect(message.blocks[0].text.text).toBe('📖 Book Sale (testnet)');
    expect(getSectionTexts(message)).toEqual([
      expect.stringMatching(/^\*<https:.*\/store\/book-a\??\|Book A>\*$/),
    ]);
    expect(getFieldTexts(message)).toEqual([
      '*Edition*\nStandard',
      '*Amount*\n10 USD',
      '*Channel*\nliker_land',
      '*Buyer*\nbuyer@example.com',
    ]);
    expect(getButton(message).url).toContain('/my-books/send/book-a/?payment_id=cart_1');
    expect(message.text.split('\n')).toEqual([
      '📖 Book Sale (testnet)',
      ...getSectionTexts(message),
      'Edition: Standard',
      'Amount: 10 USD',
      'Channel: liker_land',
      'Buyer: buyer@example.com',
      `<${getButton(message).url}|View Payment>`,
    ]);
  });

  it('escapes external text', async () => {
    await sendNFTBookSalesSlackNotification({
      ...bookSale,
      bookName: 'A & <!channel>',
      priceName: '<@U123>',
      from: '<!everyone>',
    });
    const message = getBotMessage();
    expect(JSON.stringify(message)).not.toMatch(/<[!@]/);
    expect(message.text).toContain('A &amp; &lt;!channel&gt;');
    expect(getFieldTexts(message)).toContain('*Edition*\n&lt;@U123&gt;');
  });
});

describe('merch sales notifications', () => {
  it('posts a single-item order with liker-land-bot', async () => {
    await sendMerchSalesSlackNotification(merchOrder);
    const message = getBotMessage();
    expect(message.blocks[0].text.text).toBe('🛍️ Merch Sale (testnet)');
    const [item] = getSectionTexts(message);
    expect(item).toMatch(/^\*<https:.*\/store\/merch-a\??\|Merch A>\*\n/);
    expect(item).toContain('List price · 2 × 258 USD · <');
    expect(item).not.toContain('Member price');
    expect(getFieldTexts(message)).toEqual([
      '*Total*\n526.00 USD',
      '*Shipping*\n10.00 USD',
      '*Ship to*\nHK',
      '*Channel*\nliker_land',
      '*Buyer*\nbuyer@example.com',
    ]);
    expect(getButton(message).url).toContain('/payments/pi_1');
    expect(message.text.split('\n')).toEqual([
      '🛍️ Merch Sale (testnet)',
      ...item.split('\n'),
      'Total: 526.00 USD',
      'Shipping: 10.00 USD',
      'Ship to: HK',
      'Channel: liker_land',
      'Buyer: buyer@example.com',
      `<${getButton(message).url}|View Payment>`,
    ]);
  });

  it('lists every item of an order in one message', async () => {
    await sendMerchSalesSlackNotification({
      ...merchOrder,
      items: [
        { ...merchItem, isPlusPrice: true },
        {
          classId: 'merch-b',
          productName: 'Merch B',
          priceName: 'Blue',
          quantity: 1,
          unitPriceWithCurrency: '100 USD',
        },
      ],
    });
    const message = getBotMessage();
    const items = getSectionTexts(message);
    expect(items).toHaveLength(2);
    items.forEach((item) => expect(message.text).toContain(item));
    expect(items[0]).toContain('List price · 2 × 258 USD · Member price');
    expect(items[1]).toContain('Blue · 1 × 100 USD · <');
  });

  it('keeps an oversized order within the Block Kit limits', async () => {
    await sendMerchSalesSlackNotification({
      ...merchOrder,
      items: Array.from({ length: 60 }, () => ({
        ...merchItem,
        productName: '&'.repeat(4000),
        priceName: '&'.repeat(4000),
      })),
    });
    const message = getBotMessage();
    expect(message.blocks.length).toBeLessThanOrEqual(50);
    const items = getSectionTexts(message);
    items.forEach((text) => expect(text.length).toBeLessThanOrEqual(3000));
    expect(items[0]).toContain('&amp;…>');
    expect(items.at(-1)).toBe('…and 45 more');
    expect(message.text.length).toBeLessThanOrEqual(40000);
  });

  it('escapes external text and disables automatic mention parsing', async () => {
    await sendMerchSalesSlackNotification({
      ...merchOrder,
      items: [{ ...merchItem, productName: 'A\n<!channel>', priceName: '<@U123> @here' }],
      from: '<!everyone>',
    });
    const message = getBotMessage();
    expect(JSON.stringify(message)).not.toMatch(/<[!@]/);
    expect(message.text).toContain('A &lt;!channel&gt;');
    expect(getSectionTexts(message)[0]).toContain('&lt;@U123&gt; @here');
    expect(getFieldTexts(message)).toContain('*Channel*\n&lt;!everyone&gt;');
    const mrkdwnTexts = message.blocks
      .flatMap((block: any) => [block.text, ...(block.fields || [])])
      .filter((text: any) => text?.type === 'mrkdwn');
    expect(mrkdwnTexts).toHaveLength(6);
    mrkdwnTexts.forEach((text: any) => expect(text.verbatim).toBe(true));
  });
});

describe('sales notification fallback', () => {
  it.each([
    ['token', { token: '', channel: 'CSALES' }],
    ['channel ID', { token: 'xoxb-liker-land', channel: '' }],
  ])('reports merch through the webhook without a %s', async (_, config) => {
    Object.assign(salesConfig, config);
    await sendMerchSalesSlackNotification({ ...merchOrder, email: null });
    expect(getPostedUrls()).toEqual([SALES_WEBHOOK_URL]);
    expect(postMock.mock.calls[0][1]).toMatchObject({
      network: 'testnet',
      className: '🛍️ Merch: Merch A × 2',
      classLink: expect.stringContaining('/store/merch-a'),
      paymentLink: expect.stringContaining('/my-books/status/merch-a'),
      priceWithCurrency: '526.00 USD',
      email: 'N/A',
    });
  });

  it.each([
    ['token', { token: '', channel: 'CSALES' }],
    ['channel ID', { token: 'xoxb-liker-land', channel: '' }],
  ])('reports a book through the webhook without a %s', async (_, config) => {
    Object.assign(salesConfig, config);
    await sendNFTBookSalesSlackNotification(bookSale);
    expect(getPostedUrls()).toEqual([SALES_WEBHOOK_URL]);
    expect(postMock.mock.calls[0][1]).toEqual({
      network: 'testnet',
      className: 'Book A',
      classLink: expect.stringContaining('/store/book-a'),
      email: 'buyer@example.com',
      paymentLink: expect.stringContaining('/my-books/send/book-a/?payment_id=cart_1'),
      priceName: 'Standard',
      priceWithCurrency: '10 USD',
      method: 'Fiat',
      from: 'liker_land',
    });
  });

  it('logs a webhook failure without the webhook URL or buyer details', async () => {
    salesConfig.token = '';
    postMock.mockRejectedValue(Object.assign(new Error('Request failed with status code 404'), {
      config: { url: SALES_WEBHOOK_URL, data: JSON.stringify(bookSale) },
    }));
    await sendNFTBookSalesSlackNotification(bookSale);
    expect(consoleError.mock.calls).toEqual([
      ['Book sales Slack notification failed: Request failed with status code 404'],
    ]);
  });

  it.each([
    ['an API error', () => postMock.mockResolvedValueOnce({ data: { ok: false, error: 'not_in_channel' } })],
    ['a rate limit', () => postMock.mockRejectedValueOnce({ response: { status: 429 } })],
    ['a failed DNS lookup', () => postMock.mockRejectedValueOnce({ code: 'ENOTFOUND' })],
    ['a refused connection', () => postMock.mockRejectedValueOnce({ code: 'ECONNREFUSED' })],
  ])('goes on to the webhook after %s', async (_, mockRejection) => {
    mockRejection();
    await sendMerchSalesSlackNotification(merchOrder);
    expect(getPostedUrls()).toEqual([POST_MESSAGE_URL, SALES_WEBHOOK_URL]);
  });

  it.each([
    ['a timeout', () => postMock.mockRejectedValueOnce({ code: 'ECONNABORTED' })],
    ['a dropped connection', () => postMock.mockRejectedValueOnce({ code: 'ECONNRESET' })],
    ['a server error', () => postMock.mockRejectedValueOnce({ response: { status: 503 } })],
    ['an internal error', () => postMock.mockResolvedValueOnce({ data: { ok: false, error: 'internal_error' } })],
  ])('does not risk a duplicate after %s', async (_, mockFailure) => {
    mockFailure();
    await sendMerchSalesSlackNotification(merchOrder);
    expect(getPostedUrls()).toEqual([POST_MESSAGE_URL]);
    expect(consoleError).toHaveBeenCalledOnce();
  });
});
