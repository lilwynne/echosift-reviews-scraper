import crypto from "node:crypto";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { Redis } from "@upstash/redis";
import {
  type A2MAlipayConfig,
  isExactSandboxMode,
  resolveProjectRoot
} from "./config.ts";
import { amountsEqual } from "./protocol.ts";

export type A2MOrderStatus = "PENDING_PAYMENT" | "PAID";
export type A2MFulfillStatus = "UNFULFILLED" | "PENDING_CONFIRM" | "FULFILLED";

export type A2MOrderRecord = {
  outTradeNo: string;
  tradeNo?: string;
  amount: string;
  currency: "CNY";
  resourceId: string;
  requestScope: string;
  goodsName: string;
  targetUrl?: string;
  language?: string;
  payBefore: string;
  orderStatus: A2MOrderStatus;
  fulfillStatus: A2MFulfillStatus;
  serviceResult?: string;
  createdAt: string;
  updatedAt: string;
};

export type PrepareFulfillmentInput = {
  outTradeNo: string;
  tradeNo: string;
  expectedAmount: string;
  expectedResourceId: string;
  expectedRequestScope: string;
  createResource: () => Promise<string> | string;
};

export type PrepareFulfillmentResult = {
  state: "PENDING_CONFIRM" | "FULFILLED";
  serviceResult: string;
  order: A2MOrderRecord;
};

export interface A2MOrderRepository {
  createPending(order: A2MOrderRecord): Promise<void>;
  findByOutTradeNo(outTradeNo: string): Promise<A2MOrderRecord | null>;
  prepareFulfillment(
    input: PrepareFulfillmentInput
  ): Promise<PrepareFulfillmentResult>;
  markFulfilled(outTradeNo: string, tradeNo: string): Promise<A2MOrderRecord>;
}

export class A2MOrderValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "A2MOrderValidationError";
    this.code = code;
  }
}

type FileStoreShape = {
  version: 1;
  orders: Record<string, A2MOrderRecord>;
  tradeIndex: Record<string, string>;
};

const ORDER_TTL_SECONDS = 7 * 24 * 60 * 60;
const FILE_LOCK_STALE_MS = 30_000;
const FILE_LOCK_TIMEOUT_MS = 8_000;
const FILE_LOCK_RETRY_MS = 25;
const REDIS_LOCK_TTL_MS = 30_000;
const REDIS_LOCK_TIMEOUT_MS = 8_000;
const REDIS_LOCK_RETRY_MS = 40;

let customOrderRepository: A2MOrderRepository | null = null;
let defaultFileRepository: FileOrderRepository | null = null;
let defaultRedisRepository: RedisOrderRepository | null = null;

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function hashKey(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex").slice(0, 24);
}

function validateOrderForFulfillment(
  order: A2MOrderRecord | null,
  input: Omit<PrepareFulfillmentInput, "createResource">
): A2MOrderRecord {
  if (!order) {
    throw new A2MOrderValidationError("ORDER_NOT_FOUND", "本地订单不存在");
  }
  if (order.currency !== "CNY") {
    throw new A2MOrderValidationError("INVALID_CURRENCY", "订单币种非 CNY");
  }
  if (!amountsEqual(order.amount, input.expectedAmount)) {
    throw new A2MOrderValidationError("AMOUNT_MISMATCH", "订单金额校验不一致");
  }
  if (order.resourceId !== input.expectedResourceId) {
    throw new A2MOrderValidationError("RESOURCE_MISMATCH", "订单资源标识不一致");
  }
  if (order.requestScope !== input.expectedRequestScope) {
    throw new A2MOrderValidationError(
      "REQUEST_SCOPE_MISMATCH",
      "订单请求上下文与当前资源请求不匹配"
    );
  }
  if (
    order.orderStatus !== "PENDING_PAYMENT" &&
    order.orderStatus !== "PAID"
  ) {
    throw new A2MOrderValidationError(
      "ORDER_STATUS_INVALID",
      "订单状态不允许履约"
    );
  }
  if (order.tradeNo && order.tradeNo !== input.tradeNo) {
    throw new A2MOrderValidationError(
      "ORDER_TRADE_NO_MISMATCH",
      "订单已绑定其他支付宝交易号"
    );
  }

  const fulfillmentInProgress =
    order.fulfillStatus === "PENDING_CONFIRM" ||
    order.fulfillStatus === "FULFILLED";

  if (!fulfillmentInProgress) {
    const payBeforeMs = Date.parse(order.payBefore);
    if (!Number.isFinite(payBeforeMs) || payBeforeMs <= Date.now()) {
      throw new A2MOrderValidationError("ORDER_EXPIRED", "订单已超过支付截止时间");
    }
  }

  return order;
}

