import {
  describe, it, expect, beforeEach, vi,
} from 'vitest';
// eslint-disable-next-line import/no-unresolved
import { STRUCTURE_PROMPT } from '@likecoin/docx-to-epub/rules';
import { suggestDocxStructure } from '../../src/util/api/likernft/book/docxStructure';
import type { DocxParagraphInput } from '../../src/util/api/likernft/book/docxStructure';
import { getVertexGenAIClient } from '../../src/util/vertexAI';

const { generateContent, models } = vi.hoisted(() => ({
  generateContent: vi.fn(),
  models: { docx: 'docx-model' },
}));

vi.mock('@google/genai', () => ({
  Type: {
    OBJECT: 'OBJECT', STRING: 'STRING', ARRAY: 'ARRAY', INTEGER: 'INTEGER',
  },
}));

vi.mock('../../src/util/vertexAI', () => ({
  getVertexGenAIClient: vi.fn(async () => ({ models: { generateContent } })),
}));

vi.mock('../../config/config', () => ({
  get NFT_BOOK_DOCX_STRUCTURE_MODEL() { return models.docx; },
  VERTEX_AI_GEMINI_MODEL: 'default-model',
}));

const PARAGRAPHS: DocxParagraphInput[] = [0, 1, 2, 3, 4, 5].map((index) => ({
  index,
  text: index === 3 ? '第一章' : `內文 ${index}`,
  styleName: 'Normal',
  headingLevel: 0,
  fontSizePt: 12,
  bold: false,
  centered: false,
  pageBreakBefore: false,
  inTable: false,
  hasImage: false,
}));

function mockModelJSON(payload: unknown) {
  generateContent.mockResolvedValueOnce({ text: JSON.stringify(payload) });
}

const requestOf = () => generateContent.mock.calls[0][0];

const FAILURE = { name: 'ValidationError', message: 'DOCX_STRUCTURE_FAILED', status: 502 };

describe('docx structure suggestion', () => {
  beforeEach(() => {
    generateContent.mockReset();
    models.docx = 'docx-model';
  });

  it('drops labels for indexes outside the request', async () => {
    mockModelJSON({
      labels: [
        { index: 3, role: 'h1', reason: '第一章' },
        { index: 999, role: 'h1', reason: 'x' },
      ],
    });

    await expect(suggestDocxStructure(PARAGRAPHS))
      .resolves.toEqual({ labels: [{ index: 3, role: 'h1', reason: '第一章' }] });
  });

  it('keeps the last label of a duplicated index', async () => {
    mockModelJSON({
      labels: [
        { index: 3, role: 'h1', reason: 'first' },
        { index: 3, role: 'h2', reason: 'last' },
      ],
    });

    await expect(suggestDocxStructure(PARAGRAPHS))
      .resolves.toEqual({ labels: [{ index: 3, role: 'h2', reason: 'last' }] });
  });

  it('accepts an empty label list', async () => {
    mockModelJSON({ labels: [] });

    await expect(suggestDocxStructure(PARAGRAPHS)).resolves.toEqual({ labels: [] });
  });

  it.each([
    ['unparsable', 'not json'],
    ['empty', ''],
    ['missing', undefined],
    ['null', 'null'],
    ['without a labels array', '{"labels":{}}'],
  ])('fails with 502 when the model text is %s', async (_, text) => {
    generateContent.mockResolvedValueOnce({ text });

    await expect(suggestDocxStructure(PARAGRAPHS)).rejects.toMatchObject(FAILURE);
  });

  it('fails with 502 and asks for a refund when the model call rejects', async () => {
    generateContent.mockRejectedValueOnce(new Error('quota exhausted'));

    await expect(suggestDocxStructure(PARAGRAPHS))
      .rejects.toMatchObject({ ...FAILURE, keepQuotaCharged: false });
  });

  it('keeps the charge and logs only the finish reason for a truncated reply', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    generateContent.mockResolvedValueOnce({
      text: '{"labels":[{"index":3,"role":"h1","reason":"第一',
      candidates: [{ finishReason: 'MAX_TOKENS' }],
    });

    await expect(suggestDocxStructure(PARAGRAPHS))
      .rejects.toMatchObject({ ...FAILURE, keepQuotaCharged: true });
    const lines = warn.mock.calls.map(([line]) => line);
    warn.mockRestore();
    expect(lines).toEqual([JSON.stringify({ event: 'docx_structure_finish_reason', finishReason: 'MAX_TOKENS' })]);
  });

  it('logs nothing when the model stops normally', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    generateContent.mockResolvedValueOnce({ text: '{"labels":[]}', candidates: [{ finishReason: 'STOP' }] });

    await suggestDocxStructure(PARAGRAPHS);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('fails with 502 and asks for a refund when the client cannot be created', async () => {
    vi.mocked(getVertexGenAIClient).mockRejectedValueOnce(new Error('no credentials'));

    await expect(suggestDocxStructure(PARAGRAPHS))
      .rejects.toMatchObject({ ...FAILURE, keepQuotaCharged: false });
  });

  it('keeps the underlying error as the cause and the charge for an unparsable reply', async () => {
    generateContent.mockResolvedValueOnce({ text: 'not json' });

    await expect(suggestDocxStructure(PARAGRAPHS)).rejects.toMatchObject({
      ...FAILURE, cause: expect.any(SyntaxError), keepQuotaCharged: true,
    });
  });

  it('sends the package prompt, prompt lines and converted schema', async () => {
    mockModelJSON({ labels: [] });
    await suggestDocxStructure(PARAGRAPHS);

    const { model, contents, config } = requestOf();
    expect(model).toBe('docx-model');
    expect(contents.split('\n')).toHaveLength(PARAGRAPHS.length);
    expect(contents).toContain('3|Normal|12|0|0|0|第一章');
    expect(config.systemInstruction).toBe(STRUCTURE_PROMPT);
    expect(config.maxOutputTokens).toBe(32768);
    expect(config.responseMimeType).toBe('application/json');
    expect(config.responseSchema).toMatchObject({
      type: 'OBJECT',
      required: ['labels'],
      properties: {
        labels: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            required: ['index', 'role', 'reason'],
            properties: {
              index: { type: 'INTEGER', description: expect.any(String) },
              role: { type: 'STRING', enum: ['h1', 'h2', 'h3', 'body'] },
              reason: { type: 'STRING' },
            },
          },
        },
      },
    });
  });

  it('falls back to the default model when no docx model is configured', async () => {
    models.docx = '';
    mockModelJSON({ labels: [] });
    await suggestDocxStructure(PARAGRAPHS);

    expect(requestOf().model).toBe('default-model');
  });
});
