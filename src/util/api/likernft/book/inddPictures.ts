import type { PictureItem, PictureJudgement } from '@likecoin/docx-to-epub/rules' with { 'resolution-mode': 'import' };

import { askToolModel } from '../../tools/model';
import { INDD_PICTURES_MODEL } from '../../../../../config/config';

export function getInddPicturesModel(): string {
  // The deployed config.js overrides the repo one,
  // so a newly added key reads as undefined in prod until ops adds it.
  return INDD_PICTURES_MODEL || 'gemini-3.8-flash';
}

export async function judgeInddPictures(
  image: string,
  items: PictureItem[],
): Promise<PictureJudgement> {
  return askToolModel({
    event: 'indd_pictures',
    errorCode: 'INDD_PICTURES_FAILED',
    model: getInddPicturesModel(),
    // Its thinking counts too, up to 4700 for the pages tried.
    maxOutputTokens: 16384,
    request: (rules, { PartMediaResolutionLevel }) => ({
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
      systemInstruction: rules.PICTURE_PROMPT,
      schema: rules.PICTURE_RESPONSE_SCHEMA,
    }),
    parse: (reply, rules) => {
      const judgement = rules.parsePictureResponse(reply, items);
      if (!judgement) throw new TypeError('Model reply does not account for every item');
      return judgement;
    },
  });
}