async function acquireFileLock(lockPath: string): Promise<() => Promise<void>> {
  await fsPromises.mkdir(path.dirname(lockPath), {
    recursive: true,
    mode: 0o700
  });

  const deadline = Date.now() + FILE_LOCK_TIMEOUT_MS;
  while (true) {
    try {
      const handle = await fsPromises.open(lockPath, "wx", 0o600);
      await handle.writeFile(`${process.pid}:${Date.now()}`, "utf8");
      await handle.close();
      return async () => {
        await fsPromises.unlink(lockPath).catch(() => undefined);
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") {
        throw error;
      }

      try {
        const stat = await fsPromises.stat(lockPath);
        if (Date.now() - stat.mtimeMs > FILE_LOCK_STALE_MS) {
          await fsPromises.unlink(lockPath).catch(() => undefined);
          continue;
        }
      } catch {
        // lock already released by peer
      }

      if (Date.now() >= deadline) {
        throw new Error(`获取订单存储锁超时: ${path.basename(lockPath)}`);
      }
      await wait(FILE_LOCK_RETRY_MS);
    }
  }
}

export class FileOrderRepository implements A2MOrderRepository {
  readonly dbPath: string;
  private readonly locksDir: string;

  constructor(dbPath?: string) {
    this.dbPath =
      dbPath ||
      process.env.A2M_ORDER_DB_PATH?.trim() ||
      path.join(resolveProjectRoot(), ".echosift", "a2m-orders.json");
    this.locksDir = path.join(path.dirname(this.dbPath), ".a2m-locks");
  }

