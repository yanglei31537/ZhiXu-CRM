declare module "ali-oss" {
  export default class OSS {
    constructor(options: Record<string, unknown>);
    put(key: string, body: Buffer, options?: Record<string, unknown>): Promise<unknown>;
    delete(key: string): Promise<unknown>;
    signatureUrlV4(
      method: string,
      expires: number,
      request: Record<string, unknown>,
      key: string,
    ): Promise<string>;
  }
}
