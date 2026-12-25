import type { Schema, Type as SchemaType } from '@google/genai' with { 'resolution-mode': 'import' };

// The tools' response schemas are plain OpenAPI with lowercase type names,
// while the SDK declares them as its `Type` enum, passed in as the package is ESM-only.
export function toVertexSchema(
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

export default toVertexSchema;
