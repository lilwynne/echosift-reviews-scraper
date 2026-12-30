import crypto from "node:crypto";
import type { A2MAlipayConfig } from "./config.ts";

export type PaymentNeededPayload = {
  protocol: {
    out_trade_no: string;
    amount: string;
    currency: "CNY";
    resource_id: string;
    pay_before: string;
    seller_signature: string;
    seller_sign_type: "RSA2";
    seller_unique_id: string;
  };
  method: {
    seller_name: string;
    seller_id: string;
    seller_app_id: string;
    goods_name: string;
    seller_unique_id_key: "seller_id";
    service_id: string;
  };
};

export type ParsedPaymentProof = {
  paymentProof: string;
  tradeNo: string;
  clientSession?: string;
};

export function formatAlipayTimestamp(date: Date = new Date()): string {
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function formatISO8601WithTimezone(date: Date = new Date()): string {
  const pad = (n: number) => n.toString().padStart(2, "0");
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hours = pad(date.getHours());
  const minutes = pad(date.getMinutes());
  const seconds = pad(date.getSeconds());
  const offset = -date.getTimezoneOffset();
  const offsetHours = pad(Math.floor(Math.abs(offset) / 60));
  const offsetMinutes = pad(Math.abs(offset) % 60);
  const offsetSign = offset >= 0 ? "+" : "-";
  return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}${offsetSign}${offsetHours}:${offsetMinutes}`;
}

export function base64UrlEncode(value: string): string {
  return Buffer.from(value, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");
}

export function base64UrlDecode(encoded: string): string {
  let normalized = encoded.trim().replace(/-/g, "+").replace(/_/g, "/");
  while (normalized.length % 4 !== 0) {
    normalized += "=";
  }
  return Buffer.from(normalized, "base64").toString("utf8");
}

export function normalizeAmount(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") {
    return null;
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    return null;
  }
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(value).trim());
  if (!match) {
    return null;
  }
  return `${BigInt(match[1]).toString()}.${(match[2] || "").padEnd(2, "0")}`;
}

export function amountsEqual(left: unknown, right: unknown): boolean {
  const leftAmount = normalizeAmount(left);
  const rightAmount = normalizeAmount(right);
  return (
    leftAmount !== null &&
    rightAmount !== null &&
    leftAmount === rightAmount
  );
}

function createSellerPrivateKey(privateKeyBase64: string): {
  keyObject: crypto.KeyObject;
  keyType: "PKCS1" | "PKCS8";
} {
  const der = Buffer.from(privateKeyBase64.replace(/\s+/g, ""), "base64");
  if (der.length === 0) {
    throw new Error("Alipay A2M 商户私钥为空或 Base64 格式无效");
  }

  // OpenSSL may accept PKCS#8 DER even when type:"pkcs1" is passed, so compare canonical DER encodings.
  for (const formatType of ["pkcs1", "pkcs8"] as const) {
    try {
      const keyObject = crypto.createPrivateKey({
        key: der,
        format: "der",
        type: formatType
      });
      const pkcs1Der = keyObject.export({ format: "der", type: "pkcs1" });
      if (der.equals(pkcs1Der)) {
        return { keyObject, keyType: "PKCS1" };
      }
      const pkcs8Der = keyObject.export({ format: "der", type: "pkcs8" });
      if (der.equals(pkcs8Der)) {
        return { keyObject, keyType: "PKCS8" };
      }
      // Fallback via PKCS#8 OID (1.2.840.113549.1.1.1) presence in case of non-minimal BER encoding.
      const rsaOid = Buffer.from("06092a864886f70d010101", "hex");
      return {
        keyObject,
        keyType: der.subarray(0, 32).includes(rsaOid) ? "PKCS8" : "PKCS1"
      };
    } catch {
      // try next supported DER private key format
    }
  }

  throw new Error("无法解析 Alipay A2M 商户私钥（仅支持无 PEM 头尾的 PKCS#1 或 PKCS#8 Base64）");
}

export function detectPrivateKeyType(privateKeyBase64: string): "PKCS1" | "PKCS8" {
  return createSellerPrivateKey(privateKeyBase64).keyType;
}

export function generateSellerSignature(
  params: Record<string, string | null | undefined>,
  privateKeyBase64: string
): string {
  const signContent = Object.keys(params)
    .sort()
    .filter(
      (key) =>
        params[key] !== null &&
        params[key] !== undefined &&
        params[key] !== ""
    )
    .map((key) => `${key}=${params[key]}`)
    .join("&");

  // 临时构造原生 DER PKCS#1/PKCS#8 密钥对象用于本地 RSA-SHA256 账单签名，不改写原始配置
  const { keyObject: sellerPrivateKey } = createSellerPrivateKey(privateKeyBase64);

  return crypto
    .createSign("RSA-SHA256")
    .update(signContent, "utf8")
    .sign(sellerPrivateKey, "base64");
}

export function buildPaymentNeededPayload(params: {
  config: A2MAlipayConfig;
  outTradeNo: string;
  amount: string;
  resourceId: string;
  goodsName: string;
  payBefore: string;
}): PaymentNeededPayload {
  const { config, outTradeNo, amount, resourceId, goodsName, payBefore } =
    params;

  const sellerSignature = generateSellerSignature(
    {
      amount,
      currency: "CNY",
      goods_name: goodsName,
      out_trade_no: outTradeNo,
      pay_before: payBefore,
      resource_id: resourceId,
      seller_id: config.sellerId,
      service_id: config.serviceId
    },
    config.merchantPrivateKey
  );

  return {
    protocol: {
      out_trade_no: outTradeNo,
      amount,
      currency: "CNY",
      resource_id: resourceId,
      pay_before: payBefore,
      seller_signature: sellerSignature,
      seller_sign_type: "RSA2",
      seller_unique_id: config.sellerId
    },
    method: {
      seller_name: config.sellerName,
      seller_id: config.sellerId,
      seller_app_id: config.appId,
      goods_name: goodsName,
      seller_unique_id_key: "seller_id",
      service_id: config.serviceId
    }
  };
}

export function parsePaymentProofHeader(
  headerValue: string | null | undefined
): ParsedPaymentProof | null {
  if (!headerValue || !headerValue.trim()) {
    return null;
  }

  try {
    const decoded = base64UrlDecode(headerValue);
    const parsed = JSON.parse(decoded) as {
      protocol?: {
        payment_proof?: unknown;
        trade_no?: unknown;
      };
      method?: {
        client_session?: unknown;
      };
    };

    const paymentProof =
      typeof parsed?.protocol?.payment_proof === "string"
        ? parsed.protocol.payment_proof.trim()
        : "";
    const tradeNo =
      typeof parsed?.protocol?.trade_no === "string"
        ? parsed.protocol.trade_no.trim()
        : "";
    const clientSession =
      typeof parsed?.method?.client_session === "string" &&
      parsed.method.client_session.trim()
        ? parsed.method.client_session.trim()
        : undefined;

    if (!paymentProof || !tradeNo) {
      return null;
    }

    return {
      paymentProof,
      tradeNo,
      clientSession
    };
  } catch {
    return null;
  }
}

export function buildPaymentValidationHeader(params: {
  tradeNo: string;
  outTradeNo: string;
  resourceId: string;
}): string {
  return base64UrlEncode(
    JSON.stringify({
      trade_no: params.tradeNo,
      out_trade_no: params.outTradeNo,
      validated: true,
      resource_id: params.resourceId
    })
  );
}
