import {
  afterEach, describe, expect, it, vi,
} from 'vitest';

async function limitOf(isTestnet: string | undefined, limits?: Record<string, number>) {
  vi.resetModules();
  vi.doMock('../../src/constant', async (importOriginal) => ({
    ...(await importOriginal() as object),
    IS_TESTNET: isTestnet,
  }));
  vi.doMock('../../config/config', async (importOriginal) => {
    const config = await importOriginal() as { TOOL_DAILY_LIMITS: Record<string, number> };
    return { ...config, TOOL_DAILY_LIMITS: limits ?? config.TOOL_DAILY_LIMITS };
  });
  const { getToolDailyLimit } = await import('../../src/util/api/tools/quota');
  return getToolDailyLimit('inddPages');
}

describe('daily limit of InDesign pages', () => {
  afterEach(() => {
    vi.doUnmock('../../src/constant');
    vi.doUnmock('../../config/config');
    vi.resetModules();
  });

  it('is higher on the test site only', async () => {
    expect(await limitOf('true')).toBe(2000);
    expect(await limitOf(undefined)).toBe(200);
  });

  it.each(['true', undefined])('goes by the deployed config where that has one: testnet %s', async (isTestnet) => {
    expect(await limitOf(isTestnet, { inddPages: 7 })).toBe(7);
    expect(await limitOf(isTestnet, { docxParagraphs: 1 })).toBe(isTestnet ? 2000 : 200);
  });
});
