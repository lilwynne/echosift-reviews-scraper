import crypto from "node:crypto";
import { AlipaySdk } from "alipay-sdk";
import { getCachedAnalysis, setCachedAnalysis } from "../analysis-cache.ts";
import {
  getWebAnalysisMaxReviews,
  getWebAnalysisReviewTextMaxChars,
  getWebAnalysisSelectedReviewLimit
} from "../analyze-jobs.ts";
import { runAnalyzePipeline } from "../analyze-pipeline.ts";
import { createAnalysisCacheKey, normalizeAnalysisUrl } from "../api-guards.ts";
import { languages, type Language } from "../mock-data.ts";
import { validateReviewSourceUrl } from "../reviews.ts";
import {
  type A2MAlipayConfig,
  DEFAULT_A2M_RESOURCE_PATH,
  getA2MAlipayConfig,
  getConfiguredA2MAmount,
  getConfiguredA2MGoodsName,
  isExactSandboxMode
} from "./config.ts";
import {
  type A2MOrderRecord,
  A2MOrderValidationError,
  getOrderRepository
} from "./order-repository.ts";
import {
  amountsEqual,
  base64UrlEncode,
  buildPaymentNeededPayload,
  buildPaymentValidationHeader,
  detectPrivateKeyType,
  formatISO8601WithTimezone,
  normalizeAmount,
  parsePaymentProofHeader
} from "./protocol.ts";

export type AlipayExecClient = {
  exec(
    method: string,
    params?: { bizContent?: Record<string, unknown> }
  ): Promise<Record<string, unknown>>;
};

export type A2MHandlerResult = {
  status: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
};

export class A2MResourceGenerationError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "A2MResourceGenerationError";
    this.code = code;
    this.status = status;
  }
}

const VALID_LANGUAGES = new Set<Language>(languages.map((item) => item.code));
const ORDER_TTL_MS = 30 * 60 * 1000;

let alipaySdkFactoryForTest:
  | ((config: A2MAlipayConfig) => AlipayExecClient)
  | null = null;

export function __setAlipaySdkFactoryForTest(
  factory: ((config: A2MAlipayConfig) => AlipayExecClient) | null
): void {
  alipaySdkFactoryForTest = factory;
}

function createAlipaySdkClient(config: A2MAlipayConfig): AlipayExecClient {
  if (alipaySdkFactoryForTest) {
    return alipaySdkFactoryForTest(config);
  }

  return new AlipaySdk({
    appId: config.appId,
    privateKey: config.privateKey,
    alipayPublicKey: config.alipayPublicKey,
    gateway: config.gateway,
    timeout: 30_000,
    keyType: detectPrivateKeyType(config.privateKey)
  }) as unknown as AlipayExecClient;
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function buildA2MRequestScope(
  resourceId: string,
  targetUrl: string | undefined,
  language: Language
): string {
  if (targetUrl) {
    return `${resourceId}::analyze::${normalizeAnalysisUrl(targetUrl)}::${language}`;
  }
  return `${resourceId}::snapshot::${language}`;
}

export function parseA2MInputParams(params: {
  url?: unknown;
  language?: unknown;
}):
  | { ok: true; targetUrl?: string; language: Language }
  | { ok: false; status: number; code: string; message: string } {
  let targetUrl: string | undefined;
  if (params.url !== undefined && params.url !== null && params.url !== "") {
    if (typeof params.url !== "string" || !isValidHttpUrl(params.url.trim())) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_URL",
        message: "请输入有效的 http/https 产品链接。"
      };
    }
    targetUrl = params.url.trim();
    const sourceValidation = validateReviewSourceUrl(targetUrl);
    if (!sourceValidation.ok) {
      return {
        ok: false,
        status: 400,
        code: sourceValidation.error.code,
        message: sourceValidation.error.message
      };
    }
  }

  let language: Language = "zh-CN";
  if (
    params.language !== undefined &&
    params.language !== null &&
    params.language !== ""
  ) {
    if (
      typeof params.language !== "string" ||
      !VALID_LANGUAGES.has(params.language as Language)
    ) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_LANGUAGE",
        message: "请选择有效的返回语言（zh-CN、zh-TW、en）。"
      };
    }
    language = params.language as Language;
  }

  return { ok: true, targetUrl, language };
}