  private async readStoreUnlocked(): Promise<FileStoreShape> {
    try {
      const raw = await fsPromises.readFile(this.dbPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<FileStoreShape>;
      if (
        parsed?.version !== 1 ||
        !parsed.orders ||
        typeof parsed.orders !== "object" ||
        !parsed.tradeIndex ||
        typeof parsed.tradeIndex !== "object"
      ) {
        throw new Error("订单持久化文件结构无效");
      }
      return {
        version: 1,
        orders: parsed.orders,
        tradeIndex: parsed.tradeIndex
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return {
          version: 1,
          orders: {},
          tradeIndex: {}
        };
      }
      throw error;
    }
  }

  private async writeStoreUnlocked(store: FileStoreShape): Promise<void> {
    await fsPromises.mkdir(path.dirname(this.dbPath), {
      recursive: true,
      mode: 0o700
    });
    const tmpPath = `${this.dbPath}.${crypto.randomUUID()}.tmp`;
    await fsPromises.writeFile(tmpPath, JSON.stringify(store, null, 2), {
      encoding: "utf8",
      mode: 0o600
    });
    await fsPromises.rename(tmpPath, this.dbPath);
  }

  private async withDbLock<T>(fn: () => Promise<T>): Promise<T> {
    const release = await acquireFileLock(`${this.dbPath}.lock`);
    try {
      return await fn();
    } finally {
      await release();
    }
  }

  private async withEntityLocks<T>(
    keys: string[],
    fn: () => Promise<T>
  ): Promise<T> {
    const sorted = Array.from(new Set(keys)).sort();
    const releases: Array<() => Promise<void>> = [];
    try {
      for (const key of sorted) {
        const lockPath = path.join(this.locksDir, `${hashKey(key)}.lock`);
        releases.push(await acquireFileLock(lockPath));
      }
      return await fn();
    } finally {
      for (let i = releases.length - 1; i >= 0; i -= 1) {
        await releases[i]();
      }
    }
  }

  async createPending(order: A2MOrderRecord): Promise<void> {
    await this.withDbLock(async () => {
      const store = await this.readStoreUnlocked();
      if (store.orders[order.outTradeNo]) {
        throw new Error(`订单号重复: ${order.outTradeNo}`);
      }
      store.orders[order.outTradeNo] = { ...order };
      await this.writeStoreUnlocked(store);
    });
  }

  async findByOutTradeNo(outTradeNo: string): Promise<A2MOrderRecord | null> {
    return this.withDbLock(async () => {
      const store = await this.readStoreUnlocked();
      return store.orders[outTradeNo] ? { ...store.orders[outTradeNo] } : null;
    });
  }

  async prepareFulfillment(
    input: PrepareFulfillmentInput
  ): Promise<PrepareFulfillmentResult> {
    return this.withEntityLocks(
      [`order:${input.outTradeNo}`, `trade:${input.tradeNo}`],
      async () => {
        const initialOrder = await this.withDbLock(async () => {
          const store = await this.readStoreUnlocked();
          const boundOutTradeNo = store.tradeIndex[input.tradeNo];
          if (boundOutTradeNo && boundOutTradeNo !== input.outTradeNo) {
            throw new A2MOrderValidationError(
              "TRADE_NO_REPLAY_CONFLICT",
              "支付宝交易号已绑定其他本地订单，禁止重复履约"
            );
          }

          const order = validateOrderForFulfillment(
            store.orders[input.outTradeNo] ?? null,
            input
          );
          return { ...order };
        });

        if (
          initialOrder.fulfillStatus === "FULFILLED" ||
          initialOrder.fulfillStatus === "PENDING_CONFIRM"
        ) {
          if (!initialOrder.serviceResult) {
            throw new Error("已进入履约状态的订单缺少持久化资源结果");
          }
          return {
            state: initialOrder.fulfillStatus,
            serviceResult: initialOrder.serviceResult,
            order: initialOrder
          };
        }

        const serviceResult = await input.createResource();
        if (typeof serviceResult !== "string" || !serviceResult) {
          throw new Error("资源生成结果为空");
        }

        return this.withDbLock(async () => {
          const store = await this.readStoreUnlocked();
          const boundOutTradeNo = store.tradeIndex[input.tradeNo];
          if (boundOutTradeNo && boundOutTradeNo !== input.outTradeNo) {
            throw new A2MOrderValidationError(
              "TRADE_NO_REPLAY_CONFLICT",
              "支付宝交易号已绑定其他本地订单，禁止重复履约"
            );
          }

          const current = validateOrderForFulfillment(
            store.orders[input.outTradeNo] ?? null,
            input
          );

          if (
            current.fulfillStatus === "FULFILLED" ||
            current.fulfillStatus === "PENDING_CONFIRM"
          ) {
            if (!current.serviceResult) {
              throw new Error("已进入履约状态的订单缺少持久化资源结果");
            }
            return {
              state: current.fulfillStatus,
              serviceResult: current.serviceResult,
              order: { ...current }
            };
          }

          const updated: A2MOrderRecord = {
            ...current,
            tradeNo: input.tradeNo,
            orderStatus: "PAID",
            fulfillStatus: "PENDING_CONFIRM",
            serviceResult,
            updatedAt: new Date().toISOString()
          };

          store.orders[input.outTradeNo] = updated;
          store.tradeIndex[input.tradeNo] = input.outTradeNo;
          await this.writeStoreUnlocked(store);

          return {
            state: "PENDING_CONFIRM",
            serviceResult,
            order: { ...updated }
          };
        });
      }
    );
  }

  async markFulfilled(
    outTradeNo: string,
    tradeNo: string
  ): Promise<A2MOrderRecord> {
    return this.withEntityLocks([`order:${outTradeNo}`], async () => {
      return this.withDbLock(async () => {
        const store = await this.readStoreUnlocked();
        const order = store.orders[outTradeNo];
        if (!order) {
          throw new A2MOrderValidationError("ORDER_NOT_FOUND", "本地订单不存在");
        }
        if (order.tradeNo !== tradeNo) {
          throw new A2MOrderValidationError(
            "ORDER_TRADE_NO_MISMATCH",
            "订单交易号不匹配，无法标记履约完成"
          );
        }
        if (order.fulfillStatus === "FULFILLED") {
          return { ...order };
        }
        if (order.fulfillStatus !== "PENDING_CONFIRM") {
          throw new A2MOrderValidationError(
            "ORDER_STATUS_INVALID",
            "订单尚未进入待确认履约状态"
          );
        }

        const updated: A2MOrderRecord = {
          ...order,
          orderStatus: "PAID",
          fulfillStatus: "FULFILLED",
          updatedAt: new Date().toISOString()
        };
        store.orders[outTradeNo] = updated;
        await this.writeStoreUnlocked(store);
        return { ...updated };
      });
    });
  }
}

export class RedisOrderRepository implements A2MOrderRepository {
  private readonly redis: Redis;

