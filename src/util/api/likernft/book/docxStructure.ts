import type { KnownHeading, ParaInfo, StructureLabel } from '@likecoin/docx-to-epub/rules' with { 'resolution-mode': 'import' };

import { TOOL_MODEL_TIMEOUT_MS, askToolModel } from '../../tools/model';
import { DOCX_TOOLS_MODEL } from '../../../../../config/config';

export type DocxParagraphInput = Omit<ParaInfo, 'styleId'>;

export const DOCX_STRUCTURE_TIMEOUT_MS = TOOL_MODEL_TIMEOUT_MS;

export function getDocxStructureModel(): string {
  // The deployed config.js overrides the repo one,
  // so a newly added key reads as undefined in prod until ops adds it.
  return DOCX_TOOLS_MODEL || 'gemini-3.5-flash-lite';
}

export async function suggestDocxStructure(
  paragraphs: DocxParagraphInput[],
  headings: KnownHeading[] = [],
): Promise<{ labels: Required<StructureLabel>[] }> {
  const paraInfos = paragraphs.map((p) => ({ ...p, styleId: '' }));
  return askToolModel({
    event: 'docx_structure',
    errorCode: 'DOCX_STRUCTURE_FAILED',
    model: getDocxStructureModel(),
    maxOutputTokens: 32768,
    request: (rules) => ({
      contents: rules.toStructureContents(paraInfos, headings),
      systemInstruction: rules.STRUCTURE_PROMPT,
      schema: rules.STRUCTURE_RESPONSE_SCHEMA,
    }),
    parse: (reply, rules) => {
      // parseStructureResponse returns [] for a bad reply,
      // which would pass off a failure as a manuscript without headings.
      if (!Array.isArray(reply?.labels)) throw new TypeError('No labels array in model reply');
      const labels = rules.dropSentenceHeadings(
        rules.parseStructureResponse(reply, new Set(paragraphs.map((p) => p.index))),
        paraInfos,
      );
      return { labels: labels.map((label) => ({ ...label, reason: label.reason ?? '' })) };
    },
  });
}