function unwrapAlipayResponse(
  raw: Record<string, unknown>,
  snakeKey: string,
  camelKey: string
): Record<string, unknown> {
  const nested = raw[snakeKey] ?? raw[camelKey];
  if (nested && typeof nested === "object") {
    return nested as Record<string, unknown>;
  }
  return raw;
}

function readStringField(
  data: Record<string, unknown>,
  snakeKey: string,
  camelKey: string
): string {
  const value = data[snakeKey] ?? data[camelKey];
  return typeof value === "string" ? value.trim() : "";
}

async function generateEchoSiftResource(params: {
  resourceId: string;
  targetUrl?: string;
  language: Language;
}): Promise<string> {
  const { resourceId, targetUrl, language } = params;

  if (!targetUrl) {
    return JSON.stringify({
      status: "success",
      service_type: "ECHOSIFT_A2M_SERVICE",
      resource_id: resourceId,
      language,
      supported_sources: ["product-hunt", "app-store", "google-play"],
      usage:
        "Pass ?url=<product_url>&language=zh-CN|zh-TW|en to analyze live product reviews.",
      summary: "EchoSift AI 评价分析服务按量付费接口已验证并完成履约。",
      generated_at: formatISO8601WithTimezone(new Date())
    });
  }

  const maxReviews = getWebAnalysisMaxReviews();
  const selectedReviewLimit = getWebAnalysisSelectedReviewLimit();
  const reviewTextMaxChars = getWebAnalysisReviewTextMaxChars();
  const cacheKey = createAnalysisCacheKey(targetUrl, language, {
    maxReviews,
    selectedReviewLimit,
    reviewTextMaxChars
  });

  const cached = getCachedAnalysis(cacheKey);
  if (cached) {
    return JSON.stringify({
      status: "success",
      service_type: "ECHOSIFT_FEEDBACK_ANALYSIS",
      resource_id: resourceId,
      cached: true,
      generated_at: formatISO8601WithTimezone(new Date()),
      data: cached
    });
  }

  const pipelineResult = await runAnalyzePipeline({
    url: targetUrl,
    language,
    maxReviews,
    selectedReviewLimit,
    reviewTextMaxChars
  });

  if (!pipelineResult.ok) {
    throw new A2MResourceGenerationError(
      pipelineResult.error.code,
      pipelineResult.error.message,
      pipelineResult.status >= 400 ? pipelineResult.status : 502
    );
  }

  if (pipelineResult.response.reviewCount > 0) {
    setCachedAnalysis(cacheKey, pipelineResult.response);
  }

  return JSON.stringify({
    status: "success",
    service_type: "ECHOSIFT_FEEDBACK_ANALYSIS",
    resource_id: resourceId,
    cached: false,
    generated_at: formatISO8601WithTimezone(new Date()),
    data: pipelineResult.response
  });
}