  constructor(redis?: Redis) {
    if (redis) {
      this.redis = redis;
      return;
    }

    const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
    const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
    if (!url || !token) {
      throw new Error("缺少 Upstash Redis 配置，无法初始化分布式订单仓储");
    }

    this.redis = new Redis({ url, token });
  }

  private orderKey(outTradeNo: string): string {
    return `a2m:order:${outTradeNo}`;
  }

  private tradeKey(tradeNo: string): string {
    return `a2m:trade:${tradeNo}`;
  }

  private lockKey(name: string): string {
    return `a2m:lock:${name}`;
  }

  private async acquireLock(name: string): Promise<() => Promise<void>> {
    const key = this.lockKey(name);
    const token = crypto.randomUUID();
    const deadline = Date.now() + REDIS_LOCK_TIMEOUT_MS;
    const releaseScript = this.redis.createScript<number>(
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end"
    );

    while (true) {
      const acquired = await this.redis.set(key, token, {
        nx: true,
        px: REDIS_LOCK_TTL_MS
      });
      if (acquired === "OK") {
        return async () => {
          await releaseScript.eval([key], [token]).catch(() => undefined);
        };
      }
      if (Date.now() >= deadline) {
        throw new Error(`获取 Redis 订单锁超时: ${name}`);
      }
      await wait(REDIS_LOCK_RETRY_MS);
    }
  }

  private async withLocks<T>(names: string[], fn: () => Promise<T>): Promise<T> {
    const sorted = Array.from(new Set(names)).sort();
    const releases: Array<() => Promise<void>> = [];
    try {
      for (const name of sorted) {
        releases.push(await this.acquireLock(name));
      }
      return await fn();
    } finally {
      for (let i = releases.length - 1; i >= 0; i -= 1) {
        await releases[i]();
      }
    }
  }

  async createPending(order: A2MOrderRecord): Promise<void> {
    const result = await this.redis.set(
      this.orderKey(order.outTradeNo),
      order,
      {
        nx: true,
        ex: ORDER_TTL_SECONDS
      }
    );
    if (result !== "OK") {
      throw new Error(`订单号重复: ${order.outTradeNo}`);
    }
  }

  async findByOutTradeNo(outTradeNo: string): Promise<A2MOrderRecord | null> {
    const record = await this.redis.get<A2MOrderRecord>(this.orderKey(outTradeNo));
    return record ? { ...record } : null;
  }

  async prepareFulfillment(
    input: PrepareFulfillmentInput
  ): Promise<PrepareFulfillmentResult> {
    return this.withLocks(
      [`order:${input.outTradeNo}`, `trade:${input.tradeNo}`],
      async () => {
        const boundOutTradeNo = await this.redis.get<string>(
          this.tradeKey(input.tradeNo)
        );
        if (boundOutTradeNo && boundOutTradeNo !== input.outTradeNo) {
          throw new A2MOrderValidationError(
            "TRADE_NO_REPLAY_CONFLICT",
            "支付宝交易号已绑定其他本地订单，禁止重复履约"
          );
        }

        const current = validateOrderForFulfillment(
          await this.findByOutTradeNo(input.outTradeNo),
          input
        );

        if (
          current.fulfillStatus === "FULFILLED" ||
          current.fulfillStatus === "PENDING_CONFIRM"
        ) {
          if (!current.serviceResult) {
            throw new Error("已进入履约状态的订单缺少持久化资源结果");
          }
          return {
            state: current.fulfillStatus,
            serviceResult: current.serviceResult,
            order: current
          };
        }

        const serviceResult = await input.createResource();
        if (typeof serviceResult !== "string" || !serviceResult) {
          throw new Error("资源生成结果为空");
        }

        const tradeBound = await this.redis.set(
          this.tradeKey(input.tradeNo),
          input.outTradeNo,
          {
            nx: true,
            ex: ORDER_TTL_SECONDS
          }
        );
        if (tradeBound !== "OK") {
          const existingOwner = await this.redis.get<string>(
            this.tradeKey(input.tradeNo)
          );
          if (existingOwner !== input.outTradeNo) {
            throw new A2MOrderValidationError(
              "TRADE_NO_REPLAY_CONFLICT",
              "支付宝交易号已绑定其他本地订单，禁止重复履约"
            );
          }
        }

        const updated: A2MOrderRecord = {
          ...current,
          tradeNo: input.tradeNo,
          orderStatus: "PAID",
          fulfillStatus: "PENDING_CONFIRM",
          serviceResult,
          updatedAt: new Date().toISOString()
        };

        await this.redis.set(this.orderKey(input.outTradeNo), updated, {
          ex: ORDER_TTL_SECONDS
        });

        return {
          state: "PENDING_CONFIRM",
          serviceResult,
          order: updated
        };
      }
    );
  }

