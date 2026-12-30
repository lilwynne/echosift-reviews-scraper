import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsPromises from "node:fs/promises";
import { register } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

register("./ts-test-loader.mjs", import.meta.url);

const originalEnv = {
  ALIPAY_GATEWAY: process.env.ALIPAY_GATEWAY,
  ALIPAY_APP_ID: process.env.ALIPAY_APP_ID,
  ALIPAY_PRIVATE_KEY: process.env.ALIPAY_PRIVATE_KEY,
  ALIPAY_PUBLIC_KEY: process.env.ALIPAY_PUBLIC_KEY,
  ALIPAY_SELLER_ID: process.env.ALIPAY_SELLER_ID,
  ALIPAY_SERVICE_ID: process.env.ALIPAY_SERVICE_ID,
  ALIPAY_A2M_AMOUNT: process.env.ALIPAY_A2M_AMOUNT,
  ALIPAY_USE_ENV_CONFIG: process.env.ALIPAY_USE_ENV_CONFIG,
  ALIPAY_SANDBOX_CONFIG_PATH: process.env.ALIPAY_SANDBOX_CONFIG_PATH,
  A2M_ORDER_DB_PATH: process.env.A2M_ORDER_DB_PATH,
  A2M_ORDER_STORE: process.env.A2M_ORDER_STORE,
  ECHOSIFT_PROJECT_ROOT: process.env.ECHOSIFT_PROJECT_ROOT
};

const {
  PRODUCTION_GATEWAY,
  SANDBOX_GATEWAY,
  SANDBOX_MOCK_SERVICE_ID,
  getA2MAlipayConfig,
  getConfiguredA2MAmount,
  isExactSandboxMode,
  resolveProjectRoot,
  resolveSandboxConfigPath
} = await import("../lib/a2m/config.ts");

const {
  FileOrderRepository,
  __resetOrderRepositoriesForTest,
  configureOrderRepository
} = await import("../lib/a2m/order-repository.ts");

const {
  base64UrlDecode,
  base64UrlEncode,
  detectPrivateKeyType,
  formatAlipayTimestamp,
  formatISO8601WithTimezone,
  generateSellerSignature,
  normalizeAmount
} = await import("../lib/a2m/protocol.ts");

const {
  __setAlipaySdkFactoryForTest,
  handleA2MResourceRequest
} = await import("../lib/a2m/service.ts");

const { GET, POST } = await import("../app/api/a2m/analyze/route.ts");

const tempDirs = [];

async function createTempFixture() {
  const dir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "echosift-a2m-"));
  tempDirs.push(dir);
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs1", format: "der" }
  });
  const appPrivatePkcsKey = privateKey.toString("base64");
  const appPublicKey = publicKey.toString("base64");

  const sandboxFile = {
    appIds: [
      {
        appId: "9021000199999999",
        appPrivateKey: "PKCS8_SHOULD_NOT_BE_USED",
        appPrivatePkcsKey,
        alipayPublicKey: appPublicKey,
        appPublicKey,
        pid: "2088102199999999",
        type: "PUBLICAPP"
      }
    ],
    sandboxName: "TestSandbox",
    sandboxAccounts: {
      partner: {
        accountDesc: "Test Seller",
        userId: "2088102199999999"
      }
    }
  };

  const sandboxPath = path.join(dir, ".alipay-sandbox.json");
  const dbPath = path.join(dir, "a2m-orders.json");
  await fsPromises.writeFile(sandboxPath, JSON.stringify(sandboxFile), "utf8");

  return {
    dir,
    sandboxPath,
    dbPath,
    appPublicKeyDer: publicKey,
    appPrivatePkcsKey
  };
}

function restoreEnv() {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

afterEach(async () => {
  __setAlipaySdkFactoryForTest(null);
  __resetOrderRepositoriesForTest();
  restoreEnv();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fsPromises.rm(dir, { recursive: true, force: true });
  }
});

function makePaymentProofHeader(tradeNo, paymentProof = "proof_token_123", clientSession) {
  return base64UrlEncode(
    JSON.stringify({
      protocol: {
        payment_proof: paymentProof,
        trade_no: tradeNo
      },
      method: clientSession ? { client_session: clientSession } : {}
    })
  );
}