async function sendFulfillmentConfirm(
  alipaySdk: AlipayExecClient,
  tradeNo: string
): Promise<boolean> {
  if (!tradeNo) {
    return false;
  }

  try {
    const rawResponse = await alipaySdk.exec(
      "alipay.aipay.agent.fulfillment.confirm",
      {
        bizContent: {
          trade_no: tradeNo
        }
      }
    );

    const responseData = unwrapAlipayResponse(
      rawResponse,
      "alipay_aipay_agent_fulfillment_confirm_response",
      "alipayAipayAgentFulfillmentConfirmResponse"
    );

    if (responseData.code === "10000" || responseData.code === 10000) {
      return true;
    }

    const errorCode =
      readStringField(responseData, "sub_code", "subCode") ||
      readStringField(responseData, "error_code", "errorCode");
    const errorMessage =
      readStringField(responseData, "sub_msg", "subMsg") ||
      readStringField(responseData, "msg", "msg") ||
      "履约确认失败";
    console.error("[A2M_FULFILLMENT_CONFIRM_FAILED]", {
      tradeNo,
      errorCode,
      errorMessage
    });
    return false;
  } catch (error) {
    console.error("[A2M_FULFILLMENT_CONFIRM_ERROR]", {
      tradeNo,
      message: error instanceof Error ? error.message : String(error)
    });
    return false;
  }
}

async function createPaymentRequiredResponse(params: {
  config: A2MAlipayConfig;
  resourceId: string;
  requestScope: string;
  targetUrl?: string;
  language: Language;
}): Promise<A2MHandlerResult> {
  const { config, resourceId, requestScope, targetUrl, language } = params;
  const repository = getOrderRepository(config);

  const outTradeNo = `ORDER_${Date.now()}_${crypto
    .randomUUID()
    .replace(/-/g, "")
    .slice(0, 12)}`;
  const amount = getConfiguredA2MAmount(config);
  const goodsName = getConfiguredA2MGoodsName();
  const now = Date.now();
  const payBeforeStr = formatISO8601WithTimezone(
    new Date(now + ORDER_TTL_MS)
  );
  const nowIso = new Date(now).toISOString();

  const order: A2MOrderRecord = {
    outTradeNo,
    amount,
    currency: "CNY",
    resourceId,
    requestScope,
    goodsName,
    targetUrl,
    language,
    payBefore: payBeforeStr,
    orderStatus: "PENDING_PAYMENT",
    fulfillStatus: "UNFULFILLED",
    createdAt: nowIso,
    updatedAt: nowIso
  };

  await repository.createPending(order);

  const paymentNeeded = buildPaymentNeededPayload({
    config,
    outTradeNo,
    amount,
    resourceId,
    goodsName,
    payBefore: payBeforeStr
  });
  const paymentNeededEncoded = base64UrlEncode(JSON.stringify(paymentNeeded));

  return {
    status: 402,
    headers: {
      "Payment-Needed": paymentNeededEncoded,
      "Cache-Control": "no-store"
    },
    body: {
      code: "Payment-Needed",
      message: "需要支付",
      out_trade_no: outTradeNo,
      amount,
      currency: "CNY",
      goods_name: goodsName,
      resource_id: resourceId
    }
  };
}

function buildSuccessfulResourceResponse(params: {
  tradeNo: string;
  outTradeNo: string;
  resourceId: string;
  serviceResult: string;
  alreadyFulfilled: boolean;
}): A2MHandlerResult {
  let parsedContent: unknown = params.serviceResult;
  try {
    parsedContent = JSON.parse(params.serviceResult) as unknown;
  } catch {
    // keep raw string if non-JSON
  }

  return {
    status: 200,
    headers: {
      "Payment-Validation": buildPaymentValidationHeader({
        tradeNo: params.tradeNo,
        outTradeNo: params.outTradeNo,
        resourceId: params.resourceId
      }),
      "Cache-Control": "no-store"
    },
    body: {
      resource_id: params.resourceId,
      content: parsedContent,
      trade_no: params.tradeNo,
      out_trade_no: params.outTradeNo,
      already_fulfilled: params.alreadyFulfilled,
      fulfillment_confirmed: true
    }
  };
}

