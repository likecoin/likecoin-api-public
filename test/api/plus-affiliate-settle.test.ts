import { describe, it, expect } from 'vitest';
import axiosist from './axiosist';

const PATH = '/api/plus/admin/affiliate/settle';
const AUTH_HEADER = { Authorization: 'Bearer test-plus-settle-admin-token' };

const post = (body: Record<string, unknown>, headers = {}) => axiosist
  .post(PATH, body, { headers })
  .catch((err) => (err as any).response);

describe('POST /plus/admin/affiliate/settle', () => {
  it('rejects requests without the admin token', async () => {
    expect((await post({ dryRun: true })).status).toBe(401);
  });

  it.each(['2026-13', '2026-11-01'])('rejects periodId %s', async (periodId) => {
    expect((await post({ periodId, dryRun: true }, AUTH_HEADER)).status).toBe(400);
  });
});
