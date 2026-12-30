import {
  describe, it, expect, vi, beforeAll, afterAll,
} from 'vitest';
import {
  createServer, type IncomingMessage, type Server, type ServerResponse,
} from 'http';
import { once } from 'events';
import crypto from 'crypto';
import type { AddressInfo } from 'net';
import type { Readable } from 'stream';
import { Storage } from '@google-cloud/storage';
import { sleep } from '../../src/util/misc';

// A real File#createReadStream against a local endpoint: the bug lives inside
// the library, so a stubbed bucket would not reproduce it. The API key only
// keeps the client from looking up real credentials.
const gcs = vi.hoisted(() => ({ endpoint: '' }));

vi.mock('../../src/util/gcloudStorage', () => ({
  isEbookTierBucketEnabled: () => true,
  getEbookTierBucket: () => new Storage({ apiEndpoint: gcs.endpoint, projectId: 'test', apiKey: 'test' })
    .bucket('staging-test'),
  getTierUploadSignedUrl: async () => 'https://example.invalid/signed',
}));

const { getStagedReadStream, getStagedHashingReadStream } = await import('../../src/util/api/arweave/ingest');

let server: Server;
let pending: Array<{ req: IncomingMessage; res: ServerResponse }> = [];

beforeAll(async () => {
  server = createServer((req, res) => { pending.push({ req, res }); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  gcs.endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  server.close();
  await once(server, 'close');
});

async function nextRequest() {
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  const [request] = pending;
  pending = [];
  return request;
}

// The read is only requested once the stream is consumed, and its response is
// piped in after the destroy — the order that used to throw and exit the process.
async function abortBeforeResponse(stream: Readable): Promise<unknown[]> {
  const escaped: unknown[] = [];
  const capture = (error: unknown) => { escaped.push(error); };
  process.on('uncaughtException', capture);
  process.on('unhandledRejection', capture);
  stream.on('error', () => {});
  stream.resume();
  const { res } = await nextRequest();
  stream.destroy();
  res.writeHead(200, { 'content-type': 'application/octet-stream' });
  res.end(Buffer.alloc(1024));
  await once(res, 'finish');
  await sleep(50);
  process.off('uncaughtException', capture);
  process.off('unhandledRejection', capture);
  return escaped;
}

describe('staged GCS read destroyed before the response arrives', () => {
  it('releases a plain read without crashing', async () => {
    const stream = getStagedReadStream('tx-plain', 'open', '1');
    const escaped = await abortBeforeResponse(stream);

    expect(escaped).toEqual([]);
    expect(stream.destroyed).toBe(true);
  });

  it('releases a hashing read without crashing', async () => {
    const stream = getStagedHashingReadStream('tx-hash', 'open', crypto.createHash('sha256'), '1');
    const escaped = await abortBeforeResponse(stream);

    expect(escaped).toEqual([]);
    expect(stream.destroyed).toBe(true);
  });
});