  async markFulfilled(
    outTradeNo: string,
    tradeNo: string
  ): Promise<A2MOrderRecord> {
    return this.withLocks([`order:${outTradeNo}`], async () => {
      const order = await this.findByOutTradeNo(outTradeNo);
      if (!order) {
        throw new A2MOrderValidationError("ORDER_NOT_FOUND", "本地订单不存在");
      }
      if (order.tradeNo !== tradeNo) {
        throw new A2MOrderValidationError(
          "ORDER_TRADE_NO_MISMATCH",
          "订单交易号不匹配，无法标记履约完成"
        );
      }
      if (order.fulfillStatus === "FULFILLED") {
        return order;
      }
      if (order.fulfillStatus !== "PENDING_CONFIRM") {
        throw new A2MOrderValidationError(
          "ORDER_STATUS_INVALID",
          "订单尚未进入待确认履约状态"
        );
      }

      const updated: A2MOrderRecord = {
        ...order,
        orderStatus: "PAID",
        fulfillStatus: "FULFILLED",
        updatedAt: new Date().toISOString()
      };

      await this.redis.set(this.orderKey(outTradeNo), updated, {
        ex: ORDER_TTL_SECONDS
      });
      return updated;
    });
  }
}

export function configureOrderRepository(
  repository: A2MOrderRepository | null
): void {
  if (repository === null) {
    customOrderRepository = null;
    return;
  }

  const requiredMethods: Array<keyof A2MOrderRepository> = [
    "createPending",
    "findByOutTradeNo",
    "prepareFulfillment",
    "markFulfilled"
  ];
  if (requiredMethods.some((name) => typeof repository[name] !== "function")) {
    throw new Error(`orderRepository 必须实现 ${requiredMethods.join(", ")}`);
  }

  customOrderRepository = repository;
}

function hasRedisEnvConfig(): boolean {
  return Boolean(
    process.env.UPSTASH_REDIS_REST_URL?.trim() &&
      process.env.UPSTASH_REDIS_REST_TOKEN?.trim()
  );
}

export function getOrderRepository(config?: A2MAlipayConfig): A2MOrderRepository {
  if (customOrderRepository) {
    return customOrderRepository;
  }

  const storeOverride = process.env.A2M_ORDER_STORE?.trim().toLowerCase();
  if (storeOverride === "redis") {
    if (!defaultRedisRepository) {
      defaultRedisRepository = new RedisOrderRepository();
    }
    return defaultRedisRepository;
  }
  if (storeOverride === "file") {
    if (!defaultFileRepository) {
      defaultFileRepository = new FileOrderRepository();
    }
    return defaultFileRepository;
  }

  const isVercel = process.env.VERCEL === "1";
  const sandboxMode = config ? isExactSandboxMode(config) : false;

  if (isVercel) {
    if (!hasRedisEnvConfig()) {
      throw new Error(
        "Vercel 生产环境缺少 UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN，无法安全持久化 A2M 订单"
      );
    }
    if (!defaultRedisRepository) {
      defaultRedisRepository = new RedisOrderRepository();
    }
    return defaultRedisRepository;
  }

  if (!sandboxMode && hasRedisEnvConfig()) {
    if (!defaultRedisRepository) {
      defaultRedisRepository = new RedisOrderRepository();
    }
    return defaultRedisRepository;
  }

  if (!defaultFileRepository) {
    defaultFileRepository = new FileOrderRepository();
  }
  return defaultFileRepository;
}

export function __resetOrderRepositoriesForTest(): void {
  customOrderRepository = null;
  defaultFileRepository = null;
  defaultRedisRepository = null;
}
