import { describe, it, expect } from 'vitest';

import { API_HOSTNAME, ARWEAVE_GATEWAY } from '../../src/constant';
import { iscnArweaveTxCollection } from '../../src/util/firebase';
import getListingNotificationFileUrl from '../../src/util/api/likernft/book/notificationFileUrl';

const ACCESS_TOKEN = 'access-token-1';
const linkUrlOf = (txHash: string) => `https://${API_HOSTNAME}/arweave/v2/link/${txHash}`;

describe('listing notification file URL', () => {
  it('keeps /v2/link with the access token for a file without GCS copy', async () => {
    const txHash = 'tx-notification-link';
    await iscnArweaveTxCollection.doc(txHash).set({ accessToken: ACCESS_TOKEN });
    expect(await getListingNotificationFileUrl(linkUrlOf(txHash)))
      .toBe(`${linkUrlOf(txHash)}?token=${ACCESS_TOKEN}`);
  });

  it('points a GCS-ingested file at /v2/content with the access token', async () => {
    const txHash = 'tx-notification-gcs';
    await iscnArweaveTxCollection.doc(txHash).set({
      accessToken: ACCESS_TOKEN,
      contentBucketPath: txHash,
    });
    expect(await getListingNotificationFileUrl(linkUrlOf(txHash)))
      .toBe(`https://${API_HOSTNAME}/arweave/v2/content/${txHash}?token=${ACCESS_TOKEN}`);
  });

  it('keeps a /v2/link URL unchanged when the tx has no access token', async () => {
    const url = linkUrlOf('tx-notification-missing');
    expect(await getListingNotificationFileUrl(url)).toBe(url);
  });

  it('rewrites ar:// to the Arweave gateway', async () => {
    expect(await getListingNotificationFileUrl('ar://arweave-id'))
      .toBe(`${ARWEAVE_GATEWAY}/arweave-id`);
  });

  it('keeps URLs outside the API untouched', async () => {
    const url = 'https://files.3ook.com/book.epub';
    expect(await getListingNotificationFileUrl(url)).toBe(url);
  });

  it('keeps empty and non-URL values untouched', async () => {
    expect(await getListingNotificationFileUrl('')).toBe('');
    expect(await getListingNotificationFileUrl('not a url')).toBe('not a url');
  });
});