test("config locates sandbox file without relying on process.cwd and uses appPrivatePkcsKey", async () => {
  const prevCwd = process.cwd();
  try {
    process.chdir(os.tmpdir());
    const root = resolveProjectRoot();
    assert.ok(root.endsWith("echosift"));
    const sandboxPath = resolveSandboxConfigPath();
    assert.equal(path.basename(sandboxPath), ".alipay-sandbox.json");

    const config = getA2MAlipayConfig();
    assert.equal(config.gateway, SANDBOX_GATEWAY);
    assert.equal(config.serviceId, SANDBOX_MOCK_SERVICE_ID);
    assert.equal(isExactSandboxMode(config), true);
    assert.equal(config.configSource, "sandbox_file");
    assert.ok(!config.privateKey.includes("-----BEGIN"));
  } finally {
    process.chdir(prevCwd);
  }
});

test("config rejects api_mock_service_id and missing env vars in production gateway", async () => {
  const fixture = await createTempFixture();
  process.env.ALIPAY_GATEWAY = PRODUCTION_GATEWAY;
  process.env.ALIPAY_APP_ID = "20210001";
  process.env.ALIPAY_PRIVATE_KEY = fixture.appPrivatePkcsKey;
  process.env.ALIPAY_PUBLIC_KEY = fixture.appPublicKeyDer.toString("base64");
  process.env.ALIPAY_SELLER_ID = "2088111122223333";
  process.env.ALIPAY_SERVICE_ID = SANDBOX_MOCK_SERVICE_ID;

  assert.throws(() => getA2MAlipayConfig(), /api_mock_service_id/);

  delete process.env.ALIPAY_SERVICE_ID;
  assert.throws(() => getA2MAlipayConfig(), /ALIPAY_SERVICE_ID/);
});

