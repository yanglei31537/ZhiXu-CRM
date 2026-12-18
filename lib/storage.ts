import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

export type StoragePutOptions = {
  contentType?: string;
  originalName?: string;
  metadata?: Record<string, string>;
};

export interface ObjectStorage {
  put(key: string, body: ArrayBuffer | Uint8Array, options?: StoragePutOptions): Promise<void>;
  delete(key: string): Promise<void>;
  getSignedUrl(key: string, expiresInSeconds?: number): Promise<string>;
}

type StorageDriver = "local" | "oss" | "mock";

type StorageEnvironment = NodeJS.ProcessEnv & {
  STORAGE_DRIVER?: StorageDriver;
  LOCAL_STORAGE_PATH?: string;
  OSS_REGION?: string;
  OSS_BUCKET?: string;
  OSS_ENDPOINT?: string;
  OSS_ACCESS_KEY_ID?: string;
  OSS_ACCESS_KEY_SECRET?: string;
  OSS_STS_TOKEN?: string;
  OSS_SESSION_TOKEN?: string;
  OSS_SIGNED_URL_EXPIRES?: string;
};

type OssClient = {
  put(key: string, body: Buffer, options?: Record<string, unknown>): Promise<unknown>;
  delete(key: string): Promise<unknown>;
  signatureUrlV4(method: string, expires: number, request: Record<string, unknown>, key: string): Promise<string>;
};

type OssConstructor = new (options: Record<string, unknown>) => OssClient;

export function getObjectStorage(environment: StorageEnvironment = process.env): ObjectStorage {
  const driver = resolveDriver(environment);
  if (driver === "local") return createLocalStorage(environment.LOCAL_STORAGE_PATH);
  if (driver === "mock") return createMockStorage();
  return createOssStorage(environment);
}

function resolveDriver(environment: StorageEnvironment): StorageDriver {
  if (environment.STORAGE_DRIVER) {
    if (["local", "oss", "mock"].includes(environment.STORAGE_DRIVER)) return environment.STORAGE_DRIVER;
    throw new Error("STORAGE_DRIVER 仅支持 local、oss 或 mock");
  }

  const production = environment.APP_ENV === "production" || environment.NODE_ENV === "production";
  return production ? "oss" : "local";
}

function createLocalStorage(configuredRoot?: string): ObjectStorage {
  // 保持为受限相对目录，避免 Next standalone 文件追踪将整个项目误判为运行时资源。
  const root = path.normalize(configuredRoot || path.join("work", "storage"));

  const objectPath = (key: string) => {
    const normalized = normalizeObjectKey(key);
    const target = path.join(root, ...normalized.split("/"));
    const relative = path.relative(root, target);
    if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("非法的对象存储路径");
    return target;
  };

  return {
    async put(key, body, options) {
      const target = objectPath(key);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, toBuffer(body));

      if (options) {
        const metadata = {
          contentType: options.contentType || "application/octet-stream",
          originalName: options.originalName || "",
          metadata: options.metadata || {},
          storedAt: new Date().toISOString(),
        };
        await writeFile(`${target}.metadata.json`, JSON.stringify(metadata, null, 2), "utf8");
      }
    },
    async delete(key) {
      const target = objectPath(key);
      await Promise.all([
        rm(target, { force: true }),
        rm(`${target}.metadata.json`, { force: true }),
      ]);
    },
    async getSignedUrl(key) {
      return pathToFileURL(objectPath(key)).toString();
    },
  };
}

function createMockStorage(): ObjectStorage {
  const objects = new Map<string, Uint8Array>();
  return {
    async put(key, body) {
      objects.set(normalizeObjectKey(key), new Uint8Array(body));
    },
    async delete(key) {
      objects.delete(normalizeObjectKey(key));
    },
    async getSignedUrl(key, expiresInSeconds = 3600) {
      const normalized = normalizeObjectKey(key);
      if (!objects.has(normalized)) throw new Error("模拟存储中不存在该文件");
      return `mock://storage/${encodeURIComponent(normalized)}?expires=${clampExpiry(expiresInSeconds)}`;
    },
  };
}

function createOssStorage(environment: StorageEnvironment): ObjectStorage {
  const region = required(environment.OSS_REGION, "OSS_REGION");
  const bucket = required(environment.OSS_BUCKET, "OSS_BUCKET");
  const accessKeyId = required(environment.OSS_ACCESS_KEY_ID, "OSS_ACCESS_KEY_ID");
  const accessKeySecret = required(environment.OSS_ACCESS_KEY_SECRET, "OSS_ACCESS_KEY_SECRET");
  let clientPromise: Promise<OssClient> | undefined;

  async function client() {
    clientPromise ??= loadOssClient({
      region,
      bucket,
      accessKeyId,
      accessKeySecret,
      endpoint: environment.OSS_ENDPOINT || undefined,
      stsToken: environment.OSS_STS_TOKEN || environment.OSS_SESSION_TOKEN || undefined,
      secure: true,
      authorizationV4: true,
    });
    return clientPromise;
  }

  return {
    async put(key, body, options) {
      const metadata = Object.fromEntries(
        Object.entries({
          ...options?.metadata,
          originalName: options?.originalName,
        })
          .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0)
          // OSS 用户元数据会直接进入 HTTP Header，中文文件名必须编码为 ASCII。
          .map(([key, value]) => [key, encodeURIComponent(value)]),
      );
      await (await client()).put(normalizeObjectKey(key), toBuffer(body), {
        headers: {
          "Content-Type": options?.contentType || "application/octet-stream",
          "x-oss-object-acl": "private",
        },
        meta: metadata,
      });
    },
    async delete(key) {
      await (await client()).delete(normalizeObjectKey(key));
    },
    async getSignedUrl(key, expiresInSeconds) {
      const configuredExpiry = Number(environment.OSS_SIGNED_URL_EXPIRES || 3600);
      return (await client()).signatureUrlV4(
        "GET",
        clampExpiry(expiresInSeconds ?? configuredExpiry),
        { headers: {}, queries: {} },
        normalizeObjectKey(key),
      );
    },
  };
}

async function loadOssClient(options: Record<string, unknown>): Promise<OssClient> {
  try {
    // 静态模块名可被 Next.js standalone 文件追踪，仍保持按需加载。
    const importedPackage = await import("ali-oss");
    // ali-oss 6.23 已实现 signatureUrlV4，但其公开 TypeScript 声明尚未包含该方法。
    const OSS = (importedPackage.default || importedPackage) as unknown as OssConstructor;
    return new OSS(options);
  } catch (error) {
    console.error("阿里云 OSS 客户端加载失败", error);
    throw new Error("缺少 ali-oss 运行时依赖，请安装后再启用 OSS 存储");
  }
}

function normalizeObjectKey(key: string) {
  const normalized = key.trim().replaceAll("\\", "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("\0") || normalized.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error("非法的对象存储键");
  }
  return normalized;
}

function required(value: string | undefined, name: string) {
  const result = value?.trim();
  if (!result) throw new Error(`OSS 存储缺少环境变量 ${name}`);
  return result;
}

function clampExpiry(value: number) {
  if (!Number.isFinite(value)) return 3600;
  return Math.min(86_400, Math.max(60, Math.trunc(value)));
}

function toBuffer(body: ArrayBuffer | Uint8Array) {
  return body instanceof ArrayBuffer ? Buffer.from(new Uint8Array(body)) : Buffer.from(body);
}
