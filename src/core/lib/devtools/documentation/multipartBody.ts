import { OpenApiObjectSchema, OpenApiSchema } from '@lib/devtools/documentation/openApiTypes';

const FILE: OpenApiSchema = { type: 'string', format: 'binary' };

/**
 * 업로드(`*_FILE`) 라우트의 요청 본문 schema. `contentType: 'multipart'` 와 함께 쓴다.
 * - `maxCount: 1` 이면 파일 하나, 아니면 파일 배열이다.
 * - 필드 목록을 주지 않으면(`*_ANY_FILE`) 어떤 이름의 필드에도 파일을 받는다.
 */
export function multipartBody(
    files?: ReadonlyArray<{ name: string; maxCount?: number | undefined }>,
): OpenApiObjectSchema {
    if (!files) return { type: 'object', properties: {}, additionalProperties: FILE };
    const properties: Record<string, OpenApiSchema> = {};
    for (const { name, maxCount } of files) {
        properties[name] =
            maxCount === 1
                ? FILE
                : {
                      type: 'array',
                      items: FILE,
                      ...(maxCount !== undefined ? { maxItems: maxCount } : {}),
                  };
    }
    return { type: 'object', properties };
}