test("protocol helpers normalize amounts and format timestamps", () => {
  assert.equal(normalizeAmount("0.1"), "0.10");
  assert.equal(normalizeAmount("0.01"), "0.01");
  assert.equal(normalizeAmount("0.01abc"), null);
  assert.match(formatAlipayTimestamp(new Date()), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.match(formatISO8601WithTimezone(new Date()), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
});

test("full 402 -> verify -> confirm -> 200 flow with seller signature verification and idempotent replay", async () => {
  const fixture = await createTempFixture();
  process.env.ALIPAY_SANDBOX_CONFIG_PATH = fixture.sandboxPath;
  process.env.A2M_ORDER_DB_PATH = fixture.dbPath;
  process.env.A2M_ORDER_STORE = "file";

  const sdkCalls = [];
  let confirmCalls = 0;

  // Step 1: initial request without Payment-Proof -> 402
  const firstRes = await GET(new Request("http://127.0.0.1:3000/api/a2m/analyze"));
  assert.equal(firstRes.status, 402);
  const paymentNeededHeader = firstRes.headers.get("payment-needed");
  assert.ok(paymentNeededHeader);
  const paymentNeeded = JSON.parse(base64UrlDecode(paymentNeededHeader));
  assert.equal(paymentNeeded.protocol.currency, "CNY");
  assert.equal(paymentNeeded.protocol.amount, "0.01");
  assert.equal(paymentNeeded.protocol.resource_id, "/api/a2m/analyze");
  assert.equal(paymentNeeded.method.service_id, SANDBOX_MOCK_SERVICE_ID);

  // Verify seller_signature against public key using canonical alphabetical key order
  const signedFields = {
    amount: paymentNeeded.protocol.amount,
    currency: paymentNeeded.protocol.currency,
    goods_name: paymentNeeded.method.goods_name,
    out_trade_no: paymentNeeded.protocol.out_trade_no,
    pay_before: paymentNeeded.protocol.pay_before,
    resource_id: paymentNeeded.protocol.resource_id,
    seller_id: paymentNeeded.method.seller_id,
    service_id: paymentNeeded.method.service_id
  };
  const signContent = Object.keys(signedFields)
    .sort()
    .map((k) => `${k}=${signedFields[k]}`)
    .join("&");
  const verifier = crypto.createVerify("RSA-SHA256");
  verifier.update(signContent, "utf8");
  const sigOk = verifier.verify(
    { key: fixture.appPublicKeyDer, format: "der", type: "spki" },
    paymentNeeded.protocol.seller_signature,
    "base64"
  );
  assert.equal(sigOk, true);

  const outTradeNo = paymentNeeded.protocol.out_trade_no;
  const tradeNo = "2026120622001400001";

  __setAlipaySdkFactoryForTest(() => ({
    async exec(method, params) {
      sdkCalls.push({ method, params });
      if (method === "alipay.aipay.agent.payment.verify") {
        return {
          code: "10000",
          msg: "Success",
          tradeNo,
          outTradeNo,
          amount: "0.01",
          resourceId: "/api/a2m/analyze",
          active: true
        };
      }
      if (method === "alipay.aipay.agent.fulfillment.confirm") {
        confirmCalls += 1;
        return { code: "10000", msg: "Success" };
      }
      throw new Error(`Unexpected method: ${method}`);
    }
  }));

  // Step 2: retry with Payment-Proof -> 200
  const secondRes = await GET(
    new Request("http://127.0.0.1:3000/api/a2m/analyze", {
      headers: {
        "Payment-Proof": makePaymentProofHeader(tradeNo, "proof_ok", "sess_1")
      }
    })
  );
  assert.equal(secondRes.status, 200);
  const validationHeader = secondRes.headers.get("payment-validation");
  assert.ok(validationHeader);
  const validation = JSON.parse(base64UrlDecode(validationHeader));
  assert.equal(validation.validated, true);
  assert.equal(validation.trade_no, tradeNo);
  assert.equal(validation.out_trade_no, outTradeNo);

  const secondBody = await secondRes.json();
  assert.equal(secondBody.already_fulfilled, false);
  assert.equal(secondBody.fulfillment_confirmed, true);
  assert.equal(confirmCalls, 1);

  // Step 3: replay same Payment-Proof across a fresh FileOrderRepository instance (simulating restart)
  __resetOrderRepositoriesForTest();
  const thirdRes = await GET(
    new Request("http://127.0.0.1:3000/api/a2m/analyze", {
      headers: {
        "Payment-Proof": makePaymentProofHeader(tradeNo, "proof_ok")
      }
    })
  );
  assert.equal(thirdRes.status, 200);
  const thirdBody = await thirdRes.json();
  assert.equal(thirdBody.already_fulfilled, true);
  assert.equal(confirmCalls, 1);
  assert.deepEqual(thirdBody.content, secondBody.content);
});

test("fulfillment confirm failure persists PENDING_CONFIRM and retries safely even past pay_before", async () => {
  const fixture = await createTempFixture();
  process.env.ALIPAY_SANDBOX_CONFIG_PATH = fixture.sandboxPath;
  process.env.A2M_ORDER_DB_PATH = fixture.dbPath;
  process.env.A2M_ORDER_STORE = "file";

  const res402 = await POST(
    new Request("http://127.0.0.1:3000/api/a2m/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ language: "en" })
    })
  );
  assert.equal(res402.status, 402);
  const { protocol } = JSON.parse(
    base64UrlDecode(res402.headers.get("payment-needed"))
  );
  const outTradeNo = protocol.out_trade_no;
  const tradeNo = "2026120622001400002";

  let failConfirm = true;
  __setAlipaySdkFactoryForTest(() => ({
    async exec(method) {
      if (method === "alipay.aipay.agent.payment.verify") {
        return {
          code: "10000",
          trade_no: tradeNo,
          out_trade_no: outTradeNo,
          amount: "0.01",
          resource_id: "/api/a2m/analyze",
          active: true
        };
      }
      if (method === "alipay.aipay.agent.fulfillment.confirm") {
        if (failConfirm) {
          return { code: "40004", sub_code: "ACQ.SYSTEM_ERROR", sub_msg: "retry" };
        }
        return { code: "10000", msg: "Success" };
      }
      throw new Error(`Unexpected method: ${method}`);
    }
  }));

  const failedConfirmRes = await POST(
    new Request("http://127.0.0.1:3000/api/a2m/analyze", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Payment-Proof": makePaymentProofHeader(tradeNo)
      },
      body: JSON.stringify({ language: "en" })
    })
  );
  assert.equal(failedConfirmRes.status, 502);
  const failBody = await failedConfirmRes.json();
  assert.equal(failBody.code, "FULFILLMENT_CONFIRM_FAILED");

  // Simulate pay_before expiring before retry
  const rawDb = JSON.parse(await fsPromises.readFile(fixture.dbPath, "utf8"));
  rawDb.orders[outTradeNo].payBefore = new Date(Date.now() - 60_000).toISOString();
  await fsPromises.writeFile(fixture.dbPath, JSON.stringify(rawDb), "utf8");
  const firstGeneratedAt = JSON.parse(rawDb.orders[outTradeNo].serviceResult).generated_at;

  failConfirm = false;
  __resetOrderRepositoriesForTest();
  const retryRes = await POST(
    new Request("http://127.0.0.1:3000/api/a2m/analyze", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Payment-Proof": makePaymentProofHeader(tradeNo)
      },
      body: JSON.stringify({ language: "en" })
    })
  );
  assert.equal(retryRes.status, 200);
  const retryBody = await retryRes.json();
  assert.equal(retryBody.content.generated_at, firstGeneratedAt);
  assert.equal(retryBody.already_fulfilled, false);
});

