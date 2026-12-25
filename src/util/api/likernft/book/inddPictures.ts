import type { PictureItem, PictureJudgement } from '@likecoin/docx-to-epub/rules' with { 'resolution-mode': 'import' };

import { getVertexGenAIClient } from '../../../vertexAI';
import { toVertexSchema } from '../../../vertexSchema';
import { ToolFailureError } from '../../tools/quota';
import { INDD_PICTURES_MODEL } from '../../../../../config/config';

// As for docx structure: before the proxy cuts the request, at about 60 seconds.
export const INDD_PICTURES_TIMEOUT_MS = 45 * 1000;

export function getInddPicturesModel(): string {
  // The deployed config.js overrides the repo one,
  // so a newly added key reads as undefined in prod until ops adds it.
  return INDD_PICTURES_MODEL || 'gemini-3.8-flash';
}

export async function judgeInddPictures(
  image: string,
  items: PictureItem[],
): Promise<PictureJudgement> {
  let hasReply = false;
  try {
    // Both packages are ESM-only to tsc, so they must come via dynamic import.
    const [client, { Type, PartMediaResolutionLevel }, rules] = await Promise.all([
      getVertexGenAIClient(),
      import('@google/genai'),
      // The resolver ignores package `exports`, which is the only way to this subpath.
      // eslint-disable-next-line import/no-unresolved
      import('@likecoin/docx-to-epub/rules'),
    ]);
    const { text, candidates } = await client.models.generateContent({
      model: getInddPicturesModel(),
      contents: [{
        role: 'user',
        parts: [
          {
            inlineData: { mimeType: 'image/jpeg', data: image },
            mediaResolution: { level: PartMediaResolutionLevel.MEDIA_RESOLUTION_HIGH },
          },
          { text: rules.pictureContents(items) },
        ],
      }],
      config: {
        systemInstruction: rules.PICTURE_PROMPT,
        abortSignal: AbortSignal.timeout(INDD_PICTURES_TIMEOUT_MS),
        maxOutputTokens: 8192,
        responseMimeType: 'application/json',
        responseSchema: toVertexSchema(rules.PICTURE_RESPONSE_SCHEMA, Type),
      },
    });
    hasReply = true;
    const finishReason = candidates?.[0]?.finishReason;
    if (finishReason && finishReason !== 'STOP') {
      // eslint-disable-next-line no-console
      console.warn(JSON.stringify({ event: 'indd_pictures_finish_reason', finishReason }));
    }
    const judgement = rules.parsePictureResponse(JSON.parse(text || ''), items);
    if (!judgement) throw new TypeError('Model reply does not account for every item');
    return judgement;
  } catch (cause) {
    // The caller logs the cause's class, never its message,
    // since a SyntaxError message quotes the model reply.
    throw new ToolFailureError('INDD_PICTURES_FAILED', 502, cause, hasReply);
  }
}