export async function handleA2MResourceRequest(params: {
  paymentProofHeader: string | null | undefined;
  resourceId?: string;
  url?: unknown;
  language?: unknown;
}): Promise<A2MHandlerResult> {
  const inputValidation = parseA2MInputParams({
    url: params.url,
    language: params.language
  });
  if (!inputValidation.ok) {
    return {
      status: inputValidation.status,
      headers: { "Cache-Control": "no-store" },
      body: {
        error: {
          code: inputValidation.code,
          message: inputValidation.message
        }
      }
    };
  }

  const resourceId = params.resourceId || DEFAULT_A2M_RESOURCE_PATH;
  const { targetUrl, language } = inputValidation;
  const requestScope = buildA2MRequestScope(resourceId, targetUrl, language);

  let config: A2MAlipayConfig;
  try {
    config = getA2MAlipayConfig();
  } catch (error) {
    console.error("[A2M_CONFIG_ERROR]", {
      message: error instanceof Error ? error.message : String(error)
    });
    return {
      status: 500,
      headers: { "Cache-Control": "no-store" },
      body: {
        code: "A2M_CONFIG_ERROR",
        message: "支付宝按量付费配置不可用，请检查沙箱或生产配置。"
      }
    };
  }

  try {
    const parsedProof = parsePaymentProofHeader(params.paymentProofHeader);
    if (!parsedProof) {
      return await createPaymentRequiredResponse({
        config,
        resourceId,
        requestScope,
        targetUrl,
        language
      });
    }

    const alipaySdk = createAlipaySdkClient(config);
    const verifyBizContent: Record<string, string> = {
      payment_proof: parsedProof.paymentProof,
      trade_no: parsedProof.tradeNo
    };
    if (parsedProof.clientSession) {
      verifyBizContent.client_session = parsedProof.clientSession;
    }

    const rawVerifyResponse = await alipaySdk.exec(
      "alipay.aipay.agent.payment.verify",
      {
        bizContent: verifyBizContent
      }
    );

    const responseData = unwrapAlipayResponse(
      rawVerifyResponse,
      "alipay_aipay_agent_payment_verify_response",
      "alipayAipayAgentPaymentVerifyResponse"
    );

    if (responseData.code !== "10000" && responseData.code !== 10000) {
      console.error("[A2M_PAYMENT_VERIFY_REJECTED]", {
        code: responseData.code,
        subCode: readStringField(responseData, "sub_code", "subCode")
      });
      return await createPaymentRequiredResponse({
        config,
        resourceId,
        requestScope,
        targetUrl,
        language
      });
    }

    const returnedTradeNo = readStringField(
      responseData,
      "trade_no",
      "tradeNo"
    );
    const verifyOutTradeNo = readStringField(
      responseData,
      "out_trade_no",
      "outTradeNo"
    );
    const returnedAmount = responseData.amount;
    const returnedResourceId = readStringField(
      responseData,
      "resource_id",
      "resourceId"
    );
    const active = responseData.active;

    const repository = getOrderRepository(config);
    const order = verifyOutTradeNo
      ? await repository.findByOutTradeNo(verifyOutTradeNo)
      : null;

    const sandboxMode = isExactSandboxMode(config);
    const verifyTradeNo =
      returnedTradeNo || (sandboxMode ? parsedProof.tradeNo : "");
    const amountMissing =
      returnedAmount === undefined ||
      returnedAmount === null ||
      returnedAmount === "";
    const verifyAmount =
      amountMissing && sandboxMode && order ? order.amount : returnedAmount;
    const resourceIdVerified =
      returnedResourceId || (sandboxMode && order ? order.resourceId : "");

    if (process.env.A2M_DEBUG === "true") {
      console.info("[A2M_VERIFY_FIELDS]", {
        code: responseData.code,
        tradeNo: verifyTradeNo,
        outTradeNo: verifyOutTradeNo,
        resourceId: resourceIdVerified,
        active
      });
    }

    const normalizedVerifyAmount = normalizeAmount(verifyAmount);
    const fulfillmentInProgress = Boolean(
      order &&
        (order.fulfillStatus === "PENDING_CONFIRM" ||
          order.fulfillStatus === "FULFILLED")
    );
    const orderUsable = Boolean(
      order &&
        order.currency === "CNY" &&
        (order.orderStatus === "PENDING_PAYMENT" ||
          order.orderStatus === "PAID") &&
        (order.fulfillStatus === "UNFULFILLED" ||
          order.fulfillStatus === "PENDING_CONFIRM" ||
          order.fulfillStatus === "FULFILLED") &&
        (fulfillmentInProgress || Date.parse(order.payBefore) > Date.now())
    );

    const basicValid =
      active === true &&
      Boolean(verifyTradeNo) &&
      verifyTradeNo === parsedProof.tradeNo &&
      Boolean(verifyOutTradeNo) &&
      Boolean(resourceIdVerified) &&
      Boolean(order) &&
      normalizedVerifyAmount !== null &&
      amountsEqual(order?.amount, normalizedVerifyAmount) &&
      order?.resourceId === resourceIdVerified &&
      resourceIdVerified === resourceId &&
      order?.requestScope === requestScope &&
      orderUsable;

    if (!basicValid || normalizedVerifyAmount === null) {
      return await createPaymentRequiredResponse({
        config,
        resourceId,
        requestScope,
        targetUrl,
        language
      });
    }

    let fulfillment;
    try {
      fulfillment = await repository.prepareFulfillment({
        outTradeNo: verifyOutTradeNo,
        tradeNo: verifyTradeNo,
        expectedAmount: normalizedVerifyAmount,
        expectedResourceId: resourceIdVerified,
        expectedRequestScope: requestScope,
        createResource: () =>
          generateEchoSiftResource({
            resourceId: resourceIdVerified,
            targetUrl: order?.targetUrl ?? targetUrl,
            language: (order?.language as Language | undefined) ?? language
          })
      });
    } catch (error) {
      if (error instanceof A2MOrderValidationError) {
        console.error("[A2M_PREPARE_FULFILLMENT_REJECTED]", {
          code: error.code,
          outTradeNo: verifyOutTradeNo
        });
        return await createPaymentRequiredResponse({
          config,
          resourceId,
          requestScope,
          targetUrl,
          language
        });
      }
      if (error instanceof A2MResourceGenerationError) {
        return {
          status: error.status,
          headers: { "Cache-Control": "no-store" },
          body: {
            code: error.code,
            message: error.message
          }
        };
      }
      throw error;
    }

    if (fulfillment.state === "FULFILLED") {
      return buildSuccessfulResourceResponse({
        tradeNo: verifyTradeNo,
        outTradeNo: verifyOutTradeNo,
        resourceId: resourceIdVerified,
        serviceResult: fulfillment.serviceResult,
        alreadyFulfilled: true
      });
    }

    const fulfillmentConfirmed = await sendFulfillmentConfirm(
      alipaySdk,
      verifyTradeNo
    );
    if (!fulfillmentConfirmed) {
      return {
        status: 502,
        headers: { "Cache-Control": "no-store" },
        body: {
          code: "FULFILLMENT_CONFIRM_FAILED",
          message: "资源已生成但履约确认失败，请稍后使用同一 Payment-Proof 重试"
        }
      };
    }

    await repository.markFulfilled(verifyOutTradeNo, verifyTradeNo);

    return buildSuccessfulResourceResponse({
      tradeNo: verifyTradeNo,
      outTradeNo: verifyOutTradeNo,
      resourceId: resourceIdVerified,
      serviceResult: fulfillment.serviceResult,
      alreadyFulfilled: false
    });
  } catch (error) {
    console.error("[A2M_HANDLER_ERROR]", {
      message: error instanceof Error ? error.message : String(error)
    });
    return {
      status: 500,
      headers: { "Cache-Control": "no-store" },
      body: {
        code: "VERIFY_FAILED",
        message:
          "支付凭证验证或订单处理失败：" +
          (error instanceof Error ? error.message : String(error))
      }
    };
  }
}