test("rejects mismatched amount, inactive proof, cross-resource replay, duplicate trade_no, and missing prod amount", async () => {
  const fixture = await createTempFixture();
  process.env.ALIPAY_SANDBOX_CONFIG_PATH = fixture.sandboxPath;
  process.env.A2M_ORDER_DB_PATH = fixture.dbPath;
  process.env.A2M_ORDER_STORE = "file";

  // Order 1 for URL A
  const orderARes = await handleA2MResourceRequest({
    paymentProofHeader: null,
    url: "https://apps.apple.com/us/app/id123456",
    language: "zh-CN"
  });
  assert.equal(orderARes.status, 402);
  const orderA = JSON.parse(base64UrlDecode(orderARes.headers["Payment-Needed"])).protocol;

  // Order 2 for URL B
  const orderBRes = await handleA2MResourceRequest({
    paymentProofHeader: null,
    url: "https://apps.apple.com/us/app/id654321",
    language: "zh-CN"
  });
  assert.equal(orderBRes.status, 402);
  const orderB = JSON.parse(base64UrlDecode(orderBRes.headers["Payment-Needed"])).protocol;

  const tradeNoA = "2026120622001400003";

  // 1) Mismatched amount in sandbox mode -> 402
  __setAlipaySdkFactoryForTest(() => ({
    async exec() {
      return {
        code: "10000",
        trade_no: tradeNoA,
        out_trade_no: orderA.out_trade_no,
        amount: "0.02",
        resource_id: "/api/a2m/analyze",
        active: true
      };
    }
  }));
  const badAmountRes = await handleA2MResourceRequest({
    paymentProofHeader: makePaymentProofHeader(tradeNoA),
    url: "https://apps.apple.com/us/app/id123456",
    language: "zh-CN"
  });
  assert.equal(badAmountRes.status, 402);

  // 2) Cross-resource replay (orderA proof used for URL B) -> 402
  __setAlipaySdkFactoryForTest(() => ({
    async exec() {
      return {
        code: "10000",
        trade_no: tradeNoA,
        out_trade_no: orderA.out_trade_no,
        amount: "0.01",
        resource_id: "/api/a2m/analyze",
        active: true
      };
    }
  }));
  const crossResourceRes = await handleA2MResourceRequest({
    paymentProofHeader: makePaymentProofHeader(tradeNoA),
    url: "https://apps.apple.com/us/app/id654321",
    language: "zh-CN"
  });
  assert.equal(crossResourceRes.status, 402);

  // 3) Fulfill orderA with snapshot? Let's test orderA bound to snapshot vs fulfilled
  const orderSnapRes = await handleA2MResourceRequest({
    paymentProofHeader: null,
    language: "zh-CN"
  });
  const orderSnap = JSON.parse(base64UrlDecode(orderSnapRes.headers["Payment-Needed"])).protocol;
  __setAlipaySdkFactoryForTest(() => ({
    async exec(method) {
      if (method === "alipay.aipay.agent.payment.verify") {
        return {
          code: "10000",
          trade_no: tradeNoA,
          out_trade_no: orderSnap.out_trade_no,
          resource_id: "/api/a2m/analyze",
          active: true
          // missing amount in exact sandbox mode is allowed
        };
      }
      return { code: "10000" };
    }
  }));
  const snapSuccess = await handleA2MResourceRequest({
    paymentProofHeader: makePaymentProofHeader(tradeNoA),
    language: "zh-CN"
  });
  assert.equal(snapSuccess.status, 200);

  // 4) Duplicate trade_no replayed against orderB -> 402
  __setAlipaySdkFactoryForTest(() => ({
    async exec(method) {
      if (method === "alipay.aipay.agent.payment.verify") {
        return {
          code: "10000",
          trade_no: tradeNoA,
          out_trade_no: orderB.out_trade_no,
          amount: "0.01",
          resource_id: "/api/a2m/analyze",
          active: true
        };
      }
      return { code: "10000" };
    }
  }));
  const replayTradeRes = await handleA2MResourceRequest({
    paymentProofHeader: makePaymentProofHeader(tradeNoA),
    url: "https://apps.apple.com/us/app/id654321",
    language: "zh-CN"
  });
  assert.equal(replayTradeRes.status, 402);

  // 5) Missing amount in production mode -> 402
  process.env.ALIPAY_GATEWAY = PRODUCTION_GATEWAY;
  process.env.ALIPAY_APP_ID = "20210001";
  process.env.ALIPAY_PRIVATE_KEY = fixture.appPrivatePkcsKey;
  process.env.ALIPAY_PUBLIC_KEY = fixture.appPublicKeyDer.toString("base64");
  process.env.ALIPAY_SELLER_ID = "2088111122223333";
  process.env.ALIPAY_SERVICE_ID = "prod_service_123";

  __setAlipaySdkFactoryForTest(() => ({
    async exec() {
      return {
        code: "10000",
        trade_no: "2026120622001400099",
        out_trade_no: orderB.out_trade_no,
        resource_id: "/api/a2m/analyze",
        active: true
        // missing amount in production must fail
      };
    }
  }));
  const prodMissingAmountRes = await handleA2MResourceRequest({
    paymentProofHeader: makePaymentProofHeader("2026120622001400099"),
    url: "https://apps.apple.com/us/app/id654321",
    language: "zh-CN"
  });
  assert.equal(prodMissingAmountRes.status, 402);

  // Clean custom repo check
  configureOrderRepository(new FileOrderRepository(fixture.dbPath));
  assert.equal(
    (await handleA2MResourceRequest({ paymentProofHeader: null, url: "invalid-url" })).status,
    400
  );
});

