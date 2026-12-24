export class EquityHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}
export function fail(status: number, message: string): never {
  throw new EquityHttpError(status, message);
}
export const only = (body: Record<string, unknown>, keys: string[]) => {
  if (Object.keys(body).some((k) => !keys.includes(k))) fail(400, '不支持的请求字段');
};
