import { randomBytes, scrypt as nodeScrypt, timingSafeEqual } from "node:crypto";
const FORMAT = "scrypt-v1";
const KEY_LENGTH = 64;
const SALT_LENGTH = 16;
const COST = 32_768;
const BLOCK_SIZE = 8;
const PARALLELIZATION = 3;
const MAX_MEMORY = 128 * 1024 * 1024;
const COMMON_PASSWORDS = new Set([
  "password123!", "password@123", "admin123456!", "admin@123456",
  "qwerty123456!", "1234567890!a", "welcome123!", "changeme123!",
]);

export type PasswordStrength = {
  valid: boolean;
  errors: string[];
};

/** Password policy used by account creation, reset and self-service changes. */
export function validatePasswordStrength(password: string, username = ""): PasswordStrength {
  const errors: string[] = [];
  if (password.length < 12) errors.push("密码至少需要 12 个字符");
  if (password.length > 128) errors.push("密码不能超过 128 个字符");
  if (/\s/.test(password)) errors.push("密码不能包含空白字符");

  if (!/[a-z]/.test(password)) errors.push("密码需要包含小写字母");
  if (!/[A-Z]/.test(password)) errors.push("密码需要包含大写字母");
  if (!/\d/.test(password)) errors.push("密码需要包含数字");
  if (!/[^\p{L}\p{N}\s]/u.test(password)) errors.push("密码需要包含特殊字符");

  const normalizedUsername = username.trim().toLocaleLowerCase();
  if (normalizedUsername.length >= 3 && password.toLocaleLowerCase().includes(normalizedUsername)) {
    errors.push("密码不能包含用户名");
  }
  if (COMMON_PASSWORDS.has(password.toLocaleLowerCase())) errors.push("请勿使用常见弱口令");
  if (/(.)\1{3,}/u.test(password)) errors.push("密码不能包含四个连续相同字符");
  return { valid: errors.length === 0, errors };
}

export function assertPasswordStrength(password: string, username = "") {
  const result = validatePasswordStrength(password, username);
  if (!result.valid) throw new PasswordPolicyError(result.errors);
}

export class PasswordPolicyError extends Error {
  readonly status = 400;
  readonly code = "weak_password";
  readonly reasons: string[];

  constructor(reasons: string[]) {
    super(reasons.join("；"));
    this.name = "PasswordPolicyError";
    this.reasons = reasons;
  }
}

export async function hashPassword(password: string) {
  const salt = randomBytes(SALT_LENGTH);
  const derived = await derive(password, salt, COST, BLOCK_SIZE, PARALLELIZATION);
  return [
    FORMAT,
    `N=${COST},r=${BLOCK_SIZE},p=${PARALLELIZATION}`,
    salt.toString("base64url"),
    derived.toString("base64url"),
  ].join("$");
}

export async function verifyPassword(password: string, encodedHash: string | null | undefined) {
  const parsed = parseHash(encodedHash);
  if (!parsed) return false;
  const actual = await derive(password, parsed.salt, parsed.cost, parsed.blockSize, parsed.parallelization);
  return actual.length === parsed.hash.length && timingSafeEqual(actual, parsed.hash);
}

function parseHash(value: string | null | undefined) {
  if (!value) return null;
  const [format, parameterText, saltText, hashText, extra] = value.split("$");
  if (format !== FORMAT || !parameterText || !saltText || !hashText || extra !== undefined) return null;
  const match = /^N=(\d+),r=(\d+),p=(\d+)$/.exec(parameterText);
  if (!match) return null;
  const cost = Number(match[1]);
  const blockSize = Number(match[2]);
  const parallelization = Number(match[3]);
  // Only accept the bounded parameters issued by this application. This avoids
  // attacker-controlled hashes causing excessive CPU or memory consumption.
  if (cost !== COST || blockSize !== BLOCK_SIZE || parallelization !== PARALLELIZATION) return null;
  try {
    const salt = Buffer.from(saltText, "base64url");
    const hash = Buffer.from(hashText, "base64url");
    if (salt.length < 16 || salt.length > 64 || hash.length !== KEY_LENGTH) return null;
    return { cost, blockSize, parallelization, salt, hash };
  } catch {
    return null;
  }
}

async function derive(password: string, salt: Buffer, cost: number, blockSize: number, parallelization: number) {
  const result = await new Promise<Buffer>((resolve, reject) => {
    nodeScrypt(password.normalize("NFKC"), salt, KEY_LENGTH, {
      N: cost,
      r: blockSize,
      p: parallelization,
      maxmem: MAX_MEMORY,
    }, (error, derivedKey) => error ? reject(error) : resolve(derivedKey));
  });
  return result;
}
