import { API_HOSTNAME, ARWEAVE_GATEWAY } from '../../../../constant';
import { getArweaveTxAccessToken } from '../../arweave/tx';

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
        const docAccessToken = await getArweaveTxAccessToken(txHash);
        if (docAccessToken) {
          parsed.searchParams.set('token', docAccessToken);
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
