import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SANDBOX_GATEWAY =
  "https://openapi-sandbox.dl.alipaydev.com/gateway.do";
export const PRODUCTION_GATEWAY = "https://openapi.alipay.com/gateway.do";
export const SANDBOX_MOCK_SERVICE_ID = "api_mock_service_id";
export const DEFAULT_A2M_RESOURCE_PATH = "/api/a2m/analyze";
export const DEFAULT_A2M_AMOUNT = "0.01";
export const DEFAULT_PRODUCTION_A2M_AMOUNT = "0.50";
export const DEFAULT_A2M_GOODS_NAME = "EchoSift AI 评价深度分析";

export type A2MAlipayConfig = {
  appId: string;
  privateKey: string;
  alipayPublicKey: string;
  gateway: string;
  sellerId: string;
  sellerName: string;
  serviceId: string;
  merchantPrivateKey: string;
  configSource: "sandbox_file" | "env";
};

type SandboxAppEntry = {
  appId?: unknown;
  appPrivatePkcsKey?: unknown;
  alipayPublicKey?: unknown;
  pid?: unknown;
};

type SandboxFileShape = {
  appIds?: unknown;
  sandboxName?: unknown;
  sandboxAccounts?: {
    partner?: {
      accountDesc?: unknown;
      userId?: unknown;
      merchantId?: unknown;
    };
  };
};

function requireNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Alipay A2M 配置缺少有效字段: ${fieldName}`);
  }
  return value.trim();
}

function assertValidRawKey(value: unknown, fieldName: string): string {
  const key = requireNonEmptyString(value, fieldName);
  if (key.includes("-----BEGIN") || key.includes("-----END")) {
    throw new Error(
      `Alipay A2M 密钥字段 ${fieldName} 不得包含 PEM 头尾，请使用原始密钥字符串`
    );
  }
  if (key.startsWith("<") && key.endsWith(">")) {
    throw new Error(`Alipay A2M 密钥字段 ${fieldName} 不能使用占位符`);
  }
  const normalized = key.replace(/\s+/g, "");
  if (!normalized) {
    throw new Error(`Alipay A2M 配置缺少有效字段: ${fieldName}`);
  }
  return normalized;
}

function getModuleStartDirs(): string[] {
  const dirs: string[] = [];

  try {
    if (typeof import.meta?.url === "string" && import.meta.url.startsWith("file:")) {
      dirs.push(path.dirname(fileURLToPath(import.meta.url)));
    }
  } catch {
    // ignore invalid import.meta.url in bundled contexts
  }

  if (typeof __dirname === "string" && __dirname.trim()) {
    dirs.push(__dirname);
  }

  return dirs;
}

function findProjectRootFromDir(startDir: string): string | undefined {
  let current = path.resolve(startDir);

  for (let depth = 0; depth < 16; depth += 1) {
    if (
      fs.existsSync(path.join(current, ".alipay-sandbox.json")) ||
      fs.existsSync(path.join(current, "next.config.mjs"))
    ) {
      return current;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return undefined;
}

export function resolveProjectRoot(): string {
  const explicitRoot = process.env.ECHOSIFT_PROJECT_ROOT?.trim();
  if (explicitRoot) {
    return path.resolve(explicitRoot);
  }

  for (const startDir of getModuleStartDirs()) {
    const root = findProjectRootFromDir(startDir);
    if (root) {
      return root;
    }
  }

  throw new Error("无法从运行模块位置定位 EchoSift 项目根目录");
}

export function resolveSandboxConfigPath(): string {
  const explicitPath = process.env.ALIPAY_SANDBOX_CONFIG_PATH?.trim();
  if (explicitPath) {
    return path.resolve(explicitPath);
  }

  return path.join(resolveProjectRoot(), ".alipay-sandbox.json");
}

function loadConfigFromEnv(gateway: string, isSandboxGateway: boolean): A2MAlipayConfig {
  const appId = requireNonEmptyString(process.env.ALIPAY_APP_ID, "ALIPAY_APP_ID");
  const privateKey = assertValidRawKey(
    process.env.ALIPAY_PRIVATE_KEY,
    "ALIPAY_PRIVATE_KEY"
  );
  const alipayPublicKey = assertValidRawKey(
    process.env.ALIPAY_PUBLIC_KEY,
    "ALIPAY_PUBLIC_KEY"
  );
  const sellerId = requireNonEmptyString(
    process.env.ALIPAY_SELLER_ID,
    "ALIPAY_SELLER_ID"
  );
  const serviceId = requireNonEmptyString(
    process.env.ALIPAY_SERVICE_ID,
    "ALIPAY_SERVICE_ID"
  );

  if (!isSandboxGateway && serviceId === SANDBOX_MOCK_SERVICE_ID) {
    throw new Error("生产环境禁止使用沙箱专用 serviceId (api_mock_service_id)");
  }

  const merchantPrivateKey = process.env.ALIPAY_MERCHANT_PRIVATE_KEY?.trim()
    ? assertValidRawKey(
        process.env.ALIPAY_MERCHANT_PRIVATE_KEY,
        "ALIPAY_MERCHANT_PRIVATE_KEY"
      )
    : privateKey;
  const sellerName =
    process.env.ALIPAY_SELLER_NAME?.trim() || "EchoSift";

  return {
    appId,
    privateKey,
    alipayPublicKey,
    gateway,
    sellerId,
    sellerName,
    serviceId,
    merchantPrivateKey,
    configSource: "env"
  };
}

function loadConfigFromSandboxFile(gateway: string): A2MAlipayConfig {
  const sandboxPath = resolveSandboxConfigPath();
  if (!fs.existsSync(sandboxPath)) {
    throw new Error("未找到项目根目录的 .alipay-sandbox.json 沙箱配置文件");
  }

  let parsed: SandboxFileShape;
  try {
    parsed = JSON.parse(fs.readFileSync(sandboxPath, "utf8")) as SandboxFileShape;
  } catch (error) {
    throw new Error(
      `读取 .alipay-sandbox.json 失败: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  if (!Array.isArray(parsed.appIds) || parsed.appIds.length === 0) {
    throw new Error(".alipay-sandbox.json 缺少有效的 appIds 配置");
  }

  const app = parsed.appIds[0] as SandboxAppEntry;
  const appId = requireNonEmptyString(app?.appId, "appIds[0].appId");
  const privateKey = assertValidRawKey(
    app?.appPrivatePkcsKey,
    "appIds[0].appPrivatePkcsKey"
  );
  const alipayPublicKey = assertValidRawKey(
    app?.alipayPublicKey,
    "appIds[0].alipayPublicKey"
  );
  const sellerId = requireNonEmptyString(
    app?.pid ??
      parsed.sandboxAccounts?.partner?.userId ??
      parsed.sandboxAccounts?.partner?.merchantId,
    "appIds[0].pid"
  );
  const rawSellerName =
    parsed.sandboxAccounts?.partner?.accountDesc ?? parsed.sandboxName;
  const sellerName =
    typeof rawSellerName === "string" && rawSellerName.trim()
      ? rawSellerName.trim()
      : "EchoSift Sandbox Merchant";
  const serviceId =
    process.env.ALIPAY_SERVICE_ID?.trim() || SANDBOX_MOCK_SERVICE_ID;

  return {
    appId,
    privateKey,
    alipayPublicKey,
    gateway,
    sellerId,
    sellerName,
    serviceId,
    merchantPrivateKey: privateKey,
    configSource: "sandbox_file"
  };
}

