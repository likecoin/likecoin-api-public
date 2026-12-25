import type * as GenAI from '@google/genai' with { 'resolution-mode': 'import' };
import type * as Rules from '@likecoin/docx-to-epub/rules' with { 'resolution-mode': 'import' };

import { getVertexGenAIClient } from '../../vertexAI';
import { toVertexSchema } from '../../vertexSchema';
import { ToolFailureError } from './quota';

// The proxy in front cuts a request at about 60 seconds with a reply that carries no CORS headers,
// so the model call gives up first and the caller gets a readable, refundable failure.
export const TOOL_MODEL_TIMEOUT_MS = 45 * 1000;

interface ToolModelCall<T> {
  event: string;
  errorCode: string;
  model: string;
  maxOutputTokens: number;
  request: (rules: typeof Rules, genai: typeof GenAI) => {
    contents: GenAI.ContentListUnion;
    systemInstruction: string;
    schema: unknown;
  };
  // Throws for a reply that cannot be used.
  parse: (reply: any, rules: typeof Rules) => T;
}

// Asks the model for JSON. A failure before its reply is refunded, one after it is charged.
export async function askToolModel<T>({
  event, errorCode, model, maxOutputTokens, request, parse,
}: ToolModelCall<T>): Promise<T> {
  let hasReply = false;
  try {
    // Both packages are ESM-only to tsc, so they must come via dynamic import.
    const [client, genai, rules] = await Promise.all([
      getVertexGenAIClient(),
      import('@google/genai'),
      // The resolver ignores package `exports`, which is the only way to this subpath.
      // eslint-disable-next-line import/no-unresolved
      import('@likecoin/docx-to-epub/rules'),
    ]);
    const { contents, systemInstruction, schema } = request(rules, genai);
    const { text, candidates } = await client.models.generateContent({
      model,
      contents,
      config: {
        systemInstruction,
        abortSignal: AbortSignal.timeout(TOOL_MODEL_TIMEOUT_MS),
        maxOutputTokens,
        responseMimeType: 'application/json',
        responseSchema: toVertexSchema(schema, genai.Type),
      },
    });
    hasReply = true;
    const finishReason = candidates?.[0]?.finishReason;
    if (finishReason && finishReason !== 'STOP') {
      // eslint-disable-next-line no-console
      console.warn(JSON.stringify({ event: `${event}_finish_reason`, finishReason }));
    }
    return parse(JSON.parse(text || ''), rules);
  } catch (cause) {
    // The caller logs the cause's class, never its message,
    // since a SyntaxError message quotes the model reply.
    throw new ToolFailureError(errorCode, 502, cause, hasReply);
  }
}
