import type { Schema, Type as SchemaType } from '@google/genai' with { 'resolution-mode': 'import' };
import type { KnownHeading, ParaInfo, StructureLabel } from '@likecoin/docx-to-epub/rules' with { 'resolution-mode': 'import' };

import { getVertexGenAIClient } from '../../../vertexAI';
import { ToolFailureError } from '../../tools/quota';
import {
  NFT_BOOK_DOCX_STRUCTURE_MODEL,
  VERTEX_AI_GEMINI_MODEL,
} from '../../../../../config/config';

export type DocxParagraphInput = Omit<ParaInfo, 'styleId'>;

// The proxy in front cuts a request at about 60 seconds with a reply that carries no CORS headers,
// so the model call gives up first and the caller gets a readable, refundable failure.
export const DOCX_STRUCTURE_TIMEOUT_MS = 45 * 1000;

// STRUCTURE_RESPONSE_SCHEMA is plain OpenAPI with lowercase type names,
// while the SDK declares them as its `Type` enum.
function toVertexSchema(
  {
    type, properties, items, ...rest
  }: any,
  Type: typeof SchemaType,
): Schema {
  return {
    ...rest,
    type: Type[type.toUpperCase() as keyof typeof SchemaType],
    ...(properties && {
      properties: Object.fromEntries(Object.entries(properties)
        .map(([key, value]) => [key, toVertexSchema(value, Type)])),
    }),
    ...(items && { items: toVertexSchema(items, Type) }),
  };
}

export function getDocxStructureModel(): string {
  // The deployed config.js overrides the repo one,
  // so a newly added key reads as undefined in prod until ops adds it.
  return NFT_BOOK_DOCX_STRUCTURE_MODEL || VERTEX_AI_GEMINI_MODEL || 'gemini-2.5-flash-lite';
}

export async function suggestDocxStructure(
  paragraphs: DocxParagraphInput[],
  headings: KnownHeading[] = [],
): Promise<{ labels: Required<StructureLabel>[] }> {
  let hasReply = false;
  try {
    // Both packages are ESM-only to tsc, so they must come via dynamic import.
    const [client, { Type }, rules] = await Promise.all([
      getVertexGenAIClient(),
      import('@google/genai'),
      // The resolver ignores package `exports`, which is the only way to this subpath.
      // eslint-disable-next-line import/no-unresolved
      import('@likecoin/docx-to-epub/rules'),
    ]);
    const paraInfos = paragraphs.map((p) => ({ ...p, styleId: '' }));
    const { text, candidates } = await client.models.generateContent({
      model: getDocxStructureModel(),
      contents: rules.toStructureContents(paraInfos, headings),
      config: {
        systemInstruction: rules.STRUCTURE_PROMPT,
        abortSignal: AbortSignal.timeout(DOCX_STRUCTURE_TIMEOUT_MS),
        maxOutputTokens: 32768,
        responseMimeType: 'application/json',
        responseSchema: toVertexSchema(rules.STRUCTURE_RESPONSE_SCHEMA, Type),
      },
    });
    hasReply = true;
    const finishReason = candidates?.[0]?.finishReason;
    if (finishReason && finishReason !== 'STOP') {
      // eslint-disable-next-line no-console
      console.warn(JSON.stringify({ event: 'docx_structure_finish_reason', finishReason }));
    }
    const parsed = JSON.parse(text || '');
    // parseStructureResponse returns [] for a bad reply,
    // which would pass off a failure as a manuscript without headings.
    if (!Array.isArray(parsed?.labels)) throw new TypeError('No labels array in model reply');
    const labels = rules.dropSentenceHeadings(
      rules.parseStructureResponse(parsed, new Set(paragraphs.map((p) => p.index))),
      paraInfos,
    );
    return { labels: labels.map((label) => ({ ...label, reason: label.reason ?? '' })) };
  } catch (cause) {
    // The caller logs the cause's class, never its message,
    // since a SyntaxError message quotes the model reply.
    throw new ToolFailureError('DOCX_STRUCTURE_FAILED', 502, cause, hasReply);
  }
}
