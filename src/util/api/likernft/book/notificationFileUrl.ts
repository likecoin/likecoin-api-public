import { API_HOSTNAME, ARWEAVE_GATEWAY } from '../../../../constant';
import { getArweaveTxInfo } from '../../arweave/tx';

export default async function getListingNotificationFileUrl(originalUrl: string): Promise<string> {
  let url = originalUrl;
  try {
    const parsed = new URL(originalUrl);
    if (
      parsed.protocol === 'https:'
      && parsed.hostname === API_HOSTNAME
      && parsed.pathname.startsWith('/arweave/v2/link/')
    ) {
      const txHash = parsed.pathname.split('/arweave/v2/link/')[1];
      if (txHash) {
        const tx = await getArweaveTxInfo(txHash);
        if (tx?.accessToken) {
          // A browser opening /v2/link is redirected to the public Arweave copy,
          // which GCS-only files lack; /v2/content streams the ingested copy instead.
          if (tx.contentBucketPath) parsed.pathname = `/arweave/v2/content/${txHash}`;
          parsed.searchParams.set('token', tx.accessToken);
          url = parsed.toString();
        }
      }
    }
  } catch {
    // non-URL value, fall through
  }
  if (url.startsWith('ar://')) {
    url = url.replace('ar://', `${ARWEAVE_GATEWAY}/`);
  }
  return url;
}