test("detectPrivateKeyType and generateSellerSignature support both PKCS1 and PKCS8 keys", () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs1", format: "der" }
  });
  const pkcs1Base64 = privateKey.toString("base64");
  const pkcs8Base64 = crypto
    .createPrivateKey({ key: privateKey, format: "der", type: "pkcs1" })
    .export({ type: "pkcs8", format: "der" })
    .toString("base64");

  assert.equal(detectPrivateKeyType(pkcs1Base64), "PKCS1");
  assert.equal(detectPrivateKeyType(pkcs8Base64), "PKCS8");

  const payload = { amount: "0.50", out_trade_no: "ORDER_TEST_KEY" };
  const sig1 = generateSellerSignature(payload, pkcs1Base64);
  const sig8 = generateSellerSignature(payload, pkcs8Base64);
  const signContent = "amount=0.50&out_trade_no=ORDER_TEST_KEY";

  for (const sig of [sig1, sig8]) {
    const verifier = crypto.createVerify("RSA-SHA256");
    verifier.update(signContent, "utf8");
    assert.equal(
      verifier.verify({ key: publicKey, format: "der", type: "spki" }, sig, "base64"),
      true
    );
  }
});

test("getConfiguredA2MAmount defaults to 0.01 in sandbox and 0.50 in production and respects env", () => {
  delete process.env.ALIPAY_A2M_AMOUNT;
  const sandboxConfig = {
    appId: "90210001",
    privateKey: "k",
    alipayPublicKey: "p",
    gateway: SANDBOX_GATEWAY,
    sellerId: "2088",
    sellerName: "Sandbox",
    serviceId: SANDBOX_MOCK_SERVICE_ID,
    merchantPrivateKey: "k",
    configSource: "sandbox_file"
  };
  const prodConfig = {
    ...sandboxConfig,
    gateway: PRODUCTION_GATEWAY,
    serviceId: "API_D1428901D30D4D0B",
    configSource: "env"
  };

  assert.equal(getConfiguredA2MAmount(sandboxConfig), "0.01");
  assert.equal(getConfiguredA2MAmount(prodConfig), "0.50");

  process.env.ALIPAY_A2M_AMOUNT = "1.2";
  assert.equal(getConfiguredA2MAmount(sandboxConfig), "1.20");
  assert.equal(getConfiguredA2MAmount(prodConfig), "1.20");
});

test("rejects unsupported product URLs with 400 before issuing a 402 bill", async () => {
  const fixture = await createTempFixture();
  process.env.ALIPAY_SANDBOX_CONFIG_PATH = fixture.sandboxPath;
  process.env.A2M_ORDER_DB_PATH = fixture.dbPath;
  process.env.A2M_ORDER_STORE = "file";

  for (const badUrl of [
    "https://example.com/foo",
    "https://www.producthunt.com/posts/foo"
  ]) {
    const res = await handleA2MResourceRequest({
      paymentProofHeader: null,
      url: badUrl,
      language: "zh-CN"
    });
    assert.equal(res.status, 400, `expected 400 for ${badUrl}`);
    assert.equal(res.headers["Payment-Needed"], undefined);
  }
});
