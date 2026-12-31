// OpenAPI 文档，由 operations.ts 生成。GPT Actions、Dify、Coze 这类平台导入它就能用。
import { z } from 'zod';
import { config } from '../config.ts';
import type { Row } from '../db.ts';
import { OPERATIONS, type Operation } from './operations.ts';

/** 操作的参数，JSON Schema 格式。MCP 工具也用这一份 */
export function inputSchema(o: Operation): Row & { type: 'object'; properties: Record<string, Row>; required?: string[] } {
  const { $schema: _, ...schema } = z.toJSONSchema(o.input, { io: 'input' }) as Row;
  return { type: 'object', properties: {}, ...schema };
}
const SCHEMAS = new Map(OPERATIONS.map((o) => [o.name, inputSchema(o)]));
export const schemaOf = (o: Operation) => SCHEMAS.get(o.name)!;

const inPath = (o: Operation) => [...o.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
const typeOf = (p: Row): string => p.type ?? p.anyOf?.find((x: Row) => x.type !== 'null')?.type ?? 'string';

/** 网址里的都是文字，按参数的类型换过来。换不了的原样留着，让校验去报错 */
export function fromUrl(o: Operation, params: Row, query: Row): Row {
  const props = schemaOf(o).properties;
  const read = (key: string, v: unknown): unknown => {
    const type = props[key] ? typeOf(props[key]) : 'string';
    if (type === 'array') return [v].flat().flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean);
    if (typeof v !== 'string') return v;
    if (type === 'integer' || type === 'number') return /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v;
    if (type === 'boolean') return ({ true: true, 1: true, false: false, 0: false } as Record<string, boolean>)[v] ?? v;
    return v;
  };
  return Object.fromEntries(Object.entries({ ...query, ...params }).filter(([, v]) => v !== '').map(([k, v]) => [k, read(k, v)]));
}

const error = (description: string) => ({ description, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } });

let doc: Row | undefined;
export function openApi(): Row {
  if (doc) return doc;
  const paths: Record<string, Row> = {};
  for (const o of OPERATIONS) {
    const { properties, required = [], ...rest } = schemaOf(o);
    const path = inPath(o);
    const body = Object.fromEntries(Object.entries(properties).filter(([k]) => !path.includes(k)));
    const need = required.filter((k) => !path.includes(k));
    const query = o.method === 'GET' ? Object.entries(body) : [];
    (paths[o.path] ??= {})[o.method.toLowerCase()] = {
      operationId: o.name, summary: o.title, description: o.description, tags: [o.write ? '修改' : '查看'],
      parameters: [
        ...path.map((name) => ({ name, in: 'path', required: true, description: properties[name]?.description, schema: properties[name] })),
        ...query.map(([name, schema]) => ({ name, in: 'query', required: need.includes(name), description: schema.description, schema, ...(typeOf(schema) === 'array' ? { style: 'form', explode: false } : {}) })),
        ...(o.write ? [{ name: 'X-Request-Key', in: 'header', required: false, description: '可选。每次提交生成一个 UUID，没收到答复时用同一个重发，不会重复执行', schema: { type: 'string', format: 'uuid' } }] : []),
      ],
      ...(o.method === 'GET' ? {} : { requestBody: { required: need.length > 0, content: { 'application/json': { schema: { ...rest, properties: body, required: need } } } } }),
      responses: {
        [o.method === 'POST' ? '201' : '200']: { description: '成功', content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } },
        400: error('参数不对'), 401: error('密钥不对、已过期或已吊销'), 403: error('没有权限，或者密钥只能查看'), 404: error('没有找到，或者没有权限查看'), 409: error('和现在的情况冲突，要重新看过再提交'), 429: error('太频繁，一分钟后再试'),
      },
    };
  }
  return (doc = {
    openapi: '3.1.0',
    info: {
      title: '运维工单系统接口', version: '1', license: { name: 'AGPL-3.0-only', url: 'https://www.gnu.org/licenses/agpl-3.0.html' },
      description: '用接口密钥访问，权限和密钥主人在网页上的一样。返回的时间都带时区。电话和证件号码只给末四位。入室登记不开放。',
    },
    servers: [{ url: `${config.publicUrl}/api/v1` }],
    security: [{ key: [] }],
    paths,
    components: {
      securitySchemes: { key: { type: 'http', scheme: 'bearer', description: '在网页“API 和 AI 接入”里新建的密钥' } },
      schemas: { Error: { type: 'object', required: ['error', 'message'], properties: { error: { type: 'string', description: '错误代码，不会变' }, message: { type: 'string', description: '给人看的说明' }, details: {} } } },
    },
  });
}
