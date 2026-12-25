import {
  describe, it, expect, beforeEach, vi,
} from 'vitest';
// eslint-disable-next-line import/no-unresolved
import { PICTURE_PROMPT } from '@likecoin/docx-to-epub/rules';
import { judgeInddPictures } from '../../src/util/api/likernft/book/inddPictures';
import { TOOL_MODEL_TIMEOUT_MS } from '../../src/util/api/tools/model';
import { getVertexGenAIClient } from '../../src/util/vertexAI';

const { generateContent, models } = vi.hoisted(() => ({
  generateContent: vi.fn(),
  models: { indd: 'indd-model' },
}));

vi.mock('@google/genai', () => ({
  Type: { OBJECT: 'OBJECT', STRING: 'STRING', ARRAY: 'ARRAY' },
  PartMediaResolutionLevel: { MEDIA_RESOLUTION_HIGH: 'MEDIA_RESOLUTION_HIGH' },
}));

vi.mock('../../src/util/vertexAI', () => ({
  getVertexGenAIClient: vi.fn(async () => ({ models: { generateContent } })),
}));

vi.mock('../../config/config', () => ({
  get INDD_PICTURES_MODEL() { return models.indd; },
}));

const IMAGE = '/9j/AAAA';
const ITEMS = [
  {
    id: 'P1', kind: 'picture' as const, place: '0,0,100,50', share: 0.5,
  },
  {
    id: 'T1', kind: 'text' as const, place: '0,60,100,70', share: 0.1, text: '圖一 木橋',
  },
];
const JUDGEMENT = {
  pictures: [{
    parts: ['P1'], kind: 'photo', caption: ['T1'], words: [],
  }],
  decoration: [],
  unsure: [],
};
const FAILURE = { name: 'ValidationError', message: 'INDD_PICTURES_FAILED', status: 502 };

describe('indd picture judgement', () => {
  beforeEach(() => {
    generateContent.mockReset();
    models.indd = 'indd-model';
  });

  it('sends the page, its items and the package prompt', async () => {
    generateContent.mockResolvedValueOnce({ text: JSON.stringify(JUDGEMENT) });

    await expect(judgeInddPictures(IMAGE, ITEMS)).resolves.toEqual(JUDGEMENT);
    const { model, contents, config } = generateContent.mock.calls[0][0];
    expect(model).toBe('indd-model');
    const [picture, list] = contents[0].parts;
    expect(picture).toEqual({
      inlineData: { mimeType: 'image/jpeg', data: IMAGE },
      mediaResolution: { level: 'MEDIA_RESOLUTION_HIGH' },
    });
    expect(list.text.split('\n').map((line) => JSON.parse(line))).toEqual(ITEMS);
    expect(config.systemInstruction).toBe(PICTURE_PROMPT);
    expect(config.maxOutputTokens).toBe(16384);
    expect(config.responseMimeType).toBe('application/json');
    expect(config.responseSchema).toMatchObject({
      type: 'OBJECT', properties: { pictures: { type: 'ARRAY', items: { type: 'OBJECT' } } },
    });
  });

  it.each([
    ['unparsable', 'not json'],
    ['missing', undefined],
    ['silent on an item', JSON.stringify({ pictures: [], decoration: [], unsure: [] })],
    ['about an item that was not sent', JSON.stringify({ ...JUDGEMENT, unsure: ['P9'] })],
  ])('fails with 502 and keeps the charge when the reply is %s', async (_, text) => {
    generateContent.mockResolvedValueOnce({ text });

    await expect(judgeInddPictures(IMAGE, ITEMS)).rejects.toMatchObject({
      ...FAILURE, cause: expect.any(Error), keepQuotaCharged: true,
    });
  });

  it.each([
    ['the model call rejects', () => generateContent.mockRejectedValueOnce(new Error('exhausted'))],
    ['the client cannot be created', () => vi.mocked(getVertexGenAIClient).mockRejectedValueOnce(new Error('no credentials'))],
  ])('fails with 502 and asks for a refund when %s', async (_, arrange) => {
    arrange();

    await expect(judgeInddPictures(IMAGE, ITEMS))
      .rejects.toMatchObject({ ...FAILURE, keepQuotaCharged: false });
  });

  it('gives up before the proxy does', async () => {
    expect(TOOL_MODEL_TIMEOUT_MS).toBeLessThan(60 * 1000);
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
    generateContent.mockImplementationOnce(
      async ({ config }) => config.abortSignal.throwIfAborted(),
    );

    await expect(judgeInddPictures(IMAGE, ITEMS))
      .rejects.toMatchObject({ ...FAILURE, keepQuotaCharged: false });
    expect(timeout).toHaveBeenCalledWith(TOOL_MODEL_TIMEOUT_MS);
    timeout.mockRestore();
  });

  it('logs only the finish reason of a reply that was cut short', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    generateContent.mockResolvedValueOnce({ text: '{"pictures":[{"pa', candidates: [{ finishReason: 'MAX_TOKENS' }] });

    await expect(judgeInddPictures(IMAGE, ITEMS)).rejects.toMatchObject(FAILURE);
    const lines = warn.mock.calls.map(([line]) => line);
    warn.mockRestore();
    expect(lines).toEqual([JSON.stringify({ event: 'indd_pictures_finish_reason', finishReason: 'MAX_TOKENS' })]);
  });

  it('falls back to the default model when none is configured', async () => {
    models.indd = '';
    generateContent.mockResolvedValueOnce({ text: JSON.stringify(JUDGEMENT) });
    await judgeInddPictures(IMAGE, ITEMS);

    expect(generateContent.mock.calls[0][0].model).toBe('gemini-3.8-flash');
  });
});