export function getA2MAlipayConfig(): A2MAlipayConfig {
  const gateway = process.env.ALIPAY_GATEWAY?.trim() || SANDBOX_GATEWAY;
  const isSandboxGateway = gateway === SANDBOX_GATEWAY;

  if (!isSandboxGateway || process.env.ALIPAY_USE_ENV_CONFIG === "true") {
    return loadConfigFromEnv(gateway, isSandboxGateway);
  }

  return loadConfigFromSandboxFile(gateway);
}

export function isExactSandboxMode(config: A2MAlipayConfig): boolean {
  return (
    config.gateway === SANDBOX_GATEWAY &&
    config.serviceId === SANDBOX_MOCK_SERVICE_ID
  );
}

export function getConfiguredA2MAmount(config?: A2MAlipayConfig): string {
  const fallbackAmount =
    config && !isExactSandboxMode(config)
      ? DEFAULT_PRODUCTION_A2M_AMOUNT
      : DEFAULT_A2M_AMOUNT;
  const raw = process.env.ALIPAY_A2M_AMOUNT?.trim() || fallbackAmount;
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(raw);
  if (!match) {
    throw new Error(`ALIPAY_A2M_AMOUNT 格式非法: ${raw}`);
  }
  const normalized = `${BigInt(match[1]).toString()}.${(match[2] || "").padEnd(2, "0")}`;
  if (normalized === "0.00") {
    throw new Error("ALIPAY_A2M_AMOUNT 必须大于 0");
  }
  return normalized;
}

export function getConfiguredA2MGoodsName(): string {
  return process.env.ALIPAY_A2M_GOODS_NAME?.trim() || DEFAULT_A2M_GOODS_NAME;
}
